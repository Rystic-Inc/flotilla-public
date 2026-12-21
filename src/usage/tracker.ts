// Ties Boat's own meters (`/sandboxes/{id}/usage`, `/ai-usage`,
// `/sandboxes/{id}/ai-usage`), the on-boat fallback reader (where the proxy is
// off), the ledger and the plan limits together for the CLI and the page.
import { quietly } from "../audit.ts";
import { handoffSummary, handoffs } from "../delegation.ts";
import { BoatError, type AccountSandboxAiUsage, type AiUsageRow } from "../boat.ts";
import { toInfo, type Fleet } from "../fleet.ts";
import { COORDINATOR_HARNESS, Ledger, dayOf, daysBetween, nextDay, summarize, type MachineDay, type Totals, type UsageSource, type UsageSummary } from "./ledger.ts";
import { planLimits, type PlanLimits } from "./limits.ts";
import { PRICES_AS_OF } from "./prices.ts";
import { boatAiByDay, parseUsageOutput, usageCommand, vendorOfCredential, type ModelUsage } from "./reader.ts";

export interface UsageReport extends UsageSummary {
  /** How many days back the report reaches, today included; null for everything on record. */
  days: number | null;
  pricesAsOf: string;
  collectedAt: number | null;
  limits: PlanLimits[];
  /** Boats whose usage could not be read on the last pass, with the reason. */
  unread: { name: string; why: string }[];
}

type ReadLimits = (account: string, claudeConfigDir: string, maxAgeMs?: number) => Promise<PlanLimits>;

const DEFAULT_AI_USAGE_DAYS = 30;

function inferHarness(rows: AiUsageRow[]): string {
  const first = rows[0];
  if (!first) return "claude";
  const v = vendorOfCredential(first.credential);
  if (v === "openai") return "codex";
  if (v === "google") return "antigravity";
  return "claude";
}

function stripPrefix(name: string, prefix: string): string {
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) || name : name;
}

export class UsageTracker {
  readonly ledger: Ledger;
  private fleet: Fleet;
  private readLimits: ReadLimits;
  private collectedAt: number | null = null;
  private unread: { name: string; why: string }[] = [];
  private inflight: Promise<void> | undefined;

  constructor(fleet: Fleet, ledger = new Ledger(), readLimits: ReadLimits = planLimits) {
    this.fleet = fleet;
    this.ledger = ledger;
    this.readLimits = readLimits;
    // Read one last time before a boat is deleted, so neither Boat's meter nor an unproxied boat's logs are lost.
    const before = fleet.hooks.beforeStop;
    fleet.hooks.beforeStop = async (name) => {
      await before?.(name);
      await this.readBeforeStop(name).catch(() => {});
    };
  }

  private async readMachine(source: UsageSource, live: boolean, now = Date.now()): Promise<boolean> {
    const boat = this.fleet.boat;
    if (!boat || typeof boat.sandboxUsage !== "function") return false;
    const u = await boat.sandboxUsage(source.id);
    const today = dayOf(now);
    const sinceDay = u.since ? u.since.slice(0, 10) : today;
    const untilDay = u.until ? u.until.slice(0, 10) : today;
    const machineDays: Record<string, MachineDay> = {};
    if (!sinceDay || !untilDay || sinceDay >= untilDay) {
      machineDays[untilDay || today] = { seconds: u.seconds, dollars: u.dollars };
    } else {
      const existing = this.ledger.get(source.id);
      const days = daysBetween(sinceDay, untilDay);
      const toFetch = days.filter((d) => {
        if (d >= today) return true;
        // A past UTC day is immutable once we already read the boat after that day ended.
        const have = existing?.machineDays?.[d];
        const dayEnded = Date.parse(`${nextDay(d)}T00:00:00Z`);
        return !(have && existing && existing.lastSeen >= dayEnded);
      });
      const slices = await Promise.all(
        toFetch.map(async (d) => {
          const s = await boat.sandboxUsage(source.id, { since: `${d}T00:00:00Z`, until: `${nextDay(d)}T00:00:00Z` });
          return [d, { seconds: s.seconds, dollars: s.dollars }] as const;
        }),
      );
      for (const [d, m] of slices) machineDays[d] = m;
    }
    this.ledger.recordMachine(source, machineDays, { final: !u.running, live, now });
    return true;
  }

