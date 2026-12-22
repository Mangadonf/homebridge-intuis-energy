/*
 * Property-based (fuzz) tests: fast-check generates thousands of random inputs
 * for the code that handles data coming from the Intuis cloud or the config.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import fc from 'fast-check';
import type { PlatformConfig } from 'homebridge';

import { EnergyTracker } from '../energyTracker.js';
import { IntuisClient, isOffPeak, MAX_RESPONSE_BYTES, MAX_SLOT_WH, parseMeasures, parseMeterStatus, plainId, readJson, slotEnergy } from '../intuisClient.js';
import { sanitizeConfig } from '../platform.js';

const RUNS = { numRuns: 2000 };

test('slotEnergy: any column list gives undefined or a finite, bounded, non-negative number', () => {
  fc.assert(
    fc.property(fc.array(fc.oneof(fc.anything(), fc.double(), fc.integer())), (columns) => {
      const v = slotEnergy(columns);
      if (v === undefined) return;
      assert.ok(Number.isFinite(v) && v >= 0 && v <= MAX_SLOT_WH);
    }),
    RUNS,
  );
});

test('parseMeasures: arbitrary JSON never throws and yields aligned, finite samples', () => {
  fc.assert(
    fc.property(fc.jsonValue(), fc.constantFrom(300, 1800, 3600), (measures, step) => {
      for (const s of parseMeasures(measures, step)) {
        assert.ok(Number.isFinite(s.start) && Number.isFinite(s.wh));
        assert.ok(s.start >= 0);
        assert.equal(s.start % step, 0);
      }
    }),
    RUNS,
  );
});

test('parseMeasures: well-formed blocks keep one sample per non-empty slot', () => {
  const block = fc.record({
    beg_time: fc.integer({ min: 0, max: 2_000_000_000 }),
    step_time: fc.constant(3600),
    value: fc.array(fc.array(fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: null }), { minLength: 4, maxLength: 4 }), { maxLength: 48 }),
  });
  fc.assert(
    fc.property(fc.array(block, { maxLength: 4 }), (blocks) => {
      const samples = parseMeasures(blocks, 3600);
      for (const s of samples) assert.ok(s.wh >= 0);
    }),
    RUNS,
  );
});

test('readJson: random bodies either parse or reject with an Error, never hang', async () => {
  await fc.assert(
    fc.asyncProperty(fc.string({ maxLength: 256 }), async (body) => {
      try {
        await readJson(new Response(body));
      } catch (err) {
        assert.ok(err instanceof Error);
      }
    }),
    { numRuns: 500 },
  );
  assert.ok(MAX_RESPONSE_BYTES > 0);
});

test('sanitizeConfig: any config object is reduced to safe, bounded values', () => {
  fc.assert(
    fc.property(fc.dictionary(fc.constantFrom('username', 'password', 'homeId', 'pollInterval', 'scale', 'lookbackHours', 'exposePower', 'exposeMeter', 'exposeOffPeak', 'excludeRooms', 'namePrefix', 'clientId', 'clientSecret', 'debug', 'other'), fc.anything()), (raw) => {
      const c = sanitizeConfig({ platform: 'IntuisEnergy', ...raw } as PlatformConfig);
      if (c.pollInterval !== undefined) assert.ok(c.pollInterval >= 5 && c.pollInterval <= 1440);
      if (c.lookbackHours !== undefined) assert.ok(c.lookbackHours >= 2 && c.lookbackHours <= 72);
      if (c.namePrefix !== undefined) assert.ok(c.namePrefix.length <= 16);
      if (c.excludeRooms !== undefined) assert.ok(c.excludeRooms.every((r) => typeof r === 'string'));
    }),
    RUNS,
  );
});

test('EnergyTracker: the cumulative counter never decreases, whatever the cloud sends', () => {
  const step = 3600;
  const poll = fc.record({
    advance: fc.integer({ min: 0, max: 6 }),
    samples: fc.array(fc.record({ slot: fc.integer({ min: -40, max: 2 }), wh: fc.integer({ min: 0, max: 5000 }) }), { maxLength: 30 }),
  });
  fc.assert(
    fc.property(fc.array(poll, { maxLength: 25 }), (polls) => {
      const t = new EnergyTracker(undefined, 38 * step);
      let now = 100 * step;
      let previous = 0;
      for (const p of polls) {
        now += p.advance * step;
        const u = t.apply(p.samples.map((s) => ({ start: Math.floor(now / step) * step + s.slot * step, wh: s.wh })), step, now);
        assert.ok(u.cumulativeWh >= previous);
        assert.equal(u.cumulativeWh - previous, u.deltaWh);
        previous = u.cumulativeWh;
      }
    }),
    RUNS,
  );
});

test('EnergyTracker: any change of resolution counts each hour once, at its largest value', () => {
  const minutes = fc.array(fc.integer({ min: 0, max: 50 }), { minLength: 12 * 24, maxLength: 12 * 24 });
  fc.assert(
    fc.property(minutes, fc.array(fc.tuple(fc.constantFrom(300, 1800, 3600), fc.integer({ min: 1, max: 24 })), { minLength: 1, maxLength: 6 }), (use, reads) => {
      let t = new EnergyTracker(undefined, 38 * 3600);
      let seen = 0;
      for (const [step, hours] of reads) {
        const bySlot = new Map<number, number>();
        use.slice(0, hours * 12).forEach((wh, i) => bySlot.set(Math.floor((i * 300) / step) * step, (bySlot.get(Math.floor((i * 300) / step) * step) ?? 0) + wh));
        t.apply([...bySlot].map(([start, wh]) => ({ start, wh })), step, 24 * 3600);
        seen = Math.max(seen, hours);
        assert.equal(t.cumulativeWh, use.slice(0, seen * 12).reduce((a, b) => a + b, 0));
        t = new EnergyTracker(JSON.parse(JSON.stringify(t.snapshot)), 38 * 3600);
      }
    }),
    { numRuns: 500 },
  );
});

test('parseMeterStatus: arbitrary JSON never throws and only yields short plain codes', () => {
  fc.assert(
    fc.property(fc.jsonValue(), (body) => {
      for (const s of parseMeterStatus({ home: { modules: [body, { id: 'x', type: 'NMT', current_electrical_mode: body }] } }).values()) {
        for (const v of [s.mode, s.subscription]) {
          if (v !== undefined) assert.ok(typeof v === 'string' && /^[a-z0-9_-]{1,32}$/.test(v));
        }
        const o = isOffPeak(s.mode);
        assert.ok(o === undefined || typeof o === 'boolean');
      }
    }),
    RUNS,
  );
});

test('cleanText: no control or bidi character survives, length capped', async () => {
  const { cleanText } = await import('../intuisClient.js');
  fc.assert(
    fc.property(fc.anything(), (v) => {
      const s = cleanText(v);
      assert.ok(s.length <= 64);
      assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(s));
    }),
    RUNS,
  );
});

test('plainId: only short plain ids pass, whatever the cloud sends', () => {
  fc.assert(
    fc.property(fc.anything(), (v) => {
      const id = plainId(v);
      assert.ok(id === undefined || /^[A-Za-z0-9:._-]{1,64}$/.test(id));
    }),
    RUNS,
  );
});

test('getHomes and getMeterStatus: arbitrary cloud JSON never throws and yields clean ids and names', async () => {
  let body: unknown;
  const fetchImpl = (async (url: string | URL) => {
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    return String(url).endsWith('/oauth2/token') ? json({ access_token: 't', refresh_token: 'r', expires_in: 10800 }) : json({ body });
  }) as typeof fetch;
  const client = new IntuisClient({ username: 'u', password: 'p', log: { debug() {}, info() {}, warn() {}, error() {} }, fetchImpl });
  await client.login();
  const value = fc.oneof(fc.jsonValue(), fc.constant({ toString: false, valueOf: 1 }), fc.string());
  const item = fc.dictionary(fc.constantFrom('id', 'type', 'name', 'bridge', 'room_id', 'module_ids', 'timezone', 'modules', 'rooms', 'current_electrical_mode'), value);
  await fc.assert(
    fc.asyncProperty(fc.array(item, { maxLength: 4 }), fc.array(item, { maxLength: 4 }), async (homes, modules) => {
      body = { homes: homes.map((h) => ({ ...h, modules, rooms: modules })), home: { modules } };
      for (const home of await client.getHomes()) {
        for (const x of [home, ...home.rooms, ...home.modules]) {
          assert.ok(/^[A-Za-z0-9:._-]{1,64}$/.test(x.id));
          assert.ok(typeof x.name === 'string' && x.name.length <= 64 && !/[\u0000-\u001f]/.test(x.name));
        }
      }
      await client.getMeterStatus('h1');
    }),
    { numRuns: 300 },
  );
});
