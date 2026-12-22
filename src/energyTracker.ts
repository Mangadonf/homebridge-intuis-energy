import type { EnergySample } from './intuisClient.js';

/** Persisted state of one measured device. */
export interface TrackerState {
  /** Energy of the slots that left the revision window (Wh). */
  baseWh: number;
  /** Recent slots, by start (UNIX seconds), still open to late revisions (Wh). */
  slots: Record<string, number>;
  /** Slots that start before this (UNIX seconds) are closed: in `baseWh`, never counted again. Absent before 0.3.0. */
  closedBefore?: number;
}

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
    const { baseWh, slots, closedBefore } = state as Partial<TrackerState>;
    if (!wh(baseWh) || typeof slots !== 'object' || slots === null || Array.isArray(slots)) {
      return { baseWh: 0, slots: {} };
    }
    const kept: Record<string, number> = {};
    for (const [key, value] of Object.entries(slots)) {
      if (/^\d{1,12}$/.test(key) && wh(value)) {
        kept[key] = value;
      }
    }
    return { baseWh: baseWh as number, slots: kept, ...(wh(closedBefore) ? { closedBefore } : {}) };
  }

  get snapshot(): TrackerState {
    return { ...this.state, slots: { ...this.state.slots } };
  }

  /** Start of the oldest slot that can still be counted (UNIX seconds). A limit in the future (wrong clock) is ignored. */
  openFrom(now: number): number {
    const { closedBefore } = this.state;
    return closedBefore !== undefined && closedBefore <= now ? closedBefore : now - this.windowSeconds;
  }

  get cumulativeWh(): number {
    return this.state.baseWh + Object.values(this.state.slots).reduce((a, b) => a + b, 0);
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
      const added = wh - previous;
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
