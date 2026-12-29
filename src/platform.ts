import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { API, DynamicPlatformPlugin, Logging, MatterAccessory, PlatformAccessory, PlatformConfig } from 'homebridge';

import { EnergyTracker, type TrackerState, type TrackerUpdate } from './energyTracker.js';
import { type EnergySample, IntuisApiError, IntuisClient, type IntuisHome, isOffPeak, type MeasureTarget, type MeterStatus } from './intuisClient.js';
import { type IntuisEnergyConfig, MATTER_LABEL_MAX, PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION, SCALE_SECONDS } from './settings.js';

/** getroommeasure error: "There is no relay thermostat device in this room". */
const NO_MEASURE_DEVICE_CODE = 21;
/** A power older than this is not shown (W would no longer mean anything). */
const POWER_MAX_AGE_SECONDS = 24 * 3600;
const RADIATOR_TYPES = new Set(['NMH', 'NMR']);
const WATER_HEATER_TYPES = new Set(['NMW']);
/** "Manager compteur": the meter manager / load shedder installed at the electricity meter. */
const METER_TYPES = new Set(['NMT']);

/** A device to publish: what to measure, its name, its model, and whether it is the whole-home meter. */
interface Target {
  target: MeasureTarget;
  name: string;
  model: string;
  meter?: boolean;
}

interface DeviceContext {
  kind: MeasureTarget['kind'];
  id: string;
  homeId: string;
}

interface Device {
  uuid: string;
  name: string;
  target: MeasureTarget;
  tracker: EnergyTracker;
  /** True until the first state has been pushed since startup. */
  fresh: boolean;
  /** The whole-home meter: it counts whole kWh, so its power is averaged over several hours. */
  meter: boolean;
  accessory: MatterAccessory<DeviceContext>;
}

/** The answer of an energy read: the samples by target id, and the targets that could not be read. */
interface EnergyRead {
  samples: Map<string, EnergySample[]>;
  failed: Set<string>;
  /** Why a target could not be read (the last reason). */
  error?: unknown;
}

/** Hours the meter's average power covers: whole-kWh steps make a 1 h average jump by 1 kW. */
const METER_POWER_HOURS = 4;
/** Delays before retrying a failed startup (cloud down, no network yet): 1, 5, 15, then every 30 min. */
const STARTUP_RETRY_MINUTES = [1, 5, 15, 30];
/** A refused login (wrong password) is retried rarely, so the Intuis account is never locked by retries. */
const AUTH_RETRY_MINUTES = 60;
/** The tariff period is one small status read, so it is followed more closely than the energy. */
const OFF_PEAK_POLL_MINUTES = 5;
/** How often the rooms and devices of the account are read again. */
const HOME_REFRESH_SECONDS = 24 * 3600;
/** A device whose last successful read is older than this is read again from where it was left. */
const CATCH_UP_AFTER_SECONDS = 3600;
/** Longest break that is caught up. */
export const CATCH_UP_MAX_SECONDS = 30 * 24 * 3600;
/** The cloud answers at most 1024 points per device and call. */
const MAX_SLOTS_PER_CALL = 1000;

export class IntuisEnergyPlatform implements DynamicPlatformPlugin {
  private readonly config: IntuisEnergyConfig;
  private readonly cached = new Map<string, MatterAccessory>();
  private readonly devices = new Map<string, Device>();
  /** The off-peak contact sensor, when published: its UUID and the meter manager it follows. */
  private offPeak?: { uuid: string; meterId: string; name: string; last?: boolean; busy?: boolean; failing?: boolean; index?: string; accessory?: MatterAccessory<DeviceContext> };
  /** Published before, but missing from the account at startup: kept until a second read a day later confirms it. */
  private readonly missing = new Map<string, { accessory: MatterAccessory; state?: TrackerState }>();
  private readonly noMeasureRooms = new Set<string>();
  private client?: IntuisClient;
  private home?: IntuisHome;
  private homeReadAt = 0;
  private timer?: NodeJS.Timeout;
  private offPeakTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private startAttempts = 0;
  private stopped = false;
  private polling = false;
  /** True while energy reads fail: an outage is worth one warning, not one per poll. */
  private energyFailing = false;
  private readonly statePath: string;
  private readonly scale: string;
  private readonly step: number;
  private readonly lookbackSeconds: number;
  /** How long a slot stays open to late revisions: the period read at each poll, with a margin for slot alignment. */
  private readonly windowSeconds: number;

