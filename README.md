# Realtime portfolio valuation – reference clients

The realtime portfolio valuation service (RTPV) tells you what a portfolio is worth **right now** and
**how its value moved today**. You tell it which portfolio: either the user's wealthAPI depots (by their IDs)
or a list of securities you send. It prices them with live market quotes.

These clients speak **version 2** of the WebSocket protocol. Every message is described in detail in the
AsyncAPI document at
<https://sandbox.wealthapi.eu/realtimePortfolioValuation/api/asyncapi-ui/index.html>, which also offers the
JSON Schemas and the protocol guide for download. This README covers what you need to get going.

This folder contains two small, complete clients you can read, run and copy from:

| Folder   | What it is |
|----------|------------|
| `node/`  | A command-line client for Node.js. Prints today's series, then every live value with its latency. |
| `web/`   | A web page (plain HTML and JavaScript, no build step). Charts today's series and extends it live. |
| `shared/`| The parts both clients use: URLs, building and parsing messages, reconnect logic. No dependencies. |
| `mock/`  | A stand-in server that behaves like RTPV with made-up numbers, for trying the clients without an account. |

## How it works in one picture

```
 your app                                   RTPV
 ────────                                   ────
 1. GET …/realTimePortfolioValuation/depots  ──►  today's value, one point per 15 minutes
    (Authorization: Bearer <JWT>; portfolio mode: POST …/realTimePortfolioValuation/ with the securities)
 2. POST …/websocketAuth/               ──►  Set-Cookie: ws_auth=… (valid 5 minutes)
    (Authorization: Bearer <JWT>)
 3. open WebSocket …/realtimePortfolioValuation  (the ws_auth cookie goes along)
    {"kind":"subscribe", …}             ──►
                                        ◄──  {"kind":"subscribed","subscriptionId":1, …}
                                        ◄──  {"kind":"value", …}  the current value
                                        ◄──  {"kind":"value", …}  every time a quote changes
                                        ◄──  …
```

Draw the series from step 1, then append every value from step 3 to the same chart.

## What you need

* **Base URL** of the service. For integration and testing use the sandbox:
  **`https://sandbox.wealthapi.eu`**. We give you the production URL when you go live. All paths below
  start with `/realtimePortfolioValuation/api`.
* **A JWT access token** issued by wealthAPI. We agree with you separately how you obtain it. Send it as `Authorization: Bearer <token>`. Treat it like a
  password: do not log it, do not put it in URLs or command lines, do not commit it.
* **What to value**: the IDs of the user's depots, or the securities you want valued.

The API reference (OpenAPI/Swagger) for the REST endpoints is at
<https://sandbox.wealthapi.eu/realtimePortfolioValuation/api/swagger-ui/index.html>
(machine-readable: `…/realtimePortfolioValuation/api/v3/api-docs`). The WebSocket messages are in the AsyncAPI
document linked above. This guide adds how the pieces fit together: the authentication flow, the stream and how
to stay connected.

## Two ways to say what to value

**Depots mode** values the user's wealthAPI depots. You send only their IDs (1 to 20); the service loads
their investments with the user's token. Cash accounts and cash investments are not included. Positions with
the same ISIN in several depots are added up. The test user's depots are listed by
`GET https://sandbox.wealthapi.eu/api/v1/accounts?type=01_depot`; use their `id`s.

**Portfolio mode** values the securities you send:

```json
{
  "targetCurrency": "EUR",
  "securities": [
    { "isin": "US0378331005", "numberOfLots": 25,   "type": "11_stock", "latestQuote": 228.40, "currency": "EUR" },
    { "isin": "DE000BU2Z049", "numberOfLots": 5000, "type": "31_bond",  "latestQuote": 101.42, "currency": "EUR" }
  ]
}
```

