import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  depotIdsProblems, depotsSeriesUrl, depotsSubscribe, endpointsFor, latencyOf, maskToken, parseServerFrame,
  portfolioProblems, portfolioSubscribe, reconnectDelayMs, seriesPoints, subscribeProblems, summarizeSeries,
} from '../shared/rtpv-protocol.js';
import { addLivePoint } from '../web/live-points.js';

const security = { isin: 'US0378331005', numberOfLots: 1, type: '11_stock', latestQuote: 100, currency: 'EUR' };

test('endpointsFor builds the REST paths with their trailing slash', () => {
  const urls = endpointsFor('http://localhost:8081/');
  assert.equal(urls.intraDaySeries, 'http://localhost:8081/realtimePortfolioValuation/api/realTimePortfolioValuation/');
  assert.equal(urls.webSocketAuth, 'http://localhost:8081/realtimePortfolioValuation/api/websocketAuth/');
});

test('endpointsFor turns https into wss for the live stream', () => {
  const urls = endpointsFor('https://example.com');
  assert.equal(urls.liveStream, 'wss://example.com/realtimePortfolioValuation/api/realtimePortfolioValuation');
});

test('depotsSeriesUrl repeats depotId once per depot', () => {
  assert.equal(depotsSeriesUrl('https://example.com', [1, 2], 'USD'),
    'https://example.com/realtimePortfolioValuation/api/realTimePortfolioValuation/depots'
      + '?depotId=1&depotId=2&targetCurrency=USD');
});

test('portfolioSubscribe wraps the portfolio in a portfolio-mode subscribe', () => {
  assert.deepEqual(portfolioSubscribe({ targetCurrency: 'EUR', securities: [security] }),
    { kind: 'subscribe', mode: 'portfolio', securities: [security], targetCurrency: 'EUR' });
});

test('depotsSubscribe builds a depots-mode subscribe', () => {
  assert.deepEqual(depotsSubscribe([7, 8]), { kind: 'subscribe', mode: 'depots', depotIds: [7, 8] });
});

test('subscribeProblems accepts a complete portfolio subscribe', () => {
  const message = portfolioSubscribe({ securities: [{ ...security, quoteNotation: 'PERCENT' }] });
  assert.deepEqual(subscribeProblems(message), []);
});

test('subscribeProblems accepts a depots subscribe', () => {
  assert.deepEqual(subscribeProblems(depotsSubscribe([1, 20], 'USD')), []);
});

test('subscribeProblems reports an unknown mode', () => {
  assert.deepEqual(subscribeProblems({ kind: 'subscribe', mode: 'all' }), ['"mode" must be "portfolio" or "depots".']);
});

test('subscribeProblems reports a message without kind', () => {
  assert.deepEqual(subscribeProblems({ securities: [security] }), ['"kind" must be "subscribe".']);
});

test('portfolioProblems accepts a complete portfolio', () => {
  assert.deepEqual(portfolioProblems({ targetCurrency: 'EUR', securities: [security] }), []);
});

test('portfolioProblems accepts unknown fields, which the server ignores', () => {
  assert.deepEqual(portfolioProblems({ securities: [{ ...security, name: 'Apple' }] }), []);
});

test('portfolioProblems accepts a position without ISIN, which the server values statically', () => {
  assert.deepEqual(portfolioProblems({ securities: [{ ...security, isin: '' }] }), []);
});

test('portfolioProblems rejects the protocol v1 type names', () => {
  assert.deepEqual(portfolioProblems({ securities: [{ ...security, type: 'STOCK' }] }),
    ['securities[0].type must be a wealthAPI investment type such as "11_stock" or "31_bond".']);
});

test('portfolioProblems reports an unknown quoteNotation', () => {
  assert.deepEqual(portfolioProblems({ securities: [{ ...security, quoteNotation: 'BASIS_POINTS' }] }),
    ['securities[0].quoteNotation must be one of CURRENCY, PERCENT, PER_MILL, POINTS.']);
});

test('portfolioProblems reports a missing latestQuote', () => {
  const { latestQuote, ...withoutQuote } = security;
  assert.deepEqual(portfolioProblems({ securities: [withoutQuote] }), ['securities[0].latestQuote must be a number.']);
});

test('portfolioProblems reports a malformed currency', () => {
  assert.deepEqual(portfolioProblems({ targetCurrency: 'eur', securities: [security] }),
    ['targetCurrency must be a three-letter currency code such as "EUR".']);
});

test('portfolioProblems reports more than 1000 securities', () => {
  assert.deepEqual(portfolioProblems({ securities: Array(1001).fill(security) }),
    ['"securities" holds at most 1000 positions.']);
});

test('depotIdsProblems reports an empty list', () => {
  assert.deepEqual(depotIdsProblems([]), ['"depotIds" must be a non-empty array.']);
});

