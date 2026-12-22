import assert from 'node:assert/strict';
import { test } from 'node:test';

import { EnergyTracker } from '../energyTracker.js';
import { IntuisClient, parseMeasures, scaleSeconds, slotEnergy } from '../intuisClient.js';

test('slotEnergy takes max(total, sum of tariffs) and ignores nulls', () => {
  assert.equal(slotEnergy([null, null, 14245, 7694]), 21939);
  assert.equal(slotEnergy([500, 200, 300, null]), 500);
  assert.equal(slotEnergy([null, null, null, null]), undefined);
  assert.equal(slotEnergy([0, null, null, null]), 0);
});

test('parseMeasures reads optimized blocks and snaps to slot start', () => {
  const samples = parseMeasures([{ beg_time: 7200 + 1800, step_time: 3600, value: [[null, 10, null, null], [null, null, 20, 5]] }], 3600);
  assert.deepEqual(samples, [{ start: 7200, wh: 10 }, { start: 10800, wh: 25 }]);
});

test('parseMeasures reads the timestamp map shape', () => {
  assert.deepEqual(parseMeasures({ '3600': [null, 1, 2, null], '0': [3, null, null, null] }, 3600), [
    { start: 0, wh: 3 },
    { start: 3600, wh: 3 },
  ]);
});

test('tracker is monotonic, counts late revisions once, folds old slots', () => {
  const step = 3600;
  const t = new EnergyTracker(undefined, 10 * step);
  let u = t.apply([{ start: 0, wh: 100 }, { start: 3600, wh: 50 }], step, 3 * step);
  assert.equal(u.cumulativeWh, 150);
  assert.equal(u.deltaWh, 150);
  assert.equal(u.periodStart, 0);
  assert.equal(u.periodEnd, 7200);
  assert.equal(u.latestPowerW, 50);

  // Same data again: nothing new.
  u = t.apply([{ start: 0, wh: 100 }, { start: 3600, wh: 50 }], step, 3 * step);
  assert.equal(u.deltaWh, 0);
  assert.equal(u.cumulativeWh, 150);

  // Late data revises a slot up, a lower value is ignored.
  u = t.apply([{ start: 0, wh: 90 }, { start: 3600, wh: 80 }, { start: 7200, wh: 20 }], step, 4 * step);
  assert.equal(u.deltaWh, 50);
  assert.equal(u.cumulativeWh, 200);
  assert.equal(u.periodStart, 3600);

  // Far later: old slots are folded into the base, total kept, re-reads of them ignored.
  t.apply([], step, 20 * step);
  u = t.apply([{ start: 0, wh: 999 }], step, 20 * step);
  assert.equal(u.cumulativeWh, 200);
  assert.deepEqual(t.snapshot, { baseWh: 200, slots: {}, closedBefore: 10 * step, step });

  // Restored from saved state.
  const restored = new EnergyTracker(t.snapshot, 10 * step);
  assert.equal(restored.cumulativeWh, 200);
});

test('after a long break, the missed slots are counted once and the closed ones never again', () => {
  const step = 3600;
  const t = new EnergyTracker(undefined, 10 * step);
  t.apply([{ start: 5 * step, wh: 100 }, { start: 19 * step, wh: 10 }], step, 10 * step);
  t.apply([{ start: 19 * step, wh: 10 }], step, 20 * step);
  assert.equal(t.cumulativeWh, 110);

  // Back 100 hours later, with the state read from disk: everything since the last read is still open.
  const back = new EnergyTracker(JSON.parse(JSON.stringify(t.snapshot)), 10 * step);
  const now = 120 * step;
  assert.equal(back.openFrom(now), 10 * step);
  const missed = [{ start: 5 * step, wh: 100 }, { start: 19 * step, wh: 30 }, { start: 60 * step, wh: 500 }, { start: 119 * step, wh: 7 }];
  const u = back.apply(missed, step, now);
  assert.equal(u.deltaWh, 20 + 500 + 7);
  assert.equal(back.apply(missed, step, now).deltaWh, 0);
  assert.deepEqual(back.snapshot, { baseWh: 630, slots: { [String(119 * step)]: 7 }, closedBefore: 110 * step, step });

  // Neither a clock set back nor a longer window reopens a closed slot.
  assert.equal(back.apply([{ start: 60 * step, wh: 500 }], step, 112 * step).deltaWh, 0);
  assert.equal(new EnergyTracker(back.snapshot, 100 * step).apply([{ start: 60 * step, wh: 500 }], step, now).deltaWh, 0);
  // A limit in the future (damaged file, wrong clock) does not stop the counter.
  assert.equal(new EnergyTracker({ baseWh: 0, slots: {}, closedBefore: 9e9 }, 10 * step).apply([{ start: 119 * step, wh: 7 }], step, now).deltaWh, 7);
  // A file written before 0.3.0 has no limit: the usual window applies.
  assert.equal(new EnergyTracker({ baseWh: 0, slots: {} }, 10 * step).openFrom(now), 110 * step);
});