| Field | Required | Meaning |
|-------|----------|---------|
| `targetCurrency` | no (default `EUR`) | Currency (ISO 4217) in which all values are reported. |
| `securities` | yes | At most 1000 positions. |
| `securities[].isin` | yes | ISIN of the security. A position without a valid ISIN (for example empty) is valued at a fixed amount (`latestQuote × numberOfLots`, a hundredth of that if percent-quoted) and gets no live updates. |
| `securities[].numberOfLots` | yes | How many units you hold. For bonds: the nominal amount. |
| `securities[].type` | yes | The wealthAPI investment type: `11_stock`, `21_fund`, `22_etf`, `31_bond`, `41_cash`, `51_certos`, `52_future`, `61_pmetals`, `71_massets`, `81_fcurr`, `82_crypto`, `91_managed`. |
| `securities[].latestQuote` | yes | Your last known price. Used until the service has a quote for it today. |
| `securities[].currency` | no (default `EUR`) | Currency of `latestQuote`. |
| `securities[].quoteNotation` | no | `CURRENCY`, `PERCENT`, `PER_MILL` or `POINTS`, as wealthAPI returns it. |

**Bonds are quoted in percent.** A position of type `31_bond`, or with `quoteNotation` `PERCENT`, is valued at
a hundredth of its price: 5000 × 101.42 % = 5071.00. Give `latestQuote` in percent for these.

The service ignores fields it does not know, so you can send your own objects as they are. The clients here
check the required fields and values before sending (`portfolioProblems` and `subscribeProblems` in
`shared/rtpv-protocol.js`).

If a security's currency differs from `targetCurrency`, the service converts it with the day's exchange rate.

## Endpoint 1: today's series (REST)

Depots mode:

```
GET /realtimePortfolioValuation/api/realTimePortfolioValuation/depots?depotId=123&depotId=456&targetCurrency=EUR
Authorization: Bearer <JWT>
```

Repeat `depotId` once per depot. `targetCurrency` is optional (default `EUR`).

Portfolio mode:

```
POST /realtimePortfolioValuation/api/realTimePortfolioValuation/
Authorization: Bearer <JWT>
Content-Type: application/json

{ "targetCurrency": "EUR", "securities": [ … ] }
```

Note the capital **T** in `realTimePortfolioValuation` and the **trailing slash** of the POST: both are part
of the path.

Both answer `200` with the same body:

```json
{
  "valuations": [
    { "datetime": "2026-11-20T00:00:00Z", "value": 53549.05, "currency": "EUR" },
    { "datetime": "2026-11-20T00:15:00Z", "value": 53551.20, "currency": "EUR" },
    { "datetime": "2026-11-20T09:30:00Z", "value": 53763.20, "currency": "EUR" }
  ]
}
```

* One entry every **15 minutes**, starting at **00:00 UTC** of the current day and ending with the latest
  15-minute mark that has already passed. All times are UTC; convert them to local time for display.
* "Since the day began" therefore means since midnight UTC, not since the exchange opened. Before the first
  quote of the day arrives, the value is based on the last known prices, so the line is flat.
* `value` is a JSON number with many decimal places. Round it for display only.
* `401` means the token is missing, invalid or expired.
* Other errors come with a body like `{ "kind": "error", "code": "ACCOUNT_NOT_FOUND", "message": "…" }`. The
  codes are the same as on the WebSocket (see the table below).

## Endpoint 2: the WebSocket cookie (REST)

Browsers cannot send an `Authorization` header when opening a WebSocket. So the live stream is
authenticated with a short-lived cookie that you get in exchange for your token:

```
POST /realtimePortfolioValuation/api/websocketAuth/
Authorization: Bearer <JWT>
```

Response `200` with an empty body and this header:

```
Set-Cookie: ws_auth=<token>; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=None; Partitioned
```

* The cookie is valid for **5 minutes**. Open the WebSocket within that time. Get a new cookie before
  every (re)connect.
* **In a browser**, call it with `fetch(url, { method: 'POST', credentials: 'include', headers: … })`.
  The browser stores the cookie and sends it with the WebSocket automatically. Your code never sees it.
