// What each boat has used, kept on this machine. Boat meters machine time
// (`/sandboxes/{id}/usage`) and proxied AI calls (`/ai-usage`,
// `/sandboxes/{id}/ai-usage`) directly; on-boat records are kept only where
// Boat's proxy is off, and are labeled as estimates.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isPlan } from "../catalog.ts";
import type { Config } from "../config.ts";
import type { Handoff } from "../delegation.ts";
import { expandHome } from "../env.ts";
import { SIM_LABEL, parseSimLabel } from "../fleet.ts";
import { displayRouting, type RoutingDecision } from "../routing.ts";
import { billableUsage, estimate, vendorOf, type CostBreakdown, type PriceLimit } from "./prices.ts";
import { isSubscriptionCredential, vendorOfCredential, type ModelUsage, type UsageCounts } from "./reader.ts";

export const LEDGER_PATH = expandHome(process.env.FLOTILLA_LEDGER ?? "~/.config/flotilla/usage.json");

/** The harness name the coordinator's own turns are recorded under. */
export const COORDINATOR_HARNESS = "coordinator";

/** Machine time from Boat's `GET /sandboxes/{id}/usage` for one UTC day. */
export interface MachineDay {
  /** Billable machine-seconds inside the UTC day, type multiplier already applied. */
  seconds: number;
  /** Exact Boat machine-time charge in dollars (`seconds / secondsPerDollar`). */
  dollars: number;
}

/** Boat AI proxy meter data for one UTC day, from `/ai-usage` or `/sandboxes/{id}/ai-usage`. */
export interface BoatAiDay {
  /** Boat AI proxy charge in dollars ($1 per 1,000 requests) for this UTC day. */
  dollars: number;
  /** Provider-reported usage rows for this UTC day. */
  usage: ModelUsage[];
}

/** Keep the launch request with its sandbox, even after the boat stops or its name is reused. */
interface LaunchMetadata {
  handoffs?: Handoff[];
  model?: string;
  item?: string;
  routing?: RoutingDecision;
}

export interface UsageRecord extends LaunchMetadata {
  /** A Boat sandbox id, or `coordinator:<id>:<account>` for a coordinator (`coordinator:<account>` from before there were several). */
  id: string;
  name: string;
  accounts: string[];
  harness: string;
  /** The boat that launched it, when one did. */
  parent?: string;
  /** The coordinator a boat worked for, or whose turns a coordinator row counts. */
  coordinator?: string;
  /** Simulators enabled on this boat (from the `flotilla.sims` display label), when any. */
  sims?: string[];
  firstSeen: number;
  lastSeen: number;
  live: boolean;
  /** True when Boat's AI proxy metered this boat; false when on-boat logs were read as an estimate. */
  proxied?: boolean;
  /** True once a final post-stop `/sandboxes/{id}/usage` reading (`running === false`) has been recorded. */
  machineFinal?: boolean;
  /** On-boat running totals as last read; the next reading is compared with them when proxy is off. */
  usage: ModelUsage[];
  /** On-boat (or local coordinator) model usage per UTC day (YYYY-MM-DD): list-price estimates. */
  days: Record<string, ModelUsage[]>;
  /** Boat-metered machine time per UTC day (YYYY-MM-DD), from `GET /sandboxes/{id}/usage`. */
  machineDays?: Record<string, MachineDay>;
  /** Boat-metered AI proxy usage per UTC day (YYYY-MM-DD), from `/ai-usage` and `/sandboxes/{id}/ai-usage`. */
  boatAiDays?: Record<string, BoatAiDay>;
}

export interface UsageSource extends LaunchMetadata {
  id: string;
  name: string;
  accounts: string[];
  harness: string;
  parent?: string;
  coordinator?: string;
  sims?: string[];
  simulators?: string[];
  labels?: Record<string, string>;
}

const COUNTS = ["requests", "input", "cacheRead", "cacheWrite", "output"] as const;
const LIFETIMES = ["cacheWrite5m", "cacheWrite1h", "cacheWriteExtra"] as const;
const DETAILS = [...LIFETIMES, "tieredRequests"] as const;
const keyOf = (u: ModelUsage) => `${u.harness}\n${u.model}`;
const roundUsd = (n: number) => Math.round(n * 1e6) / 1e6;

