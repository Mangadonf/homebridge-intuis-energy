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

interface Internals {
  poll(): Promise<void>;
  refreshHome(): Promise<void>;
  homeReadAt: number;
}

/** The plugin on a fake account: one radiator, a cloud that can be edited, and a state file kept between two runs. */
async function account(state?: object, options: { config?: object; cached?: object[]; rooms?: Array<{ id: string; name: string }> } = {}) {
  const { mkdtemp, readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'intuis-'));
  const file = join(dir, 'intuis-energy.json');
  if (state) {
    await writeFile(file, JSON.stringify(state));
  }
  const cloud = {
    rooms: options.rooms ?? [{ id: 'r1', name: 'Salon' }],
    energyFails: false,
    homesFail: false,
    requests: [] as Array<{ begin: number; end: number }>,
  };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/oauth2/token')) {
      return Response.json({ access_token: 'token', expires_in: 3600 });
    }
    if (u.includes('/api/homesdata')) {
      if (cloud.homesFail) {
        return Response.json({ error: { code: 1, message: 'nope' } }, { status: 400 });
      }
      const modules = [{ id: 'g1', type: 'NMG' }, ...cloud.rooms.map((r) => ({ id: `m${r.id}`, type: 'NMH', bridge: 'g1', room_id: r.id }))];
      return Response.json({ body: { homes: [{ id: 'h1', name: 'Home', rooms: cloud.rooms, modules }] } });
    }
    if (cloud.energyFails) {
      return Response.json({ error: { code: 9, message: 'down' } }, { status: 400 });
    }
    // 100 Wh in every hour asked for.
    const body = JSON.parse(String(init?.body)) as { date_begin: number; date_end: number; home: { rooms: Array<{ id: string }> } };
    cloud.requests.push({ begin: body.date_begin, end: body.date_end });
    const hours = Math.ceil((body.date_end - body.date_begin) / 3600);
    const measures = [{ beg_time: body.date_begin, step_time: 3600, value: Array.from({ length: hours }, () => [100, null, null, null]) }];
    return Response.json({ body: { home: { id: 'h1', rooms: body.home.rooms.map((r) => ({ id: r.id, measures })) } } });
  }) as typeof fetch;
  const double = matterDouble();
  const infoUpdates: Array<{ UUID: string; displayName: string }> = [];
  const matter = { ...double.matter, updatePlatformAccessories: async (list: Array<{ UUID: string; displayName: string }>) => list.forEach((a) => infoUpdates.push({ UUID: a.UUID, displayName: a.displayName })) };
  const api = Object.assign(new EventEmitter(), { isMatterEnabled: () => true, matter, user: { storagePath: () => dir } });
  const lines: string[] = [];
  const record = (level: string) => (message: string, ...args: unknown[]) => lines.push(`${level} ${[message, ...args].join(' ')}`);
  const log = { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  const platform = new IntuisEnergyPlatform(log as never, { platform: 'IntuisEnergy', username: 'u', password: 'p', ...options.config } as never, api as never) as unknown as Internals;
  for (const a of options.cached ?? []) {
    (platform as unknown as { configureMatterAccessory(a: object): void }).configureMatterAccessory(a);
  }
  api.emit('didFinishLaunching');
  for (let i = 0; i < 200 && !lines.some((l) => l.includes('Reading energy every')); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const saved = async () => JSON.parse(await readFile(file, 'utf8')) as Record<string, { baseWh: number; slots: Record<string, number>; closedBefore: number }>;
  return { ...double, cloud, infoUpdates, lines, api, platform, saved };
}

const roomUuid = 'uuid:homebridge-intuis-energy:h1:room:r1';
const hour = 3600;
const thisHour = () => Math.floor(Date.now() / 1000 / hour) * hour;
const totalWh = (s: { baseWh: number; slots: Record<string, number> }) => s.baseWh + Object.values(s.slots).reduce((a, b) => a + b, 0);

test('the energy of a break longer than the catch-up window is read again at startup', async () => {
  const closedBefore = thisHour() - 10 * 24 * hour;
  const run = await account({ [roomUuid]: { baseWh: 5000, slots: {}, closedBefore } });
  assert.equal(run.cloud.requests[0].begin, closedBefore);
  const saved = (await run.saved())[roomUuid];
  // Ten days of full hours, and the hour in progress.
  assert.equal(totalWh(saved), 5000 + (10 * 24 + 1) * 100);
  assert.ok(run.lines.some((l) => l.startsWith('info Catching up after a long break')));
  // The next poll is a usual one and counts nothing twice.
  await run.platform.poll();
  assert.ok(run.cloud.requests.at(-1)!.begin >= thisHour() - 37 * hour);
  assert.equal(totalWh((await run.saved())[roomUuid]), totalWh(saved));
  run.api.emit('shutdown');
});

test('a very long break is caught up over 30 days at most', async () => {
  const run = await account({ [roomUuid]: { baseWh: 0, slots: {}, closedBefore: thisHour() - 400 * 24 * hour } });
  assert.ok(run.cloud.requests.every((r) => r.begin >= thisHour() - 30 * 24 * hour - hour && r.end - r.begin <= 1000 * hour));
  run.api.emit('shutdown');
});

test('a failed energy read does not close the slots it missed', async () => {
  const run = await account();
  const before = (await run.saved())[roomUuid];
  run.cloud.energyFails = true;
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 100 * hour * 1000;
    await run.platform.poll();
    assert.deepEqual((await run.saved())[roomUuid], before);
    run.cloud.energyFails = false;
    await run.platform.poll();
    // The 100 hours missed, plus the hour or two of margin that the first read did not ask for.
    const added = (totalWh((await run.saved())[roomUuid]) - totalWh(before)) / 100;
    assert.ok(added >= 100 && added <= 102, `${added} hours`);
  } finally {
    Date.now = realNow;
  }
  run.api.emit('shutdown');
});

