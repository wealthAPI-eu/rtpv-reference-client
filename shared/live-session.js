// Keeps one live WebSocket subscription running: authenticate, connect, send the portfolio,
// and on any disconnect wait (with backoff), authenticate again, reconnect and send the portfolio again.
// Runs in Node.js and in the browser; the environment-specific parts are passed in as functions.

import { parseServerFrame, reconnectDelayMs, REFETCH_SERIES_AFTER_GAP_MS } from './rtpv-protocol.js';

const OPEN = 1; // WebSocket.OPEN

// options:
//   portfolio       the portfolio object to subscribe to
//   authenticate()  async; obtains the ws_auth cookie. Throw an error with `status` 401/403 to stop retrying.
//   openSocket(auth) returns a new WebSocket; `auth` is whatever authenticate() returned
//   onFrame(frame, receivedAtMs)  every parsed server frame (see parseServerFrame)
//   onStatus(status, detail)      'authenticating' | 'connecting' | 'live' | 'reconnecting' | 'stopped' | 'failed'
//   onLongGap()     called after reconnecting from a gap longer than REFETCH_SERIES_AFTER_GAP_MS
export function startLiveSession(options) {
  const { authenticate, openSocket, onFrame, onStatus = () => {}, onLongGap = () => {} } = options;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? setTimeout;
  const cancelSchedule = options.cancelSchedule ?? clearTimeout;

  let portfolio = options.portfolio;
  let socket = null;
  let stopped = false;
  let attempt = 0;
  let disconnectedAt = null;
  let retryTimer = null;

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
    socket.onmessage = (event) => onFrame(parseServerFrame(event.data), now());
    socket.onclose = (event) => handleClose(event);
  }

  function handleOpen() {
    // Subscribing = sending the portfolio as one JSON text frame.
    // Sending another portfolio later on the same socket replaces this subscription.
    socket.send(JSON.stringify(portfolio));
    const gapMs = disconnectedAt === null ? 0 : now() - disconnectedAt;
    attempt = 0;
    disconnectedAt = null;
    onStatus('live');
    if (gapMs > REFETCH_SERIES_AFTER_GAP_MS) onLongGap(gapMs);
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
    stopped = true;
    onStatus('failed', { error });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    cancelSchedule(retryTimer);
    socket?.close(1000);
    onStatus('stopped');
  }

  // Replaces the subscription on the open socket (and remembers it for reconnects).
  function changePortfolio(nextPortfolio) {
    portfolio = nextPortfolio;
    if (socket?.readyState === OPEN) socket.send(JSON.stringify(nextPortfolio));
  }

  connect();
  return { stop, changePortfolio };
}