/** Extracts the simulator list from a boat object or sandbox display labels (`flotilla.sims`). */
export function simsOf(source: Pick<UsageSource, "sims" | "simulators" | "labels">): string[] | undefined {
  if (source.sims?.length) return [...source.sims];
  if (source.simulators?.length) return [...source.simulators];
  return parseSimLabel(source.labels?.[SIM_LABEL]);
}

/** The UTC calendar day of a time, as YYYY-MM-DD (matching Boat's billing days). */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The UTC day immediately after `day` (`YYYY-MM-DD`). */
export function nextDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** Every UTC day from `fromDay` through `toDay` inclusive. */
export function daysBetween(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  for (let d = fromDay; d <= toDay; d = nextDay(d)) {
    out.push(d);
    if (out.length >= 366) break;
  }
  return out;
}

function addInto(list: ModelUsage[], u: ModelUsage): void {
  const m = list.find((x) => keyOf(x) === keyOf(u));
  if (!m) {
    list.push({ ...u });
    return;
  }
  for (const k of COUNTS) m[k] += u[k];
  for (const k of DETAILS) if (u[k] !== undefined) m[k] = (m[k] ?? 0) + u[k];
  if (u.longContext) {
    const sum = { ...u.longContext };
    for (const k of COUNTS) sum[k] += m.longContext?.[k] ?? 0;
    m.longContext = sum;
  }
}

/** The first preview stored two Codex rows and excluded writes from input.
 * Fold those back into the original units on load, not in a separate migration. */
function singleRows(rows: ModelUsage[]): ModelUsage[] {
  if (!rows.some((u) => "contextTier" in u)) return rows;
  const result: ModelUsage[] = [];
  for (const row of rows) {
    if (!("contextTier" in row)) {
      addInto(result, row);
      continue;
    }
    const { contextTier, ...u } = row;
    u.input += u.cacheWrite;
    u.tieredRequests = u.requests;
    if (contextTier === "long") {
      const { requests, input, cacheRead, cacheWrite, output } = u;
      u.longContext = { requests, input, cacheRead, cacheWrite, output };
    }
    addInto(result, u);
  }
  return result;
}

/** The base release replaces usage without the optional fields, but keeps
 * them on days. Recover them only if those days exactly cover this snapshot. */
function baseline(old: UsageRecord, next: ModelUsage[]): ModelUsage[] {
  return old.usage.map((u) => {
    if (DETAILS.some((k) => u[k] !== undefined)) return u;
    if (!next.some((n) => keyOf(u) === keyOf(n) && DETAILS.some((k) => n[k] !== undefined))) return u;
    const past: ModelUsage[] = [];
    for (const day of Object.values(old.days)) {
      const row = day.find((r) => keyOf(r) === keyOf(u));
      if (row) addInto(past, row);
    }
    return past.length && COUNTS.every((k) => past[0][k] === u[k]) ? past[0] : u;
  });
}

/** An older reader left only aggregate counters in the running snapshot.
 * One tier tells us the delta's tier too. With both tiers, only the net
 * increase is known, so leave that interval unsplit and resume next sweep. */
function contextGrowth(old: ModelUsage, u: ModelUsage, d: ModelUsage): void {
  if (u.tieredRequests === undefined) return;
  d.tieredRequests = d.requests;
  if (!u.longContext) return;
  const long: UsageCounts = { ...u.longContext };
  if (old.requests && old.tieredRequests !== old.requests) {
    if (long.requests !== u.requests) {
      delete d.longContext;
      delete d.tieredRequests;
      return;
    }
    for (const k of COUNTS) long[k] = d[k];
  } else {
    for (const k of COUNTS) long[k] -= old.longContext?.[k] ?? 0;
  }
  if (long.requests) d.longContext = long;
  else delete d.longContext;
}