  private async readOnBoat(source: UsageSource, now = Date.now()): Promise<void> {
    const r = await quietly(() => this.fleet.exec(source.name, usageCommand(), 60));
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().slice(-200) || `exit ${r.exitCode}`);
    this.ledger.record(source, parseUsageOutput(r.stdout), now);
  }

  private async readAiForBoat(source: UsageSource, fromAccount: AccountSandboxAiUsage | undefined, days: number, now = Date.now()): Promise<void> {
    const today = dayOf(now);
    if (fromAccount) {
      this.ledger.recordBoatAi(source, boatAiByDay(fromAccount.usage, fromAccount.dollars, source.harness, today), { proxied: true, live: true, now });
      return;
    }
    const boat = this.fleet.boat;
    if (boat && typeof boat.sandboxAiUsage === "function") {
      try {
        const sa = await boat.sandboxAiUsage(source.id, days);
        if (sa.proxied) {
          this.ledger.recordBoatAi(source, boatAiByDay(sa.usage, sa.dollars, source.harness, today), { proxied: true, live: true, now });
          return;
        }
        // Boat's AI proxy is off for this sandbox: fall back to reading on-boat records as an estimate.
      } catch (e) {
        if (e instanceof BoatError && e.status === 404) return;
        // If Boat's AI-usage endpoint is unavailable, fall back to on-boat records.
      }
    }
    await this.readOnBoat(source, now);
  }

  private async readBeforeStop(name: string): Promise<void> {
    const boat = await this.fleet.find(name);
    const now = Date.now();
    const capture = boat.routing?.delegation === "active" || boat.routing?.delegation === "shadow";
    const [, , result] = await Promise.all([
      this.readMachine(boat, true, now).catch(() => {}),
      this.readAiForBoat(boat, undefined, DEFAULT_AI_USAGE_DAYS, now).catch(() => {}),
      capture ? quietly(() => this.fleet.boat.exec(boat.id, handoffSummary, 15)).catch(() => undefined) : undefined,
    ]);
    if (result?.exitCode === 0) this.ledger.recordHandoffs(boat.id, handoffs.parse(JSON.parse(result.stdout)));
  }

  /** How long ago every live boat was last read, or Infinity when never. */
  get age(): number {
    return this.collectedAt === null ? Infinity : Date.now() - this.collectedAt;
  }

  /**
   * Reads Boat's machine-time and AI-proxy meters (and falls back to on-boat
   * logs only where Boat's proxy is off). Concurrent callers share one pass.
   */
  collect(days = DEFAULT_AI_USAGE_DAYS): Promise<void> {
    this.inflight ??= (async () => {
      try {
        const now = Date.now();
        const today = dayOf(now);
        const boats = await this.fleet.list();
        const liveIds = new Set(boats.map((b) => b.id));
        const unread: { name: string; why: string }[] = [];

        // 1. Account-wide proxied AI usage covers live AND recently-stopped sandboxes in one call.
        const accountAiMap = new Map<string, AccountSandboxAiUsage>();
        const boatClient = this.fleet.boat;
        if (boatClient && typeof boatClient.aiUsage === "function") {
          try {
            const acct = await boatClient.aiUsage({ days });
            for (const s of acct.sandboxes) {
              if (s.sandboxId) accountAiMap.set(s.sandboxId, s);
            }
          } catch {
            // E.g. 403 when API key lacks account.read: per-sandbox /ai-usage still works below.
          }
        }

        // 2. Read every live boat: Boat machine time + Boat AI proxy (or on-boat fallback if proxy is off).
        await Promise.all(
          boats.map(async (b) => {
            const errs: string[] = [];
            await this.readMachine(b, true, now).catch((e) => errs.push((e as Error).message));
            await this.readAiForBoat(b, accountAiMap.get(b.id), days, now).catch((e) => errs.push((e as Error).message));
            if (errs.length) unread.push({ name: b.name, why: errs.join("; ") });
          }),
        );

        // 3. Reconcile stopped/expired boats returned by `/ai-usage` so nothing is lost between readings.
        const prefix = this.fleet.config.boat.namePrefix ?? "";
        await Promise.all(
          [...accountAiMap.entries()]
            .filter(([id]) => !liveIds.has(id))
            .map(async ([id, item]) => {
              const existing = this.ledger.get(id);
              let source: UsageSource | undefined = existing
                ? { id: existing.id, name: existing.name, accounts: existing.accounts, harness: existing.harness, parent: existing.parent, coordinator: existing.coordinator, sims: existing.sims }
                : undefined;
              if (!source) {
                if (prefix && !(item.name ?? "").startsWith(prefix)) return;
                if (boatClient && typeof boatClient.get === "function") {
                  try {
                    const sb = await boatClient.get(id);
                    if (sb.labels?.flotilla !== "1") return;
                    source = toInfo(sb);
                  } catch (e) {
                    if (!(e instanceof BoatError && e.status === 404)) return;
                  }
                }
                source ??= {
                  id,
                  name: stripPrefix(item.name ?? id, prefix),
                  accounts: [],
                  harness: inferHarness(item.usage),
                };
              }
              this.ledger.recordBoatAi(source, boatAiByDay(item.usage, item.dollars, source.harness, today), { proxied: true, live: false, now });
            }),
        );

        // 4. Finalize machine time for boats that stopped since the last pass (`/sandboxes/{id}/usage` works after stop).
        if (boatClient && typeof boatClient.sandboxUsage === "function") {
          const needFinal = this.ledger.all().filter((r) => r.harness !== COORDINATOR_HARNESS && !liveIds.has(r.id) && !r.machineFinal);
          await Promise.all(
            needFinal.map(async (r) => {
              try {
                await this.readMachine(r, false, now);
              } catch (e) {
                if (e instanceof BoatError && e.status === 404) {
                  this.ledger.recordMachine(r, {}, { final: true, live: false, now });
                }
              }
            }),
          );
        }

        this.ledger.settle(liveIds);
        this.unread = unread;
        this.collectedAt = Date.now();
      } finally {
        this.inflight = undefined;
      }
    })();
    return this.inflight;
  }

  /** Adds one coordinator turn's tokens under the account it runs on, and under the coordinator when there are several. */
  addCoordinatorTurn(account: string, usage: ModelUsage[], coordinator?: { id: string; name: string }): void {
    if (!usage.length) return;
    if (!coordinator) return this.ledger.add({ id: `coordinator:${account}`, name: "coordinator", accounts: [account], harness: COORDINATOR_HARNESS }, usage);
    this.ledger.add({ id: `coordinator:${coordinator.id}:${account}`, name: coordinator.name, accounts: [account], harness: COORDINATOR_HARNESS, coordinator: coordinator.id }, usage);
  }

  /** `days` counts back from today (UTC): 1 is today alone. `fresh` rereads the plan limits. */
  async report(days?: number, fresh = false): Promise<UsageReport> {
    const sinceDay = days ? dayOf(Date.now() - (days - 1) * 86_400_000) : "";
    const plans = Object.entries(this.fleet.config.accounts).filter(([, a]) => a.claudeConfigDir);
    const limits = await Promise.all(plans.map(([name, a]) => this.readLimits(name, a.claudeConfigDir!, fresh ? 0 : undefined)));
    return {
      ...summarize(this.ledger.all(), this.fleet.config, sinceDay),
      days: days ?? null,
      pricesAsOf: PRICES_AS_OF,
      collectedAt: this.collectedAt,
      limits,
      unread: this.unread,
    };
  }
}