  constructor(
    private readonly log: Logging,
    config: PlatformConfig,
    private readonly api: API,
  ) {
    this.config = sanitizeConfig(config);
    this.scale = this.config.scale && SCALE_SECONDS[this.config.scale] ? this.config.scale : '1hour';
    this.step = SCALE_SECONDS[this.scale];
    this.lookbackSeconds = Math.min(Math.max(this.config.lookbackHours ?? 36, 2), 72) * 3600;
    this.windowSeconds = this.lookbackSeconds + 2 * this.step;
    this.statePath = path.join(api.user.storagePath(), 'intuis-energy.json');

    api.on('didFinishLaunching', () => void this.launch());
    api.on('shutdown', () => {
      this.stopped = true;
      clearTimeout(this.retryTimer);
      clearInterval(this.timer);
      clearInterval(this.offPeakTimer);
    });
  }

  /** HAP accessories: this plugin publishes none. */
  configureAccessory(_accessory: PlatformAccessory): void {
    // Nothing to restore.
  }

  configureMatterAccessory(accessory: MatterAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  private debug(message: string, ...args: unknown[]): void {
    if (this.config.debug) {
      this.log.info(`[debug] ${message}`, ...args);
    } else {
      this.log.debug(message, ...args);
    }
  }

  /** Starts the plugin; never throws. A failed startup is retried later instead of leaving the plugin idle. */
  private async launch(): Promise<void> {
    try {
      await this.start();
    } catch (error) {
      if (this.stopped) {
        return;
      }
      const refused = error instanceof IntuisApiError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 429;
      const minutes = refused ? AUTH_RETRY_MINUTES : STARTUP_RETRY_MINUTES[Math.min(this.startAttempts, STARTUP_RETRY_MINUTES.length - 1)];
      this.startAttempts++;
      this.log.error(`Startup failed: ${errorMessage(error)}. Retrying in ${minutes} min.` + (refused ? ` ${this.refusedHint(error as IntuisApiError)}` : ''));
      this.retryTimer = setTimeout(() => void this.launch(), minutes * 60_000);
      this.retryTimer.unref?.();
    }
  }

  /** What to do about a refused sign-in: the app's client ID/secret, or the user's credentials. */
  private refusedHint(error: IntuisApiError): string {
    if (error.oauthError === 'invalid_client' || error.oauthError === 'unauthorized_client') {
      return this.config.clientId || this.config.clientSecret
        ? 'Check the Client ID and Client secret in the advanced settings, or leave them empty to use the built-in ones.'
        : 'The plugin signs in with the client ID and secret of the Intuis Connect app, and Intuis seems to have changed them. ' +
            'Update the plugin, or set the new values as Client ID and Client secret in the advanced settings. Your password is not the problem.';
    }
    return 'Check the username and password in the plugin settings.';
  }

  private async start(): Promise<void> {
    if (!this.config.username || !this.config.password) {
      this.log.error('Missing "username" or "password" in config.');
      return;
    }
    if (!this.api.isMatterEnabled() || !this.api.matter) {
      this.log.error(
        'Matter is not enabled on this bridge. Enable Matter on the bridge (or child bridge) running this plugin, ' +
          'then restart Homebridge. This plugin publishes energy over Matter only.',
      );
      return;
    }

    // A retried startup begins from scratch.
    this.devices.clear();
    this.missing.clear();
    this.offPeak = undefined;
    this.client = new IntuisClient({
      username: this.config.username,
      password: this.config.password,
      clientId: this.config.clientId,
      clientSecret: this.config.clientSecret,
      log: this.log,
    });

    await this.client.login();
    const homes = await this.client.getHomes();
    if (homes.length === 0) {
      // An incomplete cloud answer looks the same as an empty account: try again later.
      throw new Error('No home found on this Intuis account');
    }
    const home = this.config.homeId ? homes.find((h) => h.id === this.config.homeId) : homes[0];
    if (!home) {
      this.log.error(`Home ${this.config.homeId} not found. Homes on this account: ${homes.map((h) => `${h.name} (${h.id})`).join(', ')}`);
      return;
    }
    if (homes.length > 1 && !this.config.homeId) {
      this.log.warn(`Several homes on this account, using "${home.name}". Set homeId to pick another one.`);
    }
    this.home = home;
    this.homeReadAt = unixNow();
    this.log.info(`Home "${home.name}" (homeId ${home.id}), read-only Intuis connection.`);

    const saved = await this.loadState();
    const targets = this.discoverTargets(home);
    const offPeak = await this.discoverOffPeak(home);
    await this.registerAccessories(home, targets, saved, offPeak);

    const minutes = Math.max(this.config.pollInterval ?? 15, 5);
    await this.poll();
    await this.pollOffPeak();
    if (this.stopped) {
      return;
    }
    this.timer = setInterval(() => void this.refreshHome().then(() => this.poll()), minutes * 60_000);
    if (this.offPeak) {
      this.startOffPeakTimer();
    }
    this.log.info(`Reading energy every ${minutes} min (scale ${this.scale}, ${this.devices.size} device(s)).`);
  }

  /** One device per heated room, one per water heater module, and the whole-home meter. */
  private discoverTargets(home: IntuisHome): Array<Target> {
    const modulesById = new Map(home.modules.map((m) => [m.id, m]));
    const gateway = home.modules.find((m) => m.type === 'NMG')?.id;
    const prefix = this.config.namePrefix ?? '';
    const result: Array<Target> = [];
    const excludedModules = new Set<string>();

    for (const room of home.rooms) {
      if (this.isExcluded(room)) {
        this.debug(`Room excluded: ${room.name}`);
        room.moduleIds.forEach((id) => excludedModules.add(id));
        continue;
      }
      const modules = room.moduleIds.map((id) => modulesById.get(id)).filter((m) => m !== undefined);
      const radiators = modules.filter((m) => RADIATOR_TYPES.has(m.type));
      for (const heater of modules.filter((m) => WATER_HEATER_TYPES.has(m.type))) {
        const bridge = heater.bridge ?? gateway;
        if (!bridge) {
          continue;
        }
        result.push({
          target: { kind: 'module', id: heater.id, bridge },
          name: `${prefix}${heater.name || 'Water heater'}`,
          model: 'Water heater',
        });
      }
      if (radiators.length === 0) {
        continue;
      }
      const bridge = radiators.find((m) => m.bridge)?.bridge ?? gateway;
      if (!bridge) {
        this.log.warn(`Room ${room.name}: no gateway found, skipped.`);
        continue;
      }
      result.push({
        target: { kind: 'room', id: room.id, bridge },
        name: `${prefix}${room.name}`,
        model: radiators.length > 1 ? `Radiators (${radiators.length})` : 'Radiator',
      });
    }

    // A water heater whose module is not listed in any room.
    for (const heater of home.modules.filter((m) => WATER_HEATER_TYPES.has(m.type))) {
      if (!excludedModules.has(heater.id) && !result.some((r) => r.target.id === heater.id) && (heater.bridge ?? gateway)) {
        result.push({ target: { kind: 'module', id: heater.id, bridge: (heater.bridge ?? gateway)! }, name: `${prefix}${heater.name || 'Water heater'}`, model: 'Water heater' });
      }
    }
    // The meter manager measures the whole home (Apple Home shows it as the home's meter).
    if (this.config.exposeMeter !== false) {
      for (const meter of home.modules.filter((m) => METER_TYPES.has(m.type))) {
        const bridge = meter.bridge ?? gateway;
        if (bridge) {
          result.push({ target: { kind: 'module', id: meter.id, bridge }, name: `${prefix}${meter.name && meter.name !== meter.id ? meter.name : 'Home meter'}`, model: 'Meter manager', meter: true });
        }
      }
    }
    return result;
  }

  /** The meter manager whose tariff period drives the off-peak sensor, if any and if it reports one. */
  private async discoverOffPeak(home: IntuisHome): Promise<{ meterId: string; offPeak?: boolean } | undefined> {
    const meter = home.modules.find((m) => m.type === 'NMT');
    if (this.config.exposeOffPeak === false || !meter) {
      return undefined;
    }
    try {
      const status = (await this.client!.getMeterStatus(home.id)).get(meter.id);
      const offPeak = isOffPeak(status?.mode);
      if (offPeak !== undefined) {
        return { meterId: meter.id, offPeak };
      }
      // A meter left out of the answer, or listed without its tariff (gateway offline, after a power cut), says nothing
      // about the contract: a sensor already in Apple Home is kept, and the period is read again at the next poll.
      if (!hasNoPeriod(status) && (status === undefined || this.cached.has(this.offPeakUuid(home, meter.id)))) {
        this.log.warn('The meter manager did not report its tariff period, the off-peak sensor keeps its last state until the next read.');
        return { meterId: meter.id };
      }
      this.log.info(`Meter manager: no peak/off-peak period reported (subscription ${status?.subscription ?? 'unknown'}), no off-peak sensor.`);
      return undefined;
    } catch (error) {
      // Keep the sensor (and the user's automations on it): its state is read again at the next poll.
      this.log.warn('Meter status read failed, the off-peak sensor keeps its last state until the next read:', errorMessage(error));
      return { meterId: meter.id };
    }
  }

  private startOffPeakTimer(): void {
    clearInterval(this.offPeakTimer);
    this.offPeakTimer = setInterval(() => void this.pollOffPeak(), OFF_PEAK_POLL_MINUTES * 60_000);
  }

  /**
   * Once a day, reads the rooms and devices of the account again: a new one is published and a renamed one gets its new
   * name, without a restart. Never throws. Only a device already missing at startup, a day or more before, is removed:
   * one incomplete cloud answer must not delete an accessory, with its room and automations in Apple Home.
   */
  private async refreshHome(): Promise<void> {
    const now = unixNow();
    if (!this.client || !this.home || now - this.homeReadAt < HOME_REFRESH_SECONDS) {
      return;
    }
    // Set first: a failed read is tried again the next day, and two refreshes never overlap.
    this.homeReadAt = now;
    try {
      const homeId = this.home.id;
      const home = (await this.client.getHomes()).find((h) => h.id === homeId);
      if (!home || this.stopped) {
        return;
      }
      const matter = this.api.matter!;
      const added: Device[] = [];
      const renamed: Device[] = [];
      for (const target of this.discoverTargets(home)) {
        const uuid = this.uuidOf(home, target);
        const device = this.createDevice(home, target, this.missing.get(uuid)?.state);
        const known = this.devices.get(device.uuid);
        if (!known) {
          added.push(device);
        } else if (known.name !== device.name || known.accessory.model !== device.accessory.model) {
          this.log.info(`Device updated: ${known.name} is now ${device.name} (${device.accessory.model})`);
          known.name = device.name;
          known.accessory.displayName = device.name;
          known.accessory.model = device.accessory.model;
          renamed.push(known);
        }
      }
      this.home = home;
      if (renamed.length > 0) {
        await matter.updatePlatformAccessories(renamed.map((d) => d.accessory));
      }
      if (added.length > 0) {
        await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added.map((d) => d.accessory));
        for (const device of added) {
          this.devices.set(device.uuid, device);
          this.log.info(`${this.missing.delete(device.uuid) ? 'Device back' : 'New device'}: ${device.name} (${device.accessory.model})`);
        }
      }
      // The off-peak sensor is only looked for at startup: it waits for a restart if its meter manager is back.
      const gone = [...this.missing].filter(([, { accessory }]) => !home.modules.some((m) => m.id === accessory.context?.id));
      if (gone.length > 0 && home.modules.length > 0) {
        await this.removeAccessories(gone.map(([, { accessory }]) => accessory));
        gone.forEach(([uuid]) => this.missing.delete(uuid));
      }
    } catch (error) {
      this.log.warn('Reading the rooms and devices again failed, next try in 24 h:', errorMessage(error));
    }
  }

