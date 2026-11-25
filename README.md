# Realtime portfolio valuation – reference clients

The realtime portfolio valuation service (RTPV) tells you what a portfolio is worth **right now** and
**how its value moved today**. You send it the portfolio (which securities, how many of each); it prices
them with live market quotes.

This folder contains two small, complete clients you can read, run and copy from:

| Folder   | What it is |
|----------|------------|
| `node/`  | A command-line client for Node.js. Prints today's series, then every live value with its latency. |
| `web/`   | A web page (plain HTML and JavaScript, no build step). Charts today's series and extends it live. |
| `shared/`| The parts both clients use: URLs, message parsing, reconnect logic. No dependencies. |
| `mock/`  | A stand-in server that behaves like RTPV with made-up numbers, for trying the clients without an account. |

## How it works in one picture

```
 your app                                   RTPV
 ────────                                   ────
 1. POST …/realTimePortfolioValuation/  ──►  today's value, one point per 15 minutes
    (Authorization: Bearer <JWT>, body = portfolio)
 2. POST …/websocketAuth/               ──►  Set-Cookie: ws_auth=… (valid 5 minutes)
    (Authorization: Bearer <JWT>)
 3. open WebSocket …/realtimePortfolioValuation  (the ws_auth cookie goes along)
    send the portfolio as JSON          ──►  "Received portfolio with 9 securities."
                                        ◄──  current value
                                        ◄──  new value, every time a quote of one of your securities changes
                                        ◄──  …
```

Draw the series from step 1, then append every value from step 3 to the same chart.

## What you need

* **Base URL** of the service. For integration and testing use the sandbox:
  **`https://sandbox.wealthapi.eu`**. We give you the production URL when you go live. All paths below
  start with `/realtimePortfolioValuation/api`.
* **A JWT access token** issued by wealthAPI. We agree with you separately how you obtain it. Send it as `Authorization: Bearer <token>`. Treat it like a
  password: do not log it, do not put it in URLs or command lines, do not commit it.
* **The portfolio** you want valued.

The API reference (OpenAPI/Swagger) for the REST endpoints is at
<https://sandbox.wealthapi.eu/realtimePortfolioValuation/api/swagger-ui/index.html>
(machine-readable: `…/realtimePortfolioValuation/api/v3/api-docs`). This guide adds what Swagger cannot show:
the WebSocket stream, the authentication flow and how to stay connected.

## The portfolio

The same JSON is used for the REST call and for the WebSocket:

```json
{
  "targetCurrency": "EUR",
  "securities": [
    { "isin": "US0378331005", "numberOfLots": 25,    "type": "STOCK", "latestQuote": 228.40, "currency": "EUR" },
    { "isin": "DE000BU2Z049", "numberOfLots": 5000,  "type": "BOND",  "latestQuote": 101.42, "currency": "EUR" }
  ]
}
```

| Field | Required | Meaning |
|-------|----------|---------|
| `targetCurrency` | no (default `EUR`) | Currency (ISO 4217) in which all values are reported. |
| `securities[].isin` | yes | ISIN of the security. |
| `securities[].numberOfLots` | yes | How many units you hold. For bonds: the nominal amount. |
| `securities[].type` | yes | `STOCK`, `BOND`, … Use exactly `BOND` for bonds (see below). |
| `securities[].latestQuote` | yes | Your last known price. Used until the service has a quote for it today. |
| `securities[].currency` | no (default `EUR`) | Currency of `latestQuote`. |

**Bonds are quoted in percent.** A bond with `numberOfLots` 5000 and a quote of 101.42 is worth
5000 × 101.42 % = 5071.00. Mark bonds with `"type": "BOND"` and give `latestQuote` in percent.

**Send only these fields.** The WebSocket rejects a portfolio that contains any other field
(for example a `name`) with a `BAD_REQUEST` error. The clients here check this before sending
(`portfolioProblems` in `shared/rtpv-protocol.js`).

If a security's currency differs from `targetCurrency`, the service converts it with the day's exchange rate.

## Endpoint 1: today's series (REST)

```
POST /realtimePortfolioValuation/api/realTimePortfolioValuation/
Authorization: Bearer <JWT>
Content-Type: application/json

<portfolio>
```

Note the capital **T** in `realTimePortfolioValuation` and the **trailing slash**: both are part of the path.

Response `200`:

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
  quote of the day arrives, the value is based on the `latestQuote` you sent, so the line is flat.
* `value` is a JSON number with many decimal places. Round it for display only.
* `401` means the token is missing, invalid or expired.

## Endpoint 2: the WebSocket cookie (REST)

Browsers cannot send an `Authorization` header when opening a WebSocket. So the live stream is
authenticated with a short-lived cookie that you get in exchange for your token:

```
POST /realtimePortfolioValuation/api/websocketAuth/
Authorization: Bearer <JWT>
```

Response `200` with an empty body and this header:

