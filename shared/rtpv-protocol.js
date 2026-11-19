// Plain helpers for the realtime portfolio valuation (RTPV) API.
// No dependencies and no I/O, so the same file runs in Node.js and in the browser.

// Every RTPV endpoint lives under this path prefix.
export const API_PREFIX = '/realtimePortfolioValuation/api';

// Builds the three URLs a client needs from the base URL, e.g. "http://localhost:8081".
// The trailing slashes on the two POST endpoints are part of the path: leave them in.
export function endpointsFor(baseUrl) {
  const root = baseUrl.replace(/\/+$/, '') + API_PREFIX;
  return {
    intraDaySeries: `${root}/realTimePortfolioValuation/`,
    webSocketAuth: `${root}/websocketAuth/`,
    liveStream: toWebSocketUrl(`${root}/realtimePortfolioValuation`),
  };
}

// http -> ws and https -> wss.
export function toWebSocketUrl(httpUrl) {
  return httpUrl.replace(/^http(s?):\/\//, 'ws$1://');
}

const SECURITY_FIELDS = ['isin', 'numberOfLots', 'type', 'latestQuote', 'currency'];
const PORTFOLIO_FIELDS = ['securities', 'targetCurrency'];

// Checks a portfolio before it is sent. Returns a list of problems (empty when the portfolio is fine).
// The WebSocket rejects any field it does not know, so unknown fields are reported here too.
export function portfolioProblems(portfolio) {
  if (!isPlainObject(portfolio)) return ['The portfolio must be a JSON object.'];
  const problems = unknownFields(portfolio, PORTFOLIO_FIELDS, 'portfolio');
  if (!Array.isArray(portfolio.securities) || portfolio.securities.length === 0) {
    problems.push('"securities" must be a non-empty array.');
    return problems;
  }
  portfolio.securities.forEach((security, index) => problems.push(...securityProblems(security, index)));
  return problems;
}

function securityProblems(security, index) {
  const where = `securities[${index}]`;
  if (!isPlainObject(security)) return [`${where} must be an object.`];
  const problems = unknownFields(security, SECURITY_FIELDS, where);
  if (typeof security.isin !== 'string' || security.isin.length === 0) problems.push(`${where}.isin is required.`);
  if (typeof security.type !== 'string' || security.type.length === 0) problems.push(`${where}.type is required.`);
  if (!isNumber(security.numberOfLots)) problems.push(`${where}.numberOfLots must be a number.`);
  if (!isNumber(security.latestQuote)) problems.push(`${where}.latestQuote must be a number.`);
  return problems;
}

function unknownFields(object, allowed, where) {
  return Object.keys(object)
    .filter((key) => !allowed.includes(key))
    .map((key) => `${where} has an unknown field "${key}".`);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// The WebSocket sends three kinds of text frames. This turns one frame into one of:
//   { kind: 'value', timestamp, value, currency, serverReceivedTimestamp, serverSentTimestamp }
//   { kind: 'error', code, message }        e.g. code "BAD_REQUEST" for an invalid portfolio
//   { kind: 'info', text }                  plain text such as "Received portfolio with 9 securities."
export function parseServerFrame(text) {
  const json = tryParseJson(text);
  if (json && typeof json.value === 'number' && typeof json.timestamp === 'string') {
    return {
      kind: 'value',
      timestamp: new Date(json.timestamp),
      value: json.value,
      currency: json.currency,
      serverReceivedTimestamp: json.serverReceivedTimestamp ?? null,
      serverSentTimestamp: json.serverSentTimestamp ?? null,
    };
  }
  if (json && typeof json.code === 'string' && typeof json.message === 'string') {
    return { kind: 'error', code: json.code, message: json.message };
  }
  return { kind: 'info', text: String(text) };
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Latency of one live value, in milliseconds.
// serverProcessingMs: from the quote reaching the server to the value leaving it (server clock only).
// deliveryMs: from the value leaving the server to it reaching us (compares two clocks, so clock skew shows up here).
// Both are null for the first value after subscribing, which is not caused by a tick.
export function latencyOf(frame, receivedAtMs) {
  const { serverReceivedTimestamp: received, serverSentTimestamp: sent } = frame;
  return {
    serverProcessingMs: received != null && sent != null ? sent - received : null,
    deliveryMs: sent != null ? receivedAtMs - sent : null,
  };
}

// Converts the REST response into points with real Date objects, sorted by time.
export function seriesPoints(response) {
  return (response?.valuations ?? [])
    .map((entry) => ({ time: new Date(entry.datetime), value: Number(entry.value), currency: entry.currency }))
    .sort((a, b) => a.time - b.time);
}

// first / last / min / max / count of a series of points.
export function summarizeSeries(points) {
  if (points.length === 0) return { count: 0, first: null, last: null, min: null, max: null };
  const byValue = [...points].sort((a, b) => a.value - b.value);
  return {
    count: points.length,
    first: points[0],
    last: points[points.length - 1],
    min: byValue[0],
    max: byValue[byValue.length - 1],
  };
}

// Waiting time before reconnect attempt number `attempt` (1, 2, 3, ...):
// exponential backoff (1 s, 2 s, 4 s, ... capped at 30 s) with up to 20 % random jitter,
// so that many clients do not reconnect at the same moment after an outage.
export function reconnectDelayMs(attempt, random = Math.random) {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (1 + 0.2 * random()));
}

// After a disconnect longer than this, the live values that were missed are gone:
// fetch the intra-day series again before continuing with live values.
export const REFETCH_SERIES_AFTER_GAP_MS = 60_000;

// Shows enough of a token to tell two tokens apart in debug output, never the token itself.
export function maskToken(token) {
  if (!token) return '(none)';
  return `${token.slice(0, 4)}…(${token.length} chars)`;
}