  /** Apple Home knows an accessory, its room and its automations by this id: never change how it is made. */
  private uuidOf(home: IntuisHome, { target }: Target): string {
    return this.api.matter!.uuid.generate(`${PLUGIN_NAME}:${home.id}:${target.kind}:${target.id}`);
  }

  private offPeakUuid(home: IntuisHome, meterId: string): string {
    return this.api.matter!.uuid.generate(`${PLUGIN_NAME}:${home.id}:offpeak:${meterId}`);
  }

  private async removeAccessories(accessories: MatterAccessory[]): Promise<void> {
    this.log.info(`Removing ${accessories.length} device(s) no longer on the account: ${accessories.map((a) => a.displayName).join(', ')}`);
    await this.api.matter!.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
  }

  /** True when the settings or the meter's own answer explain why an accessory is no longer published. */
  private isUnwanted(accessory: MatterAccessory, home: IntuisHome): boolean {
    const context = accessory.context as Partial<DeviceContext> | undefined;
    if (!context?.id || (this.config.homeId && context.homeId !== home.id)) {
      return true;
    }
    if (home.rooms.some((r) => r.id === context.id && this.isExcluded(r))) {
      return true;
    }
    const module = home.modules.find((m) => m.id === context.id);
    if (!module) {
      return false;
    }
    // Still on the account, so it was left out on purpose: excluded, turned off, or no peak/off-peak period.
    // Except a device that cannot be measured because its gateway is missing from the answer.
    const hasGateway = module.bridge !== undefined || home.modules.some((m) => m.type === 'NMG');
    return hasGateway || accessory.UUID === this.offPeakUuid(home, module.id);
  }

