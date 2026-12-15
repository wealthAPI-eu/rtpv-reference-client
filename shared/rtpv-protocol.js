// Plain helpers for the realtime portfolio valuation (RTPV) API, WebSocket protocol v2.
// No dependencies and no I/O, so the same file runs in Node.js and in the browser.

// Every RTPV endpoint lives under this path prefix.
export const API_PREFIX = '/realtimePortfolioValuation/api';

// Builds the URLs a client needs from the base URL, e.g. "http://localhost:8081".
// The trailing slashes on the two POST endpoints are part of the path: leave them in.
export function endpointsFor(baseUrl) {
  const root = baseUrl.replace(/\/+$/, '') + API_PREFIX;
  return {
    intraDaySeries: `${root}/realTimePortfolioValuation/`,
    depotsSeries: `${root}/realTimePortfolioValuation/depots`,
    webSocketAuth: `${root}/websocketAuth/`,
    liveStream: toWebSocketUrl(`${root}/realtimePortfolioValuation`),
  };
}

// The GET URL of today's series for depots: one depotId parameter per depot.
export function depotsSeriesUrl(baseUrl, depotIds, targetCurrency = 'EUR') {
  const query = new URLSearchParams(depotIds.map((id) => ['depotId', String(id)]));
  query.append('targetCurrency', targetCurrency);
  return `${endpointsFor(baseUrl).depotsSeries}?${query}`;
}

// http -> ws and https -> wss.
export function toWebSocketUrl(httpUrl) {
  return httpUrl.replace(/^http(s?):\/\//, 'ws$1://');
}

// The wealthAPI investment types, as the wealthAPI investments endpoints return them.
export const INVESTMENT_TYPES = [
  '11_stock', '21_fund', '22_etf', '31_bond', '41_cash', '51_certos', '52_future', '61_pmetals',
  '71_massets', '81_fcurr', '82_crypto', '91_managed',
];
export const QUOTE_NOTATIONS = ['CURRENCY', 'PERCENT', 'PER_MILL', 'POINTS'];
export const MAX_SECURITIES = 1000;
export const MAX_DEPOTS = 20;

// The two subscribe messages. A portfolio is { securities, targetCurrency } as in example-portfolio.json.
export function portfolioSubscribe({ securities, targetCurrency }) {
  return { kind: 'subscribe', mode: 'portfolio', securities, ...(targetCurrency && { targetCurrency }) };
}

export function depotsSubscribe(depotIds, targetCurrency) {
  return { kind: 'subscribe', mode: 'depots', depotIds, ...(targetCurrency && { targetCurrency }) };
}

// Checks a subscribe message before it is sent. Returns a list of problems (empty when it is fine).
// The server ignores fields it does not know, so they are not reported.
export function subscribeProblems(message) {
  if (!isPlainObject(message)) return ['The message must be a JSON object.'];
  if (message.kind !== 'subscribe') return ['"kind" must be "subscribe".'];
  if (message.mode === 'portfolio') return portfolioProblems(message);
  if (message.mode === 'depots') {
    return [...depotIdsProblems(message.depotIds), ...currencyProblems(message.targetCurrency, 'targetCurrency')];
  }
  return ['"mode" must be "portfolio" or "depots".'];
}

// Checks a portfolio ({ securities, targetCurrency }), as sent to the REST series and in a portfolio subscribe.
export function portfolioProblems(portfolio) {
  if (!isPlainObject(portfolio)) return ['The portfolio must be a JSON object.'];
  const problems = currencyProblems(portfolio.targetCurrency, 'targetCurrency');
  if (!Array.isArray(portfolio.securities) || portfolio.securities.length === 0) {
    problems.push('"securities" must be a non-empty array.');
    return problems;
  }
  if (portfolio.securities.length > MAX_SECURITIES) {
    problems.push(`"securities" holds at most ${MAX_SECURITIES} positions.`);
  }
  portfolio.securities.forEach((security, index) => problems.push(...securityProblems(security, index)));
  return problems;
}

// 1 to 20 positive integers.
export function depotIdsProblems(depotIds) {
  if (!Array.isArray(depotIds) || depotIds.length === 0) return ['"depotIds" must be a non-empty array.'];
  if (depotIds.length > MAX_DEPOTS) return [`"depotIds" holds at most ${MAX_DEPOTS} IDs.`];
  return depotIds
    .filter((id) => !Number.isSafeInteger(id) || id < 1)
    .map((id) => `"depotIds" must hold positive integers, not ${JSON.stringify(id)}.`);
}

function securityProblems(security, index) {
  const where = `securities[${index}]`;
  if (!isPlainObject(security)) return [`${where} must be an object.`];
  const problems = [];
  if (typeof security.isin !== 'string') problems.push(`${where}.isin must be a string.`);
  if (!INVESTMENT_TYPES.includes(security.type)) {
    problems.push(`${where}.type must be a wealthAPI investment type such as "11_stock" or "31_bond".`);
  }
  if (!isNumber(security.numberOfLots)) problems.push(`${where}.numberOfLots must be a number.`);
  if (!isNumber(security.latestQuote)) problems.push(`${where}.latestQuote must be a number.`);
  problems.push(...currencyProblems(security.currency, `${where}.currency`));
  if (security.quoteNotation !== undefined && !QUOTE_NOTATIONS.includes(security.quoteNotation)) {
    problems.push(`${where}.quoteNotation must be one of ${QUOTE_NOTATIONS.join(', ')}.`);
  }
  return problems;
}

// Optional ISO 4217 code.
function currencyProblems(currency, where) {
  if (currency === undefined || (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency))) return [];
  return [`${where} must be a three-letter currency code such as "EUR".`];
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Every server frame is JSON with a `kind`. This turns one frame into one of:
//   { kind: 'subscribed', subscriptionId, livePositions, staticPositions }
//   { kind: 'value', subscriptionId, timestamp, value, currency, serverReceivedTimestamp, serverSentTimestamp }
//   { kind: 'error', code, message }        e.g. code "BAD_REQUEST" for an invalid subscribe
//   { kind: 'unknown', text }               anything else; new kinds can be added, so ignore these
export function parseServerFrame(text) {
  const json = tryParseJson(text);
  switch (isPlainObject(json) ? json.kind : null) {
    case 'subscribed':
      return {
        kind: 'subscribed',
        subscriptionId: json.subscriptionId,
        livePositions: json.livePositions,
        staticPositions: json.staticPositions ?? [],
      };
    case 'value':
      return {
        kind: 'value',
        subscriptionId: json.subscriptionId,
        timestamp: new Date(json.timestamp),
        value: json.value,
        currency: json.currency,
        // Diagnostics only, left out of the first value after subscribed. They can be removed without notice.
        serverReceivedTimestamp: json.serverReceivedTimestamp ?? null,
        serverSentTimestamp: json.serverSentTimestamp ?? null,
      };
    case 'error':
      return { kind: 'error', code: json.code, message: json.message };
    default:
      return { kind: 'unknown', text: String(text) };
  }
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