* **Outside a browser** (Node.js, server-side), read `ws_auth=…` from the `Set-Cookie` header and send it
  as a `Cookie` header when you open the WebSocket (see `node/rtpv-client.js`).

## Endpoint 3: the live stream (WebSocket)

```
wss://<host>/realtimePortfolioValuation/api/realtimePortfolioValuation      (ws:// for http)
```

Note the lower-case **t** here. Every message, in both directions, is one JSON text message with a `kind`
field. Dispatch on `kind`. Ignore kinds and fields you do not know: new ones can be added without a new
protocol version.

### `subscribe` (you send)

After the connection opens, send one `subscribe`. Depots mode:

```json
{ "kind": "subscribe", "mode": "depots", "depotIds": [123, 456], "targetCurrency": "EUR" }
```

Portfolio mode, with the securities described above:

```json
{ "kind": "subscribe", "mode": "portfolio", "targetCurrency": "EUR", "securities": [ … ] }
```

`targetCurrency` is optional in both (default `EUR`). In depots mode the investments are loaded once, when
the service receives the `subscribe`. To pick up later changes (a new purchase, a sale), send it again.

**Wait for the answer before the next `subscribe`.** Every `subscribe` is answered with `subscribed` or
`error`. Send the next one only after that answer. If the portfolio changes in the meantime, keep only the
newest and send it then (`shared/live-session.js` does this).

**At most one depots `subscribe` per second** on one connection. A faster one is answered with
`TOO_MANY_REQUESTS`; wait a second and send it again.

### `subscribed` (the service sends)

Confirms a `subscribe`. The new subscription's values follow it.

```json
{
  "kind": "subscribed",
  "subscriptionId": 2,
  "livePositions": 14,
  "staticPositions": [ { "isin": "", "reason": "NO_ISIN" }, { "isin": "DE000A0Z2ZZ5", "reason": "NO_PRICE" } ]
}
```

* `subscriptionId` numbers the successful subscribes on this connection: 1, 2, 3, … It starts at 1 again on
  every new connection.
* `livePositions` counts the positions valued with live quotes (positions with the same ISIN count once).
* `staticPositions` lists the positions valued at a fixed amount, without live updates: `NO_ISIN` (no valid
  ISIN), `NO_PRICE` (depots mode: wealthAPI has no quote for it) or `NOT_IN_FEED` (the live quote feed does not
  carry its type: `61_pmetals`, `71_massets`, `81_fcurr`, `82_crypto` or `91_managed`).

### `value` (the service sends)

The portfolio value: first the current value right after `subscribed`, then one every time a quote of one of
the live positions changes.

```json
{
  "kind": "value",
  "subscriptionId": 2,
  "timestamp": "2026-11-20T09:31:02.456Z",
  "value": 53546.55,
  "currency": "EUR",
  "serverReceivedTimestamp": 1795167062454,
  "serverSentTimestamp": 1795167062456
}
```

* `subscriptionId` says which subscription the value belongs to. **Drop a value whose `subscriptionId` is
  smaller than the one of the latest `subscribed`**: it belongs to an earlier subscription. (The service stops
  the old subscription before it confirms the new one, so this is a safety net.)
* `timestamp` (UTC) is the time of the newest quote included in the value. It never goes backwards, so a quote
  older than one already included changes `value` but not `timestamp`.
* `serverReceivedTimestamp` is when the service received the quote that caused this update,
  `serverSentTimestamp` when it sent the value (both milliseconds since 1970). They are **for diagnostics
  only**: do not depend on them, they can be removed without notice. Both are left out of the first value
  after `subscribed`. The clients here use them to print the latency: their difference is the time the
  service needed; your receive time minus `serverSentTimestamp` is roughly the network delay (this compares
  two clocks, so it can be off or even negative).

### `error` (the service sends)

