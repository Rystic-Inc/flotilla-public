// How much of a Claude subscription's limits is used, read through Claude
// Code's own usage data for a login on this machine. No model request is
// made. The SDK marks this call experimental, so every field is read loosely.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { expandHome } from "../env.ts";

export interface LimitWindow {
  label: string;
  /** Percent of the window used, 0-100; null when the plan reports none yet. */
  percent: number | null;
  resetsAt: string | null;
  /** True for a window that is not running: it opens with the plan's next message. */
  idle?: boolean;
}

export interface PlanLimits {
  account: string;
  available: boolean;
  subscription?: string;
  windows: LimitWindow[];
  /** Pay-as-you-go use beyond the plan, when the plan allows it. */
  extra?: { enabled: boolean; usedDollars: number; limitDollars: number | null };
  error?: string;
  checkedAt: number;
}

const LABELS: Record<string, string> = {
  five_hour: "5-hour window",
  seven_day: "7-day window",
  seven_day_opus: "7-day, Opus",
  seven_day_sonnet: "7-day, Sonnet",
};

/** Turns the SDK's rate_limits object into windows, keeping only the ones the plan reports. */
export function parseLimits(raw: any): Pick<PlanLimits, "windows" | "extra"> {
  const windows: LimitWindow[] = [];
  const limits = raw ?? {};
  for (const key of Object.keys(LABELS)) {
    const w = limits[key];
    if (w && typeof w === "object") windows.push({ label: LABELS[key], percent: typeof w.utilization === "number" ? w.utilization : null, resetsAt: w.resets_at ?? null });
    // The 5-hour window reads null between sessions; nothing of it is used then.
    else if (key === "five_hour" && w === null) windows.push({ label: LABELS[key], percent: 0, resetsAt: null, idle: true });
  }
  for (const m of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    if (m && typeof m === "object") windows.push({ label: `7-day, ${m.display_name ?? "model"}`, percent: typeof m.utilization === "number" ? m.utilization : null, resetsAt: m.resets_at ?? null });
  }
  const x = limits.extra_usage;
  const scale = x && typeof x.decimal_places === "number" ? 10 ** x.decimal_places : 100;
  const extra = x && typeof x === "object" ? { enabled: Boolean(x.is_enabled), usedDollars: Number(x.used_credits ?? 0) / scale, limitDollars: typeof x.monthly_limit === "number" ? x.monthly_limit / scale : null } : undefined;
  return { windows, extra };
}

const cache = new Map<string, PlanLimits>();
const inflight = new Map<string, Promise<PlanLimits>>();
/** Each reading starts a Claude Code process, so one is kept this long. */
export const LIMITS_TTL_MS = 5 * 60_000;
/** A failed reading is retried sooner. */
export const LIMITS_RETRY_MS = 30_000;

async function fetchLimits(account: string, claudeConfigDir: string): Promise<PlanLimits> {
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: expandHome(claudeConfigDir) };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  // An input that never speaks: the session starts, answers the usage request, and ends.
  async function* silent(): AsyncGenerator<never> {
    await done;
  }
  const q = query({ prompt: silent(), options: { tools: [], settingSources: [], env } });
  void (async () => {
    try {
      for await (const _ of q) void _;
    } catch {
      // The session ending is how this stops.
    }
  })();
  try {
    const u = (await Promise.race([
      (q as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out reading plan limits")), 20_000)),
    ])) as any;
    return { account, available: Boolean(u.rate_limits_available), subscription: u.subscription_type, ...parseLimits(u.rate_limits), checkedAt: Date.now() };
  } catch (e) {
    return { account, available: false, windows: [], error: (e as Error).message, checkedAt: Date.now() };
  } finally {
    finish();
  }
}

/** A plan's limits, at most `maxAgeMs` old. Callers at the same moment share one reading. */
export function planLimits(account: string, claudeConfigDir: string, maxAgeMs = LIMITS_TTL_MS, now = Date.now()): Promise<PlanLimits> {
  const hit = cache.get(account);
  if (hit && now - hit.checkedAt < (hit.error ? Math.min(maxAgeMs, LIMITS_RETRY_MS) : maxAgeMs)) return Promise.resolve(hit);
  let pending = inflight.get(account);
  if (!pending) {
    pending = fetchLimits(account, claudeConfigDir).then((fresh) => {
      cache.set(account, fresh);
      inflight.delete(account);
      return fresh;
    });
    inflight.set(account, pending);
  }
  return pending;
}