const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
export const dollars = (n: number) => (n > 0 && n < 0.005 ? "<$0.01" : `$${n.toFixed(2)}`);

function duration(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function costDetails(t: Totals): string[] {
  const c = t.costBreakdown;
  if (!c) return []; // A remote page running a previous release.
  const lifetimes: string[] = [];
  if (c.cacheWrite5m || c.cacheWrite1h) lifetimes.push(`5m ${dollars(c.cacheWrite5m)}`, `1h ${dollars(c.cacheWrite1h)}`);
  if (c.cacheWriteUnknown) lifetimes.push(`unknown lifetime ${dollars(c.cacheWriteUnknown)} at 5m`);
  const other = c.cacheWrite - c.cacheWrite5m - c.cacheWrite1h - c.cacheWriteUnknown;
  if (lifetimes.length && other > 1e-9) lifetimes.push(`other ${dollars(other)}`);
  const split = lifetimes.length ? ` (${lifetimes.join(", ")})` : "";
  return [`  input ${dollars(c.input)} · cache write ${dollars(c.cacheWrite)}${split} · cache read ${dollars(c.cacheRead)} · output ${dollars(c.output)}`];
}

/** The report as plain text, for `flotilla usage`. */
export function renderReport(r: UsageReport): string {
  const lines: string[] = [];
  const period = r.days === null ? "everything on record" : r.days === 1 ? "today" : `the last ${r.days} days`;
  for (const l of r.limits) {
    lines.push(`${l.account} (${l.subscription ?? "plan"})${l.available ? "" : `: limits unavailable${l.error ? ` (${l.error})` : ""}`}`);
    for (const w of l.windows) {
      lines.push(`  ${w.label.padEnd(18)} ${w.idle ? "not running" : w.percent === null ? "no reading" : `${Math.round(w.percent)}% used`}${w.resetsAt ? `, resets ${new Date(w.resetsAt).toLocaleString()}` : ""}`);
    }
    if (l.extra?.enabled) {
      lines.push(`  ${"extra usage".padEnd(18)} ${dollars(l.extra.usedDollars)}${l.extra.limitDollars === null ? "" : ` of $${l.extra.limitDollars.toFixed(2)}`} this month`);
    }
  }
  if (r.limits.length) lines.push("");

  const hasBoatMeters = r.boatCost > 0 || r.machineSeconds > 0 || r.hasProxied;
  if (hasBoatMeters) {
    lines.push(`Boat bill, ${period}`);
    lines.push(`  ${"machine time".padEnd(22)} ${duration(r.machineSeconds).padStart(12)}  ${dollars(r.machineCost).padStart(8)}`);
    if (r.hasProxied || r.aiProxyCost > 0) {
      lines.push(`  ${"AI proxy".padEnd(22)} ${"".padStart(12)}  ${dollars(r.aiProxyCost).padStart(8)}`);
    }
    lines.push(`  ${"total (Boat meters)".padEnd(22)} ${"".padStart(12)}  ${dollars(r.boatCost).padStart(8)}`, "");
  }

  if (hasBoatMeters && r.byDay.length) {
    lines.push(`${"day (UTC)".padEnd(12)} ${"boats".padStart(5)} ${"machine".padStart(9)} ${"AI proxy".padStart(9)} ${"boat total".padStart(10)}`);
    for (const d of r.byDay) {
      lines.push(`${d.day.padEnd(12)} ${String(d.boats).padStart(5)} ${dollars(d.machineCost).padStart(9)} ${dollars(d.aiProxyCost).padStart(9)} ${dollars(d.boatCost).padStart(10)}`);
    }
    lines.push("");
  }

  if (hasBoatMeters && r.byCoordinator.length) {
    lines.push(`${"coordinator".padEnd(22)} ${"boats".padStart(5)} ${"machine".padStart(9)} ${"AI proxy".padStart(9)} ${"boat total".padStart(10)}`);
    for (const c of r.byCoordinator) {
      lines.push(`${c.name.slice(0, 22).padEnd(22)} ${String(c.boats).padStart(5)} ${dollars(c.machineCost).padStart(9)} ${dollars(c.aiProxyCost).padStart(9)} ${dollars(c.boatCost).padStart(10)}`);
    }
    lines.push("");
  }

  // `input` is everything sent at the full or cache-write price; `cached` is what was read back from the cache.
  const row = (name: string, n: string, t: { requests: number; input: number; cacheRead: number; cacheWrite: number; output: number }, cost: string) =>
    `${name.padEnd(22)} ${n.padStart(5)} ${String(t.requests).padStart(8)} ${compact(t.input + t.cacheWrite).padStart(8)} ${compact(t.cacheRead).padStart(8)} ${compact(t.output).padStart(8)}  ${cost}`;
  const costOf = (t: Totals & { plan?: boolean; estimated?: boolean }) => {
    const cost = dollars(t.cost) + (t.lowerBound ? " (lower bound)" : "") + (t.unpriced.length ? ` + unpriced: ${t.unpriced.join(", ")}` : "");
    const base = t.plan ? `in plan (${cost} at list price)` : cost;
    return t.estimated ? `${base} (estimate)` : base;
  };
  lines.push(`Usage, ${period}`, "");
  lines.push(`${"account".padEnd(22)} ${"boats".padStart(5)} ${"requests".padStart(8)} ${"input".padStart(8)} ${"cached".padStart(8)} ${"output".padStart(8)}  est. cost`);
  for (const a of r.accounts) lines.push(row(a.account, String(a.boats), a, costOf(a)));
  if (!r.accounts.length) lines.push("no usage recorded");
  if (r.boats.length) {
    lines.push("", `${"boat".padEnd(22)} ${"".padStart(5)} ${"requests".padStart(8)} ${"input".padStart(8)} ${"cached".padStart(8)} ${"output".padStart(8)}  est. cost`);
    for (const b of r.boats) {
      const boatTag = b.boatCost > 0 ? ` · Boat ${dollars(b.boatCost)}` : "";
      lines.push(row(b.name, b.harness === COORDINATOR_HARNESS ? "local" : b.live ? "live" : "gone", b, `${costOf(b)}${boatTag}`), ...costDetails(b));
      if (b.routing) {
        const r = b.routing;
        const details = [b.item, r.selected ?? r.requested, r.reason, b.model && `requested ${b.model}`, b.models.length && `used ${b.models.join(", ")}`];
        lines.push("  " + details.filter(Boolean).join(" · "));
      }
    }
  }
  const billedBound = r.accounts.some((a) => !a.plan && a.lowerBound);
  lines.push(
    "",
    `Total model estimate (including plans): ${costOf(r.total)}`,
    ...costDetails(r.total),
    `Billed by the token: ${dollars(r.billedCost)}${billedBound ? " (lower bound)" : ""}, estimated at list prices last updated ${r.pricesAsOf}. The vendor's invoice is the real figure.`,
  );
  if (r.total.costBreakdown?.cacheWriteUnknown) lines.push("Claude writes of unknown lifetime use the 5m rate; affected estimates are a lower bound.");
  if (r.total.priceLimits?.includes("haikuContext")) lines.push("Haiku 5.5 uses the rate for prompts up to 100,000 tokens; affected estimates are a lower bound.");
  if (r.total.priceLimits?.includes("codexContext")) lines.push("Codex requests without a context split use short rates; affected estimates are a lower bound.");
  if (r.simBoats > 0) {
    lines.push(`Rystic simulators (${r.simBoats} ${r.simBoats === 1 ? "boat" : "boats"}) are billed directly by Rystic (https://www.rystic.ai/account), not Boat.`);
  }
  for (const u of r.unread) lines.push(`Could not read ${u.name}: ${u.why}`);
  return lines.join("\n");
}
