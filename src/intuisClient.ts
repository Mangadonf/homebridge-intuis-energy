import {
  APP_IDENTIFIER,
  APP_VERSION,
  AUTH_SCOPE,
  BASE_URLS,
  DEFAULT_CLIENT_ID,
  DEFAULT_CLIENT_SECRET,
  ENERGY_TYPES,
  SCALE_SECONDS,
  USER_PREFIX,
} from './settings.js';

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export class IntuisApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: number,
    /** OAuth error code of a refused sign-in, only from a fixed list (e.g. "invalid_client", "invalid_grant"). */
    readonly oauthError?: string,
  ) {
    super(message);
    this.name = 'IntuisApiError';
  }
}

export interface IntuisModule {
  id: string;
  type: string;
  name: string;
  bridge?: string;
  roomId?: string;
}

export interface IntuisRoom {
  id: string;
  name: string;
  moduleIds: string[];
}

export interface IntuisHome {
  id: string;
  name: string;
  timezone: string;
  rooms: IntuisRoom[];
  modules: IntuisModule[];
}

/** Live status of a meter manager ("Manager compteur"). */
export interface MeterStatus {
  /** Current tariff period, e.g. "hp" (peak) or "hc" (off-peak). */
  mode?: string;
  /** Tariff subscription, e.g. "hc" (peak/off-peak) or "base". */
  subscription?: string;
  /** Meter indexes as reported (unit not documented, probably kWh). Only logged for now, to learn how fresh they are. */
  indexPeak?: number;
  indexOffPeak?: number;
}

/** One measured slot: its start (UNIX seconds) and the energy in Wh. */
export interface EnergySample {
  start: number;
  wh: number;
}

/** What the plugin measures: a room (radiators) or a module (water heater). */
export interface MeasureTarget {
  kind: 'room' | 'module';
  id: string;
  bridge: string;
}

export interface ClientOptions {
  username: string;
  password: string;
  clientId?: string;
  clientSecret?: string;
  log: Logger;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
/**
 * After Intuis refuses the password, no new password login is sent for this long: every call fails at once with the
 * same error instead. Without it, one poll would retry the password once per room and the account could get locked.
 */
export const LOGIN_REFUSED_COOLDOWN_MS = 60 * 60_000;
/** Token lifetimes outside this range (seconds) are not believed. */
const MIN_TOKEN_SECONDS = 300;
const MAX_TOKEN_SECONDS = 24 * 3600;
/** Answers larger than this are refused (a homesdata or a 72 h measure is a few dozen kB). */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Minimal client for the Intuis cloud (the backend of the "Intuis Connect" app).
 * The API is not documented: what is used here comes from the community integrations.
 */
export class IntuisClient {
  private baseUrl = BASE_URLS[0];
  private accessToken?: string;
  private refreshToken?: string;
  private expiresAt = 0;
  /** Set when Intuis refused the password: no password login is sent again before `until`. */
  private loginRefused?: { error: IntuisApiError; until: number };
  /** The token request in progress, shared by calls made at the same time. */
  private tokenPending?: Promise<string>;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: ClientOptions) {
    this.fetch = options.fetchImpl ?? fetch;
  }

  // ------------------------------------------------------------------ auth

  private async tokenRequest(params: Record<string, string>): Promise<void> {
    const body = new URLSearchParams({
      client_id: this.options.clientId || DEFAULT_CLIENT_ID,
      client_secret: this.options.clientSecret || DEFAULT_CLIENT_SECRET,
      user_prefix: USER_PREFIX,
      app_version: APP_VERSION,
      ...params,
    });
    let lastError: unknown;
    // The first cluster that answers is kept for the following calls.
    const bases = [this.baseUrl, ...BASE_URLS.filter((b) => b !== this.baseUrl)];
    for (const base of bases) {
      try {
        const resp = await this.fetch(`${base}/oauth2/token`, {
          method: 'POST',
          body,
          // A redirect could carry the password to another host: refuse it.
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!resp.ok) {
          // Never log the body: only its OAuth error code is read, and only if it is one of the known codes.
          const oauthError = resp.status >= 400 && resp.status < 500 ? await readOAuthError(resp) : undefined;
          lastError =
            oauthError === 'invalid_client' || oauthError === 'unauthorized_client'
              ? new IntuisApiError(`Intuis refused the app client ID and secret (HTTP ${resp.status}, ${oauthError})`, resp.status, undefined, oauthError)
              : new IntuisApiError(`Authentication refused (HTTP ${resp.status})`, resp.status, undefined, oauthError);
          if (resp.status >= 400 && resp.status < 500) {
            throw lastError;
          }
          continue;
        }
        const data = await readJson(resp);
        if (!isRecord(data) || typeof data.access_token !== 'string') {
          throw new IntuisApiError('Authentication answer without access_token');
        }
        this.baseUrl = base;
        this.accessToken = data.access_token;
        if (typeof data.refresh_token === 'string') {
          this.refreshToken = data.refresh_token;
        }
        const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) ? data.expires_in : 3600;
        this.expiresAt = Date.now() + (Math.min(Math.max(expiresIn, MIN_TOKEN_SECONDS), MAX_TOKEN_SECONDS) - 120) * 1000;
        return;
      } catch (error) {
        if (error instanceof IntuisApiError && error.status && error.status < 500) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new IntuisApiError('Cannot reach the Intuis cloud');
  }

  async login(): Promise<void> {
    if (this.loginRefused && Date.now() < this.loginRefused.until) {
      throw this.loginRefused.error;
    }
    try {
      await this.tokenRequest({
        grant_type: 'password',
        username: this.options.username,
        password: this.options.password,
        scope: AUTH_SCOPE,
      });
      this.loginRefused = undefined;
    } catch (error) {
      // A refused password (not a rate limit) is not sent again for a while, so the account is never locked by retries.
      if (error instanceof IntuisApiError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 429) {
        this.loginRefused = { error, until: Date.now() + LOGIN_REFUSED_COOLDOWN_MS };
      }
      throw error;
    }
  }

  private async ensureToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.expiresAt) {
      return this.accessToken;
    }
    // The energy and off-peak reads run on their own timers: one login or refresh serves both.
    this.tokenPending ??= this.renewToken().finally(() => {
      this.tokenPending = undefined;
    });
    return this.tokenPending;
  }