/** What `next` has beyond `prev`. A count that went down means the records started over, so all of it is new. */
export function growth(prev: ModelUsage[], next: ModelUsage[]): ModelUsage[] {
  const out: ModelUsage[] = [];
  for (const u of next) {
    const old = prev.find((x) => keyOf(x) === keyOf(u));
    const restarted = old !== undefined && COUNTS.some((k) => u[k] < old[k]);
    const d = { ...u };
    if (old && !restarted) {
      for (const k of COUNTS) d[k] = u[k] - old[k];
      contextGrowth(old, u, d);
      for (const k of LIFETIMES) if (u[k] !== undefined) d[k] = u[k] - (old[k] ?? 0);
      // Lifetime information learned about old writes is not new usage.
      // If this delta cannot be allocated, keep only its total at the 5m rate.
      if ((d.cacheWrite5m ?? 0) + (d.cacheWrite1h ?? 0) > d.cacheWrite + (d.cacheWriteExtra ?? 0) || LIFETIMES.some((k) => (d[k] ?? 0) < 0)) {
        for (const k of LIFETIMES) delete d[k];
      }
    }
    if (COUNTS.some((k) => d[k] > 0)) out.push(d);
  }
  return out;
}

function launchMetadata(source: LaunchMetadata): LaunchMetadata {
  // Only the display fields belong in Usage, never the work assessment or the pinned preset.
  return {
    ...(source.model ? { model: source.model } : {}),
    ...(source.item ? { item: source.item } : {}),
    ...(source.handoffs ? { handoffs: source.handoffs } : {}),
    ...(source.routing ? { routing: displayRouting(source.routing) } : {}),
  };
}

function mergeMeta(old: UsageRecord | undefined, source: UsageSource): UsageSource {
  const sims = simsOf(source) ?? old?.sims;
  const parent = source.parent ?? old?.parent;
  const coordinator = source.coordinator ?? old?.coordinator;
  return {
    id: source.id,
    ...launchMetadata(source),
    name: source.name || old?.name || source.id,
    accounts: source.accounts.length ? [...source.accounts] : [...(old?.accounts ?? [])],
    harness: source.harness || old?.harness || "claude",
    ...(parent ? { parent } : {}),
    ...(coordinator ? { coordinator } : {}),
    ...(sims?.length ? { sims } : {}),
  };
}

export class Ledger {
  private path: string;
  private records = new Map<string, UsageRecord>();

  constructor(path = LEDGER_PATH) {
    this.path = path;
    if (existsSync(path)) {
      for (const r of (JSON.parse(readFileSync(path, "utf8")).records ?? []) as UsageRecord[]) {
        const usage = singleRows(r.usage ?? []);
        const days = r.days ?? { [dayOf(r.lastSeen)]: usage };
        for (const day of Object.keys(days)) days[day] = singleRows(days[day]);
        this.records.set(r.id, { ...r, usage, days });
      }
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ records: [...this.records.values()] }, null, 1) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  get(id: string): UsageRecord | undefined {
    return this.records.get(id);
  }

  recordHandoffs(id: string, handoffs: Handoff[]): void {
    const record = this.records.get(id);
    if (!record) return;
    record.handoffs = handoffs;
    this.save();
  }

  all(): UsageRecord[] {
    return [...this.records.values()];
  }

  private put(source: UsageSource, totals: ModelUsage[], added: ModelUsage[], now: number): void {
    const old = this.records.get(source.id);
    const days = { ...old?.days };
    if (added.length) {
      const today = (days[dayOf(now)] = (days[dayOf(now)] ?? []).map((u) => ({ ...u })));
      for (const u of added) addInto(today, u);
    }
    this.records.set(source.id, {
      ...old,
      ...mergeMeta(old, source),
      firstSeen: old?.firstSeen ?? now,
      lastSeen: Math.max(old?.lastSeen ?? 0, now),
      live: true,
      usage: totals,
      days,
    });
    this.save();
  }

  /** Takes a boat's on-boat running totals (proxy off); what they grew by since the last reading counts for today. */
  record(boat: UsageSource, totals: ModelUsage[], now = Date.now()): void {
    const old = this.records.get(boat.id);
    this.put(boat, totals, growth(old ? baseline(old, totals) : [], totals), now);
    const cur = this.records.get(boat.id)!;
    if (cur.proxied === undefined) {
      cur.proxied = false;
      this.save();
    }
  }

  /** Adds one more piece of use, for a source that reports a turn at a time (e.g. local coordinator). */
  add(source: UsageSource, usage: ModelUsage[], now = Date.now()): void {
    const totals = (this.records.get(source.id)?.usage ?? []).map((u) => ({ ...u }));
    for (const u of usage) addInto(totals, u);
    this.put(source, totals, usage, now);
  }