test('depotIdsProblems reports more than 20 depots', () => {
  assert.deepEqual(depotIdsProblems(Array.from({ length: 21 }, (_, i) => i + 1)),
    ['"depotIds" holds at most 20 IDs.']);
});

test('depotIdsProblems reports IDs that are not positive integers', () => {
  assert.deepEqual(depotIdsProblems([1, 0, 2.5, '3']), [
    '"depotIds" must hold positive integers, not 0.',
    '"depotIds" must hold positive integers, not 2.5.',
    '"depotIds" must hold positive integers, not "3".',
  ]);
});

test('parseServerFrame reads a subscribed frame', () => {
  const frame = parseServerFrame('{"kind":"subscribed","subscriptionId":2,"livePositions":14,'
    + '"staticPositions":[{"isin":"","reason":"NO_ISIN"}]}');
  assert.deepEqual(frame, { kind: 'subscribed', subscriptionId: 2, livePositions: 14,
    staticPositions: [{ isin: '', reason: 'NO_ISIN' }] });
});

test('parseServerFrame reads a value frame', () => {
  const frame = parseServerFrame(
    '{"kind":"value","subscriptionId":2,"timestamp":"2026-11-20T10:00:00Z","value":1234.5,"currency":"EUR",'
      + '"serverReceivedTimestamp":10,"serverSentTimestamp":12}',
  );
  assert.deepEqual([frame.kind, frame.subscriptionId, frame.value, frame.timestamp.toISOString()],
    ['value', 2, 1234.5, '2026-11-20T10:00:00.000Z']);
});

test('parseServerFrame reads a first value without diagnostics timestamps', () => {
  const frame = parseServerFrame(
    '{"kind":"value","subscriptionId":1,"timestamp":"2026-11-20T10:00:00Z","value":1,"currency":"EUR"}');
  assert.deepEqual([frame.serverReceivedTimestamp, frame.serverSentTimestamp], [null, null]);
});

test('parseServerFrame reads an error frame', () => {
  const frame = parseServerFrame('{"kind":"error","code":"ACCOUNT_NOT_FOUND","message":"Accounts not found: [456]"}');
  assert.deepEqual(frame, { kind: 'error', code: 'ACCOUNT_NOT_FOUND', message: 'Accounts not found: [456]' });
});

test('parseServerFrame turns an unknown kind into an ignorable unknown frame', () => {
  const frame = parseServerFrame('{"kind":"heartbeat"}');
  assert.deepEqual(frame, { kind: 'unknown', text: '{"kind":"heartbeat"}' });
});

test('parseServerFrame turns plain text into an unknown frame', () => {
  assert.equal(parseServerFrame('Received portfolio with 9 securities.').kind, 'unknown');
});

test('latencyOf splits server processing time from delivery time', () => {
  const latency = latencyOf({ serverReceivedTimestamp: 100, serverSentTimestamp: 103 }, 110);
  assert.deepEqual(latency, { serverProcessingMs: 3, deliveryMs: 7 });
});

test('latencyOf is empty for the initial value', () => {
  const latency = latencyOf({ serverReceivedTimestamp: null, serverSentTimestamp: null }, 110);
  assert.deepEqual(latency, { serverProcessingMs: null, deliveryMs: null });
});

test('summarizeSeries finds first, last, min and max', () => {
  const points = seriesPoints({ valuations: [
    { datetime: '2026-11-20T00:15:00Z', value: 5, currency: 'EUR' },
    { datetime: '2026-11-20T00:00:00Z', value: 7, currency: 'EUR' },
    { datetime: '2026-11-20T00:30:00Z', value: 6, currency: 'EUR' },
  ] });
  const summary = summarizeSeries(points);
  assert.deepEqual([summary.count, summary.first.value, summary.last.value, summary.min.value, summary.max.value],
    [3, 7, 6, 5, 7]);
});

test('reconnectDelayMs doubles from one second and stops at thirty seconds', () => {
  const noJitter = () => 0;
  assert.deepEqual([1, 2, 3, 6, 10].map((attempt) => reconnectDelayMs(attempt, noJitter)),
    [1_000, 2_000, 4_000, 30_000, 30_000]);
});

test('maskToken never shows more than the first four characters', () => {
  assert.equal(maskToken('eyJhbGciOi.secret.part'), 'eyJh…(22 chars)');
});

test('addLivePoint keeps one point per second, the newest one', () => {
  const points = [];
  addLivePoint(points, { time: new Date(1_000), value: 1 });
  addLivePoint(points, { time: new Date(1_500), value: 2 });
  addLivePoint(points, { time: new Date(2_100), value: 3 });
  assert.deepEqual(points.map((point) => point.value), [2, 3]);
});
