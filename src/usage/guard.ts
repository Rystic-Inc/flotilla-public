// Local spend and rate guards for coordinator turns nobody started.
//
// The day's spend these read is an estimate: Boat's meters where Boat proxies
// a boat's AI calls, and otherwise token counts read from files on the boat,
// which the boat (and so its agent) can write. A guard here is a best-effort
// circuit breaker, not a billing control; real limits belong on the vendor
// key, the AI proxy or the Boat account.

/** At most this many coordinator turns nobody started ([relay] wakes and [check-in]s) across every coordinator in WINDOW_MS. */
export const FLEET_UNATTENDED_LIMIT = 24;
export const FLEET_UNATTENDED_WINDOW_MS = 10 * 60 * 1000;

/** Counts events in a rolling window and refuses one past the limit. */
export class RollingLimit {
  private times: number[] = [];
  readonly limit: number;
  readonly windowMs: number;
  private now: () => number;
  constructor(limit: number, windowMs: number, now: () => number = Date.now) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Takes one slot; false (and nothing taken) when the window is full. */
  take(): boolean {
    const t = this.now();
    this.times = this.times.filter((x) => t - x < this.windowMs);
    if (this.times.length >= this.limit) return false;
    this.times.push(t);
    return true;
  }

  get used(): number {
    const t = this.now();
    return this.times.filter((x) => t - x < this.windowMs).length;
  }
}

export interface SpendBlock {
  spentUsd: number;
  limitUsd: number;
}

/**
 * The day's estimated spend against `budget.dailyUsd`: a block once it is
 * reached, else undefined (also when no limit is set or nothing is tracked).
 */
export function dailySpendBlock(limitUsd: number | undefined, spentUsd: number | undefined): SpendBlock | undefined {
  if (typeof limitUsd !== "number" || !(limitUsd > 0) || spentUsd === undefined || !Number.isFinite(spentUsd)) return undefined;
  return spentUsd >= limitUsd ? { spentUsd, limitUsd } : undefined;
}

export function spendBlockText(b: SpendBlock): string {
  return `Today's estimated spend ($${b.spentUsd.toFixed(2)}) has reached the $${b.limitUsd} daily limit (budget.dailyUsd)`;
}