  /** Records Boat-metered machine time (`GET /sandboxes/{id}/usage`) per UTC day. Authoritative & idempotent. */
  recordMachine(boat: UsageSource, machineDays: Record<string, MachineDay>, opts: { final?: boolean; live?: boolean; now?: number } = {}): void {
    const now = opts.now ?? Date.now();
    const old = this.records.get(boat.id);
    const merged: Record<string, MachineDay> = { ...old?.machineDays };
    for (const [day, m] of Object.entries(machineDays)) {
      if (day) merged[day] = { seconds: m.seconds, dollars: m.dollars };
    }
    const dayKeys = Object.keys(merged).sort();
    const firstFromDays = dayKeys.length ? Date.parse(`${dayKeys[0]}T00:00:00Z`) : now;
    this.records.set(boat.id, {
      ...old,
      ...mergeMeta(old, boat),
      firstSeen: old?.firstSeen ?? Math.min(now, firstFromDays),
      lastSeen: Math.max(old?.lastSeen ?? 0, now),
      live: opts.live ?? old?.live ?? true,
      usage: old?.usage ?? [],
      days: old?.days ?? {},
      machineDays: merged,
      ...(opts.final ? { machineFinal: true } : old?.machineFinal ? { machineFinal: true } : {}),
    });
    this.save();
  }

  /** Records Boat-metered AI proxy usage (`/ai-usage`, `/sandboxes/{id}/ai-usage`) per UTC day. Authoritative & idempotent. */
  recordBoatAi(boat: UsageSource, boatAiDays: Record<string, BoatAiDay>, opts: { proxied?: boolean; live?: boolean; now?: number } = {}): void {
    const now = opts.now ?? Date.now();
    const old = this.records.get(boat.id);
    const merged: Record<string, BoatAiDay> = { ...old?.boatAiDays };
    for (const [day, d] of Object.entries(boatAiDays)) {
      if (day) merged[day] = { dollars: d.dollars, usage: d.usage.map((u) => ({ ...u })) };
    }
    const dayKeys = Object.keys(merged).sort();
    const firstFromDays = dayKeys.length ? Date.parse(`${dayKeys[0]}T00:00:00Z`) : now;
    this.records.set(boat.id, {
      ...old,
      ...mergeMeta(old, boat),
      firstSeen: old?.firstSeen ?? Math.min(now, firstFromDays),
      lastSeen: Math.max(old?.lastSeen ?? 0, now),
      live: opts.live ?? old?.live ?? true,
      proxied: opts.proxied ?? true,
      usage: old?.usage ?? [],
      days: old?.days ?? {},
      boatAiDays: merged,
    });
    this.save();
  }

