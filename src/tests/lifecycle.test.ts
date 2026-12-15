import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { afterEach, test } from 'node:test';

import { IntuisEnergyPlatform } from '../platform.js';

// Homebridge's verification runs the plugin with no config, with partial config and with no network:
// it must log, never throw, and shut down cleanly.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function launch(config: Record<string, unknown>, matter = true) {
  const api = Object.assign(new EventEmitter(), {
    isMatterEnabled: () => matter,
    matter: matter ? {} : undefined,
    user: { storagePath: () => tmpdir() },
  });
  const lines: string[] = [];
  const record = (level: string) => (message: string, ...args: unknown[]) => lines.push(`${level} ${[message, ...args].join(' ')}`);
  const log = { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  const platform = new IntuisEnergyPlatform(log as never, { platform: 'IntuisEnergy', ...config } as never, api as never);
  api.emit('didFinishLaunching');
  const settled = async () => {
    for (let i = 0; i < 100 && !lines.some((l) => l.startsWith('error')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { api, lines, platform: platform as unknown as { retryTimer?: NodeJS.Timeout; stopped: boolean }, settled };
}

test('without credentials the plugin logs one error and makes no request', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error('unexpected');
  }) as typeof fetch;
  const run = launch({});
  await run.settled();
  assert.deepEqual(run.lines, ['error Missing "username" or "password" in config.']);
  assert.equal(calls, 0);
  assert.equal(run.platform.retryTimer, undefined);
});

test('without Matter the plugin explains how to enable it and makes no request', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error('unexpected');
  }) as typeof fetch;
  const run = launch({ username: 'u@example.com', password: 'p' }, false);
  await run.settled();
  assert.equal(run.lines.length, 1);
  assert.match(run.lines[0], /^error Matter is not enabled/);
  assert.equal(calls, 0);
});

test('a network failure at startup is logged and retried later, and shutdown cancels the retry', async () => {
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  const run = launch({ username: 'u@example.com', password: 'secret-password' });
  await run.settled();
  assert.equal(run.lines.length, 1);
  assert.match(run.lines[0], /^error Startup failed: fetch failed\. Retrying in 1 min\.$/);
  assert.ok(run.platform.retryTimer);
  run.api.emit('shutdown');
  assert.equal(run.platform.stopped, true);
  assert.ok(!run.lines.join('\n').includes('secret-password'));
});

test('a refused login is retried only once an hour and points at the credentials', async () => {
  globalThis.fetch = (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as typeof fetch;
  const run = launch({ username: 'u@example.com', password: 'secret-password' });
  await run.settled();
  assert.equal(run.lines.length, 1);
  assert.match(run.lines[0], /Authentication refused \(HTTP 400\)\. Retrying in 60 min\. Check the username and password/);
  run.api.emit('shutdown');
  assert.ok(!run.lines.join('\n').includes('secret-password'));
});

test('the version shown on accessories matches package.json', async () => {
  const { readFile } = await import('node:fs/promises');
  const { PLUGIN_VERSION } = await import('../settings.js');
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(PLUGIN_VERSION, pkg.version);
});
