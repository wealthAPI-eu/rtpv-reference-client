// The three RTPV calls, written for Node.js 24 (built-in fetch and WebSocket, no packages needed).

import { endpointsFor } from '../shared/rtpv-protocol.js';

export class HttpError extends Error {
  constructor(what, response) {
    super(`${what} failed: HTTP ${response.status}`);
    this.status = response.status;
  }
}

// Step 1 (REST): the portfolio value since the start of the day, one point per 15 minutes.
// Authenticated with the JWT as a Bearer token. Returns the parsed JSON: { valuations: [...] }.
export async function fetchIntraDaySeries({ baseUrl, token, portfolio }) {
  const response = await fetch(endpointsFor(baseUrl).intraDaySeries, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(portfolio),
  });
  if (!response.ok) throw new HttpError('Loading the intra-day series', response);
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
  if (!response.ok) throw new HttpError('Requesting the WebSocket cookie', response);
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
