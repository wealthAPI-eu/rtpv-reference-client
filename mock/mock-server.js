// A small stand-in for the RTPV service, for trying the reference clients without credentials.
// It imitates the public behaviour of the real service: paths, Bearer auth, the ws_auth cookie,
// CORS, and the WebSocket protocol v2 (subscribe in portfolio and depots mode, subscribed, value and
// error frames, the one-per-second limit for depots subscribes).
// The numbers it returns are made up. Every positive depot ID exists and holds invented positions.
//
// Environment: MOCK_PORT (18081), MOCK_TOKEN (mock-token), MOCK_TICK_MS (500),
//   MOCK_ALLOWED_ORIGINS (http://localhost:8000,http://localhost:18000),
//   MOCK_DROP_AFTER_MS (0 = never; otherwise every live connection is closed after this many ms)

import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { API_PREFIX, depotIdsProblems, portfolioProblems, subscribeProblems } from '../shared/rtpv-protocol.js';

const SLOT_MS = 15 * 60 * 1000;
const DEPOTS_SUBSCRIBE_INTERVAL_MS = 1_000;

export function startMockServer(settings = {}) {
  const config = {
    port: 18081,
    token: 'mock-token',
    tickMs: 500,
    dropAfterMs: 0,
    allowedOrigins: ['http://localhost:8000', 'http://localhost:18000'],
    ...settings,
  };
  const server = http.createServer((request, response) => handleHttp(config, request, response));
  const webSockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => handleUpgrade(config, webSockets, request, socket, head));
  return new Promise((resolve) => {
    server.listen(config.port, () => {
      resolve({
        port: server.address().port,
        close: () => {
          webSockets.clients.forEach((client) => client.terminate());
          server.close();
        },
      });
    });
  });
}

// ---- HTTP ----

const ROUTES = {
  [`POST ${API_PREFIX}/realTimePortfolioValuation/`]: handleIntraDaySeries,
  [`GET ${API_PREFIX}/realTimePortfolioValuation/depots`]: handleDepotsSeries,
  [`POST ${API_PREFIX}/websocketAuth/`]: handleWebSocketAuth,
  [`GET ${API_PREFIX}/actuator/health`]: (config, request, response) => sendJson(response, 200, { status: 'UP' }),
};

async function handleHttp(config, request, response) {
  if (!applyCors(config, request, response)) return send(response, 403, 'Invalid CORS request');
  if (request.method === 'OPTIONS') return send(response, 200);
  const route = ROUTES[`${request.method} ${new URL(request.url, 'http://mock').pathname}`];
  if (!route) return send(response, 404);
  const isPublic = request.url.endsWith('/actuator/health');
  if (!isPublic && request.headers.authorization !== `Bearer ${config.token}`) return send(response, 401);
  await route(config, request, response);
}

// Like the real service: only listed origins, with credentials, any method and header.
function applyCors(config, request, response) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (!config.allowedOrigins.includes(origin)) return false;
  response.setHeader('Vary', 'Origin');
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Access-Control-Allow-Credentials', 'true');
  if (request.method === 'OPTIONS') {
    response.setHeader('Access-Control-Allow-Methods', request.headers['access-control-request-method'] ?? 'POST');
    response.setHeader('Access-Control-Allow-Headers', request.headers['access-control-request-headers'] ?? '*');
  }
  return true;
}

async function handleIntraDaySeries(config, request, response) {
  const portfolio = parseJson(await readBody(request));
  const problems = portfolio ? portfolioProblems(portfolio) : ['The body is not valid JSON.'];
  if (problems.length > 0) return sendJson(response, 400, errorMessage('BAD_REQUEST', problems[0]));
  const currency = portfolio.targetCurrency ?? 'EUR';
  sendJson(response, 200, { valuations: intraDayValuations(portfolio.securities, currency, Date.now()) });
}

// GET …/depots?depotId=1&depotId=2&targetCurrency=EUR
function handleDepotsSeries(config, request, response) {
  const query = new URL(request.url, 'http://mock').searchParams;
  const depotIds = query.getAll('depotId').map(Number);
  const currency = query.get('targetCurrency') ?? 'EUR';
  const problems = depotIdsProblems(depotIds);
  if (problems.length > 0) return sendJson(response, 400, errorMessage('BAD_REQUEST', problems[0]));
  sendJson(response, 200, { valuations: intraDayValuations(depotPositions(depotIds), currency, Date.now()) });
}