test('once a day, a new room is published and a renamed one updated; nothing is removed', async () => {
  const run = await account();
  run.cloud.rooms = [{ id: 'r1', name: 'Living room' }, { id: 'r2', name: 'Office' }];
  await run.platform.refreshHome();
  assert.equal(run.registered.size, 1, 'not before a day has passed');
  run.platform.homeReadAt -= 25 * hour;
  await run.platform.refreshHome();
  assert.deepEqual(run.infoUpdates, [{ UUID: roomUuid, displayName: 'Living room' }]);
  const added = 'uuid:homebridge-intuis-energy:h1:room:r2';
  assert.ok(run.registered.has(added));
  await run.platform.poll();
  assert.ok(run.updates.some(([uuid]) => uuid === added));

  // An incomplete answer or a failure leaves every accessory in place.
  run.cloud.rooms = [];
  run.platform.homeReadAt -= 25 * hour;
  await run.platform.refreshHome();
  run.cloud.homesFail = true;
  run.platform.homeReadAt -= 25 * hour;
  await run.platform.refreshHome();
  assert.deepEqual(run.removed, []);
  assert.ok(run.lines.some((l) => l.startsWith('warn Reading the rooms and devices again failed')));
  run.api.emit('shutdown');
});

const office = { UUID: 'uuid:homebridge-intuis-energy:h1:room:r2', displayName: 'Office', context: { kind: 'room', id: 'r2', homeId: 'h1' } };
const officeState = { [office.UUID]: { baseWh: 7000, slots: {} } };

test('a device missing at startup keeps its accessory and counter, and is removed only if still missing a day later', async () => {
  const run = await account(officeState, { cached: [office] });
  assert.deepEqual(run.removed, []);
  assert.ok(run.lines.some((l) => l.startsWith('warn Missing from the Intuis account: Office.')));
  assert.equal((await run.saved())[office.UUID].baseWh, 7000);
  run.platform.homeReadAt -= 25 * hour;
  await run.platform.refreshHome();
  assert.deepEqual(run.removed, [office.UUID]);
  run.api.emit('shutdown');
});

test('a device that comes back keeps its counter', async () => {
  const run = await account(officeState, { cached: [office] });
  run.cloud.rooms = [{ id: 'r1', name: 'Salon' }, { id: 'r2', name: 'Office' }];
  run.platform.homeReadAt -= 25 * hour;
  await run.platform.refreshHome();
  await run.platform.poll();
  assert.deepEqual(run.removed, []);
  assert.ok(run.registered.has(office.UUID));
  assert.ok(totalWh((await run.saved())[office.UUID]) > 7000);
  run.api.emit('shutdown');
});

test('a room excluded in the settings is removed at once', async () => {
  const rooms = [{ id: 'r1', name: 'Salon' }, { id: 'r2', name: 'Office' }];
  const run = await account(officeState, { cached: [office], rooms, config: { excludeRooms: ['office'] } });
  assert.deepEqual(run.removed, [office.UUID]);
  run.api.emit('shutdown');
});

test('the accessory ids never change: Apple Home ties rooms and automations to them', async () => {
  const run = await account();
  assert.deepEqual([...run.registered.keys()], ['uuid:homebridge-intuis-energy:h1:room:r1']);
  run.api.emit('shutdown');
});

