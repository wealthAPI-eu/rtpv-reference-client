// The RTPV calls, written for Node.js 24 (built-in fetch and WebSocket, no packages needed).

import { depotsSeriesUrl, endpointsFor } from '../shared/rtpv-protocol.js';

export class HttpError extends Error {
  constructor(what, response, body) {
    // 4xx/5xx answers may carry { kind: "error", code, message }; show the code and message when they do.
    const detail = body?.kind === 'error' ? ` (${body.code}: ${body.message})` : '';
    super(`${what} failed: HTTP ${response.status}${detail}`);
    this.status = response.status;
    this.code = body?.code;
  }

  static async of(what, response) {
    const body = await response.json().catch(() => null);
    return new HttpError(what, response, body);
  }
}

// Step 1 (REST): the portfolio value since the start of the day, one point per 15 minutes.
// Authenticated with the JWT as a Bearer token. Returns the parsed JSON: { valuations: [...] }.
// Portfolio mode: POST the securities.
export async function fetchIntraDaySeries({ baseUrl, token, portfolio }) {
  const { securities, targetCurrency } = portfolio;
  const response = await fetch(endpointsFor(baseUrl).intraDaySeries, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ securities, targetCurrency }),
  });
  if (!response.ok) throw await HttpError.of('Loading the intra-day series', response);
  return response.json();
}

// Depots mode: GET with the depot IDs; the server loads the depots' investments with the token.
export async function fetchDepotsSeries({ baseUrl, token, depotIds, targetCurrency }) {
  const response = await fetch(depotsSeriesUrl(baseUrl, depotIds, targetCurrency), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw await HttpError.of('Loading the intra-day series', response);
  return response.json();
}

// Step 2 (REST): exchange the JWT for a short-lived "ws_auth" cookie (valid for 5 minutes).
// A WebSocket handshake cannot carry an Authorization header, so the live stream checks this cookie instead.
// Returns the "ws_auth=<value>" pair, ready to be sent back in a Cookie header.
export async function requestWebSocketCookie({ baseUrl, token }) {
  const response = await fetch(endpointsFor(baseUrl).webSocketAuth, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw await HttpError.of('Requesting the WebSocket cookie', response);
  const cookie = response.headers.getSetCookie()
    .map((header) => header.split(';')[0].trim())
    .find((pair) => pair.startsWith('ws_auth='));
  if (!cookie) throw new Error('The server did not set the ws_auth cookie.');
  return cookie;
}

// Step 3 (WebSocket): open the live stream with the cookie.
// Browsers attach the cookie automatically. Node's built-in WebSocket does not keep cookies,
// so it is passed explicitly with the (Node-specific) `headers` option.
export function openLiveSocket({ baseUrl, cookie }) {
  return new WebSocket(endpointsFor(baseUrl).liveStream, { headers: { Cookie: cookie } });
}
