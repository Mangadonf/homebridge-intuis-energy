import type { EnergySample } from './intuisClient.js';

/** Persisted state of one measured device. */
export interface TrackerState {
  /** Energy of the slots that left the revision window (Wh). */
  baseWh: number;
  /** Recent slots, by start (UNIX seconds), still open to late revisions (Wh). */
  slots: Record<string, number>;
  /** Slots that start before this (UNIX seconds) are closed: in `baseWh`, never counted again. Absent before 0.3.0. */
  closedBefore?: number;
  /** Slot length of `slots` (seconds). Absent before 0.3.0. */
  step?: number;
  /** After a change of slot length: energy already counted (Wh) by hour, not to be counted again by the new slots. */
  credits?: Record<string, number>;
}

/** Every slot length divides an hour, so hours are what two resolutions have in common. */
const HOUR = 3600;

export interface TrackerUpdate {
  /** Lifetime counter (Wh), never decreasing. */
  cumulativeWh: number;
  /** Energy added by this update (Wh), and the period it covers. */
  deltaWh: number;
  periodStart?: number;
  periodEnd?: number;
  /** Average power over the most recent measured slot(s) (W), if any. */
  latestPowerW?: number;
  latestSlotStart?: number;
}

/**
 * Turns the delayed, revisable slot measures of the Intuis cloud into the monotonic
 * cumulative counter Matter wants.
 *
 * Each poll re-reads the last hours; a slot's value can only grow (late data arrives,
 * never retracted), so a slot is counted at its largest value seen. Slots older than
 * the revision window move into `baseWh` and are no longer stored.
 *
 * That limit only moves on a successful read: after a long break, every slot missed
 * since then is still open and can be counted.
 */
export class EnergyTracker {
  private state: TrackerState;

  constructor(state: TrackerState | undefined, private readonly windowSeconds: number) {
    this.state = EnergyTracker.restore(state);
  }

  /**
   * The saved state comes from a file on disk: keep only plain numbers, so a damaged file can never turn the counter
   * into NaN or a negative value. Anything unexpected starts the counter from zero again.
   */
  private static restore(state: unknown): TrackerState {
    const wh = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (typeof state !== 'object' || state === null) {
      return { baseWh: 0, slots: {} };
    }
    const { baseWh, slots, closedBefore, step, credits } = state as Partial<TrackerState>;
    if (!wh(baseWh) || typeof slots !== 'object' || slots === null || Array.isArray(slots)) {
      return { baseWh: 0, slots: {} };
    }
    const clean = (record: unknown): Record<string, number> => {
      const entries = typeof record === 'object' && record !== null && !Array.isArray(record) ? Object.entries(record) : [];
      return Object.fromEntries(entries.filter(([key, value]) => /^\d{1,12}$/.test(key) && wh(value)));
    };
    const restored: TrackerState = { baseWh: baseWh as number, slots: clean(slots) };
    if (wh(closedBefore)) {
      restored.closedBefore = closedBefore;
    }
    const starts = Object.keys(restored.slots).map(Number);
    // A file written before 0.3.0 does not say its slot length: the slot starts tell.
    const known = wh(step) ? step : [HOUR, 1800, 300].find((length) => starts.every((start) => start % length === 0));
    if (known !== undefined) {
      restored.step = known;
    }
    const keptCredits = clean(credits);
    if (Object.keys(keptCredits).length > 0) {
      restored.credits = keptCredits;
    }
    return restored;
  }

  get snapshot(): TrackerState {
    return structuredClone(this.state);
  }

  /** Start of the oldest slot that can still be counted (UNIX seconds). A limit in the future (wrong clock) is ignored. */
  openFrom(now: number): number {
    const { closedBefore } = this.state;
    return closedBefore !== undefined && closedBefore <= now ? closedBefore : now - this.windowSeconds;
  }

  get cumulativeWh(): number {
    const sum = (record: Record<string, number> = {}) => Object.values(record).reduce((a, b) => a + b, 0);
    return this.state.baseWh + sum(this.state.slots) + sum(this.state.credits);
  }

