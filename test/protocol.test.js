import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  endpointsFor, latencyOf, maskToken, parseServerFrame, portfolioProblems, reconnectDelayMs, seriesPoints,
  summarizeSeries,
} from '../shared/rtpv-protocol.js';
import { addLivePoint } from '../web/live-points.js';

const security = { isin: 'US0378331005', numberOfLots: 1, type: 'STOCK', latestQuote: 100, currency: 'EUR' };

test('endpointsFor builds the REST paths with their trailing slash', () => {
  const urls = endpointsFor('http://localhost:8081/');
  assert.equal(urls.intraDaySeries, 'http://localhost:8081/realtimePortfolioValuation/api/realTimePortfolioValuation/');
  assert.equal(urls.webSocketAuth, 'http://localhost:8081/realtimePortfolioValuation/api/websocketAuth/');
});

test('endpointsFor turns https into wss for the live stream', () => {
  const urls = endpointsFor('https://example.com');
  assert.equal(urls.liveStream, 'wss://example.com/realtimePortfolioValuation/api/realtimePortfolioValuation');
});

test('portfolioProblems accepts a complete portfolio', () => {
  assert.deepEqual(portfolioProblems({ targetCurrency: 'EUR', securities: [security] }), []);
});

test('portfolioProblems reports unknown fields, which the WebSocket would reject', () => {
  const problems = portfolioProblems({ securities: [{ ...security, name: 'Apple' }] });
  assert.deepEqual(problems, ['securities[0] has an unknown field "name".']);
});

test('portfolioProblems reports a missing latestQuote', () => {
  const { latestQuote, ...withoutQuote } = security;
  assert.deepEqual(portfolioProblems({ securities: [withoutQuote] }), ['securities[0].latestQuote must be a number.']);
});

test('parseServerFrame reads a value frame', () => {
  const frame = parseServerFrame(
    '{"timestamp":"2026-11-20T10:00:00Z","value":1234.5,"currency":"EUR",'
      + '"serverReceivedTimestamp":10,"serverSentTimestamp":12}',
  );
  assert.equal(frame.kind, 'value');
  assert.equal(frame.value, 1234.5);
  assert.equal(frame.timestamp.toISOString(), '2026-11-20T10:00:00.000Z');
});

test('parseServerFrame reads an error frame', () => {
  const frame = parseServerFrame('{"message":"Received data is not a valid Portfolio","code":"BAD_REQUEST"}');
  assert.deepEqual(frame, { kind: 'error', code: 'BAD_REQUEST', message: 'Received data is not a valid Portfolio' });
});

test('parseServerFrame treats plain text as an info frame', () => {
  const frame = parseServerFrame('Received portfolio with 9 securities.');
  assert.deepEqual(frame, { kind: 'info', text: 'Received portfolio with 9 securities.' });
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
