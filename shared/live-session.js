// Keeps one live WebSocket subscription running: authenticate, connect, send the subscribe message,
// and on any disconnect wait (with backoff), authenticate again, reconnect and subscribe again.
// Runs in Node.js and in the browser; the environment-specific parts are passed in as functions.

import { parseServerFrame, reconnectDelayMs, REFETCH_SERIES_AFTER_GAP_MS } from './rtpv-protocol.js';

const OPEN = 1; // WebSocket.OPEN
const TOO_MANY_REQUESTS_WAIT_MS = 1_000; // depots subscribes: at most one per second per connection

// options:
//   subscription    the subscribe message (see portfolioSubscribe / depotsSubscribe)
//   authenticate()  async; obtains the ws_auth cookie. Throw an error with `status` 401/403 to stop retrying.
//   openSocket(auth) returns a new WebSocket; `auth` is whatever authenticate() returned
//   onFrame(frame, receivedAtMs)  every parsed server frame (see parseServerFrame), except stale values
//   onStatus(status, detail)      'authenticating' | 'connecting' | 'live' | 'reconnecting' | 'stopped' | 'failed'
//   onLongGap()     called after reconnecting from a gap longer than REFETCH_SERIES_AFTER_GAP_MS
export function startLiveSession(options) {
  const { authenticate, openSocket, onFrame, onStatus = () => {}, onLongGap = () => {} } = options;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? setTimeout;
  const cancelSchedule = options.cancelSchedule ?? clearTimeout;

  let subscription = options.subscription;
  let socket = null;
  let stopped = false;
  let attempt = 0;
  let disconnectedAt = null;
  let retryTimer = null;
  // Per connection: the latest confirmed subscriptionId, whether a subscribe is waiting for its answer,
  // and the subscribe to send once it is answered.
  let latestSubscriptionId = 0;
  let awaitingAnswer = false;
  let queued = null;
  let resendTimer = null;

  async function connect() {
    if (stopped) return;
    onStatus('authenticating');
    let auth;
    try {
      // The ws_auth cookie is valid for 5 minutes only, so get a fresh one for every connection attempt.
      auth = await authenticate();
    } catch (error) {
      if (error.status === 401 || error.status === 403) return fail(error);
      return retryLater(error);
    }
    if (stopped) return;
    onStatus('connecting');
    socket = openSocket(auth);
    socket.onopen = handleOpen;
    socket.onmessage = (event) => handleFrame(parseServerFrame(event.data), now());
    socket.onclose = (event) => handleClose(event);
  }

  function handleOpen() {
    // subscriptionIds start at 1 again on every connection.
    latestSubscriptionId = 0;
    awaitingAnswer = false;
    queued = null;
    send(subscription);
    const gapMs = disconnectedAt === null ? 0 : now() - disconnectedAt;
    attempt = 0;
    disconnectedAt = null;
    onStatus('live');
    if (gapMs > REFETCH_SERIES_AFTER_GAP_MS) onLongGap(gapMs);
  }

  // Sends a subscribe now, or after the answer to the one still in flight. Only the newest waiting one is kept.
  function send(message) {
    if (awaitingAnswer) {
      queued = message;
      return;
    }
    awaitingAnswer = true;
    socket.send(JSON.stringify(message));
  }

  function handleFrame(frame, receivedAtMs) {
    if (frame.kind === 'subscribed') {
      latestSubscriptionId = frame.subscriptionId;
      answered();
    } else if (frame.kind === 'value' && frame.subscriptionId < latestSubscriptionId) {
      return; // a value of an earlier subscription: drop it
    } else if (frame.kind === 'error') {
      // The token is checked once, at the handshake; reconnecting with the same token does not help.
      if (frame.code === 'TOKEN_INVALID') {
        onFrame(frame, receivedAtMs);
        return fail(Object.assign(new Error(`${frame.code}: ${frame.message}`), { code: frame.code }));
      }
      if (frame.code === 'TOO_MANY_REQUESTS') waitThenResubscribe();
      else answered();
    }
    onFrame(frame, receivedAtMs);
  }

  // The subscribe in flight got its answer: send the one waiting, if any.
  function answered() {
    awaitingAnswer = false;
    if (queued === null) return;
    const next = queued;
    queued = null;
    send(next);
  }

  // A depots subscribe came too fast. Hold subscribes for a second, then send the newest one again.
  function waitThenResubscribe() {
    queued = subscription;
    const waitingOn = socket;
    resendTimer = schedule(() => {
      if (socket === waitingOn && socket.readyState === OPEN) answered();
    }, TOO_MANY_REQUESTS_WAIT_MS);
  }

  function handleClose(event) {
    socket = null;
    if (stopped) return;
    // A refused handshake (for example an expired cookie) also ends up here, usually with code 1006.
    retryLater(new Error(`connection closed (code ${event?.code ?? 'unknown'})`));
  }

  function retryLater(error) {
    if (stopped) return;
    disconnectedAt ??= now();
    attempt += 1;
    const delayMs = reconnectDelayMs(attempt);
    onStatus('reconnecting', { error, attempt, delayMs });
    retryTimer = schedule(connect, delayMs);
  }

  function fail(error) {
    if (stopped) return;
    stopped = true;
    cancelSchedule(resendTimer);
    socket?.close(1000);
    onStatus('failed', { error });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    cancelSchedule(retryTimer);
    cancelSchedule(resendTimer);
    socket?.close(1000);
    onStatus('stopped');
  }

  // Replaces the subscription on the open socket (and remembers it for reconnects).
  // A new subscribe replaces the current subscription on the server.
  function changeSubscription(nextSubscription) {
    subscription = nextSubscription;
    if (socket?.readyState === OPEN) send(nextSubscription);
  }

  connect();
  return { stop, changeSubscription };
}
