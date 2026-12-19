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

test('a refused app client ID says so, and does not blame the password', async () => {
  globalThis.fetch = (async () => new Response('{"error":"invalid_client"}', { status: 400 })) as typeof fetch;
  const run = launch({ username: 'u@example.com', password: 'secret-password' });
  await run.settled();
  assert.equal(run.lines.length, 1);
  assert.match(run.lines[0], /Intuis refused the app client ID and secret \(HTTP 400, invalid_client\)\. Retrying in 60 min\./);
  assert.match(run.lines[0], /Intuis seems to have changed them/);
  assert.doesNotMatch(run.lines[0], /Check the username and password/);
  run.api.emit('shutdown');
  assert.ok(!run.lines.join('\n').includes('secret-password'));
});

test('an unknown OAuth error text from the cloud is not logged', async () => {
  globalThis.fetch = (async () => new Response('{"error":"\\n[Intuis] fake line"}', { status: 401 })) as typeof fetch;
  const run = launch({ username: 'u@example.com', password: 'p' });
  await run.settled();
  assert.match(run.lines[0], /Authentication refused \(HTTP 401\)\. Retrying in 60 min\. Check the username and password/);
  assert.ok(!run.lines.join('\n').includes('fake line'));
  run.api.emit('shutdown');
});

/** A Matter API double that records what the plugin registers and removes. */
function matterDouble(cached: Array<{ UUID: string; clusters?: unknown }> = []) {
  const registered = new Map<string, { UUID: string; clusters?: { booleanState?: { stateValue: boolean } } }>();
  const removed: string[] = [];
  const updates: Array<[string, unknown]> = [];
  const matter = {
    uuid: { generate: (s: string) => `uuid:${s}` },
    deviceTypes: { ElectricalSensor: 'sensor', ElectricalMeter: 'meter', ContactSensor: 'contact' },
    registerPlatformAccessories: async (_p: string, _n: string, list: Array<{ UUID: string }>) => list.forEach((a) => registered.set(a.UUID, a)),
    unregisterPlatformAccessories: async (_p: string, _n: string, list: Array<{ UUID: string }>) => list.forEach((a) => removed.push(a.UUID)),
    updateAccessoryState: async (uuid: string, _c: string, state: unknown) => void updates.push([uuid, state]),
  };
  return { matter, cached, registered, removed, updates };
}

async function launchWithHome(statusAnswers: Array<() => Response>, cached: Array<{ UUID: string; clusters?: unknown }> = []) {
  const double = matterDouble(cached);
  const { mkdtemp } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'intuis-'));
  const homesdata = {
    body: { homes: [{ id: 'h1', name: 'Home', timezone: 'Europe/Paris', rooms: [], modules: [{ id: 'g1', type: 'NMG' }, { id: 't1', type: 'NMT', bridge: 'g1' }] }] },
  };
  let statusCalls = 0;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith('/oauth2/token')) {
      return Response.json({ access_token: 'token', expires_in: 3600 });
    }
    if (u.includes('/api/homesdata')) {
      return Response.json(homesdata);
    }
    if (u.includes('/api/homestatus')) {
      return statusAnswers[Math.min(statusCalls++, statusAnswers.length - 1)]();
    }
    return Response.json({ body: { home: { id: 'h1', modules: [] } } });
  }) as typeof fetch;
  const api = Object.assign(new EventEmitter(), {
    isMatterEnabled: () => true,
    matter: double.matter,
    user: { storagePath: () => dir },
  });
  const lines: string[] = [];
  const record = (level: string) => (message: string, ...args: unknown[]) => lines.push(`${level} ${[message, ...args].join(' ')}`);
  const log = { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  const platform = new IntuisEnergyPlatform(log as never, { platform: 'IntuisEnergy', username: 'u', password: 'p', exposeMeter: false } as never, api as never);
  for (const a of cached) {
    platform.configureMatterAccessory(a as never);
  }
  api.emit('didFinishLaunching');
  for (let i = 0; i < 200 && !lines.some((l) => l.includes('Reading energy every')); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const pollOffPeak = () => (platform as unknown as { pollOffPeak(): Promise<void> }).pollOffPeak();
  return { ...double, lines, api, pollOffPeak };
}

const statusFails = () => Response.json({ error: { code: 2, message: 'Invalid access' } }, { status: 400 });
const statusMode = (mode?: string) => () => Response.json({ body: { home: { id: 'h1', modules: [{ id: 't1', type: 'NMT', current_electrical_mode: mode, electrical_subscription: mode ? 'hc' : 'base' }] } } });
const offPeakUuid = 'uuid:homebridge-intuis-energy:h1:offpeak:t1';

test('a failed status read at startup keeps the off-peak sensor, with the state Home last saw', async () => {
  const run = await launchWithHome([statusFails, statusFails, statusMode('hc')], [{ UUID: offPeakUuid, clusters: { booleanState: { stateValue: true } } }]);
  assert.equal(run.registered.get(offPeakUuid)?.clusters?.booleanState?.stateValue, true);
  assert.deepEqual(run.removed, []);
  assert.ok(run.lines.some((l) => l.includes('the off-peak sensor keeps its last state')));
  // The next poll reads the period and pushes it.
  await run.pollOffPeak();
  assert.deepEqual(run.updates, [[offPeakUuid, { stateValue: true }]]);
  run.api.emit('shutdown');
});

test('a sensor kept after a failed read is removed once the meter reports no peak/off-peak period', async () => {
  const run = await launchWithHome([statusFails, statusFails, statusMode(undefined)]);
  assert.ok(run.registered.has(offPeakUuid));
  await run.pollOffPeak();
  assert.deepEqual(run.removed, [offPeakUuid]);
  await run.pollOffPeak();
  assert.deepEqual(run.removed, [offPeakUuid]);
  run.api.emit('shutdown');
});

test('the version shown on accessories matches package.json', async () => {
  const { readFile } = await import('node:fs/promises');
  const { PLUGIN_VERSION } = await import('../settings.js');
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(PLUGIN_VERSION, pkg.version);
});