test('changing the measure resolution counts no energy twice and loses none', () => {
  const H = 3600;
  const now = 50 * H + 1200;
  const window = 38 * H;
  // The same consumption at any resolution: 1200 Wh per hour, 100 Wh per 5 minutes.
  const read = (step: number, until: number) => {
    const samples = [];
    for (let start = 14 * H; start + step <= until; start += step) {
      samples.push({ start, wh: (1200 * step) / H });
    }
    return samples;
  };
  for (const [from, to] of [[3600, 300], [300, 3600], [1800, 300], [3600, 1800]]) {
    const t = new EnergyTracker(undefined, window);
    t.apply(read(from, 50 * H), from, now);
    const total = t.cumulativeWh;
    assert.equal(total, 36 * 1200);
    // Restarted with the other resolution: same data, nothing new. Then two more hours, counted in full.
    const saved = JSON.parse(JSON.stringify(t.snapshot));
    const next = new EnergyTracker(saved, window);
    assert.equal(next.apply(read(to, 50 * H), to, now).deltaWh, 0, `${from} to ${to}`);
    assert.equal(next.cumulativeWh, total);
    assert.equal(next.apply(read(to, 52 * H), to, now + 2 * H).deltaWh, 2400);
    // The same with a file written before 0.3.0, which does not say its resolution.
    delete saved.step;
    delete saved.closedBefore;
    assert.equal(new EnergyTracker(saved, window).apply(read(to, 50 * H), to, now).deltaWh, 0);
    // Far later, everything has moved into the base.
    next.apply([], to, now + 1000 * H);
    assert.deepEqual([next.snapshot.baseWh, next.snapshot.slots, next.snapshot.credits], [total + 2400, {}, undefined]);
  }
});

test('calls made at the same time share one token request', async () => {
  let logins = 0;
  const fetchImpl = (async (url: string | URL) => {
    if (String(url).endsWith('/oauth2/token')) {
      logins++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json({ access_token: 'tok', expires_in: 3600 });
    }
    return Response.json({ body: {} });
  }) as typeof fetch;
  const client = new IntuisClient({ username: 'u', password: 'p', log: { debug() {}, info() {}, warn() {}, error() {} }, fetchImpl });
  await Promise.all([client.getHomes(), client.getMeterStatus('h1')]);
  assert.equal(logins, 1);
});

test('client logs in, reads homes and home energy (mocked cloud)', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/oauth2/token')) {
      const params = new URLSearchParams(String(init?.body));
      assert.equal(params.get('grant_type'), 'password');
      assert.equal(params.get('user_prefix'), 'muller');
      return json({ access_token: 'tok', refresh_token: 'ref', expires_in: 10800 });
    }
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer tok');
    if (u.endsWith('/api/homesdata')) {
      return json({ body: { homes: [{ id: 'h1', name: 'Maison', rooms: [{ id: 'r1', name: 'Salon', module_ids: ['m1'] }], modules: [{ id: 'g1', type: 'NMG' }, { id: 'm1', type: 'NMH', bridge: 'g1', room_id: 'r1' }, { id: 'w1', type: 'NMW', bridge: 'g1', room_id: 'r2', name: 'Ballon' }] }] } });
    }
    if (u.endsWith('/api/gethomemeasure')) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.home.rooms[0].bridge, 'g1');
      assert.equal(body.home.modules[0].id, 'w1');
      return json({ body: { home: { id: 'h1', rooms: [{ id: 'r1', measures: [{ beg_time: 3600, step_time: 3600, value: [[null, null, 300, 200]] }] }], modules: [{ id: 'w1', measures: [{ beg_time: 3600, value: [[null, 1500, null, null]] }] }] } }, status: 'ok' });
    }
    return json({ error: { code: 2, message: 'unknown' } }, 400);
  }) as typeof fetch;

  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const client = new IntuisClient({ username: 'u', password: 'p', log, fetchImpl });
  await client.login();
  const [home] = await client.getHomes();
  assert.equal(home.rooms[0].moduleIds[0], 'm1');
  const energy = await client.getHomeEnergy('h1', [{ kind: 'room', id: 'r1', bridge: 'g1' }, { kind: 'module', id: 'w1', bridge: 'g1' }], '1hour', 0, 7200);
  assert.deepEqual(energy.get('r1'), [{ start: 3600, wh: 500 }]);
  assert.deepEqual(energy.get('w1'), [{ start: 3600, wh: 1500 }]);
  assert.equal(new URL(calls[0]).origin, 'https://app.muller-intuitiv.net');
});

