// Checks the mock server's protocol v2 behaviour, which the client tests rely on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockServer } from '../mock/mock-server.js';
import { fetchDepotsSeries, openLiveSocket } from '../node/rtpv-client.js';
import { depotsSubscribe, portfolioSubscribe } from '../shared/rtpv-protocol.js';

async function withMock(body) {
  const mock = await startMockServer({ port: 0, tickMs: 50 });
  try {
    return await body(`http://localhost:${mock.port}`);
  } finally {
    mock.close();
  }
}

// Opens a live socket, sends `messages` one after the other, and collects frames until `count` have arrived.
function exchange(baseUrl, messages, count) {
  return new Promise((resolve, reject) => {
    const socket = openLiveSocket({ baseUrl, cookie: 'ws_auth=mock-token' });
    const frames = [];
    socket.onopen = () => messages.forEach((message) => socket.send(JSON.stringify(message)));
    socket.onmessage = (event) => {
      frames.push(JSON.parse(event.data));
      if (frames.length === count) {
        socket.close();
        resolve(frames);
      }
    };
    socket.onerror = reject;
  });
}

test('the mock answers a subscribe with subscribed, then values of that subscription', async () => {
  const frames = await withMock((baseUrl) => exchange(baseUrl, [depotsSubscribe([1])], 3));
  assert.deepEqual(frames.map((frame) => [frame.kind, frame.subscriptionId]),
    [['subscribed', 1], ['value', 1], ['value', 1]]);
  assert.equal('serverSentTimestamp' in frames[1], false);
});

test('the mock rejects a second depots subscribe within a second with TOO_MANY_REQUESTS', async () => {
  const frames = await withMock((baseUrl) => exchange(baseUrl, [depotsSubscribe([1]), depotsSubscribe([2])], 3));
  const errors = frames.filter((frame) => frame.kind === 'error');
  assert.deepEqual(errors.map((frame) => frame.code), ['TOO_MANY_REQUESTS']);
});

test('the mock lists a crypto position as static with NOT_IN_FEED', async () => {
  const bitcoin = { isin: 'XF000BTC0017', numberOfLots: 1, type: '82_crypto', currency: 'EUR', latestQuote: 1 };
  const [frame] = await withMock((baseUrl) => exchange(baseUrl, [portfolioSubscribe({ securities: [bitcoin] })], 1));
  assert.deepEqual([frame.livePositions, frame.staticPositions],
    [0, [{ isin: 'XF000BTC0017', reason: 'NOT_IN_FEED' }]]);
});

test('the mock rejects the protocol v1 type names with BAD_REQUEST', async () => {
  const subscribe = portfolioSubscribe({ securities: [{ isin: 'X', numberOfLots: 1, type: 'STOCK', latestQuote: 1 }] });
  const [frame] = await withMock((baseUrl) => exchange(baseUrl, [subscribe], 1));
  assert.deepEqual([frame.kind, frame.code], ['error', 'BAD_REQUEST']);
});

test('the depots series reports the error code from the response body', async () => {
  const failure = await withMock((baseUrl) => fetchDepotsSeries({ baseUrl, token: 'mock-token', depotIds: [0] })
    .catch((error) => error));
  assert.equal(failure.code, 'BAD_REQUEST');
  assert.match(failure.message, /HTTP 400 \(BAD_REQUEST: /);
});