```
Set-Cookie: ws_auth=<token>; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=None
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

Note the lower-case **t** here. After the connection opens, **send the portfolio as one JSON text message.**
The server then sends text messages of three kinds:

1. **A plain-text acknowledgement** (not JSON!):

   ```
   Received portfolio with 9 securities.
   ```

2. **A portfolio value** – first the current value, then one every time a quote of one of your securities
   changes:

   ```json
   {
     "timestamp": "2026-11-20T09:31:02.456Z",
     "value": 53546.55,
     "currency": "EUR",
     "serverReceivedTimestamp": 1795167062454,
     "serverSentTimestamp": 1795167062456
   }
   ```

   `timestamp` (UTC) is the time of the newest quote included in the value. It never goes backwards, so a quote
   older than one already included changes `value` but not `timestamp`. If no quote time is known yet, the first
   value carries the time it was calculated. `serverReceivedTimestamp` is when
   the service received the quote that caused this update, `serverSentTimestamp` when it sent the value
   (both milliseconds since 1970). Their difference is the time the service needed; your receive time minus
   `serverSentTimestamp` is roughly the network delay (this compares two clocks, so it can be off or even
   negative). Both fields are `null` in the first value after subscribing.

3. **An error**, for example when the portfolio is not valid:

   ```json
   { "message": "Received data is not a valid Portfolio", "code": "BAD_REQUEST" }
   ```

   The connection stays open; send a corrected portfolio.

Parse each message with `JSON.parse` inside a `try`, and treat anything that is not JSON as an informational
text (see `parseServerFrame` in `shared/rtpv-protocol.js`).

**Changing the portfolio:** send a new portfolio on the same connection. It replaces the previous one; you
then receive the new portfolio's current value and its updates. One connection holds one portfolio; open one
connection per portfolio if you need several at once.

**Stopping:** close the WebSocket.

## Recommended flow

1. Load the series (endpoint 1) and draw it.
2. Get the cookie (endpoint 2) and open the WebSocket (endpoint 3). Send the portfolio.
3. Append each value to the chart and show it as the current value.

The intra-day series has one point per 15 minutes, so its last point can be up to 15 minutes old. The live
values continue from there.

## Reconnecting

Connections can drop: networks change, servers restart. The service does not replay values you missed.
Both clients here (`shared/live-session.js`) do this:

* When the connection closes without you asking for it, **wait, then reconnect**. Wait 1 s, then 2 s, 4 s, …
  up to 30 s, plus a little randomness, and reset to 1 s after a successful connect.
* For each attempt, **get a fresh cookie first** (it expires after 5 minutes), open the WebSocket, and
  **send the portfolio again**. The server does not remember it.
* If getting the cookie fails with `401`/`403`, stop and get a new token instead of retrying.
* If you were disconnected for more than about a minute, **load the series again** (endpoint 1) to fill the gap.
* A refused WebSocket handshake (for example an expired cookie) is not reported with a status code in
  browsers: you only see an `error` event followed by a `close` event (usually code 1006). Treat it like any
  other disconnect.
* **Connections last at most one hour.** The load balancer closes every WebSocket after 60 minutes, even an
  active one. Expect this close and reconnect as described above; with the backoff your users won't notice it.
* Close code `1011` means the server could not process the portfolio (for example a currency it could not
  convert). Reconnecting with the same portfolio will likely fail again; check the portfolio.

## Using the service from a web page

* **Your page's origin must be registered with wealthAPI.** The service only accepts browser requests
  (REST and WebSocket) from a configured list of origins, compared exactly: scheme, host and port, such
  as `https://app.example.com`. Ask us to add yours. Requests from other origins fail with a CORS error
  (REST) or a refused handshake (WebSocket).
* Call endpoint 2 with `credentials: 'include'`, otherwise the browser drops the cookie.
* The cookie is a **cross-site cookie** when your page and the service are on different sites (different
  registrable domains, for example `example.com` and `wealthapi.eu`). Browsers increasingly block such cookies:
  Safari blocks them by default, and users of other browsers can turn them off. If that happens, the
  WebSocket is refused with a 401 even though the REST calls work. The robust setups are: serve your page
  from the same site as the service (for example through your own reverse proxy that forwards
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
node node/cli.js                 # series summary, then live values until Ctrl+C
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
  [server] Received portfolio with 9 securities.
  2026-11-20T09:31:02.123Z       53,549.05 EUR  initial value
  2026-11-20T09:31:02.456Z       53,546.55 EUR  server 2 ms, delivery 1 ms
```

### Web client

```sh
npm run web                      # serves this folder on http://localhost:8000
```

Open <http://localhost:8000/web/>, enter the base URL and the token, check the portfolio and press
**Load and go live**. Any static web server works; the page has no build step. The page loads Chart.js 4.4.1
from cdnjs (pinned, with an integrity check). Remember that the page's origin must be allowed by the service
(see above). The sandbox allows `http://localhost:8000`, so the page works against the sandbox as served
by `npm run web`. Use a normal browser window: private windows and Safari block the cross-site `ws_auth`
cookie, and the live stream is then refused (see "Using the service from a web page").

### Trying both without an account (mock server)

```sh
npm run mock                     # fake RTPV on http://localhost:18081, accepts the token "mock-token"
RTPV_TOKEN=mock-token node node/cli.js --base-url http://localhost:18081
npm run web                      # then open http://localhost:8000/web/, base URL http://localhost:18081,
                                 # token mock-token
```

The mock follows the real paths, authentication, cookie, CORS rules and message formats, but its numbers are
invented. Settings: `MOCK_PORT`, `MOCK_TOKEN`, `MOCK_TICK_MS`, `MOCK_ALLOWED_ORIGINS`, and `MOCK_DROP_AFTER_MS`
(closes every connection after that many milliseconds, to watch the clients reconnect).

### Tests

```sh
npm test                         # unit tests and the command-line client against the mock server
CHROME_PATH=/path/to/chrome npm test   # also loads the web page in headless Chrome against the mock
```
