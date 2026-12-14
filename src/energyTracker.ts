import type { EnergySample } from './intuisClient.js';

/** Persisted state of one measured device. */
export interface TrackerState {
  /** Energy of the slots that left the revision window (Wh). */
  baseWh: number;
  /** Recent slots, by start (UNIX seconds), still open to late revisions (Wh). */
  slots: Record<string, number>;
}

export interface TrackerUpdate {
  /** Lifetime counter (Wh), never decreasing. */
  cumulativeWh: number;
  /** Energy added by this update (Wh), and the period it covers. */
  deltaWh: number;
  periodStart?: number;
  periodEnd?: number;
  /** Average power of the most recent measured slot (W), if any. */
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
 */
export class EnergyTracker {
  private state: TrackerState;

  constructor(state: TrackerState | undefined, private readonly windowSeconds: number) {
    this.state = state && Number.isFinite(state.baseWh) && state.slots ? { baseWh: state.baseWh, slots: { ...state.slots } } : { baseWh: 0, slots: {} };
  }

  get snapshot(): TrackerState {
    return { baseWh: this.state.baseWh, slots: { ...this.state.slots } };
  }

  get cumulativeWh(): number {
    return this.state.baseWh + Object.values(this.state.slots).reduce((a, b) => a + b, 0);
  }

  /** Merge freshly read samples. `now` and `step` are in seconds. */
  apply(samples: EnergySample[], step: number, now: number): TrackerUpdate {
    let deltaWh = 0;
    let periodStart: number | undefined;
    let periodEnd: number | undefined;
    const horizon = now - this.windowSeconds;

    for (const { start, wh } of samples) {
      // A slot already folded into the base (or in the future) is never counted twice.
      if (start < horizon || start > now) {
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

    // Only a finished slot gives a meaningful average power.
    const latest = samples.filter((s) => s.start + step <= now).reduce<EnergySample | undefined>((best, s) => (!best || s.start > best.start ? s : best), undefined);
    return {
      cumulativeWh: this.cumulativeWh,
      deltaWh,
      periodStart,
      periodEnd,
      latestPowerW: latest ? (latest.wh * 3600) / step : undefined,
      latestSlotStart: latest?.start,
    };
  }
}