  /** Marks every boat record not in `liveIds` as stopped. */
  settle(liveIds: Set<string>): void {
    let changed = false;
    for (const r of this.records.values()) {
      const live = r.harness === COORDINATOR_HARNESS || liveIds.has(r.id);
      if (r.live !== live) {
        r.live = live;
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

export interface Totals {
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** Estimated model dollars at list price, over the models that have a price. */
  cost: number;
  costBreakdown: CostBreakdown;
  /** Where incomplete pricing information forced use of the cheapest rate. */
  lowerBound: boolean;
  priceLimits: PriceLimit[];
  /** Models with tokens but no price, so `cost` leaves them out. */
  unpriced: string[];
}

/** Exact Boat-metered costs in dollars (machine time + AI proxy). */
export interface BoatCosts {
  /** Billable machine-seconds from `GET /sandboxes/{id}/usage`. */
  machineSeconds: number;
  /** Machine time charge in dollars from `GET /sandboxes/{id}/usage`. */
  machineCost: number;
  /** Boat AI proxy charge in dollars from `/ai-usage` and `/sandboxes/{id}/ai-usage`. */
  aiProxyCost: number;
  /** Total Boat bill: `machineCost + aiProxyCost`. */
  boatCost: number;
}

export interface AccountSummary extends Totals {
  account: string;
  vendor: string;
  /** A subscription: its tokens are not billed one by one, so `cost` is what a key would have paid. */
  plan: boolean;
  /** Boats that used it in the period; the coordinator is not a boat. */
  boats: number;
  models: string[];
  /** True when any usage for this account came from on-boat/local estimates rather than Boat's proxy. */
  estimated: boolean;
  /** True when any usage for this account was metered by Boat's AI proxy. */
  proxied: boolean;
}

export interface BoatSummary extends Totals, BoatCosts, LaunchMetadata {
  id: string;
  name: string;
  accounts: string[];
  harness: string;
  models: string[];
  /** The boat that launched it, when one did. */
  parent?: string;
  /** The coordinator it worked for, when it had one. */
  coordinator?: string;
  /** Simulators enabled on this boat (`flotilla.sims`), when any. */
  sims?: string[];
  /** True when everything it used went to plans, so its `cost` is not a bill. */
  plan: boolean;
  /** True when Boat's AI proxy metered this boat. */
  proxied: boolean;
  /** True when model/token readings came from on-boat logs (proxy off) or local coordinator turns. */
  estimated: boolean;
  live: boolean;
  firstSeen: number;
  lastSeen: number;
}

export interface CoordinatorSummary extends Totals, BoatCosts {
  /** Coordinator id, or `""` for boats without a coordinator. */
  coordinator: string;
  /** Coordinator display name when known, else id or `"No coordinator"`. */
  name: string;
  /** Distinct boats under this coordinator in the period. */
  boats: number;
  /** Distinct simulator boats under this coordinator in the period. */
  simBoats: number;
  /** True when any AI usage in this group came from on-boat or local estimates. */
  estimated: boolean;
}

export interface DaySummary extends Totals, BoatCosts {
  /** UTC calendar day (`YYYY-MM-DD`). */
  day: string;
  /** Distinct boats active on this day. */
  boats: number;
  /** True when any AI usage on this day came from on-boat or local estimates. */
  estimated: boolean;
}

export interface UsageSummary extends BoatCosts {
  /** The first UTC day counted, or "" for everything on record. */
  sinceDay: string;
  accounts: AccountSummary[];
  /** Boats, then the coordinator's rows (harness `coordinator`). */
  boats: BoatSummary[];
  /** Totals grouped by coordinator (plus unassigned boats). */
  byCoordinator: CoordinatorSummary[];
  /** Totals per UTC day (`YYYY-MM-DD`), newest first. */
  byDay: DaySummary[];
  total: Totals;
  /** Estimated dollars across model accounts that bill by the token (at list prices). */
  billedCost: number;
  /** What the plans' tokens would have cost on a key (at list prices). */
  planCost: number;
  /** Tokens of every kind that went to plans. */
  planTokens: number;
  /** Number of boats with Rystic simulators (`flotilla.sims`) in the period. */
  simBoats: number;
  /** True when any AI usage in the period came from on-boat/local estimates. */
  hasEstimates: boolean;
  /** True when any boat in the period had Boat's AI proxy on. */
  hasProxied: boolean;
}

const zero = (): Totals => ({
  requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, unpriced: [], lowerBound: false, priceLimits: [],
  costBreakdown: { input: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, cacheRead: 0, output: 0 },
});
const zeroBoat = (): BoatCosts => ({ machineSeconds: 0, machineCost: 0, aiProxyCost: 0, boatCost: 0 });
const tokens = (t: Totals) => t.input + t.cacheRead + t.cacheWrite + t.output;

function addTo(t: Totals, u: ModelUsage, c: ReturnType<typeof estimate>): void {
  for (const k of COUNTS) t[k] += u[k];
  if (c === undefined) {
    if (u.input + u.output + u.cacheRead + u.cacheWrite > 0 && !t.unpriced.includes(u.model)) t.unpriced.push(u.model);
  } else {
    t.cost += c.cost;
    for (const reason of c.priceLimits) if (!t.priceLimits.includes(reason)) t.priceLimits.push(reason);
    t.lowerBound ||= c.lowerBound;
    for (const k of Object.keys(c.costBreakdown) as (keyof CostBreakdown)[]) t.costBreakdown[k] += c.costBreakdown[k];
  }
}

function addBoatCosts(target: BoatCosts, mSec: number, mUsd: number, proxyUsd: number): void {
  target.machineSeconds += mSec;
  target.machineCost += mUsd;
  target.aiProxyCost += proxyUsd;
  target.boatCost += mUsd + proxyUsd;
}

function finalizeBoatCosts<T extends BoatCosts>(target: T): T {
  target.machineCost = roundUsd(target.machineCost);
  target.aiProxyCost = roundUsd(target.aiProxyCost);
  target.boatCost = roundUsd(target.boatCost);
  return target;
}

/** The account a model's tokens went to: the boat's account at that model's vendor, else Boat credential, else its first. */
export function accountFor(model: string, accounts: string[], config: Pick<Config, "accounts">, credential?: string): string {
  const modelVendor = vendorOf(model);
  const vendor = modelVendor !== "other" ? modelVendor : vendorOfCredential(credential);
  const matching = accounts.filter((a) => config.accounts[a]?.vendor === vendor);
  if (matching.length) {
    if (credential) {
      const wantPlan = isSubscriptionCredential(credential);
      const exact = matching.find((a) => isPlan(config.accounts[a]) === wantPlan);
      if (exact) return exact;
    }
    return matching[0];
  }
  if (credential) return credential;
  return accounts[0] ?? "unknown";
}

/** Usage from `sinceDay` through `untilDay` (UTC, inclusive), by account, boat, coordinator, and day. */
export function summarize(records: UsageRecord[], config: Pick<Config, "accounts" | "prices">, sinceDay = "", untilDay = ""): UsageSummary {
  const inRange = (day: string) => day >= sinceDay && (!untilDay || day <= untilDay);
  const accounts = new Map<string, AccountSummary & { ids: Set<string> }>();
  const coordMap = new Map<string, CoordinatorSummary & { boatIds: Set<string>; simIds: Set<string> }>();
  const dayMap = new Map<string, DaySummary & { boatIds: Set<string> }>();
  const coordNames = new Map<string, string>();
  for (const r of records) {
    if (r.harness === COORDINATOR_HARNESS && r.coordinator && r.name) coordNames.set(r.coordinator, r.name);
  }
  const boats: BoatSummary[] = [];
  const total = zero();
  const overall = zeroBoat();
  let simBoats = 0;
  let hasEstimates = false;
  let hasProxied = false;

  const ensureCoord = (key: string) => {
    let c = coordMap.get(key);
    if (!c) {
      const name = key === "" ? "No coordinator" : coordNames.get(key) ?? key;
      coordMap.set(key, (c = { ...zero(), ...zeroBoat(), coordinator: key, name, boats: 0, simBoats: 0, estimated: false, boatIds: new Set(), simIds: new Set() }));
    }
    return c;
  };
  const ensureDay = (day: string) => {
    let d = dayMap.get(day);
    if (!d) dayMap.set(day, (d = { ...zero(), ...zeroBoat(), day, boats: 0, estimated: false, boatIds: new Set() }));
    return d;
  };

  for (const r of records) {
    const isBoat = r.harness !== COORDINATOR_HARNESS;
    const hasSims = isBoat && Boolean(r.sims?.length);
    const machineDays = r.machineDays ?? {};
    const boatAiDays = r.boatAiDays ?? {};
    const recordDays = new Set<string>([
      ...Object.keys(machineDays).filter(inRange),
      ...Object.keys(boatAiDays).filter(inRange),
      ...Object.keys(r.days).filter(inRange),
    ]);

    let hasActivity = false;
    let usedAnyModel = false;
    const proxied = isBoat && Boolean(r.proxied || Object.keys(boatAiDays).some(inRange));
    const boat: BoatSummary = {
      ...zero(),
      ...zeroBoat(),
      id: r.id,
      ...launchMetadata(r),
      name: r.name,
      accounts: r.accounts,
      harness: r.harness,
      models: [],
      ...(r.parent ? { parent: r.parent } : {}),
      ...(r.coordinator ? { coordinator: r.coordinator } : {}),
      ...(r.sims?.length ? { sims: r.sims } : {}),
      plan: true,
      proxied,
      estimated: false,
      live: r.live,
      firstSeen: r.firstSeen,
      lastSeen: r.lastSeen,
    };

    const coordKey = r.coordinator ?? (isBoat ? "" : "coordinator");
    let coord: (CoordinatorSummary & { boatIds: Set<string>; simIds: Set<string> }) | undefined;

    for (const day of [...recordDays].sort()) {
      const m = isBoat ? machineDays[day] : undefined;
      const mSec = m?.seconds ?? 0;
      const mUsd = m?.dollars ?? 0;

      // Prefer Boat's proxy meter when present for this day (or when the boat is proxied); fall back to on-boat logs otherwise.
      const boatAi = isBoat ? boatAiDays[day] : undefined;
      const useBoatAi = Boolean(boatAi) || (isBoat && r.proxied === true);
      const proxyUsd = boatAi?.dollars ?? 0;
      const aiRows = useBoatAi ? (boatAi?.usage ?? []) : (r.days[day] ?? []);
      const dayEstimated = !useBoatAi && aiRows.length > 0;

      if (mSec === 0 && mUsd === 0 && proxyUsd === 0 && aiRows.length === 0) continue;
      hasActivity = true;

      if (!coord) coord = ensureCoord(coordKey);
      const dayEntry = ensureDay(day);
      if (isBoat) {
        coord.boatIds.add(r.id);
        if (hasSims) coord.simIds.add(r.id);
        dayEntry.boatIds.add(r.id);
      }

      addBoatCosts(boat, mSec, mUsd, proxyUsd);
      addBoatCosts(coord, mSec, mUsd, proxyUsd);
      addBoatCosts(dayEntry, mSec, mUsd, proxyUsd);
      addBoatCosts(overall, mSec, mUsd, proxyUsd);

      if (dayEstimated) {
        boat.estimated = true;
        coord.estimated = true;
        dayEntry.estimated = true;
        hasEstimates = true;
      }

      for (const row of aiRows) {
        const cost = estimate(row, config.prices, useBoatAi);
        const u = cost?.usage ?? billableUsage(row, useBoatAi);
        usedAnyModel = true;
        addTo(boat, u, cost);
        addTo(total, u, cost);
        addTo(coord, u, cost);
        addTo(dayEntry, u, cost);
        if (u.model && !boat.models.includes(u.model)) boat.models.push(u.model);
        const name = accountFor(u.model, r.accounts, config, u.credential);
        let a = accounts.get(name);
        if (!a) {
          const def = config.accounts[name];
          const v = def?.vendor ?? (vendorOf(u.model) !== "other" ? vendorOf(u.model) : vendorOfCredential(u.credential));
          const plan = def ? isPlan(def) : isSubscriptionCredential(u.credential);
          accounts.set(name, (a = { ...zero(), account: name, vendor: v, plan, boats: 0, models: [], estimated: false, proxied: false, ids: new Set() }));
        }
        addTo(a, u, cost);
        if (dayEstimated) a.estimated = true;
        else a.proxied = true;
        if (!a.plan) boat.plan = false;
        if (u.model && !a.models.includes(u.model)) a.models.push(u.model);
        if (isBoat) a.ids.add(r.id);
      }
    }

    if (!hasActivity && !(isBoat && r.live)) continue;
    if (!usedAnyModel) boat.plan = false;
    if (proxied) hasProxied = true;
    if (hasSims) simBoats++;
    if (isBoat && r.live && !coord) {
      coord = ensureCoord(coordKey);
      coord.boatIds.add(r.id);
      if (hasSims) coord.simIds.add(r.id);
    }
    boats.push(finalizeBoatCosts(boat));
  }

  const list = [...accounts.values()]
    .map(({ ids, ...a }) => ({ ...a, boats: ids.size }))
    .sort((a, b) => b.cost - a.cost || a.account.localeCompare(b.account));
  const plans = list.filter((a) => a.plan);
  const rank = (b: BoatSummary) => (b.harness === COORDINATOR_HARNESS ? 2 : b.live ? 0 : 1);
  const byCoordinator = [...coordMap.values()]
    .map(({ boatIds, simIds, ...c }) => finalizeBoatCosts({ ...c, boats: boatIds.size, simBoats: simIds.size }))
    .sort((a, b) => b.boatCost - a.boatCost || b.cost - a.cost || a.name.localeCompare(b.name));
  const byDay = [...dayMap.values()]
    .map(({ boatIds, ...d }) => finalizeBoatCosts({ ...d, boats: boatIds.size }))
    .sort((a, b) => b.day.localeCompare(a.day));

  return {
    sinceDay,
    ...finalizeBoatCosts(overall),
    accounts: list,
    boats: boats.sort((a, b) => rank(a) - rank(b) || b.lastSeen - a.lastSeen),
    byCoordinator,
    byDay,
    total,
    billedCost: list.filter((a) => !a.plan).reduce((s, a) => s + a.cost, 0),
    planCost: plans.reduce((s, a) => s + a.cost, 0),
    planTokens: plans.reduce((s, a) => s + tokens(a), 0),
    simBoats,
    hasEstimates,
    hasProxied,
  };
}
