import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { API, DynamicPlatformPlugin, Logging, MatterAccessory, PlatformAccessory, PlatformConfig } from 'homebridge';

import { EnergyTracker, type TrackerState } from './energyTracker.js';
import { type EnergySample, IntuisApiError, IntuisClient, type IntuisHome, type MeasureTarget } from './intuisClient.js';
import { type IntuisEnergyConfig, MATTER_LABEL_MAX, PLATFORM_NAME, PLUGIN_NAME, SCALE_SECONDS } from './settings.js';

/** getroommeasure error: "There is no relay thermostat device in this room". */
const NO_MEASURE_DEVICE_CODE = 21;
/** A power older than this is not shown (W would no longer mean anything). */
const POWER_MAX_AGE_SECONDS = 24 * 3600;
const RADIATOR_TYPES = new Set(['NMH', 'NMR']);
const WATER_HEATER_TYPES = new Set(['NMW']);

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
}

export class IntuisEnergyPlatform implements DynamicPlatformPlugin {
  private readonly config: IntuisEnergyConfig;
  private readonly cached = new Map<string, MatterAccessory>();
  private readonly devices = new Map<string, Device>();
  private readonly noMeasureRooms = new Set<string>();
  private client?: IntuisClient;
  private home?: IntuisHome;
  private timer?: NodeJS.Timeout;
  private polling = false;
  private readonly statePath: string;
  private readonly scale: string;
  private readonly step: number;
  private readonly lookbackSeconds: number;

  constructor(
    private readonly log: Logging,
    config: PlatformConfig,
    private readonly api: API,
  ) {
    this.config = sanitizeConfig(config);
    this.scale = this.config.scale && SCALE_SECONDS[this.config.scale] ? this.config.scale : '1hour';
    this.step = SCALE_SECONDS[this.scale];
    this.lookbackSeconds = Math.min(Math.max(this.config.lookbackHours ?? 36, 2), 72) * 3600;
    this.statePath = path.join(api.user.storagePath(), 'intuis-energy.json');

    api.on('didFinishLaunching', () => {
      this.start().catch((error) => this.log.error('Startup failed:', errorMessage(error)));
    });
    api.on('shutdown', () => {
      if (this.timer) {
        clearInterval(this.timer);
      }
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

  private async start(): Promise<void> {
    if (!this.config.username || !this.config.password) {
      this.log.error('Identifiant ou mot de passe Intuis manquant dans la configuration.');
      return;
    }
    if (!this.api.isMatterEnabled() || !this.api.matter) {
      this.log.error(
        'Matter n\'est pas activé sur ce bridge. Activez Matter pour le bridge (ou le child bridge) qui fait tourner ce plugin, ' +
          'puis redémarrez Homebridge. Ce plugin publie la consommation uniquement via Matter.',
      );
      return;
    }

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
      this.log.error('Aucun logement trouvé sur ce compte Intuis.');
      return;
    }
    const home = this.config.homeId ? homes.find((h) => h.id === this.config.homeId) : homes[0];
    if (!home) {
      this.log.error(`Logement ${this.config.homeId} introuvable. Logements du compte : ${homes.map((h) => `${h.name} (${h.id})`).join(', ')}`);
      return;
    }
    if (homes.length > 1 && !this.config.homeId) {
      this.log.warn(`Plusieurs logements sur le compte, « ${home.name} » est utilisé. Renseignez homeId pour en choisir un autre.`);
    }
    this.home = home;
    this.log.info(`Logement « ${home.name} » (homeId ${home.id}), connexion Intuis en lecture seule.`);

    const saved = await this.loadState();
    const targets = this.discoverTargets(home);
    await this.registerAccessories(home, targets, saved);

    const minutes = Math.max(this.config.pollInterval ?? 15, 5);
    await this.poll();
    this.timer = setInterval(() => void this.poll(), minutes * 60_000);
    this.log.info(`Relevé de la consommation toutes les ${minutes} min (pas ${this.scale}, ${this.devices.size} appareil(s)).`);
  }

  /** One device per heated room, plus one per water heater module. */
  private discoverTargets(home: IntuisHome): Array<{ target: MeasureTarget; name: string; model: string }> {
    const excluded = new Set((this.config.excludeRooms ?? []).map((s) => s.trim().toLowerCase()));
    const modulesById = new Map(home.modules.map((m) => [m.id, m]));
    const gateway = home.modules.find((m) => m.type === 'NMG')?.id;
    const prefix = this.config.namePrefix ?? '';
    const result: Array<{ target: MeasureTarget; name: string; model: string }> = [];

    for (const room of home.rooms) {
      if (excluded.has(room.name.toLowerCase()) || excluded.has(room.id)) {
        this.debug(`Pièce exclue : ${room.name}`);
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
          name: `${prefix}${heater.name || 'Chauffe-eau'}`,
          model: 'Chauffe-eau',
        });
      }
      if (radiators.length === 0) {
        continue;
      }
      const bridge = radiators.find((m) => m.bridge)?.bridge ?? gateway;
      if (!bridge) {
        this.log.warn(`Pièce ${room.name} : passerelle introuvable, ignorée.`);
        continue;
      }
      result.push({
        target: { kind: 'room', id: room.id, bridge },
        name: `${prefix}${room.name}`,
        model: radiators.length > 1 ? `Radiateurs (${radiators.length})` : 'Radiateur',
      });
    }

    // A water heater whose module is not listed in any room.
    for (const heater of home.modules.filter((m) => WATER_HEATER_TYPES.has(m.type))) {
      if (!result.some((r) => r.target.id === heater.id) && (heater.bridge ?? gateway)) {
        result.push({ target: { kind: 'module', id: heater.id, bridge: (heater.bridge ?? gateway)! }, name: `${prefix}${heater.name || 'Chauffe-eau'}`, model: 'Chauffe-eau' });
      }
    }
    return result;
  }