  private isExcluded(room: { id: string; name: string }): boolean {
    const excluded = (this.config.excludeRooms ?? []).map((s) => s.trim().toLowerCase());
    return excluded.includes(room.name.toLowerCase()) || excluded.includes(room.id);
  }

  /** A device and its Matter accessory, not registered yet. */
  private createDevice(home: IntuisHome, wanted: Target, saved?: TrackerState): Device {
    const { target, name, model, meter } = wanted;
    const matter = this.api.matter!;
    const uuid = this.uuidOf(home, wanted);
    const tracker = new EnergyTracker(saved, this.windowSeconds);
    const displayName = name.length > MATTER_LABEL_MAX ? name.slice(0, MATTER_LABEL_MAX).trimEnd() : name;
    const clusters: MatterAccessory['clusters'] = {
      electricalEnergyMeasurement: {
        cumulativeEnergyImported: { energy: toMilli(tracker.cumulativeWh) },
        // Declaring it at registration turns on the PeriodicEnergy feature.
        periodicEnergyImported: { energy: 0 },
      },
    };
    // The ElectricalMeter device type requires the power cluster, even when no power is published.
    if (this.config.exposePower !== false || meter) {
      clusters.electricalPowerMeasurement = { activePower: null };
    }
    const accessory: MatterAccessory<DeviceContext> = {
      UUID: uuid,
      displayName,
      // A meter is what Apple Home treats as the whole-home consumption; everything else is a partial load.
      deviceType: meter ? matter.deviceTypes.ElectricalMeter : matter.deviceTypes.ElectricalSensor,
      manufacturer: 'Intuis',
      model,
      serialNumber: target.id.slice(0, 32),
      firmwareRevision: PLUGIN_VERSION,
      context: { kind: target.kind, id: target.id, homeId: home.id },
      clusters,
    };
    return { uuid, name: displayName, target, tracker, fresh: true, meter: meter === true, accessory };
  }

