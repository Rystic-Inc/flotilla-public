import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { BoatClient, type Sandbox } from "../src/boat.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { COORDINATOR_LOGIN_TERMS_NOTE, COORDINATOR_NAMES, coordinatorAuth, coordinatorChoices, fromSdkUsage, turnUsage } from "../src/coordinator.ts";
import { Fleet, SIM_LABEL, toInfo } from "../src/fleet.ts";
import { serveUi } from "../src/ui/server.ts";
import { Ledger, accountFor, dayOf, growth, nextDay, summarize, type UsageRecord } from "../src/usage/ledger.ts";
import { parseLimits, type PlanLimits } from "../src/usage/limits.ts";
import { canonicalModel, costOf, estimate, vendorOf } from "../src/usage/prices.ts";
import { BOAT_USAGE_SCRIPT, boatAiByDay, parseUsageOutput, type ModelUsage } from "../src/usage/reader.ts";
import { UsageTracker, dollars, renderReport } from "../src/usage/tracker.ts";

const use = (harness: string, model: string, input: number, output: number, cacheRead = 0, cacheWrite = 0, requests = 1): ModelUsage => ({ harness, model, requests, input, cacheRead, cacheWrite, output });
const tmp = () => mkdtempSync(join(tmpdir(), "flotilla-usage-"));
const DAY = 86_400_000;
// Noon, so a test's "yesterday" and "today" are different local days in any time zone.
const NOON = new Date(2026, 10, 28, 12).getTime();

function writeLines(path: string, lines: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
}

function readTranscripts(home: string): ModelUsage[] {
  const r = spawnSync("python3", ["-"], { input: BOAT_USAGE_SCRIPT, env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return parseUsageOutput(r.stdout);
}

test("the boat reader puts all four agents' records on one footing", () => {
  const home = tmp();
  const claude = (id: string, model: string, u: object) => ({ type: "assistant", message: { id, model, usage: u } });
  writeLines(join(home, ".claude/projects/-home-user/s1.jsonl"), [
    { type: "user", message: { content: "hi" } },
    // One message written twice, once per content block: counted once.
    claude("m1", "claude-haiku-5-5", { input_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, output_tokens: 7 }),
    claude("m1", "claude-haiku-5-5", { input_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, output_tokens: 7 }),
    claude("m2", "claude-haiku-5-5", { input_tokens: 1, output_tokens: 2 }),
    claude("m3", "<synthetic>", { input_tokens: 999, output_tokens: 999 }),
    "not json",
  ]);
  writeLines(join(home, ".codex/sessions/2026/11/28/rollout-a.jsonl"), [
    { type: "turn_context", payload: { model: "gpt-5.4-mini" } },
    { type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 20 } } },
    { type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 20 } } },
  ]);
  writeLines(join(home, ".gemini/antigravity-cli/brain/b1/.system_generated/logs/transcript_full.jsonl"), [
    { type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-medium", input_tokens: 50, cache_read_tokens: 40, output_tokens: 5 },
    { type: "USER_INPUT", model: "gemini-4-hydrogen-medium" },
  ]);
  writeLines(join(home, ".pi/agent/sessions/x/s.jsonl"), [{ message: { model: "gemini-3.5-flash-lite", usage: { input: 10, output: 3, cacheRead: 8, cacheWrite: 1 } } }]);

  assert.deepEqual(readTranscripts(home), [
    use("antigravity", "gemini-4-hydrogen", 50, 5, 40),
    use("claude", "claude-haiku-5-5", 5, 9, 100, 30, 2),
    { ...use("codex", "gpt-5.4-mini", 100, 20, 900), tieredRequests: 1 },
    use("pi", "gemini-3.5-flash-lite", 10, 3, 8, 1),
  ]);
});

test("a boat with no agent records reads as no usage, and garbage output is an error", () => {
  const r = spawnSync("python3", ["-"], { input: BOAT_USAGE_SCRIPT, env: { ...process.env, HOME: tmp() }, encoding: "utf8" });
  assert.deepEqual(parseUsageOutput(r.stdout), []);
  assert.throws(() => parseUsageOutput("{}"), /no usage list/);
});

test("a model id is priced under its plain name, and an unknown model has no price", () => {
  assert.equal(canonicalModel("google:gemini-3.5-flash-lite"), "gemini-3.5-flash-lite");
  assert.equal(canonicalModel("claude-haiku-5-5-20261001"), "claude-haiku-5-5");
  assert.equal(vendorOf("google:gemini-4-neon"), "google");
  assert.equal(vendorOf("gpt-5.4-mini"), "openai");
  assert.equal(vendorOf("claude-opus-5-5"), "anthropic");
  // 1M input at $2, 1M cache reads at $0.10, 1M cache writes at $2.50, 1M output at $10.
  assert.equal(costOf(use("claude", "claude-sonnet-5-5", 1e6, 1e6, 1e6, 1e6)), 14.6);
  assert.equal(costOf(use("pi", "mystery-1", 5, 5)), undefined);
  assert.equal(costOf(use("pi", "mystery-1", 1e6, 0), { "mystery-1": { input: 3, cacheRead: 0, cacheWrite: 0, output: 0 } }), 3);
});

test("growth is what a reading adds, and a count that fell means the records started over", () => {
  const before = [use("claude", "m", 100, 10, 0, 0, 2)];
  assert.deepEqual(growth(before, [use("claude", "m", 150, 12, 0, 0, 3), use("pi", "n", 5, 1)]), [use("claude", "m", 50, 2, 0, 0, 1), use("pi", "n", 5, 1)]);
  assert.deepEqual(growth(before, before), []);
  assert.deepEqual(growth(before, [use("claude", "m", 30, 3)]), [use("claude", "m", 30, 3)]);
});

test("the ledger files each reading's growth under the day it was read, and survives a reload", () => {
  const path = join(tmp(), "usage.json");
  const ledger = new Ledger(path);
  const boat = { id: "bx_1", name: "alpha", accounts: ["anthropic"], harness: "claude" };
  ledger.record(boat, [use("claude", "claude-haiku-5-5", 100, 10)], NOON - DAY);
  ledger.record(boat, [use("claude", "claude-haiku-5-5", 400, 40, 0, 0, 3)], NOON);
  ledger.add({ id: "coordinator:anthropic", name: "coordinator", accounts: ["anthropic"], harness: "coordinator" }, [use("coordinator", "claude-opus-5-5", 1000, 100)], NOON);
  ledger.add({ id: "coordinator:anthropic", name: "coordinator", accounts: ["anthropic"], harness: "coordinator" }, [use("coordinator", "claude-opus-5-5", 1000, 100)], NOON);

  const again = new Ledger(path);
  const alpha = again.all().find((r) => r.id === "bx_1")!;
  assert.deepEqual(alpha.days, { [dayOf(NOON - DAY)]: [use("claude", "claude-haiku-5-5", 100, 10)], [dayOf(NOON)]: [use("claude", "claude-haiku-5-5", 300, 30, 0, 0, 2)] });
  assert.equal(alpha.firstSeen, NOON - DAY);
  assert.deepEqual(again.all().find((r) => r.harness === "coordinator")!.usage, [use("coordinator", "claude-opus-5-5", 2000, 200, 0, 0, 2)]);
  assert.equal(readFileSync(path, "utf8").includes("sk-"), false);

  again.settle(new Set());
  assert.equal(again.all().find((r) => r.id === "bx_1")!.live, false);
  assert.equal(again.all().find((r) => r.harness === "coordinator")!.live, true);
});

test("a ledger written before days were kept counts its totals on the day last seen", () => {
  const path = join(tmp(), "usage.json");
  writeFileSync(path, JSON.stringify({ records: [{ id: "bx_9", name: "old", accounts: ["openai"], harness: "codex", firstSeen: NOON, lastSeen: NOON, live: false, usage: [use("codex", "gpt-5.4-mini", 10, 1)] }] }));
  assert.deepEqual(new Ledger(path).all()[0].days, { [dayOf(NOON)]: [use("codex", "gpt-5.4-mini", 10, 1)] });
});

function accounts(): Config["accounts"] {
  return {
    anthropic: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "ANTHROPIC_API_KEY" } } },
    plan: { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: { fromEnv: "T" } }, claudeConfigDir: "~/.claude-plan" },
    google: { vendor: "google", env: { GEMINI_API_KEY: { fromEnv: "GEMINI_API_KEY" } } },
  };
}

