#!/usr/bin/env node
// Reference command-line client for the realtime portfolio valuation (RTPV) API.
// 1. Loads today's portfolio value series over REST and prints a summary.
// 2. Opens the WebSocket live stream and prints every new portfolio value with its latency.
//
// Usage: RTPV_TOKEN=... node node/cli.js [--base-url URL] [--portfolio FILE] [--all] [--series-only]
//        [--max-updates N] [--verbose]
// Without RTPV_TOKEN the token is asked for interactively (input hidden).

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fetchIntraDaySeries, openLiveSocket, requestWebSocketCookie } from './rtpv-client.js';
import { startLiveSession } from '../shared/live-session.js';
import {
  endpointsFor, latencyOf, maskToken, portfolioProblems, seriesPoints, summarizeSeries,
} from '../shared/rtpv-protocol.js';

const DEFAULT_PORTFOLIO = fileURLToPath(new URL('../example-portfolio.json', import.meta.url));

const HELP = `Options:
  --base-url URL     RTPV base URL (default: $RTPV_BASE_URL or https://sandbox.wealthapi.eu)
  --portfolio FILE   portfolio JSON file (default: example-portfolio.json)
  --all              print every point of the intra-day series, not only the summary
  --series-only      print the intra-day series and exit, without the live stream
  --max-updates N    exit after N live values (useful for smoke tests)
  --verbose          print the requests being made (the token is masked)
The JWT is read from $RTPV_TOKEN, or asked for when it is not set. It is never accepted as an argument.`;

async function main() {
  const options = readOptions();
  if (options.help) return console.log(HELP);

  const portfolio = await readPortfolio(options.portfolio);
  const token = process.env.RTPV_TOKEN || (await promptForToken());
  const config = { baseUrl: options.baseUrl, token, portfolio };
  if (options.verbose) printRequestPlan(config);

  await printIntraDaySeries(config, options.all);
  if (options.seriesOnly) return;
  await streamLiveValues(config, options.maxUpdates);
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      'base-url': { type: 'string', default: process.env.RTPV_BASE_URL || 'https://sandbox.wealthapi.eu' },
      portfolio: { type: 'string', default: DEFAULT_PORTFOLIO },
      all: { type: 'boolean', default: false },
      'series-only': { type: 'boolean', default: false },
      'max-updates': { type: 'string' },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  return {
    baseUrl: values['base-url'],
    portfolio: values.portfolio,
    all: values.all,
    seriesOnly: values['series-only'],
    maxUpdates: values['max-updates'] ? Number(values['max-updates']) : Infinity,
    verbose: values.verbose,
    help: values.help,
  };
}

async function readPortfolio(path) {
  const portfolio = JSON.parse(await readFile(path, 'utf8'));
  const problems = portfolioProblems(portfolio);
  if (problems.length > 0) throw new Error(`Invalid portfolio in ${path}:\n  ${problems.join('\n  ')}`);
  return portfolio;
}

// ---- Step 1: the intra-day series over REST ----

async function printIntraDaySeries(config, printAllPoints) {
  const points = seriesPoints(await fetchIntraDaySeries(config));
  const summary = summarizeSeries(points);
  console.log(`Intra-day series: ${summary.count} points (15-minute slots, times in UTC)`);
  if (summary.count === 0) return;
  if (printAllPoints) {
    points.forEach((point) => console.log(`  ${formatPoint(point)}`));
    return;
  }
  for (const name of ['first', 'last', 'min', 'max']) console.log(`  ${name.padEnd(5)} ${formatPoint(summary[name])}`);
}

// ---- Steps 2 and 3: the ws_auth cookie, then the live WebSocket ----

function streamLiveValues(config, maxUpdates) {
  return new Promise((resolve, reject) => {
    let updates = 0;
    console.log('Live values (Ctrl+C to stop):');
    const session = startLiveSession({
      portfolio: config.portfolio,
      authenticate: () => requestWebSocketCookie(config),
      openSocket: (cookie) => openLiveSocket({ baseUrl: config.baseUrl, cookie }),
      onFrame: (frame, receivedAtMs) => {
        printFrame(frame, receivedAtMs);
        if (frame.kind === 'value' && ++updates >= maxUpdates) session.stop();
      },
      onStatus: (status, detail) => {
        printStatus(status, detail);
        if (status === 'stopped') resolve();
        if (status === 'failed') reject(detail.error);
      },
      // Values missed while disconnected are not replayed: reload the series after a long gap.
      onLongGap: () => printIntraDaySeries(config, false).catch((error) => console.error(`  ${error.message}`)),
    });
    process.once('SIGINT', () => session.stop());
  });
}

function printFrame(frame, receivedAtMs) {
  if (frame.kind === 'info') return console.log(`  [server] ${frame.text}`);
  if (frame.kind === 'error') return console.log(`  [server error] ${frame.code}: ${frame.message}`);
  const { serverProcessingMs, deliveryMs } = latencyOf(frame, receivedAtMs);
  const latency = serverProcessingMs === null
    ? 'initial value'
    : `server ${serverProcessingMs} ms, delivery ${deliveryMs} ms`;
  console.log(`  ${formatPoint({ time: frame.timestamp, value: frame.value, currency: frame.currency })}  ${latency}`);
}

function printStatus(status, detail) {
  if (status === 'reconnecting') {
    console.log(`  [${status}] ${detail.error.message}; retry ${detail.attempt} in ${detail.delayMs} ms`);
  } else if (status === 'failed') {
    console.log(`  [${status}] ${detail.error.message}`);
  } else {
    console.log(`  [${status}]`);
  }
}

// ---- Formatting and input ----

const amount = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function formatPoint({ time, value, currency }) {
  return `${time.toISOString()}  ${amount.format(value).padStart(14)} ${currency}`;
}

function printRequestPlan({ baseUrl, token }) {
  const urls = endpointsFor(baseUrl);
  console.log(`POST ${urls.intraDaySeries}  (Authorization: Bearer ${maskToken(token)})`);
  console.log(`POST ${urls.webSocketAuth}  (Authorization: Bearer ${maskToken(token)})`);
  console.log(`WS   ${urls.liveStream}  (Cookie: ws_auth=…)`);
}

// Reads the token from the terminal without echoing it, so it never appears on screen or in shell history.
function promptForToken() {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('Set RTPV_TOKEN (no terminal available to ask for the token).');
  stdout.write('JWT token (input hidden): ');
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  let token = '';
  return new Promise((resolve, reject) => {
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          finish();
          resolve(token.trim());
          return;
        }
        if (char === '\u0003') {
          finish();
          reject(new Error('Cancelled.'));
          return;
        }
        token = char === '\u007f' ? token.slice(0, -1) : token + char;
      }
    };
    stdin.on('data', onData);
  });
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