  private async registerAccessories(
    home: IntuisHome,
    targets: Array<Target>,
    saved: Record<string, TrackerState>,
    offPeak?: { meterId: string; offPeak?: boolean },
  ): Promise<void> {
    const matter = this.api.matter!;
    const accessories: MatterAccessory<DeviceContext>[] = [];

    for (const target of targets) {
      const device = this.createDevice(home, target, saved[this.uuidOf(home, target)]);
      this.devices.set(device.uuid, device);
      accessories.push(device.accessory);
      this.log.info(`Device: ${device.name} (${device.accessory.model})`);
    }

    if (offPeak) {
      const uuid = this.offPeakUuid(home, offPeak.meterId);
      const name = `${this.config.namePrefix ?? ''}Off-peak hours`.slice(0, MATTER_LABEL_MAX).trimEnd();
      // Unknown period (status read failed): start from the state Home last saw, read again at the next poll.
      const state = offPeak.offPeak ?? cachedBoolean(this.cached.get(uuid)) ?? false;
      this.offPeak = { uuid, meterId: offPeak.meterId, name, last: offPeak.offPeak };
      const accessory: MatterAccessory<DeviceContext> = {
        UUID: uuid,
        displayName: name,
        // Closed (contact) during off-peak hours, open during peak hours: usable as an automation trigger.
        deviceType: matter.deviceTypes.ContactSensor,
        manufacturer: 'Intuis',
        model: 'Off-peak hours',
        serialNumber: `${offPeak.meterId}`.slice(0, 32),
        firmwareRevision: PLUGIN_VERSION,
        context: { kind: 'module', id: offPeak.meterId, homeId: home.id },
        clusters: { booleanState: { stateValue: state } },
      };
      this.offPeak.accessory = accessory;
      accessories.push(accessory);
      this.log.info(`Device: ${name} (now ${offPeak.offPeak === undefined ? 'unknown, read again later' : offPeak.offPeak ? 'off-peak' : 'peak'})`);
    }

    // Registering a cached accessory again rebuilds it and keeps its Matter identity.
    if (accessories.length > 0) {
      await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
    }
    const stale = [...this.cached.values()].filter((a) => !this.devices.has(a.UUID) && a.UUID !== this.offPeak?.uuid);
    const unwanted = stale.filter((a) => this.isUnwanted(a, home));
    if (unwanted.length > 0) {
      await this.removeAccessories(unwanted);
    }
    for (const accessory of stale.filter((a) => !unwanted.includes(a))) {
      this.missing.set(accessory.UUID, { accessory, state: saved[accessory.UUID] });
    }
    if (this.missing.size > 0) {
      const names = [...this.missing.values()].map(({ accessory }) => accessory.displayName).join(', ');
      this.log.warn(`Missing from the Intuis account: ${names}. Kept in Apple Home for now, removed if still missing in 24 h.`);
    }
  }

