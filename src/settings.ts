export const PLUGIN_NAME = 'homebridge-intuis-energy';
export const PLATFORM_NAME = 'IntuisEnergy';
/** Shown as the firmware revision of every accessory. A test keeps it equal to package.json. */
export const PLUGIN_VERSION = '0.3.1';

/** Clusters of the Intuis cloud (operated by Netatmo). The second one is a fallback. */
export const BASE_URLS = ['https://app.muller-intuitiv.net', 'https://app-prod.intuis-sas.com'];

/**
 * OAuth client of the official Intuis Connect mobile app. These are the values every
 * community integration uses (Home Assistant, Jeedom, Node-RED); they can be overridden
 * in the plugin configuration if Intuis ever changes them.
 */
export const DEFAULT_CLIENT_ID = '59e604638fe283fd4dc7e353';
export const DEFAULT_CLIENT_SECRET = 'ZW2vL8czEkn87zemtR1h1ZB0ZVwoeR';
export const USER_PREFIX = 'muller';
/** Read-only: the plugin never changes anything on the Intuis side. */
export const AUTH_SCOPE = 'read_muller';
export const APP_IDENTIFIER = 'app_muller';
export const APP_VERSION = '1108100';

/**
 * Energy measure types. The tariff suffix ($0, $1, $2) depends on the contract set in the
 * app, so all of them are requested. A slot's value is max(total, sum of tariffs): the
 * families overlap and must never be added together.
 */
export const ENERGY_TYPES = ['sum_energy_elec', 'sum_energy_elec$0', 'sum_energy_elec$1', 'sum_energy_elec$2'];

export const SCALE_SECONDS: Record<string, number> = {
  '5min': 300,
  '30min': 1800,
  '1hour': 3600,
};

/** Matter NodeLabel holds 32 characters at most. */
export const MATTER_LABEL_MAX = 32;

export interface IntuisEnergyConfig {
  platform: string;
  name?: string;
  username?: string;
  password?: string;
  homeId?: string;
  /** Minutes between two polls of the cloud. */
  pollInterval?: number;
  /** Measure resolution requested from the cloud. */
  scale?: '5min' | '30min' | '1hour';
  /** How far back each poll looks, to catch data that arrives late. */
  lookbackHours?: number;
  /** Publish an average power (W) computed from the latest measured slot. */
  exposePower?: boolean;
  /** Publish the meter manager ("Manager compteur") as the whole-home meter. */
  exposeMeter?: boolean;
  /** Publish a contact sensor that is closed during off-peak hours (meter manager). */
  exposeOffPeak?: boolean;
  /** Rooms (name or id) to leave out. */
  excludeRooms?: string[];
  /** Name prefix of each accessory in Apple Home. */
  namePrefix?: string;
  clientId?: string;
  clientSecret?: string;
  debug?: boolean;
}