test('sanitizeConfig clamps values and drops unknown types', async () => {
  const { sanitizeConfig } = await import('../platform.js');
  const c = sanitizeConfig({ platform: 'IntuisEnergy', username: ' a@b.c ', password: ' p ', pollInterval: 1, lookbackHours: 999, scale: 'bad', excludeRooms: ['Salon', 3] } as never);
  assert.equal(c.username, 'a@b.c');
  assert.equal(c.password, ' p ');
  assert.equal(c.pollInterval, 5);
  assert.equal(c.lookbackHours, 72);
  assert.equal(c.scale, undefined);
  assert.deepEqual(c.excludeRooms, ['Salon']);
});

test('readJson refuses an oversized answer', async () => {
  const { readJson, MAX_RESPONSE_BYTES } = await import('../intuisClient.js');
  const big = new Response('"' + 'x'.repeat(MAX_RESPONSE_BYTES + 10) + '"');
  await assert.rejects(readJson(big), /too large/);
});

test('discovery publishes rooms, water heaters and the meter manager as the whole-home meter', async () => {
  const { IntuisEnergyPlatform } = await import('../platform.js');
  const home = {
    id: 'h1',
    name: 'Maison',
    timezone: 'Europe/Paris',
    rooms: [
      { id: 'r1', name: 'Salon', moduleIds: ['h1'] },
      { id: 'r2', name: 'Garage', moduleIds: ['w1'] },
    ],
    modules: [
      { id: 'g1', type: 'NMG', name: '' },
      { id: 'h1', type: 'NMH', name: 'H', bridge: 'g1', roomId: 'r1' },
      { id: 'w1', type: 'NMW', name: '300L', bridge: 'g1', roomId: 'r2' },
      // Intuis gives the meter manager no name: the client then uses its id.
      { id: 't1', type: 'NMT', name: 't1', bridge: 'g1' },
    ],
  };
  const discover = (config: object) =>
    (IntuisEnergyPlatform.prototype as unknown as { discoverTargets: (h: unknown) => Array<{ target: { id: string; kind: string }; name: string; model: string; meter?: boolean }> }).discoverTargets.call(
      Object.assign(Object.create(IntuisEnergyPlatform.prototype), { config, debug() {}, log: { warn() {} } }),
      home,
    );
  const all = discover({});
  assert.deepEqual(all.map((t) => [t.target.kind, t.target.id, t.name, t.model, t.meter === true]), [
    ['room', 'r1', 'Salon', 'Radiator', false],
    ['module', 'w1', '300L', 'Water heater', false],
    ['module', 't1', 'Home meter', 'Meter manager', true],
  ]);
  assert.equal(discover({ exposeMeter: false }).some((t) => t.meter), false);
});

test('meter power is averaged over several slots, so whole-kWh steps do not read as 1 kW jumps', () => {
  const step = 3600;
  const t = new EnergyTracker(undefined, 48 * step);
  const now = 100 * step + 60;
  // Whole kWh per hour, as the meter manager reports them; slot 96 is missing (counts as 0).
  const samples = [{ start: 95 * step, wh: 9000 }, { start: 97 * step, wh: 2000 }, { start: 98 * step, wh: 1000 }, { start: 99 * step, wh: 1000 }];
  assert.equal(t.apply(samples, step, now).latestPowerW, 1000);
  assert.equal(new EnergyTracker(undefined, 48 * step).apply(samples, step, now, 4).latestPowerW, 1000);
  assert.equal(new EnergyTracker(undefined, 48 * step).apply(samples, step, now, 3).latestPowerW, (4000 * 3600) / (3 * step));
  assert.equal(new EnergyTracker(undefined, 48 * step).apply(samples, step, now, 5).latestPowerW, (13000 * 3600) / (5 * step));
});