  private async registerAccessories(
    home: IntuisHome,
    targets: Array<{ target: MeasureTarget; name: string; model: string }>,
    saved: Record<string, TrackerState>,
  ): Promise<void> {
    const matter = this.api.matter!;
    const window = this.lookbackSeconds + 2 * this.step;
    const accessories: MatterAccessory<DeviceContext>[] = [];

    for (const { target, name, model } of targets) {
      const uuid = matter.uuid.generate(`${PLUGIN_NAME}:${home.id}:${target.kind}:${target.id}`);
      const tracker = new EnergyTracker(saved[uuid], window);
      const displayName = name.length > MATTER_LABEL_MAX ? name.slice(0, MATTER_LABEL_MAX).trimEnd() : name;
      this.devices.set(uuid, { uuid, name: displayName, target, tracker, fresh: true });

      const clusters: MatterAccessory['clusters'] = {
        electricalEnergyMeasurement: {
          cumulativeEnergyImported: { energy: toMilli(tracker.cumulativeWh) },
          // Declaring it at registration turns on the PeriodicEnergy feature.
          periodicEnergyImported: { energy: 0 },
        },
      };
      if (this.config.exposePower !== false) {
        clusters.electricalPowerMeasurement = { activePower: null };
      }
      accessories.push({
        UUID: uuid,
        displayName,
        deviceType: matter.deviceTypes.ElectricalSensor,
        manufacturer: 'Intuis',
        model,
        serialNumber: target.id.slice(0, 32),
        firmwareRevision: '0.1.0',
        context: { kind: target.kind, id: target.id, homeId: home.id },
        clusters,
      });
      this.log.info(`Appareil : ${displayName} (${model})`);
    }

    // Registering a cached accessory again rebuilds it and keeps its Matter identity.
    if (accessories.length > 0) {
      await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
    }
    const stale = [...this.cached.values()].filter((a) => !this.devices.has(a.UUID));
    if (stale.length > 0) {
      this.log.info(`Retrait de ${stale.length} appareil(s) disparu(s) : ${stale.map((a) => a.displayName).join(', ')}`);
      await matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  private async fetchSamples(targets: MeasureTarget[], begin: number, end: number): Promise<Map<string, EnergySample[]>> {
    const client = this.client!;
    const homeId = this.home!.id;
    let result = new Map<string, EnergySample[]>();
    try {
      result = await client.getHomeEnergy(homeId, targets, this.scale, begin, end);
    } catch (error) {
      this.debug('gethomemeasure a échoué, repli pièce par pièce :', errorMessage(error));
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
          this.log.warn(`${name} : pas d'appareil de mesure côté Intuis, la pièce ne sera plus interrogée.`);
          this.noMeasureRooms.add(target.id);
        } else {
          this.debug(`getroommeasure ${target.id} :`, errorMessage(error));
        }
      }
    }
    return result;
  }

  private async poll(): Promise<void> {
    if (this.polling || !this.client || !this.home) {
      return;
    }
    this.polling = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      const begin = Math.floor((now - this.lookbackSeconds) / this.step) * this.step;
      const devices = [...this.devices.values()];
      const samples = await this.fetchSamples(
        devices.map((d) => d.target),
        begin,
        now,
      );
      const matter = this.api.matter!;

      for (const device of devices) {
        const found = samples.get(device.target.id) ?? [];
        const update = device.tracker.apply(found, this.step, now);
        this.debug(
          `${device.name} : ${found.length} créneau(x), +${update.deltaWh.toFixed(0)} Wh, total ${(update.cumulativeWh / 1000).toFixed(3)} kWh`,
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
      this.log.warn('Relevé impossible :', errorMessage(error));
    } finally {
      this.polling = false;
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
    excludeRooms: Array.isArray(raw.excludeRooms) ? raw.excludeRooms.filter((r): r is string => typeof r === 'string') : undefined,
    namePrefix: typeof raw.namePrefix === 'string' ? raw.namePrefix.slice(0, 16) : undefined,
    clientId: str(raw.clientId),
    clientSecret: str(raw.clientSecret),
    debug: raw.debug === true,
  };
}

/** Matter electrical attributes are in milli-units (mW, mWh). */
const toMilli = (value: number) => Math.round(value * 1000);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