  /** Reads a period of any length, in as many calls as the cloud's limit needs. A target must be read in full to count. */
  private async readEnergy(targets: MeasureTarget[], begin: number, end: number): Promise<EnergyRead> {
    const samples = new Map<string, EnergySample[]>();
    const failed = new Set<string>();
    let error: unknown;
    const span = MAX_SLOTS_PER_CALL * this.step;
    for (let from = begin; from < end && !this.stopped; from += span) {
      const wanted = targets.filter((t) => !failed.has(t.id));
      if (wanted.length === 0) {
        break;
      }
      const part = await this.fetchSamples(wanted, from, Math.min(from + span, end));
      part.failed.forEach((id) => failed.add(id));
      error = part.error ?? error;
      for (const [id, found] of part.samples) {
        samples.set(id, [...(samples.get(id) ?? []), ...found]);
      }
    }
    if (this.stopped) {
      targets.forEach((t) => failed.add(t.id));
    }
    return { samples, failed, error };
  }

  private async fetchSamples(targets: MeasureTarget[], begin: number, end: number): Promise<EnergyRead> {
    const client = this.client!;
    const homeId = this.home!.id;
    let result = new Map<string, EnergySample[]>();
    const failed = new Set<string>();
    let reason: unknown;
    try {
      result = await client.getHomeEnergy(homeId, targets, this.scale, begin, end);
    } catch (error) {
      this.debug('gethomemeasure failed, falling back to one room per call:', errorMessage(error));
      targets.filter((t) => t.kind === 'module').forEach((t) => failed.add(t.id));
      reason = error;
    }
    // Fallback, one room per call. A water heater only answers at module level (above).
    for (const target of targets) {
      if (target.kind !== 'room' || result.has(target.id) || this.noMeasureRooms.has(target.id)) {
        continue;
      }
      try {
        const samples = await client.getRoomEnergy(homeId, target.id, this.scale, begin, end);
        if (samples.length > 0) {
          result.set(target.id, samples);
        }
      } catch (error) {
        if (error instanceof IntuisApiError && error.code === NO_MEASURE_DEVICE_CODE) {
          const name = [...this.devices.values()].find((d) => d.target.id === target.id)?.name ?? target.id;
          this.log.warn(`${name}: Intuis has no measuring device in this room, it will no longer be queried.`);
          this.noMeasureRooms.add(target.id);
        } else {
          this.debug(`getroommeasure ${target.id} :`, errorMessage(error));
          failed.add(target.id);
          reason = error;
        }
      }
    }
    return { samples: result, failed, error: failed.size > 0 ? reason : undefined };
  }

