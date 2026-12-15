// Reference web client for the realtime portfolio valuation (RTPV) API.
// Flow: 1) load today's series over REST, 2) get the ws_auth cookie, 3) open the WebSocket,
// subscribe and append every new value to the same chart.
// Values the portfolio in the text box (portfolio mode), or the depots in "Depot IDs" when that is filled
// (depots mode).

import { startLiveSession } from '../shared/live-session.js';
import {
  depotIdsProblems, depotsSeriesUrl, depotsSubscribe, endpointsFor, latencyOf, portfolioProblems,
  portfolioSubscribe, seriesPoints,
} from '../shared/rtpv-protocol.js';
import { addLivePoint } from './live-points.js';

const $ = (id) => document.getElementById(id);
const amount = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

let session = null;
let config = null;
let seriesData = [];
let liveData = [];
const chart = createChart($('chart'));

$('settings').addEventListener('submit', (event) => {
  event.preventDefault();
  connect().catch(showFailure);
});
$('disconnect').addEventListener('click', () => session?.stop());
$('update-subscription').addEventListener('click', () => {
  const selection = readSelection();
  if (!selection || !session) return;
  // The chart belongs to the old subscription: reload the series, and replace the live subscription.
  Object.assign(config, selection);
  liveData = [];
  loadSeries(config).catch((error) => addMessage(`Reloading the series failed: ${error.message}`));
  session.changeSubscription(subscriptionFor(config));
});
loadExamplePortfolio();

async function connect() {
  session?.stop();
  const selection = readSelection();
  if (!selection) return;
  config = { baseUrl: $('base-url').value.trim(), token: $('token').value.trim(), ...selection };
  setConnected(true);
  liveData = [];

  showStatus('loading intra-day series', 'warning');
  await loadSeries(config);

  session = startLiveSession({
    subscription: subscriptionFor(config),
    authenticate: () => requestWebSocketCookie(config),
    openSocket: () => new WebSocket(endpointsFor(config.baseUrl).liveStream),
    onFrame: handleFrame,
    onStatus: handleStatus,
    // Values missed while disconnected are not replayed: reload the series after a long gap.
    onLongGap: () => loadSeries(config).catch((error) =>
      addMessage(`Reloading the series failed: ${error.message}`)),
  });
}

// Depots mode when depot IDs are given, portfolio mode otherwise.
function subscriptionFor({ depotIds, portfolio }) {
  return depotIds ? depotsSubscribe(depotIds) : portfolioSubscribe(portfolio);
}

// ---- The API calls ----

// Step 1: today's series, one value per 15 minutes since 00:00 UTC. A normal CORS request with a Bearer token.
// Portfolio mode POSTs the securities; depots mode GETs the series of the depots.
async function loadSeries({ baseUrl, token, depotIds, portfolio }) {
  const headers = { Authorization: `Bearer ${token}` };
  const response = depotIds
    ? await fetch(depotsSeriesUrl(baseUrl, depotIds), { headers })
    : await fetch(endpointsFor(baseUrl).intraDaySeries, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ securities: portfolio.securities, targetCurrency: portfolio.targetCurrency }),
    });
  if (!response.ok) throw await httpError('Loading the intra-day series', response);
  seriesData = seriesPoints(await response.json());
  liveData = liveData.filter((point) => point.time > (seriesData.at(-1)?.time ?? 0));
  redrawChart();
}

// Step 2: the service answers with a Set-Cookie for "ws_auth" (HttpOnly, Secure, SameSite=None, 5 minutes).
// `credentials: 'include'` makes the browser store it; the page itself never sees the cookie.
async function requestWebSocketCookie({ baseUrl, token }) {
  const response = await fetch(endpointsFor(baseUrl).webSocketAuth, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    credentials: 'include',
  });
  if (!response.ok) throw await httpError('Requesting the WebSocket cookie', response);
}

// Step 3 happens in startLiveSession: `new WebSocket(url)` sends the cookie automatically,
// then the subscribe message is sent as the first message.

// 4xx/5xx answers may carry { kind: "error", code, message }; show the code and message when they do.
async function httpError(what, response) {
  const body = await response.json().catch(() => null);
  const detail = body?.kind === 'error' ? ` (${body.code}: ${body.message})` : '';
  const error = new Error(`${what} failed: HTTP ${response.status}${detail}`);
  error.status = response.status;
  return error;
}

// ---- Live frames and connection status ----