  private async renewToken(): Promise<string> {
    if (this.refreshToken) {
      try {
        await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: this.refreshToken });
        return this.accessToken!;
      } catch (error) {
        this.options.log.debug('Token refresh refused, logging in again:', (error as Error).message);
        this.refreshToken = undefined;
      }
    }
    await this.login();
    return this.accessToken!;
  }

  // ------------------------------------------------------------------ calls

  private async call(method: 'GET' | 'POST', path: string, body?: { json?: unknown; form?: Record<string, string> }): Promise<Json> {
    let relogged = false;
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const token = await this.ensureToken();
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      let payload: string | URLSearchParams | undefined;
      if (body?.json !== undefined) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body.json);
      } else if (body?.form) {
        payload = new URLSearchParams(body.form);
      }
      let resp: Response;
      try {
        resp = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: payload,
          // A redirect could carry the bearer token to another host: refuse it.
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        lastError = error;
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if ((resp.status === 401 || resp.status === 403) && !relogged) {
        relogged = true;
        // Another call may already have replaced the refused token.
        if (this.accessToken === token) {
          this.accessToken = undefined;
          this.refreshToken = undefined;
        }
        attempt--;
        continue;
      }
      if (resp.status === 429 || resp.status >= 500) {
        const retryAfter = Number(resp.headers.get('retry-after'));
        lastError = new IntuisApiError(`${path}: HTTP ${resp.status}`, resp.status);
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : 5000 * (attempt + 1));
        continue;
      }
      let data: unknown;
      try {
        data = await readJson(resp);
      } catch (error) {
        throw new IntuisApiError(`${path}: ${(error as Error).message} (HTTP ${resp.status})`, resp.status);
      }
      if (!resp.ok || (isRecord(data) && data.error)) {
        const err = isRecord(data) && isRecord(data.error) ? data.error : {};
        const code = typeof err.code === 'number' ? err.code : undefined;
        // The cloud's message is short and fixed ("Invalid access token"...); it reaches the log, so clean it anyway.
        const message = cleanText(err.message) || `HTTP ${resp.status}`;
        throw new IntuisApiError(`${path}: ${message}`, resp.status, code);
      }
      if (!isRecord(data)) {
        throw new IntuisApiError(`${path}: unexpected answer`);
      }
      return data;
    }
    throw lastError instanceof Error ? lastError : new IntuisApiError(`${path}: failed after ${MAX_ATTEMPTS} attempts`);
  }

  // ------------------------------------------------------------------ data

  async getHomes(): Promise<IntuisHome[]> {
    const data = await this.call('GET', '/api/homesdata');
    const homes = isRecord(data.body) && Array.isArray(data.body.homes) ? data.body.homes : [];
    const result: IntuisHome[] = [];
    for (const home of homes.filter(isRecord)) {
      const homeId = plainId(home.id);
      if (!homeId) {
        continue;
      }
      const modules: IntuisModule[] = [];
      for (const m of (Array.isArray(home.modules) ? home.modules : []).filter(isRecord)) {
        const id = plainId(m.id);
        if (id) {
          modules.push({
            id,
            type: plainId(m.type) ?? '',
            name: cleanText(m.name ?? id) || id,
            bridge: plainId(m.bridge),
            roomId: plainId(m.room_id),
          });
        }
      }
      const rooms: IntuisRoom[] = [];
      for (const r of (Array.isArray(home.rooms) ? home.rooms : []).filter(isRecord)) {
        const id = plainId(r.id);
        if (id) {
          const moduleIds = Array.isArray(r.module_ids) ? r.module_ids.map((v) => plainId(v)).filter((x): x is string => x !== undefined) : [];
          rooms.push({ id, name: cleanText(r.name ?? id) || id, moduleIds });
        }
      }
      // Some answers only link modules to rooms through module.room_id.
      for (const room of rooms) {
        for (const m of modules) {
          if (m.roomId === room.id && !room.moduleIds.includes(m.id)) {
            room.moduleIds.push(m.id);
          }
        }
      }
      result.push({
        id: homeId,
        name: cleanText(home.name ?? homeId) || homeId,
        timezone: plainId(home.timezone, /^[A-Za-z0-9_+/-]{1,64}$/) ?? 'Europe/Paris',
        rooms,
        modules,
      });
    }
    return result;
  }

  /**
   * Live status of the meter managers (NMT) of a home: the current tariff period and the subscription.
   * Read-only `homestatus` call, the one the mobile app makes when it opens.
   */
  async getMeterStatus(homeId: string): Promise<Map<string, MeterStatus>> {
    const data = await this.call('GET', `/api/homestatus?home_id=${encodeURIComponent(homeId)}`);
    return parseMeterStatus(data.body);
  }

  /**
   * Energy of several rooms and modules in one call, as the mobile app does.
   * Returns the samples by target id. A target the cloud left out is absent from the map.
   * An answer without the home is an error, not an absence of consumption.
   */
  async getHomeEnergy(homeId: string, targets: MeasureTarget[], scale: string, begin: number, end: number): Promise<Map<string, EnergySample[]>> {
    const type = ENERGY_TYPES.join(',');
    const entry = (t: MeasureTarget) => ({ id: t.id, bridge: t.bridge, type });
    const json = {
      app_identifier: APP_IDENTIFIER,
      scale,
      date_begin: begin,
      date_end: end,
      home: {
        id: homeId,
        rooms: targets.filter((t) => t.kind === 'room').map(entry),
        modules: targets.filter((t) => t.kind === 'module').map(entry),
      },
    };
    const data = await this.call('POST', '/api/gethomemeasure', { json });
    const home = isRecord(data.body) && isRecord(data.body.home) ? data.body.home : undefined;
    const result = new Map<string, EnergySample[]>();
    if (!home) {
      throw new IntuisApiError('/api/gethomemeasure: answer without home');
    }
    const step = scaleSeconds(scale);
    for (const part of ['rooms', 'modules'] as const) {
      const items = Array.isArray(home[part]) ? home[part] : [];
      for (const item of items.filter(isRecord)) {
        const id = plainId(item.id);
        const samples = id ? parseMeasures(item.measures, step) : [];
        if (id && samples.length > 0) {
          result.set(id, samples);
        }
      }
    }
    return result;
  }

  /** Energy of one room (fallback when gethomemeasure answers without measures). */
  async getRoomEnergy(homeId: string, roomId: string, scale: string, begin: number, end: number): Promise<EnergySample[]> {
    const data = await this.call('POST', '/api/getroommeasure', {
      form: {
        home_id: homeId,
        room_id: roomId,
        scale,
        type: ENERGY_TYPES.join(','),
        date_begin: String(begin),
        date_end: String(end),
        optimize: 'true',
        app_identifier: APP_IDENTIFIER,
      },
    });
    return parseMeasures(data.body, scaleSeconds(scale));
  }
}

