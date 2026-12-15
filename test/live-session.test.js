import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startLiveSession } from '../shared/live-session.js';
import { depotsSubscribe, portfolioSubscribe } from '../shared/rtpv-protocol.js';

const subscription = portfolioSubscribe({
  securities: [{ isin: 'X', numberOfLots: 1, type: '11_stock', latestQuote: 1 }],
});
const depots = (id) => depotsSubscribe([id]);

class FakeSocket {
  readyState = 0;
  sent = [];
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  open() { this.readyState = 1; this.onopen(); }
  drop() { this.readyState = 3; this.onclose({ code: 1006 }); }
  receive(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
}

const subscribed = (subscriptionId) => ({ kind: 'subscribed', subscriptionId, livePositions: 1, staticPositions: [] });
const value = (subscriptionId) => ({ kind: 'value', subscriptionId, timestamp: '2026-12-14T10:00:00Z', value: 1,
  currency: 'EUR' });
const error = (code) => ({ kind: 'error', code, message: code });

function harness({ authenticate = async () => 'ws_auth=c' } = {}) {
  const h = { sockets: [], statuses: [], frames: [], gaps: [], scheduled: [], clock: 0 };
  h.session = startLiveSession({
    subscription,
    authenticate,
    openSocket: () => {
      const socket = new FakeSocket();
      h.sockets.push(socket);
      return socket;
    },
    onFrame: (frame) => h.frames.push(frame),
    onStatus: (status) => h.statuses.push(status),
    onLongGap: (gapMs) => h.gaps.push(gapMs),
    now: () => h.clock,
    schedule: (callback, delayMs) => h.scheduled.push({ callback, delayMs }),
    cancelSchedule: () => {},
  });
  return h;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function openHarness(options) {
  const h = harness(options);
  await settle();
  h.sockets[0].open();
  return h;
}

test('the subscribe message is sent as soon as the socket opens', async () => {
  const h = await openHarness();
  assert.deepEqual(h.sockets[0].sent, [subscription]);
});

test('after a drop the session authenticates again and subscribes again', async () => {
  let authentications = 0;
  const h = await openHarness({ authenticate: async () => `ws_auth=${++authentications}` });
  h.sockets[0].drop();
  h.scheduled.shift().callback();
  await settle();
  h.sockets[1].open();
  assert.deepEqual([authentications, h.sockets[1].sent], [2, [subscription]]);
});

test('a reconnect after more than a minute asks for the series to be reloaded', async () => {
  const h = await openHarness();
  h.sockets[0].drop();
  h.clock = 90_000;
  h.scheduled.shift().callback();
  await settle();
  h.sockets[1].open();
  assert.deepEqual(h.gaps, [90_000]);
});

test('a rejected cookie request stops the session instead of retrying', async () => {
  const unauthorized = Object.assign(new Error('HTTP 401'), { status: 401 });
  const h = harness({ authenticate: async () => { throw unauthorized; } });
  await settle();
  assert.deepEqual([h.statuses.at(-1), h.scheduled.length], ['failed', 0]);
});

test('a changed subscription waits until the subscribe in flight is answered', async () => {
  const h = await openHarness();
  h.session.changeSubscription(depots(1));
  assert.equal(h.sockets[0].sent.length, 1);
  h.sockets[0].receive(subscribed(1));
  assert.deepEqual(h.sockets[0].sent, [subscription, depots(1)]);
});

test('of several changes made while waiting, only the newest is sent', async () => {
  const h = await openHarness();
  h.session.changeSubscription(depots(1));
  h.session.changeSubscription(depots(2));
  h.sockets[0].receive(subscribed(1));
  assert.deepEqual(h.sockets[0].sent, [subscription, depots(2)]);
});

test('an error answers the subscribe in flight too', async () => {
  const h = await openHarness();
  h.session.changeSubscription(depots(1));
  h.sockets[0].receive(error('BAD_REQUEST'));
  assert.deepEqual(h.sockets[0].sent, [subscription, depots(1)]);
});

test('values of an earlier subscription are dropped', async () => {
  const h = await openHarness();
  h.sockets[0].receive(subscribed(1));
  h.session.changeSubscription(depots(1));
  h.sockets[0].receive(subscribed(2));
  h.sockets[0].receive(value(1));
  h.sockets[0].receive(value(2));
  assert.deepEqual(h.frames.filter((frame) => frame.kind === 'value').map((frame) => frame.subscriptionId), [2]);
});

test('subscription IDs start again at 1 after a reconnect', async () => {
  const h = await openHarness();
  h.sockets[0].receive(subscribed(3));
  h.sockets[0].drop();
  h.scheduled.shift().callback();
  await settle();
  h.sockets[1].open();
  h.sockets[1].receive(subscribed(1));
  h.sockets[1].receive(value(1));
  assert.equal(h.frames.at(-1).kind, 'value');
});

test('TOKEN_INVALID stops the session and closes the socket instead of reconnecting', async () => {
  const h = await openHarness();
  h.sockets[0].receive(error('TOKEN_INVALID'));
  assert.deepEqual([h.statuses.at(-1), h.sockets[0].readyState, h.scheduled.length], ['failed', 3, 0]);
});

test('TOO_MANY_REQUESTS sends the subscribe again after a second', async () => {
  const h = await openHarness();
  h.session.changeSubscription(depots(1));
  h.sockets[0].receive(subscribed(1));
  h.sockets[0].receive(error('TOO_MANY_REQUESTS'));
  const resend = h.scheduled.shift();
  assert.equal(resend.delayMs, 1_000);
  resend.callback();
  assert.deepEqual(h.sockets[0].sent, [subscription, depots(1), depots(1)]);
});

test('a change made during the TOO_MANY_REQUESTS wait is sent instead of the rejected subscribe', async () => {
  const h = await openHarness();
  h.sockets[0].receive(subscribed(1));
  h.session.changeSubscription(depots(1));
  h.sockets[0].receive(error('TOO_MANY_REQUESTS'));
  h.session.changeSubscription(depots(2));
  assert.equal(h.sockets[0].sent.length, 2);
  h.scheduled.shift().callback();
  assert.deepEqual(h.sockets[0].sent.at(-1), depots(2));
});
