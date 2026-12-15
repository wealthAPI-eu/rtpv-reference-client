# Internal: testing the reference clients against a local RTPV

Not for clients. This is for wealthAPI developers who use the reference clients as an end-to-end test.

## Local RTPV

Run the service with the `local` profile (port 8081):

```sh
./gradlew bootRun --args='--spring.profiles.active=local'
```

The `local` profile allows the browser origins `http://localhost:8000`, `http://localhost:8081` and their
`https` variants (`CORS_ALLOWED_ORIGINS`). `npm run web` serves the page on port 8000 for that reason.

You need a JWT that the token validation service behind `AUTH_TOKEN_VALIDATION_BASE_URL` accepts. Export it
without putting it in shell history: `read -rs RTPV_TOKEN && export RTPV_TOKEN`.

## End-to-end run

```sh
cd reference-consumer
node node/cli.js --max-updates 20            # base URL defaults to http://localhost:8081
npm run web                                  # http://localhost:8000/web/, base URL http://localhost:8081
```

`example-portfolio.json` holds the ISINs the local quote simulator publishes (seven stocks and two
percent-quoted bonds), so live values should arrive as soon as the simulator runs. All securities are in EUR,
so no exchange-rate lookup is needed; a portfolio with other currencies also needs the exchange-rate endpoint
(same base URL as token validation) to answer.

What to check:

* The series has one point per 15 minutes from 00:00 UTC up to the last passed quarter hour.
* `[subscribed] subscription 1: 9 live positions, 0 static` arrives, then one `initial value` line, then live
  lines with `server … ms` (time inside RTPV, from quote receipt to send) and `delivery … ms`.
* Restart RTPV while the CLI runs: the CLI prints `[reconnecting]`, backs off, fetches a new cookie,
  resubscribes and continues. After more than a minute of downtime it reloads the series.
* Send a changed portfolio from the web page (**Send changed subscription**): a new `subscribed` and initial
  value arrive and only the new ISINs drive updates.

Quick unauthenticated checks that need no token:

```sh
curl -s http://localhost:8081/realtimePortfolioValuation/api/actuator/health                 # {"status":"UP"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  http://localhost:8081/realtimePortfolioValuation/api/realTimePortfolioValuation/           # 401
```

## Mock server and automated tests

`npm test` runs the unit tests, checks the mock's protocol v2 behaviour and drives the CLI against
`mock/mock-server.js` (happy path, `--all`, depots mode, rejected token, reconnect after the server drops the
connection). With `CHROME_PATH` set it also loads the web page in headless Chrome against the mock and checks
the status, the current value, the subscribed summary, that the chart gets points, and a switch to depots.
A Chrome for Testing or `chrome-headless-shell` binary (for example from a Puppeteer cache) is enough. That test needs internet access for the Chart.js CDN.