function handleFrame(frame, receivedAtMs) {
  if (frame.kind === 'subscribed') {
    return addMessage(`Subscribed (subscription ${frame.subscriptionId}): ${frame.livePositions} live positions, `
      + `${frame.staticPositions.length} static`);
  }
  if (frame.kind === 'error') return addMessage(`Error ${frame.code}: ${frame.message}`);
  if (frame.kind !== 'value') return; // kinds this page does not know yet
  const { serverProcessingMs, deliveryMs } = latencyOf(frame, receivedAtMs);
  $('value').textContent = amount.format(frame.value);
  $('currency').textContent = frame.currency;
  $('updated').textContent = frame.timestamp.toLocaleTimeString();
  $('updated').title = serverProcessingMs === null
    ? 'initial value'
    : `server ${serverProcessingMs} ms, delivery ${deliveryMs} ms`;
  addLivePoint(liveData, { time: frame.timestamp, value: frame.value });
  redrawChart();
}

const STATUS_TONES = { live: 'good', stopped: 'neutral', failed: 'critical' };

function handleStatus(status, detail) {
  const text = status === 'reconnecting'
    ? `reconnecting in ${Math.round(detail.delayMs / 1000)} s (${detail.error.message})`
    : status === 'failed' ? `failed: ${detail.error.message}` : status;
  showStatus(text, STATUS_TONES[status] ?? 'warning');
  if (status === 'stopped' || status === 'failed') setConnected(false);
}

function showFailure(error) {
  // fetch() rejects with a TypeError when the request is blocked (for example by CORS) or the server is down.
  const hint = error instanceof TypeError ? ' (server unreachable, or this page\'s origin is not allowed)' : '';
  showStatus(`failed: ${error.message}${hint}`, 'critical');
  setConnected(false);
}

function showStatus(text, tone) {
  $('status').textContent = text;
  $('status').dataset.tone = tone;
}

function setConnected(connected) {
  $('connect').disabled = connected;
  $('disconnect').disabled = !connected;
  $('update-subscription').disabled = !connected;
}

function addMessage(text) {
  const item = document.createElement('li');
  item.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  $('messages').prepend(item);
  while ($('messages').children.length > 20) $('messages').lastChild.remove();
}

// ---- Portfolio and depot input ----

// { depotIds } when depot IDs are filled in, otherwise { portfolio }; null (with a status) when invalid.
function readSelection() {
  const text = $('depot-ids').value.trim();
  if (text === '') {
    const portfolio = readPortfolio();
    return portfolio && { portfolio, depotIds: null };
  }
  const depotIds = text.split(/[\s,]+/).map((value) => (/^\d+$/.test(value) ? Number(value) : value));
  const problems = depotIdsProblems(depotIds);
  if (problems.length === 0) return { depotIds, portfolio: null };
  showStatus(`depot IDs are invalid: ${problems[0]}`, 'critical');
  return null;
}

function readPortfolio() {
  let portfolio;
  try {
    portfolio = JSON.parse($('portfolio').value);
  } catch (error) {
    showStatus(`portfolio is not valid JSON: ${error.message}`, 'critical');
    return null;
  }
  const problems = portfolioProblems(portfolio);
  if (problems.length === 0) return portfolio;
  showStatus(`portfolio is invalid: ${problems[0]}`, 'critical');
  return null;
}

async function loadExamplePortfolio() {
  try {
    const response = await fetch('../example-portfolio.json');
    if (response.ok) $('portfolio').value = await response.text();
  } catch {
    // No example available: the user pastes a portfolio instead.
  }
}

// ---- Chart ----

function createChart(canvas) {
  const css = getComputedStyle(document.documentElement);
  const color = (name) => css.getPropertyValue(name).trim();
  return new Chart(canvas, {
    type: 'line',
    data: { datasets: [{ label: 'Portfolio value', data: [], borderColor: color('--series'), borderWidth: 2,
      pointRadius: 0, pointHoverRadius: 4, tension: 0 }] },
    options: {
      animation: false,
      maintainAspectRatio: false,
      parsing: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { title: (items) => new Date(items[0].parsed.x).toLocaleTimeString(),
          label: (item) => amount.format(item.parsed.y) } },
      },
      scales: {
        x: { type: 'linear', grid: { color: color('--grid') },
          ticks: { color: color('--text-secondary'), maxTicksLimit: 8,
            callback: (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) } },
        y: { grid: { color: color('--grid') },
          ticks: { color: color('--text-secondary'), callback: (value) => amount.format(value) } },
      },
    },
  });
}

let redrawPending = false;

// Redraws at most once per animation frame, however fast the ticks arrive.
function redrawChart() {
  if (redrawPending) return;
  redrawPending = true;
  requestAnimationFrame(() => {
    redrawPending = false;
    const points = [...seriesData, ...liveData];
    chart.data.datasets[0].data = points.map((point) => ({ x: point.time.getTime(), y: point.value }));
    chart.options.scales.x.min = points[0]?.time.getTime();
    chart.options.scales.x.max = points.at(-1)?.time.getTime();
    chart.update('none');
  });
}
