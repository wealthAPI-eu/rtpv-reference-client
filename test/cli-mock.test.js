// Runs the command-line client end to end against the mock server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMockServer } from '../mock/mock-server.js';

const CLI = fileURLToPath(new URL('../node/cli.js', import.meta.url));

function runCli(port, token, args) {
  return new Promise((resolve) => {
    const env = { ...process.env, RTPV_TOKEN: token };
    execFile('node', [CLI, '--base-url', `http://localhost:${port}`, ...args], { env, timeout: 20_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

async function withMock(settings, body) {
  const mock = await startMockServer({ port: 0, tickMs: 50, ...settings });
  try {
    return await body(mock.port);
  } finally {
    mock.close();
  }
}

test('the CLI prints the series summary, then the acknowledgement, the initial value and live values', async () => {
  const { code, stdout } = await withMock({}, (port) => runCli(port, 'mock-token', ['--max-updates', '4']));
  assert.equal(code, 0);
  assert.match(stdout, /Intra-day series: \d+ points/);
  assert.match(stdout, /first .* EUR\n {2}last /);
  assert.match(stdout, /\[server\] Received portfolio with 9 securities\./);
  assert.match(stdout, /EUR {2}initial value/);
  assert.match(stdout, /EUR {2}server \d+ ms, delivery -?\d+ ms/);
});

test('the CLI prints every point with --all', async () => {
  const { stdout } = await withMock({}, (port) => runCli(port, 'mock-token', ['--all', '--series-only']));
  assert.match(stdout, /^ {2}\d{4}-\d\d-\d\dT00:00:00\.000Z /m);
});

test('the CLI stops with the HTTP status when the token is rejected', async () => {
  const { code, stderr } = await withMock({}, (port) => runCli(port, 'wrong-token', []));
  assert.equal(code, 1);
  assert.match(stderr, /Loading the intra-day series failed: HTTP 401/);
});

test('the CLI reconnects and subscribes again after the server closes the connection', async () => {
  const { code, stdout } = await withMock({ dropAfterMs: 300 },
    (port) => runCli(port, 'mock-token', ['--max-updates', '14']));
  assert.equal(code, 0);
  assert.match(stdout, /\[reconnecting\] connection closed \(code 1001\)/);
  assert.ok(stdout.match(/Received portfolio with 9 securities/g).length >= 2);
});