test("a model's tokens go to the boat's account at that model's vendor", () => {
  const config = { accounts: accounts() };
  assert.equal(accountFor("google:gemini-4-neon", ["anthropic", "google"], config), "google");
  assert.equal(accountFor("claude-opus-5-5", ["anthropic", "google"], config), "anthropic");
  assert.equal(accountFor("mystery-1", ["google"], config), "google");
  assert.equal(accountFor("mystery-1", [], config), "unknown");
});

test("the summary splits billed accounts from plans, and a period counts only its own days", () => {
  const ledger = new Ledger(join(tmp(), "usage.json"));
  ledger.record({ id: "bx_1", name: "keyed", accounts: ["anthropic"], harness: "claude" }, [use("claude", "claude-sonnet-5-5", 1e6, 0)], NOON - 3 * DAY);
  ledger.record({ id: "bx_1", name: "keyed", accounts: ["anthropic"], harness: "claude" }, [use("claude", "claude-sonnet-5-5", 2e6, 0, 0, 0, 2)], NOON);
  ledger.record({ id: "bx_2", name: "planned", accounts: ["plan"], harness: "claude" }, [use("claude", "claude-sonnet-5-5", 0, 1e6), use("claude", "mystery-1", 7, 7)], NOON);
  ledger.record({ id: "bx_3", name: "fresh", accounts: ["google"], harness: "pi" }, [], NOON);
  ledger.record({ id: "bx_4", name: "gone", accounts: ["google"], harness: "pi" }, [], NOON);
  ledger.add({ id: "coordinator:plan", name: "coordinator", accounts: ["plan"], harness: "coordinator" }, [use("coordinator", "claude-sonnet-5-5", 1e6, 0)], NOON);
  ledger.settle(new Set(["bx_1", "bx_2", "bx_3"]));
  const config = { accounts: accounts() };

  const all = summarize(ledger.all(), config);
  assert.equal(all.billedCost, 4);
  assert.equal(all.planCost, 12);
  assert.equal(all.planTokens, 2e6 + 14);
  assert.equal(all.total.requests, 5);
  const plan = all.accounts.find((a) => a.account === "plan")!;
  assert.deepEqual([plan.plan, plan.boats, plan.unpriced], [true, 1, ["mystery-1"]]);
  assert.deepEqual([all.accounts.find((a) => a.account === "anthropic")!.plan, all.accounts.find((a) => a.account === "anthropic")!.boats], [false, 1]);
  // A live boat is listed before it has used anything; a stopped one that used nothing is not. The coordinator comes last.
  assert.deepEqual(all.boats.map((b) => b.name).sort(), ["coordinator", "fresh", "keyed", "planned"]);
  assert.deepEqual(all.boats.filter((b) => b.plan).map((b) => b.name).sort(), ["coordinator", "planned"]);
  assert.equal(all.boats.at(-1)!.harness, "coordinator");

  const today = summarize(ledger.all(), config, dayOf(NOON));
  assert.equal(today.billedCost, 2);
  assert.equal(today.boats.find((b) => b.name === "keyed")!.requests, 1);
  assert.equal(summarize(ledger.all(), config, dayOf(NOON + DAY)).accounts.length, 0);
});

test("plan limits keep the windows the plan reports, and a closed 5-hour window reads as unused", () => {
  const parsed = parseLimits({
    five_hour: null,
    seven_day: { utilization: 41, resets_at: "2026-11-29T01:00:00+00:00" },
    seven_day_opus: null,
    model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-11-29T01:00:00+00:00" }],
    extra_usage: { is_enabled: true, monthly_limit: 4000, used_credits: 125, decimal_places: 2 },
  });
  assert.deepEqual(parsed.windows, [
    { label: "5-hour window", percent: 0, resetsAt: null, idle: true },
    { label: "7-day window", percent: 41, resetsAt: "2026-11-29T01:00:00+00:00" },
    { label: "7-day, Fable", percent: 0, resetsAt: "2026-11-29T01:00:00+00:00" },
  ]);
  assert.deepEqual(parsed.extra, { enabled: true, usedDollars: 1.25, limitDollars: 40 });
  assert.deepEqual(parseLimits(undefined), { windows: [], extra: undefined });
  assert.deepEqual(parseLimits({ five_hour: { utilization: 88, resets_at: null } }).windows, [{ label: "5-hour window", percent: 88, resetsAt: null }]);
});

/** A fleet of named boats whose usage reader prints what the test sets. */
function fakeFleet(config: Config = { ...defaultConfig(), accounts: accounts() }) {
  const boats = new Map<string, { id: string; name: string; accounts: string[]; harness: string; state: string }>();
  const output = new Map<string, string | Error>();
  const log: string[] = [];
  const fleet = {
    config,
    hooks: {} as Fleet["hooks"],
    list: async () => [...boats.values()],
    find: async (name: string) => boats.get(name) ?? Promise.reject(new Error(`no boat named ${name}`)),
    exec: async (name: string) => {
      log.push(`read ${name}`);
      const o = output.get(name);
      if (o instanceof Error) throw o;
      return o === undefined ? { exitCode: 1, stdout: "", stderr: "python3: not found" } : { exitCode: 0, stdout: o, stderr: "" };
    },
    async stop(name: string) {
      await fleet.hooks.beforeStop?.(name);
      log.push(`delete ${name}`);
      boats.delete(name);
    },
  };
  const add = (name: string, account: string, usage?: ModelUsage[]) => {
    boats.set(name, { id: `bx_${name}`, name, accounts: [account], harness: "claude", state: "idle" });
    if (usage) output.set(name, JSON.stringify({ usage }));
  };
  return { fleet: fleet as unknown as Fleet, stop: (n: string) => fleet.stop(n), add, output, log, config };
}

const noLimits = async (account: string): Promise<PlanLimits> => ({ account, available: true, subscription: "max", windows: [{ label: "7-day window", percent: 41, resetsAt: null }], checkedAt: 0 });

test("Claude keeps both cache write lifetimes, deduplicates messages and prices fable", () => {
  const home = tmp();
  const message = (id: string, usage: object) => ({ type: "assistant", message: { id, model: "fable", usage } });
  const mixed = message("a", {
    input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 2e6,
    cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 1e6 },
  });
  writeLines(join(home, ".claude/projects/x/test.jsonl"), [
    mixed, mixed, message("b", { cache_creation: { ephemeral_1h_input_tokens: 1e6 } }),
  ]);
  const rows = readTranscripts(home);
  assert.deepEqual(rows, [{ ...use("claude", "fable", 1e6, 1e6, 1e6, 2e6, 2), cacheWriteExtra: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 2e6 }]);
  assert.equal(canonicalModel("fable"), "claude-fable-5-2");
  assert.equal(costOf(rows[0]), 90.2);
});