  private async poll(): Promise<void> {
    if (this.polling || !this.client || !this.home) {
      return;
    }
    this.polling = true;
    try {
      const now = unixNow();
      const align = (time: number) => Math.floor(time / this.step) * this.step;
      const devices = [...this.devices.values()];
      // A device not read for a while (Homebridge stopped, cloud down) is read from where it was left.
      const missed = (d: Device) => now - this.windowSeconds - d.tracker.openFrom(now);
      const isLate = (d: Device) => missed(d) > CATCH_UP_AFTER_SECONDS;
      const late = devices.filter(isLate);
      const samples = new Map<string, EnergySample[]>();
      const failed = new Set<string>();
      let reason: unknown;
      const read = async (group: Device[], begin: number) => {
        if (group.length === 0) {
          return;
        }
        const part = await this.readEnergy(group.map((d) => d.target), align(begin), now);
        part.samples.forEach((found, id) => samples.set(id, found));
        part.failed.forEach((id) => failed.add(id));
        reason = part.error ?? reason;
      };
      await read(devices.filter((d) => !isLate(d)), now - this.lookbackSeconds);
      const catchUpFrom = Math.max(Math.min(...late.map((d) => d.tracker.openFrom(now))), now - CATCH_UP_MAX_SECONDS);
      await read(late, catchUpFrom);
      if (this.stopped) {
        return;
      }
      if (failed.size > 0 && !this.energyFailing) {
        this.log.warn(`Energy read failed for ${failed.size} of ${devices.length} device(s), next try at the next poll:`, errorMessage(reason));
      }
      this.energyFailing = failed.size > 0;
      // Only a break longer than the usual window is worth a line: a shorter one never lost anything.
      if (late.some((d) => missed(d) > this.lookbackSeconds && !failed.has(d.target.id))) {
        this.log.info(`Catching up after a long break: energy read again from ${new Date(catchUpFrom * 1000).toISOString()}.`);
      }
      const matter = this.api.matter!;

      for (const device of devices) {
        const found = samples.get(device.target.id) ?? [];
        const powerSlots = device.meter ? Math.ceil((METER_POWER_HOURS * 3600) / this.step) : 1;
        // A failed read leaves the tracker as it was: the next one starts again from the last success.
        const update: TrackerUpdate = failed.has(device.target.id)
          ? { cumulativeWh: device.tracker.cumulativeWh, deltaWh: 0 }
          : device.tracker.apply(found, this.step, now, powerSlots);
        const latest = update.latestSlotStart === undefined ? 'none' : new Date(update.latestSlotStart * 1000).toISOString();
        this.debug(
          `${device.name}: ${failed.has(device.target.id) ? 'read failed' : `${found.length} slot(s)`}, +${update.deltaWh.toFixed(0)} Wh, ` +
            `total ${(update.cumulativeWh / 1000).toFixed(3)} kWh, latest slot ${latest}`,
        );

        if (update.deltaWh > 0 || device.fresh) {
          const energy: Record<string, unknown> = {
            cumulativeEnergyImported: { energy: toMilli(update.cumulativeWh), endTimestamp: update.periodEnd ?? now },
          };
          if (update.deltaWh > 0 && update.periodStart !== undefined && update.periodEnd !== undefined) {
            energy.periodicEnergyImported = {
              energy: toMilli(update.deltaWh),
              startTimestamp: update.periodStart,
              endTimestamp: update.periodEnd,
            };
          }
          await matter.updateAccessoryState(device.uuid, 'electricalEnergyMeasurement', energy);
        }

        if (this.config.exposePower !== false) {
          const recent = update.latestSlotStart !== undefined && now - update.latestSlotStart <= POWER_MAX_AGE_SECONDS;
          const activePower = recent && update.latestPowerW !== undefined ? toMilli(update.latestPowerW) : null;
          await matter.updateAccessoryState(device.uuid, 'electricalPowerMeasurement', { activePower });
        }
        device.fresh = false;
      }
      await this.saveState();
    } catch (error) {
      this.log.warn('Energy read failed:', errorMessage(error));
    } finally {
      this.polling = false;
    }
  }

