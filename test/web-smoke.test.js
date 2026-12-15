// Loads the web page in headless Chrome against the mock server and checks that the chart fills up,
// then switches to depots mode.
// Skipped unless CHROME_PATH points to a Chrome or chrome-headless-shell binary.
// Needs internet access for the Chart.js CDN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockServer } from '../mock/mock-server.js';
import { startStaticServer } from '../tools/serve-static.js';

const chromePath = process.env.CHROME_PATH;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the web page loads the series, goes live, keeps extending the chart and switches to depots', { skip: !chromePath }, async () => {
  const web = await startStaticServer(0);
  const pageOrigin = `http://localhost:${web.address().port}`;
  const mock = await startMockServer({ port: 0, tickMs: 100, allowedOrigins: [pageOrigin] });
  const profile = await mkdtemp(join(tmpdir(), 'rtpv-chrome-'));
  const chrome = await launchChrome(profile);
  try {
    const page = await openPage(chrome.debuggerPort, `${pageOrigin}/web/`);
    await page.waitFor(`document.getElementById('portfolio').value.includes('US0378331005')`);
    await page.evaluate(`
      document.getElementById('base-url').value = 'http://localhost:${mock.port}';
      document.getElementById('token').value = 'mock-token';
      document.getElementById('connect').click();`);
    await page.waitFor(`document.getElementById('status').textContent === 'live'`);
    await sleep(2_500);
    const state = await page.evaluate(`JSON.stringify({
      status: document.getElementById('status').textContent,
      value: document.getElementById('value').textContent,
      currency: document.getElementById('currency').textContent,
      messages: document.getElementById('messages').textContent,
      points: Chart.getChart('chart').data.datasets[0].data.length,
    })`);
    const { status, value, currency, messages, points } = JSON.parse(state);
    assert.equal(status, 'live');
    assert.match(value, /\d/);
    assert.equal(currency, 'EUR');
    assert.match(messages, /Subscribed \(subscription 1\): 9 live positions, 0 static/);
    assert.ok(points > 2, `expected series plus live points, got ${points}`);

    await page.evaluate(`
      document.getElementById('depot-ids').value = '3, 4';
      document.getElementById('update-subscription').click();`);
    await page.waitFor(`document.getElementById('messages').textContent
      .includes('Subscribed (subscription 2): 6 live positions, 2 static')`);
    page.close();
  } finally {
    chrome.process.kill();
    mock.close();
    web.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 10 }); // Chrome may still be writing to it
  }
});

function launchChrome(profile) {
  const args = ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'];
  const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let output = '';
    child.stderr.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//);
      if (match) resolve({ process: child, debuggerPort: Number(match[1]) });
    });
    child.on('exit', () => reject(new Error(`Chrome exited:\n${output}`)));
  });
}

// A minimal Chrome DevTools Protocol client: evaluate JavaScript in the page.
async function openPage(debuggerPort, url) {
  const targets = await (await fetch(`http://127.0.0.1:${debuggerPort}/json/list`)).json();
  const socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve) => (socket.onopen = resolve));
  let nextId = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
  };
  const call = (method, params) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const { result } = await call('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = async (expression, timeoutMs = 10_000) => {
    for (const start = Date.now(); Date.now() - start < timeoutMs; await sleep(100)) {
      if (await evaluate(expression).catch(() => false)) return; // the page may still be loading
    }
    throw new Error(`Timed out waiting for: ${expression}\nstatus: ${await evaluate(STATUS)}`);
  };
  await call('Page.navigate', { url });
  return { evaluate, waitFor, close: () => socket.close() };
}

const STATUS = `document.getElementById('status')?.textContent`;