test('a meter left out of the status answer at startup, or listed without its tariff, keeps the off-peak sensor', async () => {
  const noMeter = () => Response.json({ body: { home: { id: 'h1', modules: [] } } });
  const noTariff = () => Response.json({ body: { home: { id: 'h1', modules: [{ id: 't1', type: 'NMT' }] } } });
  for (const answer of [noMeter, noTariff]) {
    const cached = [{ UUID: offPeakUuid, context: { kind: 'module', id: 't1', homeId: 'h1' }, clusters: { booleanState: { stateValue: true } } }];
    const run = await launchWithHome([answer, answer, statusMode('hp')], cached);
    assert.deepEqual(run.removed, []);
    assert.equal(run.registered.get(offPeakUuid)?.clusters?.booleanState?.stateValue, true);
    await run.pollOffPeak();
    assert.deepEqual(run.removed, []);
    assert.deepEqual(run.updates.at(-1), [offPeakUuid, { stateValue: false }]);
    run.api.emit('shutdown');
  }
});

test('the water heater of an ignored room is ignored too', async () => {
  const { IntuisEnergyPlatform: Platform } = await import('../platform.js');
  const api = Object.assign(new EventEmitter(), { user: { storagePath: () => tmpdir() } });
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const home = {
    id: 'h1',
    name: 'Home',
    timezone: 'Europe/Paris',
    rooms: [{ id: 'r1', name: 'Garage', moduleIds: ['w1'] }],
    modules: [{ id: 'g1', type: 'NMG', name: 'g1' }, { id: 'w1', type: 'NMW', name: 'Tank', bridge: 'g1' }, { id: 'w2', type: 'NMW', name: 'Other', bridge: 'g1' }],
  };
  const platform = new Platform(log as never, { platform: 'IntuisEnergy', excludeRooms: ['Garage'] } as never, api as never);
  const targets = (platform as unknown as { discoverTargets(h: object): Array<{ target: { id: string } }> }).discoverTargets(home);
  assert.deepEqual(targets.map((t) => t.target.id), ['w2']);
});

test('a water heater whose gateway is missing at startup is not removed at once', async () => {
  const { IntuisEnergyPlatform: Platform } = await import('../platform.js');
  const api = Object.assign(new EventEmitter(), { user: { storagePath: () => tmpdir() }, matter: matterDouble().matter });
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const platform = new Platform(log as never, { platform: 'IntuisEnergy' } as never, api as never);
  const isUnwanted = (modules: object[]) =>
    (platform as unknown as { isUnwanted(a: object, h: object): boolean }).isUnwanted({ UUID: 'u', context: { kind: 'module', id: 'w1', homeId: 'h1' } }, { id: 'h1', rooms: [], modules });
  assert.equal(isUnwanted([{ id: 'w1', type: 'NMW' }]), false);
  assert.equal(isUnwanted([{ id: 'w1', type: 'NMW' }, { id: 'g1', type: 'NMG' }]), true);
});

test('an empty list of homes at startup is retried', async () => {
  globalThis.fetch = (async (url: string | URL) =>
    String(url).endsWith('/oauth2/token') ? Response.json({ access_token: 'token', expires_in: 3600 }) : Response.json({ body: { homes: [] } })) as typeof fetch;
  const api = Object.assign(new EventEmitter(), { isMatterEnabled: () => true, matter: matterDouble().matter, user: { storagePath: () => tmpdir() } });
  const lines: string[] = [];
  const record = (message: string) => lines.push(message);
  new IntuisEnergyPlatform({ info: record, warn: record, error: record, debug: () => {} } as never, { platform: 'IntuisEnergy', username: 'u', password: 'p' } as never, api as never);
  api.emit('didFinishLaunching');
  for (let i = 0; i < 200 && lines.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.match(lines[0], /Startup failed: No home found on this Intuis account\. Retrying in 1 min/);
  api.emit('shutdown');
});

test('an outage of the meter status gives one warning, not one every 5 minutes', async () => {
  const run = await launchWithHome([statusMode('hc'), statusMode('hc'), statusFails]);
  const warnings = () => run.lines.filter((l) => l.startsWith('warn Meter status read failed')).length;
  await run.pollOffPeak();
  await run.pollOffPeak();
  await run.pollOffPeak();
  assert.equal(warnings(), 1);
  run.api.emit('shutdown');
});

test('an outage of the energy reads gives one warning, and another only after a recovery', async () => {
  const run = await account();
  const warnings = () => run.lines.filter((l) => l.startsWith('warn Energy read failed'));
  run.cloud.energyFails = true;
  await run.platform.poll();
  await run.platform.poll();
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0], /1 of 1 device\(s\).*down/);
  run.cloud.energyFails = false;
  await run.platform.poll();
  run.cloud.energyFails = true;
  await run.platform.poll();
  assert.equal(warnings().length, 2);
  run.api.emit('shutdown');
});

test('the version shown on accessories matches package.json', async () => {
  const { readFile } = await import('node:fs/promises');
  const { PLUGIN_VERSION } = await import('../settings.js');
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(PLUGIN_VERSION, pkg.version);
});