  /** Follows the tariff period of the meter manager. Read-only; a failure keeps the last state. */
  private async pollOffPeak(): Promise<void> {
    const sensor = this.offPeak;
    // One read at a time, even if a slow cloud makes two polls overlap.
    if (!sensor || sensor.busy || !this.client || !this.home) {
      return;
    }
    sensor.busy = true;
    try {
      const status = (await this.client.getMeterStatus(this.home.id)).get(sensor.meterId);
      sensor.failing = false;
      this.logMeterIndex(sensor, status);
      const offPeak = isOffPeak(status?.mode);
      if (sensor.last === undefined && status !== undefined && hasNoPeriod(status)) {
        // Kept at startup because the period was unknown, but the meter reports no peak/off-peak period: the sensor has no use.
        this.offPeak = undefined;
        clearInterval(this.offPeakTimer);
        this.log.info(`Meter manager: no peak/off-peak period reported (subscription ${status.subscription ?? 'unknown'}), removing the off-peak sensor.`);
        if (sensor.accessory) {
          await this.api.matter!.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [sensor.accessory]);
        }
        return;
      }
      if (offPeak === undefined || offPeak === sensor.last) {
        return;
      }
      sensor.last = offPeak;
      await this.api.matter!.updateAccessoryState(sensor.uuid, 'booleanState', { stateValue: offPeak });
      this.log.info(`${sensor.name}: ${offPeak ? 'off-peak' : 'peak'} period started.`);
    } catch (error) {
      // Read every few minutes: an outage is worth one warning, not one per read.
      if (sensor.failing) {
        this.debug('Meter status read failed:', errorMessage(error));
      } else {
        this.log.warn('Meter status read failed:', errorMessage(error));
      }
      sensor.failing = true;
    } finally {
      sensor.busy = false;
    }
  }

  /** Debug only: when the meter's own indexes move, to compare them with the energy measures, which arrive hours late. */
  private logMeterIndex(sensor: { index?: string }, status: MeterStatus | undefined): void {
    const text = `peak ${status?.indexPeak ?? 'none'}, off-peak ${status?.indexOffPeak ?? 'none'}`;
    if (text !== sensor.index) {
      sensor.index = text;
      this.debug(`Meter index: ${text}`);
    }
  }

  private async loadState(): Promise<Record<string, TrackerState>> {
    try {
      const raw = JSON.parse(await fs.readFile(this.statePath, 'utf8')) as unknown;
      return typeof raw === 'object' && raw !== null ? (raw as Record<string, TrackerState>) : {};
    } catch {
      return {};
    }
  }

  private async saveState(): Promise<void> {
    const data: Record<string, TrackerState> = {};
    for (const device of this.devices.values()) {
      data[device.uuid] = device.tracker.snapshot;
    }
    for (const [uuid, { state }] of this.missing) {
      if (state) {
        data[uuid] = state;
      }
    }
    const tmp = `${this.statePath}.tmp`;
    // Readable by the Homebridge user only (it holds consumption history, no credential).
    await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await fs.rename(tmp, this.statePath);
  }
}

/** Keeps only the expected keys with the expected types; anything else is dropped. */
export function sanitizeConfig(raw: PlatformConfig): IntuisEnergyConfig {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  const num = (v: unknown, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : undefined);
  const scale = raw.scale === '5min' || raw.scale === '30min' || raw.scale === '1hour' ? raw.scale : undefined;
  return {
    platform: String(raw.platform),
    name: str(raw.name),
    username: str(raw.username),
    // A password is kept as typed (spaces included).
    password: typeof raw.password === 'string' && raw.password !== '' ? raw.password : undefined,
    homeId: str(raw.homeId),
    pollInterval: num(raw.pollInterval, 5, 1440),
    scale,
    lookbackHours: num(raw.lookbackHours, 2, 72),
    exposePower: typeof raw.exposePower === 'boolean' ? raw.exposePower : undefined,
    exposeMeter: typeof raw.exposeMeter === 'boolean' ? raw.exposeMeter : undefined,
    exposeOffPeak: typeof raw.exposeOffPeak === 'boolean' ? raw.exposeOffPeak : undefined,
    excludeRooms: Array.isArray(raw.excludeRooms) ? raw.excludeRooms.filter((r): r is string => typeof r === 'string') : undefined,
    namePrefix: typeof raw.namePrefix === 'string' ? raw.namePrefix.slice(0, 16) : undefined,
    clientId: str(raw.clientId),
    clientSecret: str(raw.clientSecret),
    debug: raw.debug === true,
  };
}

const unixNow = () => Math.floor(Date.now() / 1000);

/** Matter electrical attributes are in milli-units (mW, mWh). */
const toMilli = (value: number) => Math.round(value * 1000);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * True when the meter manager clearly has no peak/off-peak period: it names another period or another subscription.
 * No status, or a status without these fields, proves nothing.
 */
function hasNoPeriod(status: MeterStatus | undefined): boolean {
  if (!status || isOffPeak(status.mode) !== undefined) {
    return false;
  }
  return status.mode !== undefined || (status.subscription !== undefined && status.subscription !== 'hc');
}

/** The contact state a cached off-peak sensor last had, if Homebridge restored it. */
function cachedBoolean(accessory: MatterAccessory | undefined): boolean | undefined {
  const value = (accessory?.clusters as { booleanState?: { stateValue?: unknown } } | undefined)?.booleanState?.stateValue;
  return typeof value === 'boolean' ? value : undefined;
}