/** Above this, a slot value (Wh) is not a plausible home reading and is ignored (10 MWh). */
export const MAX_SLOT_WH = 10_000_000;

/**
 * Energy of one slot from its columns (one per requested type, in ENERGY_TYPES order).
 * Null and implausible columns are ignored; a slot without any number is not a measurement (undefined).
 */
export function slotEnergy(columns: unknown[]): number | undefined {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_SLOT_WH ? v : undefined);
  const total = num(columns[0]);
  const tariffs = columns.slice(1).map(num).filter((v): v is number => v !== undefined);
  if (total === undefined && tariffs.length === 0) {
    return undefined;
  }
  const tariffSum = tariffs.reduce((a, b) => a + b, 0);
  return Math.min(Math.max(total ?? 0, tariffSum), MAX_SLOT_WH);
}

/**
 * Parse Netatmo measures. Two shapes exist:
 * - "optimized" blocks: [{ beg_time, step_time, value: [[v0, v1, ...], ...] }]
 * - a map: { "<timestamp>": [v0, v1, ...] }
 * Timestamps are snapped to the start of their slot (the cloud may stamp the middle).
 */
export function parseMeasures(measures: unknown, step: number): EnergySample[] {
  const bySlot = new Map<number, number>();
  const add = (ts: number, columns: unknown) => {
    // A slot before 1970 cannot be real: refuse it rather than track a negative time.
    if (!Number.isFinite(ts) || ts < 0 || !Array.isArray(columns)) {
      return;
    }
    const wh = slotEnergy(columns);
    if (wh === undefined) {
      return;
    }
    const start = Math.floor(ts / step) * step;
    bySlot.set(start, Math.max(bySlot.get(start) ?? 0, wh));
  };
  if (Array.isArray(measures)) {
    for (const block of measures.filter(isRecord)) {
      const begin = Number(block.beg_time);
      const blockStep = Number(block.step_time) || step;
      const values = Array.isArray(block.value) ? block.value : [];
      values.forEach((columns, index) => add(begin + index * blockStep, columns));
    }
  } else if (isRecord(measures)) {
    for (const [ts, columns] of Object.entries(measures)) {
      add(Number(ts), columns);
    }
  }
  return [...bySlot.entries()].sort((a, b) => a[0] - b[0]).map(([start, wh]) => ({ start, wh }));
}