test("Codex tiers each whole request on inclusive input at 272000, without billing writes twice", () => {
  const home = tmp();
  const call = (response_id: string, input_tokens: number, cached_input_tokens: number, cache_write_input_tokens: number, output_tokens: number) =>
    ({ type: "token_usage_record", payload: { response_id, usage: { input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens } } });
  const long = call("c", 272001, 270000, 1000, 8000);
  writeLines(join(home, ".codex/sessions/x/rollout-test.jsonl"), [
    { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
    call("a", 1000, 0, 0, 1000), call("b", 272000, 200000, 20000, 3000), long, long,
  ]);
  const rows = readTranscripts(home);
  assert.deepEqual(rows, [{
    ...use("codex", "gpt-6.3-astra", 75001, 12000, 470000, 21000, 3), tieredRequests: 3,
    longContext: { requests: 1, input: 2001, output: 8000, cacheRead: 270000, cacheWrite: 1000 },
  }]);
  assert.equal(costOf(rows[0]), 1.596016);
  assert.equal(estimate(rows[0])?.cost, 1.596016);
});

test("Sol prices short and long writes and output; a configured flat price still wins", () => {
  const counts = { input: 2e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6, requests: 20 };
  const short = { ...counts, harness: "codex", model: "gpt-6.2-sol", tieredRequests: 20 };
  const long = { ...short, longContext: counts };
  assert.equal(costOf(short), 14.6);
  assert.equal(costOf(long), 24.2);
  assert.equal(costOf(long, { "gpt-6.2-sol": { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 } }), 10);
});

test("split readings survive growth, a repeated sweep, a UTC day change and reload", () => {
  const path = join(tmp(), "usage.json");
  const ledger = new Ledger(path);
  const boat = { id: "bx_a", name: "boat", accounts: [], harness: "codex" };
  const claude = (five: number, hour: number): ModelUsage => ({
    ...use("claude", "opus", 0, 0, 0, five + hour, five + hour), cacheWrite5m: five, cacheWrite1h: hour,
  });
  const codex = (short: number, long: number): ModelUsage => {
    const n = short + long;
    return {
      ...use("codex", "gpt-6.3-astra", short * 1000 + long * 300000 + 4 * n, 2 * n, 3 * n, 4 * n, n), tieredRequests: n,
      longContext: { requests: long, input: long * 300004, output: 2 * long, cacheRead: 3 * long, cacheWrite: 4 * long },
    };
  };
  const first = [claude(3, 4), codex(1, 2)];
  ledger.record(boat, first, NOON - DAY);
  ledger.record(boat, first, NOON);
  ledger.record(boat, [claude(5, 6), codex(3, 2)], NOON);
  ledger.record(boat, [claude(6, 6), codex(4, 3)], NOON);
  const again = new Ledger(path);
  assert.deepEqual(again.get(boat.id)?.days[dayOf(NOON - DAY)], first);
  assert.deepEqual(again.get(boat.id)?.days[dayOf(NOON)], [claude(3, 2), codex(3, 1)]);
  const today = summarize(again.all(), { accounts: {} }, dayOf(NOON));
  assert.equal(today.total.requests, 9);
  assert.equal(today.total.input, 303000);
  assert.equal(today.total.cacheWrite, 21);
});

test("old ledger prices writes as 5m and Codex as a lower bound without recharging the upgrade sweep", async () => {
  const path = join(tmp(), "usage.json");
  const boat = { id: "bx_old", name: "legacy", accounts: [], harness: "codex" };
  const old = [use("claude", "opus", 0, 0, 0, 1e6), use("codex", "gpt-6.3-astra", 2e6, 1e6, 1e6, 1e6, 2)];
  writeFileSync(path, JSON.stringify({ records: [{ ...boat, firstSeen: NOON, lastSeen: NOON, live: true, usage: old, days: { [dayOf(NOON)]: old } }] }));
  const ledger = new Ledger(path);
  const tracker = new UsageTracker(fakeFleet().fleet, ledger, noLimits);
  const report = await tracker.report();
  assert.equal(report.total.cost, 63.4);
  assert.equal(report.total.costBreakdown.cacheWriteUnknown, 5);
  assert.equal(report.total.lowerBound, true);
  const text = renderReport(report);
  assert.match(text, /legacy .*lower bound/i);
  assert.match(text, /total model estimate.*lower bound/i);
  assert.match(text, /unknown.*lifetime.*5m/i);
  assert.match(text, /Codex.*short.*lower bound/i);

  const current: ModelUsage[] = [
    { ...old[0], cacheWrite5m: 0, cacheWrite1h: 1e6 },
    { ...old[1], tieredRequests: 2, longContext: { requests: 1, input: 1950000, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 } },
  ];
  ledger.record(boat, current, NOON + DAY);
  assert.equal(ledger.get(boat.id)?.days[dayOf(NOON + DAY)], undefined);
  ledger.record(boat, [{ ...current[0], cacheWrite: 2e6, cacheWrite1h: 2e6, requests: 2 }, current[1]], NOON + DAY);
  const later = summarize(ledger.all(), { accounts: {} }, dayOf(NOON + DAY));
  assert.equal(later.total.cost, 8);
  assert.equal(later.total.lowerBound, false);
  assert.equal(later.total.costBreakdown.cacheWriteUnknown, 0);
});

test("the first split Codex reading keeps a known tier and only falls back for an ambiguous delta", () => {
  const old = use("codex", "gpt-6.3-astra", 300000, 100, 0, 50000);
  const one = { input: 300000, output: 100, cacheRead: 0, cacheWrite: 50000, requests: 1 };
  const long = { ...old, tieredRequests: 1, longContext: one };
  const two = { input: 600000, output: 200, cacheRead: 0, cacheWrite: 100000, requests: 2 };
  const twice = { ...old, ...two, tieredRequests: 2, longContext: two };
  assert.deepEqual(growth([old], [twice]), [long]);
  const short = use("codex", old.model, 100, 10);
  const mixed = { ...long, input: 300100, output: 110, requests: 2, tieredRequests: 2 };
  assert.deepEqual(growth([old], [mixed]), [short]);
  assert.deepEqual(growth([mixed], [{ ...twice, input: 600100, output: 210, requests: 3, tieredRequests: 3 }]), [long]);
  // A restarted transcript has no old usage to subtract.
  const restarted = { ...short, tieredRequests: 1 };
  assert.deepEqual(growth([old], [restarted]), [restarted]);
});

// The on-disk part of record/put, growth and addInto from 304b0b2.
// Deliberately do not import the current counter list, key or delta logic.
function recordWithBase(path: string, next: ModelUsage[], now: number) {
  const file = JSON.parse(readFileSync(path, "utf8")) as { records: UsageRecord[] };
  const r = file.records[0];
  const counts = ["requests", "input", "cacheRead", "cacheWrite", "output"] as const;
  const key = (u: ModelUsage) => `${u.harness}\n${u.model}`;
  const added: ModelUsage[] = [];
  for (const u of next) {
    const old = r.usage.find((x) => key(x) === key(u));
    const restarted = old !== undefined && counts.some((k) => u[k] < old[k]);
    const d = { ...u };
    if (old && !restarted) for (const k of counts) d[k] = u[k] - old[k];
    if (counts.some((k) => d[k] > 0)) added.push(d);
  }
  if (added.length) {
    const today = (r.days[dayOf(now)] = (r.days[dayOf(now)] ?? []).map((u) => ({ ...u })));
    for (const u of added) {
      const m = today.find((x) => key(x) === key(u));
      if (!m) today.push({ ...u });
      else for (const k of counts) m[k] += u[k];
    }
  }
  r.lastSeen = now;
  r.usage = next;
  writeFileSync(path, JSON.stringify(file));
  return added;
}

test("Codex rollback and roll-forward keep one row, the same requests and the same price", () => {
  for (const [short, long] of [[3, 1], [3, 0], [0, 1]]) {
    const home = tmp();
    const model = "gpt-6.3-astra";
    const requests = short + long;
    const fixture = (i: number) => ({ type: "token_usage_record", payload: { response_id: "r" + i, usage: {
      input_tokens: i < short ? 1000 : 300000, cached_input_tokens: 100, cache_write_input_tokens: 200, output_tokens: 10,
    } } });
    writeLines(join(home, ".codex/sessions/x/rollout-test.jsonl"), [
      { type: "turn_context", payload: { model } }, ...Array.from({ length: requests }, (_, i) => fixture(i)),
    ]);
    const path = join(home, "usage.json");
    const boat = { id: "bx_1", name: "alpha", accounts: [], harness: "codex" };
    const latest = readTranscripts(home);
    const base = use("codex", model, short * 900 + long * 299900, 10 * requests, 100 * requests, 200 * requests, requests);
    const ledger = new Ledger(path);
    ledger.record(boat, latest, NOON);
    const before = summarize(ledger.all(), { accounts: {} }).total;
    assert.deepEqual(recordWithBase(path, [base], NOON), [], "the old reader sees no growth");
    const forward = new Ledger(path);
    forward.record(boat, latest, NOON);
    const saved = forward.get(boat.id)!;
    assert.equal(saved.usage.length, 1);
    assert.equal(saved.days[dayOf(NOON)].length, 1);
    assert.equal(before.requests, requests);
    assert.equal(before.lowerBound, false);
    assert.deepEqual(summarize(forward.all(), { accounts: {} }).total, before);

    // A real addition by the old version has no tier. Keep its writes
    // disjoint in the estimate and do not reprice the known long requests.
    const more = { ...base, requests: requests + 1, input: base.input + 900, cacheWrite: base.cacheWrite + 200 };
    recordWithBase(path, [more], NOON);
    const mixed = summarize(new Ledger(path).all(), { accounts: {} }).total;
    assert.equal(mixed.requests, requests + 1);
    assert.equal(mixed.input, before.input + 700);
    assert.ok(Math.abs(mixed.cost - before.cost - 0.0076) < 1e-10);
    assert.equal(mixed.lowerBound, true);
  }
});

test("Claude split-only writes survive a base reader that saw no aggregate", () => {
  const home = tmp();
  writeLines(join(home, ".claude/projects/x/test.jsonl"), [
    { type: "assistant", message: { id: "m", model: "opus", usage: { cache_creation: { ephemeral_1h_input_tokens: 1e6 } } } },
  ]);
  const path = join(home, "usage.json");
  const boat = { id: "bx_a", name: "alpha", accounts: [], harness: "claude" };
  const latest = readTranscripts(home);
  new Ledger(path).record(boat, latest, NOON);
  assert.deepEqual(recordWithBase(path, [use("claude", "opus", 0, 0)], NOON), []);
  const forward = new Ledger(path);
  // Resume on the next day with another request but no more writes.
  forward.record(boat, [{ ...latest[0], requests: 2 }], NOON + DAY);
  const total = summarize(forward.all(), { accounts: {} }).total;
  assert.equal(total.requests, 2);
  assert.equal(total.cacheWrite, 1e6);
  assert.equal(total.cost, 8);
  assert.equal(total.lowerBound, false);
});

test("a rollback does not discard the Claude lifetime baseline for the first new writes", () => {
  const path = join(tmp(), "usage.json");
  const boat = { id: "bx_a", name: "alpha", accounts: [], harness: "claude" };
  const base = use("claude", "opus", 0, 0, 0, 1e6);
  new Ledger(path).record(boat, [{ ...base, cacheWrite5m: 0, cacheWrite1h: 1e6 }], NOON);
  assert.deepEqual(recordWithBase(path, [base], NOON), []);
  const forward = new Ledger(path);
  forward.record(boat, [{ ...base, requests: 2, cacheWrite: 2e6, cacheWrite5m: 0, cacheWrite1h: 2e6 }], NOON + DAY);
  const today = summarize(forward.all(), { accounts: {} }, dayOf(NOON + DAY));
  assert.equal(today.total.cost, 8);
  assert.equal(today.total.lowerBound, false);
});

test("a two-row preview ledger upgrades without counting either Codex tier twice", () => {
  const path = join(tmp(), "usage.json");
  const boat = { id: "bx_1", name: "alpha", accounts: [], harness: "codex" };
  const model = "gpt-6.3-astra";
  const usage = [
    { ...use("codex", model, 290000, 500, 20000, 10000), contextTier: "long" },
    { ...use("codex", model, 50000, 100, 0, 10000), contextTier: "short" },
  ];
  writeFileSync(path, JSON.stringify({ records: [{ ...boat, firstSeen: NOON, lastSeen: NOON, live: true, usage, days: { [dayOf(NOON)]: usage } }] }));
  const ledger = new Ledger(path);
  const row = { ...use("codex", model, 360000, 600, 20000, 20000, 2), tieredRequests: 2,
    longContext: { requests: 1, input: 300000, output: 500, cacheRead: 20000, cacheWrite: 10000 } };
  ledger.record(boat, [row], NOON);
  const saved = new Ledger(path);
  assert.deepEqual(saved.get(boat.id)?.days[dayOf(NOON)], [row]);
  assert.equal(summarize(saved.all(), { accounts: {} }).total.cost, costOf(row));
});

test("unknown Claude write lifetimes mark boat, coordinator, proxy and billed totals as lower bounds", async () => {
  for (const source of ["boat", "coordinator", "proxy", "split"]) {
    const ledger = new Ledger(join(tmp(), "usage.json"));
    const boat = { id: "bx_a", name: "alpha", accounts: ["anthropic"], harness: "claude" };
    const row = use("claude", "opus", 0, 0, 0, 1e6);
    const tracker = new UsageTracker(fakeFleet().fleet, ledger, noLimits);
    if (source === "proxy") ledger.recordBoatAi(boat, { [dayOf(NOON)]: { dollars: 0.01, usage: [row] } });
    else if (source === "coordinator") tracker.addCoordinatorTurn("anthropic", [{ ...row, harness: "coordinator" }]);
    else ledger.record(boat, [source === "split" ? { ...row, cacheWrite5m: 1e6, cacheWrite1h: 0 } : row], NOON);
    const r = await tracker.report();
    assert.equal(estimate(ledger.all()[0].usage[0] ?? row)?.lowerBound, source !== "split");
    for (const t of [r.total, ...r.boats, ...r.accounts, ...r.byCoordinator, ...r.byDay]) {
      assert.equal(t.lowerBound, source !== "split", source);
      assert.equal(t.cost, 5);
    }
    const text = renderReport(r);
    assert.doesNotMatch(text, /Codex requests|Haiku 5.5/);
    if (source === "split") assert.doesNotMatch(text, /lower bound/);
    else assert.match(text, /Billed by the token: \$5\.00 \(lower bound\)/);
  }
});

test("Haiku 5.5 and its alias disclose short-prompt pricing as a lower bound even with split writes", async () => {
  for (const model of ["claude-haiku-5-5", "haiku"]) {
    const f = fakeFleet();
    f.add("alpha", "anthropic", [{ ...use("claude", model, 1e6, 1e6, 0, 1e6), cacheWrite1h: 1e6 }]);
    const tracker = new UsageTracker(f.fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
    await tracker.collect();
    const report = await tracker.report();
    assert.equal(report.total.cost, 0.8);
    assert.equal(report.total.lowerBound, true);
    const text = renderReport(report);
    assert.match(text, /Haiku 5\.5.*100,000.*lower bound/);
    assert.match(text, /Billed by the token: \$0\.80 \(lower bound\)/);
    assert.doesNotMatch(text, /unknown lifetime|Codex requests/);
  }
});

test("partial Claude lifetimes and proxy totals disclose only the missing splits", async () => {
  const home = tmp();
  writeLines(join(home, ".claude/projects/x/test.jsonl"), [
    { type: "assistant", message: { id: "old", model: "opus", usage: { cache_creation_input_tokens: 1e6 } } },
    { type: "assistant", message: { id: "new", model: "opus", usage: {
      cache_creation_input_tokens: 2e6, cache_creation: { ephemeral_1h_input_tokens: 2e6 },
    } } },
  ]);
  const ledger = new Ledger(join(tmp(), "usage.json"));
  ledger.record({ id: "bx_a", name: "alpha", accounts: ["anthropic"], harness: "claude" }, readTranscripts(home), NOON);
  ledger.recordBoatAi({ id: "bx_b", name: "proxy", accounts: ["openai"], harness: "codex" }, {
    [dayOf(NOON)]: { dollars: 0.01, usage: [use("codex", "gpt-6.2-sol", 1e6, 0, 1e6, 1e6, 10)] },
  });
  const report = await new UsageTracker(fakeFleet().fleet, ledger, noLimits).report();
  assert.equal(report.boatCost, 0.01, "the proxy bill stays separate from model estimates");
  const alpha = report.boats.find((b) => b.name === "alpha")!;
  assert.equal(alpha.cost, 21);
  assert.equal(alpha.costBreakdown.cacheWrite1h, 16);
  assert.equal(alpha.costBreakdown.cacheWriteUnknown, 5);
  const proxy = report.boats.find((b) => b.name === "proxy")!;
  assert.equal(proxy.lowerBound, true);
  assert.equal(proxy.cost, 4.6);
  assert.equal(report.total.lowerBound, true);
  assert.equal(report.total.costBreakdown.cacheWriteUnknown, 5);
  assert.match(renderReport(report), /Billed by the token: \$25\.60 \(lower bound\)/);
});

test("usage shows per-boat and total cost components including Claude 5m and 1h writes", async () => {
  const f = fakeFleet();
  f.add("alpha", "anthropic", [{ ...use("claude", "fable", 1e6, 1e6, 1e6, 3e6), cacheWrite5m: 1e6, cacheWrite1h: 2e6 }]);
  const longContext = { requests: 1, input: 2e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 };
  f.add("beta", "openai", [{ harness: "codex", model: "gpt-6.3-astra", ...longContext, longContext, tieredRequests: 1 }]);
  const tracker = new UsageTracker(f.fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  await tracker.collect();
  const report = await tracker.report();
  assert.equal(report.total.cost, 187);
  assert.deepEqual(report.total.costBreakdown, {
    input: 24, cacheWrite: 62, cacheWrite5m: 10, cacheWrite1h: 32, cacheWriteUnknown: 0, cacheRead: 1, output: 100,
  });
  assert.deepEqual(report.byDay[0].costBreakdown, report.total.costBreakdown);
  assert.deepEqual(report.byCoordinator[0].costBreakdown, report.total.costBreakdown);
  const text = renderReport(report);
  assert.match(text, /alpha .*\$90\.20.*\n +input \$8\.00 .*cache write \$42\.00 .*5m \$10\.00.*1h \$32\.00.*cache read \$0\.20.*output \$40\.00/);
  assert.match(text, /beta .*\$96\.80.*\n +input \$16\.00 .*cache write \$20\.00 .*cache read \$0\.80.*output \$60\.00/);
  assert.match(text, /Total model estimate.*\$187\.00.*\n +input \$24\.00 .*cache write \$62\.00 .*5m \$10\.00.*1h \$32\.00.*cache read \$1\.00.*output \$100\.00/);
  assert.doesNotMatch(text, /lower bound|unknown lifetime|unpriced/);
});

test("the Usage tab shows lifetime dollars per boat and marks the total when a split is missing", async () => {
  const f = fakeFleet({ ...defaultConfig(), accounts: {} });
  f.add("alpha", "anthropic", [{ ...use("claude", "opus", 0, 0, 0, 3e6), cacheWrite5m: 1e6, cacheWrite1h: 1e6 }]);
  f.add("beta", "openai", [use("codex", "gpt-6.3-astra", 2e6, 0, 0, 1e6)]);
  const tracker = new UsageTracker(f.fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  await tracker.collect();
  const report = { ...await tracker.report(), tracked: true };
  const html = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const script = html.slice(html.indexOf("// ---- Usage ----"), html.indexOf("function renderChip("));
  const el = (_tag: string, _cls?: string, text = "") => ({
    style: {}, textContent: text,
    append(...children: unknown[]) { this.textContent += " " + children.join(" "); },
    toString() { return this.textContent; },
  });
  let text = "";
  runInNewContext(script + "\nusageData = report; renderUsage();", {
    report, el, setupData: null, catalog: null,
    $: () => ({ replaceChildren(...children: unknown[]) { text = children.join(" "); } }),
  });
  assert.match(text, /alpha .*cache write \$18\.00.*5m \$5\.00.*1h \$8\.00.*unknown lifetime \$5\.00/);
  assert.match(text, /Total model estimate.*\$36\.00.*lower bound.*input \$8\.00.*cache write \$28\.00.*other \$10\.00/);
});

test("collecting reads every live boat, names the ones it could not read, and marks the gone", async () => {
  const f = fakeFleet();
  f.add("alpha", "anthropic", [use("claude", "claude-sonnet-5-5", 1e6, 0)]);
  f.add("beta", "plan", [use("claude", "claude-sonnet-5-5", 1e6, 0)]);
  f.add("broken", "google");
  const tracker = new UsageTracker(f.fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  assert.equal(tracker.age, Infinity);
  await Promise.all([tracker.collect(), tracker.collect()]);
  assert.equal(f.log.filter((l) => l === "read alpha").length, 1);
  assert.ok(tracker.age < 5000);

  const report = await tracker.report();
  assert.deepEqual(report.unread, [{ name: "broken", why: "python3: not found" }]);
  assert.equal(report.billedCost, 2);
  assert.equal(report.planCost, 2);
  assert.deepEqual(report.limits.map((l) => [l.account, l.windows[0].percent]), [["plan", 41]]);
  assert.equal(report.days, null);
  assert.deepEqual(report.boats.map((b) => [b.name, b.live]).sort(), [["alpha", true], ["beta", true]]);

  const text = renderReport(report);
  assert.match(text, /plan \(max\)\n {2}7-day window +41% used/);
  assert.match(text, /anthropic +1 +1 +1\.00M +0 +0 {2}\$2\.00/);
  assert.match(text, /plan +1 +1 +1\.00M +0 +0 {2}in plan \(\$2\.00 at list price\)/);
  assert.match(text, /Could not read broken: python3: not found/);
});

test("a boat is read one last time before it is deleted, and its usage outlives it", async () => {
  const f = fakeFleet();
  f.add("alpha", "anthropic", [use("claude", "claude-sonnet-5-5", 1e6, 0)]);
  const tracker = new UsageTracker(f.fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  await f.stop("alpha");
  assert.deepEqual(f.log, ["read alpha", "delete alpha"]);
  await tracker.collect();
  const report = await tracker.report(1);
  assert.deepEqual(report.boats.map((b) => [b.name, b.live, b.cost]), [["alpha", false, 2]]);
  assert.equal(report.days, 1);
});

test("a boat that cannot be read is still stopped", async () => {
  const f = fakeFleet();
  f.add("alpha", "anthropic");
  f.output.set("alpha", new Error("the boat is not answering"));
  new UsageTracker(f.fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  await f.stop("alpha");
  assert.deepEqual(f.log, ["read alpha", "delete alpha"]);
});

test("the coordinator signs in with an API key by default, and allows a subscription login with a terms note", () => {
  const a = accounts();
  assert.deepEqual(coordinatorAuth({ accounts: a, coordinator: { account: "plan" } }), { account: "plan", claudeConfigDir: "~/.claude-plan", note: COORDINATOR_LOGIN_TERMS_NOTE });
  assert.deepEqual(coordinatorAuth({ accounts: a, coordinator: { account: "anthropic" } }), { account: "anthropic", apiKey: { fromEnv: "ANTHROPIC_API_KEY" } });
  assert.throws(() => coordinatorAuth({ accounts: a, coordinator: { account: "google" } }), /neither an ANTHROPIC_API_KEY/);
  assert.throws(() => coordinatorAuth({ accounts: a, coordinator: { account: "nope" } }), /not in the config/);
  // The older fields still work, and usage lands on the account they match.
  assert.deepEqual(coordinatorAuth({ accounts: a, coordinator: { claudeConfigDir: "~/.claude-plan" } }), { account: "plan", claudeConfigDir: "~/.claude-plan", note: COORDINATOR_LOGIN_TERMS_NOTE });
  assert.deepEqual(coordinatorAuth({ accounts: a }), { account: "anthropic", apiKey: { fromEnv: "ANTHROPIC_API_KEY" } });
  assert.deepEqual(coordinatorChoices({ accounts: a }), [{ account: "anthropic", kind: "key" }, { account: "plan", kind: "login", note: COORDINATOR_LOGIN_TERMS_NOTE }]);
});

test("a coordinator turn counts only what the session's totals grew by", () => {
  const opus = (n: number) => ({ inputTokens: 10 * n, outputTokens: 2 * n, cacheReadInputTokens: 300 * n, cacheCreationInputTokens: 40 * n });
  const haiku = { inputTokens: 1000, outputTokens: 14 };
  const first = fromSdkUsage({ "claude-haiku-5-5": haiku, "claude-opus-5-5": opus(1) });
  assert.deepEqual(turnUsage([], first, 3), [use("coordinator", "claude-haiku-5-5", 1000, 14), use("coordinator", "claude-opus-5-5", 10, 2, 300, 40)]);
  // The second turn of a session reports the first turn's tokens again; only Opus was called.
  const second = fromSdkUsage({ "claude-haiku-5-5": haiku, "claude-opus-5-5": opus(2) });
  assert.deepEqual(turnUsage(first, second, 3), [use("coordinator", "claude-opus-5-5", 10, 2, 300, 40, 3)]);
  assert.deepEqual(turnUsage(second, second, 1), []);
  assert.deepEqual(fromSdkUsage(undefined), []);
});

test("the page's usage and coordinator-account routes", async () => {
  const f = fakeFleet();
  f.add("alpha", "anthropic", [use("claude", "claude-sonnet-5-5", 1e6, 0)]);
  const tracker = new UsageTracker(f.fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  tracker.addCoordinatorTurn("plan", [use("coordinator", "claude-opus-5-5", 1e6, 0)], { id: "kq2m", name: "Fix imports" });
  const saved: Config[] = [];
  const ui = await serveUi(f.fleet, { port: 0, usage: tracker, saveConfig: (c) => saved.push(structuredClone(c)) });
  const post = (path: string, body: unknown, headers: Record<string, string> = { "x-flotilla": "1" }) =>
    fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    const usage = await (await fetch(`${ui.url}/api/usage?days=1`)).json();
    assert.equal(usage.tracked, true);
    assert.equal(usage.days, 1);
    assert.equal(usage.billedCost, 2);
    assert.equal(usage.planCost, 4);
    assert.equal(usage.coordinators.length, 1);
    assert.ok((COORDINATOR_NAMES as readonly string[]).includes(usage.coordinators[0].name));
    assert.deepEqual([usage.coordinators[0].account, usage.coordinators[0].kind], ["anthropic", "key"]);
    // A coordinator's own turns are a row of their own, under its name.
    const row = usage.boats.find((b: any) => b.harness === "coordinator");
    assert.deepEqual([row.id, row.name, row.coordinator, row.accounts], ["coordinator:kq2m:plan", "Fix imports", "kq2m", ["plan"]]);
    assert.deepEqual(f.log, ["read alpha"]);

    // Refresh rereads the boats; a plain load soon after does not.
    assert.equal((await (await post("/api/usage", {})).json()).billedCost, 2);
    await fetch(`${ui.url}/api/usage`);
    assert.deepEqual(f.log, ["read alpha", "read alpha"]);

    const id = usage.coordinators[0].id;
    assert.equal((await post(`/api/coordinators/${id}/account`, { account: "plan" }, {})).status, 403);
    assert.equal((await post(`/api/coordinators/${id}/account`, { account: "google" })).status, 400);
    const changed = await (await post(`/api/coordinators/${id}/account`, { account: "plan" })).json();
    assert.deepEqual([changed.account, changed.kind], ["plan", "login"]);
    assert.deepEqual(saved.at(-1)!.coordinator, { account: "plan" });
    assert.equal((await (await fetch(`${ui.url}/api/coordinators/${id}/account`)).json()).account, "plan");
  } finally {
    await ui.close();
  }
});

test("without a tracker the page is told usage is not tracked", async () => {
  const ui = await serveUi(fakeFleet().fleet, { port: 0, saveConfig: () => {} });
  try {
    assert.deepEqual(await (await fetch(`${ui.url}/api/usage`)).json(), { tracked: false });
  } finally {
    await ui.close();
  }
});

test("a page started on an older flotilla's one conversation shows it as a coordinator, and closing it deletes its file", async () => {
  const root = mkdtempSync(join(tmpdir(), "flotilla-coord-"));
  const path = join(root, "coordinator.json");
  const dir = join(root, "coordinators");
  const log = [
    { seq: 1, kind: "user", text: "launch two boats" },
    { seq: 2, kind: "busy", busy: true },
    { seq: 3, kind: "text", text: "Launched." },
    { seq: 4, kind: "done" },
    { seq: 5, kind: "busy", busy: false },
  ];
  writeFileSync(path, JSON.stringify({ memory: {}, log }));
  const f = fakeFleet();
  const claimed: string[] = [];
  Object.assign(f.fleet, { release: async () => [], claim: async (id: string) => (claimed.push(id), []) });
  const ui = await serveUi(f.fleet, { port: 0, saveConfig: () => {}, coordinators: dir, legacyCoordinator: path });
  try {
    const [c] = ((await (await fetch(`${ui.url}/api/coordinators`)).json()) as any).coordinators;
    assert.equal(c.name, "Coordinator");
    assert.deepEqual(claimed, [c.id], "it keeps the boats it looked after");
    const res = await fetch(`${ui.url}/api/coordinators/${c.id}/stream`);
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes('"seq":5')) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const got = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    assert.deepEqual(got, log);

    assert.deepEqual(readdirSync(root).sort(), ["coordinator.json.moved", "coordinators"]);
    const closed = (await (await fetch(`${ui.url}/api/coordinators/${c.id}/close`, { method: "POST", headers: { "x-flotilla": "1" } })).json()) as any;
    assert.equal(closed.closed, c.id);
    const fresh = closed.coordinators[0];
    assert.deepEqual(readdirSync(dir), [`${fresh.id}.json`]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, `${fresh.id}.json`), "utf8")).log, []);
  } finally {
    await ui.close();
  }
});

// ---- Boat meters, proxy on/off, and cent reconciliation ----

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("simulator display label flotilla.sims is parsed into BoatInfo and preserved on relabel", async () => {
  assert.equal(SIM_LABEL, "flotilla.sims");
  assert.deepEqual(toInfo({ id: "bx_1", name: "a", state: "idle", labels: { [SIM_LABEL]: "stripe, slack" } }).sims, ["stripe", "slack"]);
  assert.equal(toInfo({ id: "bx_2", name: "b", state: "idle", labels: { [SIM_LABEL]: "false" } }).sims, undefined);
  assert.equal(toInfo({ id: "bx_3", name: "c", state: "idle", labels: { [SIM_LABEL]: "" } }).sims, undefined);

  let patched: Record<string, string> | undefined;
  const sb: Sandbox = {
    id: "bx_1",
    name: "sim-boat",
    state: "idle",
    labels: { flotilla: "1", "flotilla.name": "sim-boat", "flotilla.harness": "claude", [SIM_LABEL]: "stripe,slack" },
  };
  const fakeFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    if (init?.method === "GET" && u.pathname.endsWith("/sandboxes")) return jsonRes(200, { sandboxes: [sb], pageInfo: { hasMore: false } });
    if (init?.method === "PATCH" && u.pathname.endsWith("/sandboxes/bx_1")) {
      patched = JSON.parse(String(init.body)).labels;
      return jsonRes(200, { ok: true });
    }
    return jsonRes(404, { error: "not found" });
  };
  const fleet = new Fleet(defaultConfig(), new BoatClient({ apiKey: "k", fetch: fakeFetch }), {});
  await fleet.assign("sim-boat", "c1");
  assert.equal(patched?.[SIM_LABEL], "stripe,slack");
  assert.equal(patched?.["flotilla.coordinator"], "c1");
});

test("boatAiByDay splits proxy dollars across UTC days cleanly and preserves exact totals", () => {
  const days = boatAiByDay(
    [
      { day: "2026-11-29", credential: "claude-subscription", model: "claude-sonnet-5-5", requests: 412, errors: 1, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 100 },
      { day: "2026-11-30", credential: "anthropic-api-key", model: "claude-opus-5-5", requests: 588, errors: 0, inputTokens: 2000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
    1.0,
    "claude",
    "2026-11-30",
  );
  assert.equal(days["2026-11-29"].dollars, 0.412);
  assert.equal(days["2026-11-30"].dollars, 0.588);
  assert.equal(days["2026-11-29"].dollars + days["2026-11-30"].dollars, 1.0);
  assert.equal(days["2026-11-29"].usage[0].credential, "claude-subscription");
  assert.equal(days["2026-11-29"].usage[0].errors, 1);
});

test("a day's total reconciles with Boat's meters to the cent (proxy on, expired boats, no simulator surcharge)", async () => {
  const today = dayOf(Date.now());
  const calls: string[] = [];
  const execCalls: string[] = [];

  // Live boats: alpha (c1, no sims) and beta (c1, flotilla.sims=stripe,slack).
  // Expired boat: gamma (c2, flotilla.sims=stripe) stopped before collect(), still on Boat's /ai-usage & /sandboxes/{id}/usage.
  // Unrelated non-flotilla sandbox: other_1 (must be ignored).
  const sandboxes = new Map<string, Sandbox>([
    ["bx_alpha", { id: "bx_alpha", name: "alpha", state: "running", labels: { flotilla: "1", "flotilla.name": "alpha", "flotilla.harness": "claude", "flotilla.accounts": "anthropic", "flotilla.coordinator": "c1" } }],
    ["bx_beta", { id: "bx_beta", name: "beta", state: "idle", labels: { flotilla: "1", "flotilla.name": "beta", "flotilla.harness": "codex", "flotilla.accounts": "openai", "flotilla.coordinator": "c1", [SIM_LABEL]: "stripe,slack" } }],
    ["bx_gamma", { id: "bx_gamma", name: "gamma", state: "stopped", labels: { flotilla: "1", "flotilla.name": "gamma", "flotilla.harness": "claude", "flotilla.accounts": "anthropic", "flotilla.coordinator": "c2", [SIM_LABEL]: "stripe" } }],
    ["bx_other", { id: "bx_other", name: "someone-else", state: "running", labels: {} }],
  ]);

  const machineMeters: Record<string, { seconds: number; dollars: number; running: boolean }> = {
    bx_alpha: { seconds: 42_500, dollars: 0.425, running: true },
    bx_beta: { seconds: 120_000, dollars: 1.2, running: true },
    bx_gamma: { seconds: 85_000, dollars: 0.85, running: false },
  };

  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    calls.push(`${u.pathname}${u.search}`);
    if (u.pathname === "/api/v1/sandboxes") {
      // Only live flotilla boats are returned by list().
      return jsonRes(200, { sandboxes: [sandboxes.get("bx_alpha")!, sandboxes.get("bx_beta")!], pageInfo: { hasMore: false } });
    }
    if (u.pathname === "/api/v1/ai-usage") {
      return jsonRes(200, {
        ok: true,
        type: "ai_usage.list",
        accountId: "team_1",
        profileId: null,
        since: today,
        sandboxes: [
          {
            sandboxId: "bx_alpha",
            name: "alpha",
            blocked: false,
            usage: [{ day: today, credential: "anthropic-api-key", model: "claude-sonnet-5-5", requests: 312, errors: 0, inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 400_000, cacheWriteTokens: 10_000 }],
            totals: { requests: 312, errors: 0, inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 400_000, cacheWriteTokens: 10_000 },
            dollars: 0.312,
          },
          {
            sandboxId: "bx_beta",
            name: "beta",
            blocked: false,
            usage: [{ day: today, credential: "openai-api-key", model: "gpt-5.4-mini", requests: 505, errors: 2, inputTokens: 200_000, outputTokens: 50_000, cacheReadTokens: 100_000, cacheWriteTokens: 0 }],
            totals: { requests: 505, errors: 2, inputTokens: 200_000, outputTokens: 50_000, cacheReadTokens: 100_000, cacheWriteTokens: 0 },
            dollars: 0.505,
          },
          {
            sandboxId: "bx_gamma",
            name: "gamma",
            blocked: false,
            usage: [{ day: today, credential: "anthropic-api-key", model: "claude-sonnet-5-5", requests: 183, errors: 0, inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 }],
            totals: { requests: 183, errors: 0, inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
            dollars: 0.183,
          },
          {
            sandboxId: "bx_other",
            name: "someone-else",
            blocked: false,
            usage: [{ day: today, credential: "anthropic-api-key", model: "claude-sonnet-5-5", requests: 999, errors: 0, inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0 }],
            totals: { requests: 999, errors: 0, inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0 },
            dollars: 0.999,
          },
        ],
        usage: [],
        totals: { requests: 1999, errors: 2, inputTokens: 350_999, outputTokens: 80_999, cacheReadTokens: 500_000, cacheWriteTokens: 10_000 },
        dollars: 1.999,
      });
    }
    const usageMatch = /^\/api\/v1\/sandboxes\/([^/]+)\/usage$/.exec(u.pathname);
    if (usageMatch) {
      const id = usageMatch[1];
      const m = machineMeters[id];
      if (!m) return jsonRes(404, { ok: false, error: { code: "not_found", message: "not found", status: 404 } });
      return jsonRes(200, {
        ok: true,
        type: "sandbox.usage",
        sandboxId: id,
        sandboxType: "large",
        billingMultiplier: 2,
        since: `${today}T08:00:00.000Z`,
        until: `${today}T12:00:00.000Z`,
        seconds: m.seconds,
        dollars: m.dollars,
        secondsPerDollar: 100_000,
        running: m.running,
      });
    }
    const getMatch = /^\/api\/v1\/sandboxes\/([^/]+)$/.exec(u.pathname);
    if (getMatch) {
      const sb = sandboxes.get(getMatch[1]);
      return sb ? jsonRes(200, { ok: true, sandbox: sb }) : jsonRes(404, { ok: false });
    }
    if (u.pathname.endsWith("/commands")) {
      execCalls.push(u.pathname);
      return jsonRes(200, { exitCode: 0, stdout: '{"usage":[]}', stderr: "" });
    }
    return jsonRes(404, { ok: false });
  };

  const config: Config = {
    ...defaultConfig(),
    accounts: {
      ...accounts(),
      openai: { vendor: "openai", env: { OPENAI_API_KEY: { fromEnv: "OPENAI_API_KEY" } } },
    },
  };
  const boat = new BoatClient({ apiKey: "boat_test", fetch: fakeFetch });
  const fleet = new Fleet(config, boat, {});
  const ledger = new Ledger(join(tmp(), "usage.json"));
  const tracker = new UsageTracker(fleet, ledger, noLimits);

  await tracker.collect();
  // Re-collecting must be idempotent (never double-counting Boat's meters).
  await tracker.collect();

  assert.deepEqual(execCalls, [], "proxied boats must never run the on-boat reader script");

  const report = await tracker.report(1);
  // Expected Boat bill for today (Rystic simulators are billed by Rystic, not Boat):
  // Machine: 0.425 + 1.200 + 0.850 = 2.475
  // AI proxy: 0.312 + 0.505 + 0.183 = 1.000
  // Total Boat bill: 2.475 + 1.000 = 3.475 ($3.48 rounded)
  const expectedMachine = 0.425 + 1.2 + 0.85;
  const expectedProxy = 0.312 + 0.505 + 0.183;
  const expectedTotal = expectedMachine + expectedProxy;

  assert.equal(report.machineCost, 2.475);
  assert.equal("simulatorCost" in report, false);
  assert.equal(report.aiProxyCost, 1);
  assert.equal(report.boatCost, 3.475);
  assert.equal(Math.round(report.boatCost * 100), Math.round(expectedTotal * 100), "day total reconciles to the cent");
  assert.equal(dollars(report.boatCost), "$3.48");
  assert.equal(report.simBoats, 2);
  assert.equal(report.hasProxied, true);
  assert.equal(report.hasEstimates, false);

  // Non-flotilla sandbox bx_other must be excluded.
  assert.equal(report.boats.some((b) => b.id === "bx_other"), false);
  // Expired boat gamma must be captured with its final machine time and AI usage.
  const gamma = report.boats.find((b) => b.id === "bx_gamma")!;
  assert.deepEqual([gamma.name, gamma.live, gamma.coordinator, gamma.machineCost, gamma.aiProxyCost, gamma.boatCost], ["gamma", false, "c2", 0.85, 0.183, 1.033]);

  // Per-day breakdown reconciles to the cent.
  assert.equal(report.byDay.length, 1);
  assert.equal(report.byDay[0].day, today);
  assert.equal(report.byDay[0].boatCost, 3.475);
  assert.equal("simulatorCost" in report.byDay[0], false);

  // Per-coordinator breakdown sums to the exact day total.
  const c1 = report.byCoordinator.find((c) => c.coordinator === "c1")!;
  const c2 = report.byCoordinator.find((c) => c.coordinator === "c2")!;
  assert.deepEqual([c1.boats, c1.simBoats, c1.machineCost, c1.aiProxyCost, c1.boatCost], [2, 1, 1.625, 0.817, 2.442]);
  assert.deepEqual([c2.boats, c2.simBoats, c2.machineCost, c2.aiProxyCost, c2.boatCost], [1, 1, 0.85, 0.183, 1.033]);
  assert.equal(Math.round((c1.boatCost + c2.boatCost) * 100), Math.round(report.boatCost * 100));

  // CLI report has no 10% surcharge line and notes Rystic bills simulators directly.
  const text = renderReport(report);
  assert.equal(/10%/.test(text), false);
  assert.match(text, /Rystic simulators \(2 boats\) are billed directly by Rystic/);
  assert.match(text, /total \(Boat meters\)\s+\$3\.48/);

  // `/api/usage` exposes Boat meter totals with no simulatorCost alongside existing `coordinators` view.
  const ui = await serveUi(fleet, { port: 0, usage: tracker, saveConfig: () => {} });
  try {
    const api = (await (await fetch(`${ui.url}/api/usage?days=1`)).json()) as any;
    assert.equal(api.boatCost, 3.475);
    assert.equal("simulatorCost" in api, false);
    assert.equal(api.byDay[0].boatCost, 3.475);
    assert.equal(api.byCoordinator.length, 2);
    assert.equal(Array.isArray(api.coordinators), true);
  } finally {
    await ui.close();
  }
});

test("multi-day sandboxes split machine time per UTC day via since/until so today reconciles cleanly", async () => {
  const today = dayOf(Date.now());
  const yesterday = dayOf(Date.now() - DAY);
  const tomorrow = nextDay(today);
  const seenWindows: string[] = [];

  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === "/api/v1/sandboxes") {
      return jsonRes(200, {
        sandboxes: [{ id: "bx_span", name: "span", state: "running", labels: { flotilla: "1", "flotilla.name": "span", "flotilla.harness": "claude", "flotilla.accounts": "anthropic" } }],
        pageInfo: { hasMore: false },
      });
    }
    if (u.pathname === "/api/v1/ai-usage") {
      return jsonRes(200, { ok: true, accountId: "team_1", profileId: null, since: yesterday, sandboxes: [], usage: [], totals: { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, dollars: 0 });
    }
    if (u.pathname === "/api/v1/sandboxes/bx_span/ai-usage") {
      return jsonRes(200, {
        ok: true,
        sandboxId: "bx_span",
        blocked: false,
        proxied: true,
        credentialProfileId: null,
        since: yesterday,
        usage: [
          { day: yesterday, credential: "anthropic-api-key", model: "claude-sonnet-5-5", requests: 100, errors: 0, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
          { day: today, credential: "anthropic-api-key", model: "claude-sonnet-5-5", requests: 250, errors: 0, inputTokens: 2500, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ],
        totals: { requests: 350, errors: 0, inputTokens: 3500, outputTokens: 350, cacheReadTokens: 0, cacheWriteTokens: 0 },
        dollars: 0.35,
      });
    }
    if (u.pathname === "/api/v1/sandboxes/bx_span/usage") {
      const since = u.searchParams.get("since");
      const until = u.searchParams.get("until");
      if (!since) {
        return jsonRes(200, { ok: true, sandboxId: "bx_span", sandboxType: "large", billingMultiplier: 2, since: `${yesterday}T20:00:00.000Z`, until: `${today}T10:00:00.000Z`, seconds: 100_000, dollars: 1.0, secondsPerDollar: 100_000, running: true });
      }
      seenWindows.push(`${since}..${until}`);
      if (since.startsWith(yesterday)) {
        return jsonRes(200, { ok: true, sandboxId: "bx_span", sandboxType: "large", billingMultiplier: 2, since, until, seconds: 30_000, dollars: 0.3, secondsPerDollar: 100_000, running: true });
      }
      if (since.startsWith(today)) {
        return jsonRes(200, { ok: true, sandboxId: "bx_span", sandboxType: "large", billingMultiplier: 2, since, until, seconds: 70_000, dollars: 0.7, secondsPerDollar: 100_000, running: true });
      }
    }
    return jsonRes(404, { ok: false });
  };

  const fleet = new Fleet({ ...defaultConfig(), accounts: accounts() }, new BoatClient({ apiKey: "k", fetch: fakeFetch }), {});
  const tracker = new UsageTracker(fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  await tracker.collect();

  assert.deepEqual(seenWindows.sort(), [`${yesterday}T00:00:00Z..${today}T00:00:00Z`, `${today}T00:00:00Z..${tomorrow}T00:00:00Z`]);

  // Today alone: machine $0.70 + AI proxy $0.25 = $0.95.
  const todayReport = await tracker.report(1);
  assert.deepEqual([todayReport.machineCost, todayReport.aiProxyCost, todayReport.boatCost], [0.7, 0.25, 0.95]);
  assert.equal(todayReport.byDay.length, 1);

  // 7 days: yesterday ($0.30 + $0.10 = $0.40) + today ($0.70 + $0.25 = $0.95) = $1.35.
  const weekReport = await tracker.report(7);
  assert.deepEqual([weekReport.machineCost, weekReport.aiProxyCost, weekReport.boatCost], [1.0, 0.35, 1.35]);
  assert.equal(weekReport.byDay.length, 2);
  assert.deepEqual(weekReport.byDay.map((d) => [d.day, d.boatCost]), [[today, 0.95], [yesterday, 0.4]]);
});

test("when Boat's AI proxy is off (or /ai-usage returns 403), unproxied boats fall back to on-boat estimates while proxied boats skip exec", async () => {
  const today = dayOf(Date.now());
  const execd: string[] = [];

  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === "/api/v1/sandboxes") {
      return jsonRes(200, {
        sandboxes: [
          { id: "bx_unproxied", name: "direct", state: "idle", labels: { flotilla: "1", "flotilla.name": "direct", "flotilla.harness": "claude", "flotilla.accounts": "anthropic" } },
          { id: "bx_quiet", name: "quiet-proxied", state: "idle", labels: { flotilla: "1", "flotilla.name": "quiet-proxied", "flotilla.harness": "claude", "flotilla.accounts": "anthropic" } },
        ],
        pageInfo: { hasMore: false },
      });
    }
    // Simulate a scoped Boat key without account.read.
    if (u.pathname === "/api/v1/ai-usage") return jsonRes(403, { ok: false, error: { code: "forbidden", message: "forbidden", status: 403 } });
    if (u.pathname === "/api/v1/sandboxes/bx_unproxied/usage") {
      return jsonRes(200, { ok: true, sandboxId: "bx_unproxied", sandboxType: "default", billingMultiplier: 1, since: `${today}T09:00:00Z`, until: `${today}T10:00:00Z`, seconds: 5000, dollars: 0.05, secondsPerDollar: 100_000, running: true });
    }
    if (u.pathname === "/api/v1/sandboxes/bx_quiet/usage") {
      return jsonRes(200, { ok: true, sandboxId: "bx_quiet", sandboxType: "default", billingMultiplier: 1, since: `${today}T09:00:00Z`, until: `${today}T10:00:00Z`, seconds: 3000, dollars: 0.03, secondsPerDollar: 100_000, running: true });
    }
    if (u.pathname === "/api/v1/sandboxes/bx_unproxied/ai-usage") {
      return jsonRes(200, { ok: true, sandboxId: "bx_unproxied", blocked: false, proxied: false, credentialProfileId: null, since: today, usage: [], totals: { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, dollars: 0 });
    }
    if (u.pathname === "/api/v1/sandboxes/bx_quiet/ai-usage") {
      return jsonRes(200, { ok: true, sandboxId: "bx_quiet", blocked: false, proxied: true, credentialProfileId: null, since: today, usage: [], totals: { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, dollars: 0 });
    }
    if (u.pathname === "/api/v1/sandboxes/bx_unproxied/commands") {
      execd.push("bx_unproxied");
      return jsonRes(200, { exitCode: 0, stdout: JSON.stringify({ usage: [use("claude", "claude-sonnet-5-5", 1e6, 0)] }), stderr: "" });
    }
    if (u.pathname === "/api/v1/sandboxes/bx_quiet/commands") {
      execd.push("bx_quiet");
      return jsonRes(200, { exitCode: 0, stdout: '{"usage":[]}', stderr: "" });
    }
    return jsonRes(404, { ok: false });
  };

  const fleet = new Fleet({ ...defaultConfig(), accounts: accounts() }, new BoatClient({ apiKey: "k", fetch: fakeFetch }), {});
  const tracker = new UsageTracker(fleet, new Ledger(join(tmp(), "usage.json")), noLimits);
  await tracker.collect();

  assert.deepEqual(execd, ["bx_unproxied"], "only the unproxied boat runs the on-boat script");

  const report = await tracker.report(1);
  assert.equal(report.machineCost, 0.08);
  assert.equal(report.boatCost, 0.08);
  assert.equal(report.billedCost, 2);
  assert.equal(report.hasEstimates, true);
  assert.equal(report.hasProxied, true);

  const direct = report.boats.find((b) => b.name === "direct")!;
  const quiet = report.boats.find((b) => b.name === "quiet-proxied")!;
  assert.deepEqual([direct.proxied, direct.estimated, direct.machineCost, direct.cost], [false, true, 0.05, 2]);
  assert.deepEqual([quiet.proxied, quiet.estimated, quiet.machineCost, quiet.cost], [true, false, 0.03, 0]);
  assert.equal(report.accounts[0].estimated, true);

  const text = renderReport(report);
  assert.match(text, /\$2\.00 \(estimate\)/);
});

test("every model the default config launches has a list price", async () => {
  const { defaultConfig } = await import("../src/config.ts");
  const { priceFor } = await import("../src/usage/prices.ts");
  const config = defaultConfig();
  const models = [...Object.values(config.agents), ...Object.values(config.defaults ?? {})].map((p) => p.model).filter((m): m is string => !!m);
  assert.ok(models.includes("gpt-6.3-astra"), "the codex default is the 6.3 Astra model");
  for (const model of models) assert.ok(priceFor(model), `no list price for the default model ${model}`);
});