test('meter status: the tariff period of the meter manager drives the off-peak sensor', async () => {
  const { parseMeterStatus, isOffPeak } = await import('../intuisClient.js');
  const body = {
    home: {
      id: 'h1',
      modules: [
        { id: 'g1', type: 'NMG' },
        // Shape seen on a real account (battery fields ignored: the meter manager is USB powered).
        { id: 't1', type: 'NMT', current_electrical_mode: 'HC', electrical_subscription: 'hc', battery_percent: 10, power_index_hc: 41889 },
        { id: 't2', type: 'NMT', current_electrical_mode: 42, electrical_subscription: 'hc\n[Intuis] fake log line', power_index_hp: '12\nx', power_index_hc: -1 },
      ],
    },
  };
  const status = parseMeterStatus(body);
  assert.deepEqual(status.get('t1'), { mode: 'hc', subscription: 'hc', indexPeak: undefined, indexOffPeak: 41889 });
  assert.deepEqual(status.get('t2'), { mode: undefined, subscription: undefined, indexPeak: undefined, indexOffPeak: undefined });
  assert.equal(status.has('g1'), false);
  assert.equal(isOffPeak('hc'), true);
  assert.equal(isOffPeak('hp'), false);
  assert.equal(isOffPeak('default'), undefined);
  assert.equal(isOffPeak(undefined), undefined);
  assert.equal(parseMeterStatus(null).size, 0);
});

test('cloud text is cleaned before it reaches logs or Apple Home', async () => {
  const { cleanText, parseMeterStatus } = await import('../intuisClient.js');
  assert.equal(cleanText('Salon\n[Intuis Energy] fake line'), 'Salon [Intuis Energy] fake line');
  assert.equal(cleanText('\u001b[31mRed\u001b[0m'), '[31mRed [0m');
  assert.equal(cleanText('Chambre d\'amis'), 'Chambre d\'amis');
  assert.equal(cleanText('x'.repeat(100)).length, 64);
  assert.equal(parseMeterStatus({ home: { modules: [{ id: 'a\nb', type: 'NMT', current_electrical_mode: 'hc' }] } }).size, 0);
});

test('parseMeasures ignores slots before 1970 (found by fuzzing: {"-1":[0]})', () => {
  assert.deepEqual(parseMeasures({ '-1': [0, null, null, null], '3600': [5, null, null, null] }, 300), [{ start: 3600, wh: 5 }]);
  assert.deepEqual(parseMeasures([{ beg_time: -3600, step_time: 3600, value: [[1], [2]] }], 3600), [{ start: 0, wh: 2 }]);
});

test('a refused password is sent once, not once per room: the Intuis account cannot get locked by a poll', async () => {
  let passwordLogins = 0;
  let first = true;
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith('/oauth2/token')) {
      const params = new URLSearchParams(String(init?.body));
      if (params.get('grant_type') === 'password') {
        passwordLogins++;
      }
      if (first) {
        first = false;
        // A token that expires at once, so the next call has to log in again.
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 0 }), { status: 200 });
      }
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const client = new IntuisClient({ username: 'u', password: 'p', log, fetchImpl });
  await client.login();
  // Force the expiry (the lifetime is clamped to a sane minimum).
  (client as unknown as { expiresAt: number }).expiresAt = 0;
  for (let room = 0; room < 10; room++) {
    await assert.rejects(client.getRoomEnergy('h1', `r${room}`, '1hour', 0, 3600), /Authentication refused \(HTTP 400\)/);
  }
  assert.equal(passwordLogins, 2);
});

test('cloud error messages are cleaned before they reach the log', async () => {
  const fetchImpl = (async (url: string | URL) => {
    if (String(url).endsWith('/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: 9, message: 'bad\n[Homebridge] forged line' } }), { status: 400 });
  }) as typeof fetch;
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const client = new IntuisClient({ username: 'u', password: 'p', log, fetchImpl });
  await assert.rejects(client.getHomes(), (error: Error) => !/[\n\r]/.test(error.message) && error.message.includes('forged line'));
});

test('a damaged state file never makes the counter NaN or negative', () => {
  const tracker = new EnergyTracker({ baseWh: 100, slots: { '3600': 50, '7200': 'x', '-1': 5, toString: 7, '10800': -3 } as never }, 86400);
  assert.equal(tracker.cumulativeWh, 150);
  assert.equal(new EnergyTracker({ baseWh: Number.NaN, slots: {} }, 86400).cumulativeWh, 0);
  assert.equal(new EnergyTracker({ baseWh: -5, slots: {} }, 86400).cumulativeWh, 0);
  assert.equal(new EnergyTracker('garbage' as never, 86400).cumulativeWh, 0);
  assert.equal(new EnergyTracker({ baseWh: 1, slots: [1, 2] as never }, 86400).cumulativeWh, 0);
});

test('only the known scales have a slot length (no inherited key such as "constructor")', () => {
  assert.equal(scaleSeconds('30min'), 1800);
  assert.equal(scaleSeconds('constructor'), 3600);
  assert.equal(scaleSeconds('__proto__'), 3600);
});
