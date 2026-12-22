#!/usr/bin/env node
/**
 * Quick check of an Intuis account, without Homebridge:
 *   INTUIS_USERNAME=... INTUIS_PASSWORD=... npx intuis-energy-probe [scale]
 * Lists the homes, rooms and modules, then the energy of the last 24 hours.
 * Prints no token or password; ids are shown so they can be used in the config.
 */
import { IntuisClient, type MeasureTarget } from './intuisClient.js';
import { SCALE_SECONDS } from './settings.js';

const username = process.env.INTUIS_USERNAME;
const password = process.env.INTUIS_PASSWORD;
const scale = process.argv[2] && Object.hasOwn(SCALE_SECONDS, process.argv[2]) ? process.argv[2] : '1hour';

if (!username || !password) {
  console.error('Usage: INTUIS_USERNAME=email INTUIS_PASSWORD=password intuis-energy-probe [5min|30min|1hour]');
  process.exit(1);
}

const log = { debug: () => {}, info: console.log, warn: console.warn, error: console.error };
const client = new IntuisClient({ username, password, log });

try {
  await client.login();
  console.log('Login OK (read-only)');
  const homes = await client.getHomes();
  const end = Math.floor(Date.now() / 1000);
  const begin = end - 24 * 3600;
  for (const home of homes) {
    console.log(`\nHome "${home.name}" (homeId ${home.id}, ${home.timezone})`);
    const gateway = home.modules.find((m) => m.type === 'NMG')?.id;
    const targets: MeasureTarget[] = [];
    for (const room of home.rooms) {
      const mods = room.moduleIds.map((id) => home.modules.find((m) => m.id === id)).filter((m) => m !== undefined);
      console.log(`  Room ${room.name} (${room.id}): ${mods.map((m) => `${m.type} ${m.name}`).join(', ') || 'no module'}`);
      const bridge = mods.find((m) => m.bridge)?.bridge ?? gateway;
      if (bridge && mods.some((m) => m.type === 'NMH' || m.type === 'NMR')) {
        targets.push({ kind: 'room', id: room.id, bridge });
      }
    }
    for (const m of home.modules.filter((x) => x.type === 'NMW' || x.type === 'NMT')) {
      const bridge = m.bridge ?? gateway;
      if (bridge) {
        targets.push({ kind: 'module', id: m.id, bridge });
      }
    }
    const label = (t: MeasureTarget) =>
      t.kind === 'room' ? home.rooms.find((r) => r.id === t.id)?.name : home.modules.find((m) => m.id === t.id)?.type === 'NMT' ? 'Meter manager (whole home)' : `${home.modules.find((m) => m.id === t.id)?.name} (water heater)`;

    try {
      for (const [id, status] of await client.getMeterStatus(home.id)) {
        console.log(`  Meter manager ${id}: tariff period ${status.mode ?? 'unknown'}, subscription ${status.subscription ?? 'unknown'}, index peak ${status.indexPeak ?? 'none'} / off-peak ${status.indexOffPeak ?? 'none'}`);
      }
    } catch (error) {
      console.log(`  Meter status failed: ${(error as Error).message}`);
    }
    console.log(`\n  Energy over the last 24 h (scale ${scale}) via gethomemeasure:`);
    let byId = new Map();
    try {
      byId = await client.getHomeEnergy(home.id, targets, scale, begin, end);
    } catch (error) {
      console.log(`    failed: ${(error as Error).message}`);
    }
    for (const t of targets) {
      const samples = byId.get(t.id);
      if (samples) {
        const wh = samples.reduce((a: number, s: { wh: number }) => a + s.wh, 0);
        const last = samples[samples.length - 1];
        console.log(`    ${label(t)}: ${(wh / 1000).toFixed(3)} kWh, ${samples.length} slots, latest at ${new Date(last.start * 1000).toLocaleString()}`);
        continue;
      }
      if (t.kind !== 'room') {
        console.log(`    ${label(t)}: no data`);
        continue;
      }
      try {
        const room = await client.getRoomEnergy(home.id, t.id, scale, begin, end);
        const wh = room.reduce((a, s) => a + s.wh, 0);
        console.log(`    ${label(t)}: ${room.length ? `${(wh / 1000).toFixed(3)} kWh via getroommeasure` : 'no data'}`);
      } catch (error) {
        console.log(`    ${label(t)}: getroommeasure failed (${(error as Error).message})`);
      }
    }
  }
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exit(1);
}