// The real service sends the JWT back as an HttpOnly, Secure, SameSite=None cookie valid for 300 s.
function handleWebSocketAuth(config, request, response) {
  response.setHeader('Set-Cookie', `ws_auth=${config.token}; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=None`);
  send(response, 200);
}

// One value per 15-minute slot from 00:00 UTC today up to the latest slot that has started.
function intraDayValuations(positions, currency, nowMs) {
  const startOfDay = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const base = portfolioValue(positions, (position) => position.latestQuote);
  const valuations = [];
  for (let slot = startOfDay; slot <= nowMs; slot += SLOT_MS) {
    const drift = 1 + 0.004 * Math.sin((nowMs - slot) / (2 * 3_600_000)); // ends close to the live value
    const datetime = new Date(slot).toISOString().replace('.000', '');
    valuations.push({ datetime, value: round(base * drift), currency });
  }
  return valuations;
}

// ---- WebSocket ----

function handleUpgrade(config, webSockets, request, socket, head) {
  const path = new URL(request.url, 'http://mock').pathname;
  if (path !== `${API_PREFIX}/realtimePortfolioValuation`) return rejectUpgrade(socket, 404);
  if (readCookie(request, 'ws_auth') !== config.token) return rejectUpgrade(socket, 401);
  const origin = request.headers.origin;
  if (origin && !config.allowedOrigins.includes(origin)) return rejectUpgrade(socket, 403);
  webSockets.handleUpgrade(request, socket, head, (webSocket) => runLiveSession(config, webSocket));
}

function runLiveSession(config, webSocket) {
  const connection = { lastSubscriptionId: 0, lastDepotsSubscribeAt: null, subscription: null };
  webSocket.on('message', (data) => {
    const message = parseJson(String(data));
    const problems = message ? subscribeProblems(message) : ['Received data is not a valid subscribe message'];
    if (problems.length > 0) return sendFrame(webSocket, errorMessage('BAD_REQUEST', problems[0]));
    if (message.mode === 'depots') {
      const now = Date.now();
      if (now - (connection.lastDepotsSubscribeAt ?? -Infinity) < DEPOTS_SUBSCRIBE_INTERVAL_MS) {
        return sendFrame(webSocket, errorMessage('TOO_MANY_REQUESTS', 'At most one depots subscribe per second'));
      }
      connection.lastDepotsSubscribeAt = now;
    }
    const positions = message.mode === 'depots' ? depotPositions(message.depotIds) : message.securities;
    connection.subscription?.stop(); // a new subscribe replaces the current subscription
    connection.lastSubscriptionId += 1;
    connection.subscription = subscribe(config, webSocket, connection.lastSubscriptionId, positions,
      message.targetCurrency ?? 'EUR');
  });
  webSocket.on('close', () => connection.subscription?.stop());
  if (config.dropAfterMs > 0) setTimeout(() => webSocket.close(1001, 'mock restart'), config.dropAfterMs);
}

function subscribe(config, webSocket, subscriptionId, positions, currency) {
  const live = positions.filter(isLive);
  const prices = new Map(live.map((position) => [position.isin, position.latestQuote]));
  const staticPositions = positions.filter((position) => !isLive(position))
    .map((position) => ({ isin: position.isin, reason: isIsin(position.isin) ? 'NOT_IN_FEED' : 'NO_ISIN' }));
  sendFrame(webSocket, { kind: 'subscribed', subscriptionId, livePositions: prices.size, staticPositions });

  const priceOf = (position) => prices.get(position.isin) ?? position.latestQuote;
  const valueNow = () => round(portfolioValue(positions, priceOf));
  // The first value has no diagnostics timestamps: it is not caused by a quote.
  sendFrame(webSocket, { kind: 'value', subscriptionId, timestamp: isoNow(), value: valueNow(), currency });
  const timer = setInterval(() => {
    if (live.length === 0) return;
    const position = live[Math.floor(Math.random() * live.length)];
    prices.set(position.isin, prices.get(position.isin) * (1 + (Math.random() - 0.5) * 0.002));
    const receivedAt = Date.now() - 2;
    sendFrame(webSocket, { kind: 'value', subscriptionId, timestamp: isoNow(), value: valueNow(), currency,
      serverReceivedTimestamp: receivedAt, serverSentTimestamp: Date.now() });
  }, config.tickMs);
  return { stop: () => clearInterval(timer) };
}