Rejects a message. A rejected `subscribe` leaves the current subscription streaming; the connection stays open.

```json
{ "kind": "error", "code": "ACCOUNT_NOT_FOUND", "message": "Accounts not found: [456]" }
```

| `code` | Meaning | What to do |
|--------|---------|------------|
| `BAD_REQUEST` | The message is invalid: not JSON, unknown `kind`, `mode` or `type`, wrong currency format, too many positions or depots. | Fix the message. |
| `ACCOUNT_NOT_FOUND` | A depot ID is not one of the user's accounts. | Check the IDs. |
| `UNSUPPORTED_ACCOUNT_TYPE` | An account is not a depot (for example a cash account). | Send depot IDs only. |
| `TOKEN_INVALID` | wealthAPI rejected the connection's token, for example because it expired. | Get a new token, get a new cookie, reconnect. |
| `ACCESS_DENIED` | The token may not read the user's accounts or investments. | Use a token with read access. |
| `UPSTREAM_UNAVAILABLE` | wealthAPI could not be reached. | Try again later, with backoff. |
| `TOO_MANY_REQUESTS` | A depots `subscribe` came less than a second after the previous one. | Wait a second, then send it again. |
| `INTERNAL_ERROR` | The service could not handle the message. | Try again later; tell us if it persists. |

`message` is for people. Show or log it, but do not parse it. `parseServerFrame` in `shared/rtpv-protocol.js`
turns each message into one of these kinds, and anything else into an `unknown` frame to ignore.

**Changing the portfolio:** send a new `subscribe` on the same connection (after the answer to the previous
one). It replaces the current subscription. One connection holds one subscription; open one connection per
portfolio if you need several at once.

**Stopping:** close the WebSocket.

## Recommended flow

1. Load the series (endpoint 1) and draw it.
2. Get the cookie (endpoint 2) and open the WebSocket (endpoint 3). Send the `subscribe`.
3. Wait for `subscribed`. Append each `value` of that subscription to the chart and show it as the current value.

The intra-day series has one point per 15 minutes, so its last point can be up to 15 minutes old. The live
values continue from there.

## Reconnecting

Connections can drop: networks change, servers restart. The service does not replay values you missed.
Both clients here (`shared/live-session.js`) do this:

* When the connection closes without you asking for it, **wait, then reconnect**. Wait 1 s, then 2 s, 4 s, …
  up to 30 s, plus a little randomness, and reset to 1 s after a successful connect.
* For each attempt, **get a fresh cookie first** (it expires after 5 minutes), open the WebSocket, and
  **send the `subscribe` again**. The server does not remember it.
* If getting the cookie fails with `401`/`403`, or the service answers `TOKEN_INVALID`, stop and get a new
  token instead of retrying. The token is checked when the connection opens; if it expires during a long
  connection, a later depots `subscribe` answers `TOKEN_INVALID`.
* If you were disconnected for more than about a minute, **load the series again** (endpoint 1) to fill the gap.
* A refused WebSocket handshake (for example an expired cookie) is not reported with a status code in
  browsers: you only see an `error` event followed by a `close` event (usually code 1006). Treat it like any
  other disconnect.
* **Connections last at most one hour.** The load balancer closes every WebSocket after 60 minutes, even an
  active one. Expect this close and reconnect as described above; with the backoff your users won't notice it.

## Using the service from a web page

* **Your page's origin must be registered with wealthAPI.** The service only accepts browser requests
  (REST and WebSocket) from a configured list of origins, compared exactly: scheme, host and port, such
  as `https://app.example.com`. Ask us to add yours. Requests from other origins fail with a CORS error
  (REST) or a refused handshake (WebSocket).