/** Reads a JSON body, refusing anything larger than MAX_RESPONSE_BYTES. */
/** OAuth error codes (RFC 6749) worth telling apart in the log. Anything else is dropped. */
const OAUTH_ERRORS = new Set(['invalid_client', 'unauthorized_client', 'invalid_grant', 'invalid_request', 'invalid_scope', 'unsupported_grant_type']);

/** The OAuth error code of a refused token request, if the answer names a known one. Never throws. */
async function readOAuthError(resp: Response): Promise<string | undefined> {
  try {
    const data = await readJson(resp);
    return isRecord(data) && typeof data.error === 'string' && OAUTH_ERRORS.has(data.error) ? data.error : undefined;
  } catch {
    return undefined;
  }
}

export async function readJson(resp: Response): Promise<unknown> {
  const declared = Number(resp.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await resp.body?.cancel();
    throw new Error('answer too large');
  }
  if (!resp.body) {
    throw new Error('empty answer');
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('answer too large');
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('invalid JSON answer');
  }
}

/** Seconds per slot of a scale; only the scales of SCALE_SECONDS are known (no inherited key such as "constructor"). */
export const scaleSeconds = (scale: string): number => (Object.hasOwn(SCALE_SECONDS, scale) ? SCALE_SECONDS[scale] : 3600);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Meter manager (NMT) status by module id, from a `homestatus` body. Anything unexpected is ignored. */
export function parseMeterStatus(body: unknown): Map<string, MeterStatus> {
  const result = new Map<string, MeterStatus>();
  const home = isRecord(body) && isRecord(body.home) ? body.home : undefined;
  const modules = home && Array.isArray(home.modules) ? home.modules : [];
  for (const m of modules) {
    // The id is printed by the probe and matched against homesdata: only a plain module id is kept.
    if (!isRecord(m) || m.type !== 'NMT' || typeof m.id !== 'string' || !/^[0-9a-z:_-]{1,64}$/i.test(m.id)) {
      continue;
    }
    // Cloud text ends up in the log: keep only short plain codes such as "hp", "hc" or "base".
    const text = (v: unknown) => (typeof v === 'string' && /^[a-z0-9_-]{1,32}$/i.test(v) ? v.toLowerCase() : undefined);
    const index = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : undefined);
    result.set(m.id, {
      mode: text(m.current_electrical_mode),
      subscription: text(m.electrical_subscription),
      indexPeak: index(m.power_index_hp),
      indexOffPeak: index(m.power_index_hc),
    });
  }
  return result;
}

/** True during off-peak hours ("hc"), false during peak hours ("hp"), undefined when the period is unknown. */
export function isOffPeak(mode: string | undefined): boolean | undefined {
  if (mode === undefined) {
    return undefined;
  }
  if (mode === 'hc' || mode.startsWith('hc_')) {
    return true;
  }
  if (mode === 'hp' || mode.startsWith('hp_')) {
    return false;
  }
  return undefined;
}

/** Cloud text shown in logs and Apple Home: control characters removed (no forged log lines), length capped. */
export function cleanText(value: unknown): string {
  // Only plain strings and numbers are text: String() on a cloud object could throw or call cloud data.
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim()
    .slice(0, 64);
}

/**
 * An identifier from the cloud (home, room, module, bridge, type), or undefined if it is not a plain one.
 * Ids go into requests, Matter UUIDs and logs: anything but a short plain string or integer is refused.
 */
export function plainId(value: unknown, pattern = /^[A-Za-z0-9:._-]{1,64}$/): string | undefined {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : undefined;
  return text !== undefined && pattern.test(text) ? text : undefined;
}