function sendFrame(webSocket, frame) {
  if (webSocket.readyState === webSocket.OPEN) webSocket.send(JSON.stringify(frame));
}

function errorMessage(code, message) {
  return { kind: 'error', code, message };
}

// ---- Invented depots ----

const DEPOT_SECURITIES = [
  { isin: 'US0378331005', type: '11_stock', latestQuote: 228.40 },
  { isin: 'US5949181045', type: '11_stock', latestQuote: 412.15 },
  { isin: 'US0231351067', type: '11_stock', latestQuote: 196.80 },
  { isin: 'US11135F1012', type: '11_stock', latestQuote: 301.25 },
  { isin: 'US02079K3059', type: '11_stock', latestQuote: 241.60 },
  { isin: 'US4781601046', type: '11_stock', latestQuote: 172.35 },
  { isin: 'DE000BU2Z049', type: '31_bond', latestQuote: 101.42 },
];

// Every depot holds three securities picked by its ID, plus one position without an ISIN (a static position).
function depotPositions(depotIds) {
  return depotIds.flatMap((id) => [
    ...[0, 1, 2].map((k) => {
      const security = DEPOT_SECURITIES[(id + 2 * k) % DEPOT_SECURITIES.length];
      const numberOfLots = security.type === '31_bond' ? 1000 * (1 + (id % 5)) : 5 * (1 + ((id + k) % 7));
      return { ...security, numberOfLots, currency: 'EUR' };
    }),
    { isin: '', type: '71_massets', numberOfLots: 1, latestQuote: 1000 + id, currency: 'EUR' },
  ]);
}

// ---- Helpers ----

// Bonds (type 31_bond) and positions with quoteNotation PERCENT are quoted in percent of the nominal amount.
function portfolioValue(positions, priceOf) {
  return positions.reduce((total, position) => {
    const factor = position.type === '31_bond' || position.quoteNotation === 'PERCENT' ? 0.01 : 1;
    return total + position.numberOfLots * priceOf(position) * factor;
  }, 0);
}

// A 12-character ISIN gets live quotes; anything else (empty, "_NA_…") is a static position.
const isIsin = (isin) => /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin);
const NOT_IN_FEED = new Set(['61_pmetals', '71_massets', '81_fcurr', '82_crypto', '91_managed']);
const isLive = (position) => isIsin(position.isin) && !NOT_IN_FEED.has(position.type);

function rejectUpgrade(socket, status) {
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Length: 0\r\n\r\n`);
}

function readCookie(request, name) {
  const pairs = (request.headers.cookie ?? '').split(';').map((pair) => pair.trim().split('='));
  return pairs.find(([key]) => key === name)?.[1];
}

function readBody(request) {
  return new Promise((resolve) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => resolve(body));
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function send(response, status, body = '') {
  response.writeHead(status, { 'Content-Length': Buffer.byteLength(body) });
  response.end(body);
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  response.end(body);
}

const round = (value) => Math.round(value * 100) / 100;
const isoNow = () => new Date().toISOString();

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { env } = process;
  const settings = {
    port: Number(env.MOCK_PORT ?? 18081),
    token: env.MOCK_TOKEN ?? 'mock-token',
    tickMs: Number(env.MOCK_TICK_MS ?? 500),
    dropAfterMs: Number(env.MOCK_DROP_AFTER_MS ?? 0),
    ...(env.MOCK_ALLOWED_ORIGINS && { allowedOrigins: env.MOCK_ALLOWED_ORIGINS.split(',') }),
  };
  const { port } = await startMockServer(settings);
  console.log(`Mock RTPV on http://localhost:${port} (accepts the token in MOCK_TOKEN, default "mock-token")`);
}