* Call endpoint 2 with `credentials: 'include'`, otherwise the browser drops the cookie.
* The cookie is a **cross-site cookie** when your page and the service are on different sites (different
  registrable domains, for example `example.com` and `wealthapi.eu`). Browsers increasingly block such cookies.
  The cookie is therefore marked `Partitioned`: browsers that support partitioned cookies keep it for your
  site and send it with your page's WebSocket even when they block other cross-site cookies. A browser that
  blocks it anyway refuses the WebSocket with a 401 even though the REST calls work. The robust setups are:
  serve your page from the same site as the service (for example through your own reverse proxy that forwards
  `/realtimePortfolioValuation/api/` to the service), or run the WebSocket from your backend (as the Node.js
  client does) and forward values to your page.
* Keep the token in memory only. The web client here never stores it.

## Running the clients

You need **Node.js 24**. Nothing else is required for the clients themselves. `npm install` only
installs the `ws` package used by the mock server and the tests.

```sh
cd reference-consumer
npm install                      # once; only needed for the mock server and the tests
```

### Command-line client

```sh
export RTPV_BASE_URL=https://sandbox.wealthapi.eu  # the default; or pass --base-url
read -rs RTPV_TOKEN && export RTPV_TOKEN   # paste the token; it is not echoed nor kept in shell history
node node/cli.js --depot-id 123 --depot-id 456   # the user's depots: series summary, then live values
node node/cli.js                 # portfolio mode with example-portfolio.json, until Ctrl+C
node node/cli.js --all           # print every point of the series
node node/cli.js --portfolio my-portfolio.json --max-updates 20
node node/cli.js --help
```

If `RTPV_TOKEN` is not set, the client asks for the token (input hidden). It never accepts the token as a
command-line argument. Example output:

```
Intra-day series: 39 points (15-minute slots, times in UTC)
  first 2026-11-20T00:00:00.000Z       53,549.05 EUR
  last  2026-11-20T09:30:00.000Z       53,334.86 EUR
  min   2026-11-20T09:30:00.000Z       53,334.86 EUR
  max   2026-11-20T03:45:00.000Z       53,763.20 EUR
Live values (Ctrl+C to stop):
  [authenticating]
  [connecting]
  [live]
  [subscribed] subscription 1: 9 live positions, 0 static
  2026-11-20T09:31:02.123Z       53,549.05 EUR  initial value
  2026-11-20T09:31:02.456Z       53,546.55 EUR  server 2 ms, delivery 1 ms
```

### Web client

```sh
npm run web                      # serves this folder on http://localhost:8000
```

Open <http://localhost:8000/web/>, enter the base URL and the token, check the portfolio (or enter depot
IDs, which values those depots instead) and press **Load and go live**. **Send changed subscription**
replaces the subscription on the open connection.

Any static web server works; the page has no build step. The page loads Chart.js 4.4.1
from cdnjs (pinned, with an integrity check). Remember that the page's origin must be allowed by the service
(see above). The sandbox allows `http://localhost:8000`, so the page works against the sandbox as served
by `npm run web`. If the live stream is refused right after the cookie request succeeded, the browser
blocked the cross-site `ws_auth` cookie (see "Using the service from a web page").

### Trying both without an account (mock server)

```sh
npm run mock                     # fake RTPV on http://localhost:18081, accepts the token "mock-token"
RTPV_TOKEN=mock-token node node/cli.js --base-url http://localhost:18081
npm run web                      # then open http://localhost:8000/web/, base URL http://localhost:18081,
                                 # token mock-token
```

The mock follows the real paths, authentication, cookie, CORS rules and message formats, but its numbers are
invented. In depots mode every positive depot ID exists and holds three made-up securities and one position
without ISIN. Settings: `MOCK_PORT`, `MOCK_TOKEN`, `MOCK_TICK_MS`, `MOCK_ALLOWED_ORIGINS`, and `MOCK_DROP_AFTER_MS`
(closes every connection after that many milliseconds, to watch the clients reconnect).

### Tests

```sh
npm test                         # unit tests, the mock server and the command-line client against it
CHROME_PATH=/path/to/chrome npm test   # also loads the web page in headless Chrome against the mock
```
