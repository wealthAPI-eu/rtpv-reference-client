import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startLiveSession } from '../shared/live-session.js';

const portfolio = { securities: [{ isin: 'X', numberOfLots: 1, type: 'STOCK', latestQuote: 1 }] };

class FakeSocket {
  readyState = 0;
  sent = [];
  send(text) { this.sent.push(text); }
  close() { this.onclose?.({ code: 1000 }); }
  open() { this.readyState = 1; this.onopen(); }
  drop() { this.readyState = 3; this.onclose({ code: 1006 }); }
}

function harness({ authenticate = async () => 'ws_auth=c' } = {}) {
  const h = { sockets: [], statuses: [], gaps: [], scheduled: [], clock: 0 };
  h.session = startLiveSession({
    portfolio,
    authenticate,
    openSocket: () => {
      const socket = new FakeSocket();
      h.sockets.push(socket);
      return socket;
    },
    onFrame: () => {},
    onStatus: (status) => h.statuses.push(status),
    onLongGap: (gapMs) => h.gaps.push(gapMs),
    now: () => h.clock,
    schedule: (callback) => h.scheduled.push(callback),
    cancelSchedule: () => {},
  });
  return h;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the portfolio is sent as soon as the socket opens', async () => {
  const h = harness();
  await settle();
  h.sockets[0].open();
  assert.deepEqual(h.sockets[0].sent, [JSON.stringify(portfolio)]);
});

test('after a drop the session authenticates again and resends the portfolio', async () => {
  let authentications = 0;
  const h = harness({ authenticate: async () => `ws_auth=${++authentications}` });
  await settle();
  h.sockets[0].open();
  h.sockets[0].drop();
  h.scheduled.shift()();
  await settle();
  h.sockets[1].open();
  assert.deepEqual([authentications, h.sockets[1].sent], [2, [JSON.stringify(portfolio)]]);
});

test('a reconnect after more than a minute asks for the series to be reloaded', async () => {
  const h = harness();
  await settle();
  h.sockets[0].open();
  h.sockets[0].drop();
  h.clock = 90_000;
  h.scheduled.shift()();
  await settle();
  h.sockets[1].open();
  assert.deepEqual(h.gaps, [90_000]);
});

test('a rejected token stops the session instead of retrying', async () => {
  const unauthorized = Object.assign(new Error('HTTP 401'), { status: 401 });
  const h = harness({ authenticate: async () => { throw unauthorized; } });
  await settle();
  assert.deepEqual([h.statuses.at(-1), h.scheduled.length], ['failed', 0]);
});

test('a changed portfolio replaces the subscription on the open socket', async () => {
  const h = harness();
  await settle();
  h.sockets[0].open();
  const next = { securities: [{ isin: 'Y', numberOfLots: 2, type: 'STOCK', latestQuote: 3 }] };
  h.session.changePortfolio(next);
  assert.equal(h.sockets[0].sent.at(-1), JSON.stringify(next));
});