  /**
   * The slot length changed (setting): slots of different lengths overlap,
   * so counting the new ones on top would count the same energy twice. What the old slots counted becomes a credit per
   * hour, which the new slots use up before they add anything.
   */
  private changeStep(step: number): void {
    const credits = { ...this.state.credits };
    for (const [key, wh] of Object.entries(this.state.slots)) {
      const hour = String(Math.floor(Number(key) / HOUR) * HOUR);
      credits[hour] = (credits[hour] ?? 0) + wh;
    }
    this.state.slots = {};
    this.state.credits = credits;
    this.state.step = step;
    if (this.state.closedBefore !== undefined) {
      // An hour closed in part is closed: its energy may be in the base, without a credit.
      this.state.closedBefore = Math.ceil(this.state.closedBefore / HOUR) * HOUR;
    }
  }

  /** Uses the credit of the slot's hour, and returns the energy that is really new. */
  private useCredit(start: number, wh: number): number {
    const credits = this.state.credits;
    const hour = String(Math.floor(start / HOUR) * HOUR);
    const credit = credits?.[hour];
    if (!credits || credit === undefined) {
      return wh;
    }
    const used = Math.min(credit, wh);
    if (used === credit) {
      delete credits[hour];
    } else {
      credits[hour] = credit - used;
    }
    return wh - used;
  }

  /**
   * Merge the samples of a successful read. `now` and `step` are in seconds. Do not call it after a failed read:
   * it closes older slots, and the energy of the missed slots could no longer be counted.
   * `powerSlots` is how many finished slots the average power covers (1 = the latest slot only):
   * a meter that counts whole kWh needs several slots for a usable power figure.
   */
  apply(samples: EnergySample[], step: number, now: number, powerSlots = 1): TrackerUpdate {
    let deltaWh = 0;
    let periodStart: number | undefined;
    let periodEnd: number | undefined;
    if (this.state.step !== step) {
      this.changeStep(step);
    }
    const horizon = now - this.windowSeconds;
    const oldestOpen = this.openFrom(now);

    for (const { start, wh } of samples) {
      // A slot already folded into the base (or in the future) is never counted twice.
      if (start < oldestOpen || start > now) {
        continue;
      }
      const key = String(start);
      const previous = this.state.slots[key] ?? 0;
      if (key in this.state.slots && wh <= previous) {
        continue;
      }
      const added = this.useCredit(start, wh - previous);
      this.state.slots[key] = wh;
      if (added > 0) {
        deltaWh += added;
        periodStart = periodStart === undefined ? start : Math.min(periodStart, start);
        periodEnd = periodEnd === undefined ? start + step : Math.max(periodEnd, start + step);
      }
    }

    // Fold slots that can no longer be revised.
    for (const [key, wh] of Object.entries(this.state.slots)) {
      if (Number(key) < horizon) {
        this.state.baseWh += wh;
        delete this.state.slots[key];
      }
    }
    for (const [key, wh] of Object.entries(this.state.credits ?? {})) {
      if (Number(key) + HOUR <= horizon) {
        this.state.baseWh += wh;
        delete this.state.credits![key];
      }
    }
    if (this.state.credits && Object.keys(this.state.credits).length === 0) {
      delete this.state.credits;
    }
    // Never backwards: a clock set back or a longer window must not reopen slots already in the base.
    this.state.closedBefore = Math.max(horizon, oldestOpen, 0);

    // Only a finished slot gives a meaningful average power.
    const latest = samples.filter((s) => s.start + step <= now).reduce<EnergySample | undefined>((best, s) => (!best || s.start > best.start ? s : best), undefined);
    return {
      cumulativeWh: this.cumulativeWh,
      deltaWh,
      periodStart,
      periodEnd,
      latestPowerW: latest ? averagePowerW(samples, latest.start, step, Math.max(1, Math.floor(powerSlots))) : undefined,
      latestSlotStart: latest?.start,
    };
  }
}

/** Average power (W) of the `slots` slots ending with the one that starts at `latestStart`; a missing slot counts as 0. */
function averagePowerW(samples: EnergySample[], latestStart: number, step: number, slots: number): number {
  const first = latestStart - (slots - 1) * step;
  const wh = samples.filter((s) => s.start >= first && s.start <= latestStart).reduce((a, s) => a + s.wh, 0);
  return (wh * 3600) / (slots * step);
}
