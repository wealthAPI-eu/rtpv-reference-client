// A small stand-in for the RTPV service, for trying the reference clients without credentials.
// It imitates the public behaviour of the real service: paths, Bearer auth, the ws_auth cookie,
// CORS, the WebSocket frames (including the plain-text acknowledgement and error frames).
// The numbers it returns are made up.
//
// Environment: MOCK_PORT (18081), MOCK_TOKEN (mock-token), MOCK_TICK_MS (500),
//   MOCK_ALLOWED_ORIGINS (http://localhost:8000,http://localhost:18000),
//   MOCK_DROP_AFTER_MS (0 = never; otherwise every live connection is closed after this many ms)

import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { API_PREFIX, portfolioProblems } from '../shared/rtpv-protocol.js';

const SLOT_MS = 15 * 60 * 1000;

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
  if (!portfolio || !Array.isArray(portfolio.securities)) return send(response, 400);
  sendJson(response, 200, { valuations: intraDayValuations(portfolio, Date.now()) });
}

// The real service sends the JWT back as an HttpOnly, Secure, SameSite=None cookie valid for 300 s.
function handleWebSocketAuth(config, request, response) {
  response.setHeader('Set-Cookie', `ws_auth=${config.token}; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=None`);
  send(response, 200);
}

// One value per 15-minute slot from 00:00 UTC today up to the latest slot that has started.
function intraDayValuations(portfolio, nowMs) {
  const startOfDay = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const base = portfolioValue(portfolio.securities, (security) => security.latestQuote);
  const currency = portfolio.targetCurrency ?? 'EUR';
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
  let subscription = null;
  webSocket.on('message', (data) => {
    const portfolio = parseJson(String(data));
    if (!portfolio || portfolioProblems(portfolio).length > 0) {
      webSocket.send(JSON.stringify({ message: 'Received data is not a valid Portfolio', code: 'BAD_REQUEST' }));
      return;
    }
    webSocket.send(`Received portfolio with ${portfolio.securities.length} securities.`);
    subscription?.stop(); // a new portfolio replaces the previous subscription
    subscription = subscribe(config, webSocket, portfolio);
  });
  webSocket.on('close', () => subscription?.stop());
  if (config.dropAfterMs > 0) setTimeout(() => webSocket.close(1001, 'mock restart'), config.dropAfterMs);
}

function subscribe(config, webSocket, portfolio) {
  const prices = new Map(portfolio.securities.map((security) => [security.isin, security.latestQuote]));
  const currency = portfolio.targetCurrency ?? 'EUR';
  const valueNow = () => round(portfolioValue(portfolio.securities, (security) => prices.get(security.isin)));
  sendValue(webSocket, { timestamp: isoNow(), value: valueNow(), currency, serverReceivedTimestamp: null,
    serverSentTimestamp: null });
  const timer = setInterval(() => {
    const security = portfolio.securities[Math.floor(Math.random() * portfolio.securities.length)];
    prices.set(security.isin, prices.get(security.isin) * (1 + (Math.random() - 0.5) * 0.002));
    const receivedAt = Date.now() - 2;
    sendValue(webSocket, { timestamp: isoNow(), value: valueNow(), currency, serverReceivedTimestamp: receivedAt,
      serverSentTimestamp: Date.now() });
  }, config.tickMs);
  return { stop: () => clearInterval(timer) };
}

function sendValue(webSocket, value) {
  if (webSocket.readyState === webSocket.OPEN) webSocket.send(JSON.stringify(value));
}

// ---- Helpers ----

// Bonds (type BOND) are quoted in percent of the nominal amount.
function portfolioValue(securities, priceOf) {
  return securities.reduce((total, security) => {
    const factor = security.type.toUpperCase() === 'BOND' ? 0.01 : 1;
    return total + security.numberOfLots * priceOf(security) * factor;
  }, 0);
}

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
