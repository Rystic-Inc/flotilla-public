import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoatClient, dropSteerEchoes, normalizeEvent, parseStreamLine, unwrapSteer, type AgentEvent } from "../src/boat.ts";
import { claudeCompactEnv, compactConfigScript, liveCompactScript, type CompactOptions } from "../src/compaction.ts";
import { testManagedScript } from "./setup.ts";
import { defaultConfig } from "../src/config.ts";
import { parseEnvFile, resolveSecret } from "../src/env.ts";
import { parseCatalog } from "../src/catalog.ts";
import { Fleet, INSTALL_AGY, boatConfig, houseRules, toInfo } from "../src/fleet.ts";
import { cloudHomeConfig } from "../src/cloud.ts";
import { LAUNCH_MANY_MAX, fleetTools, launchMany, ontoPr } from "../src/tools.ts";
import { WorkStore } from "../src/work.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));

type Call = { method: string; path: string; body?: any };

/** A Boat API that keeps sandboxes in memory and records every call. */
function fakeBoat() {
  const calls: Call[] = [];
  const boxes = new Map<string, any>();
  const profiles = new Map<string, any>();
  const environments = new Map<string, any>();
  let aiProxyEnabled = false;
  let n = 0;
  let steerStatus = 200;
  let failTurn = false;
  const snapshots = new Map<string, string>();
  let scriptExit = "0";
  let events: unknown[] | undefined;
  let turnRunning = false;
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/ai-proxy" && method === "GET") return json(200, { enabled: aiProxyEnabled });
    if (path === "/ai-proxy" && method === "PUT") return (aiProxyEnabled = Boolean(body.enabled)), json(200, { enabled: aiProxyEnabled });
    if (path === "/credential-profiles" && method === "GET") return json(200, { profiles: [...profiles.values()] });
    if (path === "/credential-profiles" && method === "POST") {
      const p = { id: `prof_${body.name}`, name: body.name, connected: [] as string[] };
      profiles.set(body.name, p);
      return json(201, { profile: p });
    }
    const pm = /^\/credential-profiles\/([^/]+)\/keys\/([^/]+)$/.exec(path);
    if (pm && method === "PUT") {
      const p = profiles.get(decodeURIComponent(pm[1]));
      if (p && !p.connected.includes(decodeURIComponent(pm[2]))) p.connected.push(decodeURIComponent(pm[2]));
      return json(200, { ok: true });
    }
    if (path === "/environments" && method === "GET") return json(200, { environments: [...environments.values()] });
    if (path === "/environments" && method === "POST") {
      const e = { id: `env_${body.name}`, name: body.name, safeForThirdParties: body.safeForThirdParties ?? true, proxyAiCredentials: false, credentialProfileId: null };
      environments.set(e.id, e);
      return json(200, { environments: [...environments.values()] });
    }
    const em = /^\/environments\/([^/]+)$/.exec(path);
    if (em && method === "PUT") {
      const e = environments.get(decodeURIComponent(em[1]));
      if (e) Object.assign(e, body);
      return json(200, { environment: e });
    }
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+(?:\/p)?)?/.exec(path);
    if (method === "POST" && path === "/saved-snapshots") {
      snapshots.set(body.name, "ready");
      return json(202, { snapshot: { name: body.name, status: "saving" } });
    }
    if (method === "GET" && path.startsWith("/saved-snapshots/")) {
      const name = path.slice("/saved-snapshots/".length);
      return snapshots.has(name) ? json(200, { snapshot: { name, status: snapshots.get(name) } }) : json(404, { code: "snapshot_not_found" });
    }
    if (method === "POST" && path === "/sandboxes" && body.from && !snapshots.has(body.from)) return json(404, { code: "snapshot_not_found", message: "no saved snapshot of that name" });
    if (method === "POST" && path === "/sandboxes") {
      const id = `bx_${++n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels });
      return json(202, { id, state: "cloning" });
    }
    if (method === "GET" && path.startsWith("/sandboxes?")) {
      return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    }
    if (m && !m[2] && method === "GET") return json(200, boxes.get(m[1]));
    if (m && !m[2] && method === "PATCH") {
      Object.assign(boxes.get(m[1]), body);
      return json(200, {});
    }
    if (m && !m[2] && method === "DELETE") {
      const confirm = new Headers(init.headers).get("x-ascii-confirm-delete");
      if (confirm !== m[1]) return json(409, { code: "delete_confirmation_required" });
      boxes.delete(m[1]);
      return json(200, {});
    }
    if (m && m[2] === "/prompts/p" && turnRunning) return json(200, { promptRun: { promptId: "p1", conversationId: "c-new", status: "running", done: false } });
    if (m && m[2] === "/prompts/p") return json(200, { promptRun: { promptId: "p1", conversationId: "c-new", status: failTurn ? "failed" : "finished", done: true } });
    if (m && m[2] === "/events") {
      return json(200, { events: events ?? [{ id: "e", type: "prompt", taskId: "p1", timestamp: 1, data: { prompt: "x", status: "failed", error: "No API key found for anthropic." } }] });
    }
    // A long script's exit code is polled for; any other command is answered at once.
    if (m && m[2] === "/commands") {
      let stdout = "1.5.19\n";
      if (body.command.startsWith("cat ~/.flotilla/step.exit")) stdout = `${scriptExit}\nlast line of output\n`;
      if (body.command.includes("FLOTILLA_CODEX_CHECK")) stdout = "[[123, 456, 789]]\n";
      return json(200, { exitCode: 0, stdout, stderr: "" });
    }
    if (m && m[2] === "/prompt") return json(202, { promptId: "p1", conversationId: body.conversationId ?? "c-new", status: "queued" });
    if (m && m[2] === "/steer") {
      return steerStatus === 200 ? json(200, { status: "steered" }) : json(409, { code: "no_running_turn" });
    }
    return json(404, { path });
  }) as typeof fetch;
  return { calls, boxes, snapshots, fetchImpl, setSteerStatus: (s: number) => (steerStatus = s), setEvents: (e: unknown[]) => (events = e), setTurnRunning: (v: boolean) => (turnRunning = v), setFailTurn: (v: boolean) => (failTurn = v), setScriptExit: (v: string) => (scriptExit = v) };
}

function fleet(fake = fakeBoat(), extraEnv: Record<string, string> = {}) {
  const config = defaultConfig("me-");
  const env = { ANTHROPIC_API_KEY: "sk-ant", OPENAI_API_KEY: "sk-oai", ...extraEnv };
  return { fake, fleet: new Fleet(config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), env, async () => CATALOG) };
}

function routingFleet() {
  const { fake, fleet: original } = fleet();
  const models = structuredClone(CATALOG);
  const codex = models.find((h) => h.id === "codex")!;
  codex.models.push({ ...codex.models.find((m) => m.id === "gpt-6.2-astra")!, id: "gpt-6.3-astra" });
  const f = new Fleet(original.config, original.boat, { OPENAI_API_KEY: "test", ANTHROPIC_API_KEY: "test" }, async () => models);
  f.work = new WorkStore(join(mkdtempSync(join(tmpdir(), "routed-")), "work.json"));
  f.config.routing = { mode: "auto", seniorDelegation: { mode: "auto" } };
  return { fake, f };
}

test("Senior installs the selected native role before prompting, shadow installs only the journal", async () => {
  for (const mode of ["auto", "shadow"] as const) {
    const { fake, f } = routingFleet();
    f.config.routing!.seniorDelegation = { mode };
    f.config.boatTypes = { worker: { effort: "medium" } };
    const opts = { name: "lead", boatType: "auto" as const, type: "small", task: "diagnose" };
    const preview = await f.check(opts);
    assert.equal(fake.calls.some((c) => c.method === "POST"), false);
    const info = await f.launch(opts);
    assert.equal(info.model, "gpt-6.3-astra");
    assert.equal(info.model, preview.plan.model);
    assert.equal(info.routing?.delegation, mode === "auto" ? "active" : "shadow");
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/sandboxes")!.body;
    assert.equal(create.type, "small");
    const setup = fake.calls.findIndex((c) => c.path.endsWith("/commands") && c.body.command.includes("FLOTILLA_DELEGATION"));
    assert.ok(setup >= 0 && setup < fake.calls.findIndex((c) => c.path.endsWith("/prompt")));
    assert.equal(fake.calls[setup].body.command.includes("model_reasoning_effort"), mode === "auto");
    assert.match(create.files[0].content, mode === "auto" ? /gpt-6.2-sol, medium/ : /Shadow only/);
    assert.equal((await f.list())[0].routing?.selected, "senior");
  }
});

test("a mixed batch uses recorded work assessments, preserves pins and binds before rerouting once", async () => {
  const { fake, f } = routingFleet();
  const tool = (name: string) => fleetTools.find((t) => t.name === name)!;
  const assessment = { deliverable: "implementation", risk: "low", approach: "known fix", scope: "one test", check: "run test", openDecision: false, documentation: false } as const;
  const ctx = { coordinator: "c1" };
  const [work] = await tool("work_add").run(f, { items: [{ title: "Add coverage", assessment }] }, ctx) as { id: string }[];
  const single = { name: "patch", item: work.id, boat_type: "auto" };
  const preview = await f.check({ ...single, boatType: "auto", canLaunch: true });
  assert.equal(preview.mayLaunch, false);
  assert.equal(f.work.get(work.id)?.initialRouting, undefined);
  const batch = await tool("fleet_launch_many").run(f, { boats: [
    single, { name: "doc", assessment: { deliverable: "documentation" } },
    { name: "design", assessment: { deliverable: "plan" } }, { name: "pinned", agent: "claude", assessment },
    { name: "conflict", boat_type: "worker", model: "gpt-6.2-sol" },
  ] }, ctx) as { launched: { model: string; id: string }[]; failed: { name: string }[] };
  assert.deepEqual(batch.failed.map((r) => r.name), ["conflict"]);
  assert.deepEqual(batch.launched.map((r) => r.model), ["gpt-6.2-sol", "gpt-6.3-astra", "claude-fable-5-2", "opus-5-5"]);
  assert.equal(fake.calls.some((c) => c.path.endsWith("/commands") && c.body.command.includes("FLOTILLA_DELEGATION")), false);
  const initial = f.work.get(work.id)!;
  assert.equal(initial.initialRouting?.selected, "worker");
  assert.equal(initial.routingAttempts?.[0].sandboxId, batch.launched[0].id);
  assert.equal(initial.initialRouting?.model, preview.plan.model);
  assert.equal(JSON.stringify(fake.boxes.get(batch.launched[0].id).labels).includes("one test"), false);
  const retry = { name: "repair", item: work.id, escalate: true };
  await assert.rejects(f.check(retry), /Stop the previous Worker/);
  await tool("fleet_stop").run(f, { name: "patch" }, ctx);
  await tool("fleet_launch").run(f, retry, ctx);
  const after = f.work.get(work.id)!;
  assert.equal(after.initialRouting?.selected, "worker");
  assert.equal(after.routing?.selected, "senior");
  assert.equal(after.routingAttempts?.length, 2);
  await assert.rejects(tool("fleet_launch").run(f, { ...retry, name: "again" }, ctx), /Worker/);
});

test("an env file is read with export, quotes and escaped quotes", () => {
  const env = parseEnvFile("# c\nexport A='one'\nB=\"t\\\"wo\"\nC='it'\\''s'\nD=plain\nnot a line\n");
  assert.deepEqual(env, { A: "one", B: 't"wo', C: "it's", D: "plain" });
});

test("a missing secret names the variable", () => {
  assert.throws(() => resolveSecret({ fromEnv: "NOPE" }, {}), /NOPE is not set/);
});

test("launch routes model keys through Boat's AI proxy, applies the default allow-list, and labels say what it runs", async () => {
  const { fake, fleet: f } = fleet();
  const info = await f.launch({ name: "alpha", agent: "claude" });
  const create = fake.calls.find((c) => c.method === "POST" && c.path === "/sandboxes")!.body;
  assert.equal(create.name, "me-alpha");
  assert.equal(create.environment, "flotilla-anthropic");
  assert.equal(create.noEnv, undefined);
  assert.equal(create.snapshots, false);
  // Real model key never enters the boat's env; it was stored in Boat's credential profile instead.
  assert.deepEqual(create.env, { FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1" });
  assert.equal(create.network.mode, "allow");
  assert.ok(create.network.allow.includes("github.com"));
  assert.equal(create.labels.flotilla, "1");
  assert.equal(create.labels["flotilla.harness"], "claude");
  assert.equal(create.labels["flotilla.accounts"], "anthropic");
  assert.equal(create.labels["flotilla.network"], "allow");
  assert.deepEqual(create.files.map((x: any) => x.path), ["AGENTS.md", "CLAUDE.md"]);
  assert.equal(info.name, "alpha");
  assert.equal(info.model, "opus-5-5");
  assert.equal(info.effort, "xhigh");
  assert.equal(info.network, "allow");
});

/** Run just the compaction script that a plain worker gets before its first prompt. */
async function configureWorker(home: string, agent: string, model?: string, tokens?: number, overrides: CompactOptions = {}) {
  const { fake, fleet: f } = fleet();
  if (tokens !== undefined) f.config.autoCompactTokens = tokens;
  await f.launch({ name: "worker", agent, model, task: "start", ...overrides });
  const setup = fake.calls.findIndex((c) => c.path.endsWith("/commands") && c.body.command.includes("FLOTILLA_COMPACT"));
  assert.ok(setup >= 0 && setup < fake.calls.findIndex((c) => c.path.endsWith("/prompt")));
  const script = fake.calls[setup].body.command;
  execFileSync("bash", ["-euc", agent === "codex" ? testManagedScript(script) : script], { cwd: home, env: { PATH: process.env.PATH, HOME: home } });
}

test("autoCompactTokens preserves the old percentage, hard limit and Claude window", () => {
  for (const model of ["gpt-6.3-astra", "gpt-6.2-sol"]) {
    for (const [tokens, percent] of [[400_000, 38], [300_000, 29], [1, 0], [5_250, 1], [2_000_000, 100]] as const) {
      const config = { autoCompactTokens: tokens };
      const script = compactConfigScript(config, "codex", model);
      const limits = JSON.parse(script.match(/^limits = (.+)$/m)![1]);
      assert.deepEqual(limits, { model_auto_compact_token_limit: tokens, model_post_turn_compact_threshold_percent: percent });
      assert.equal(claudeCompactEnv(config).CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(tokens));
    }
  }
  for (const autoCompactTokens of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "400000" as any]) {
    assert.equal(compactConfigScript({ autoCompactTokens }, "codex", "gpt-6.3-astra"), "");
    assert.deepEqual(claudeCompactEnv({ autoCompactTokens }), {});
  }
});

test("new compaction keys override the old key independently, including zero", () => {
  const config = { autoCompactTokens: 400_000 };
  const model = "gpt-6.3-astra";
  const hard = compactConfigScript({ ...config, hardCompactTokens: 255_000 }, "codex", model);
  assert.match(hard, /threshold_percent":38/);
  assert.match(hard, /token_limit":255000/);
  const end = compactConfigScript({ ...config, turnEndCompactTokens: 400_000 }, "codex", model);
  assert.match(end, /threshold_percent":48/);
  assert.match(end, /token_limit":400000/);
  assert.match(compactConfigScript(config, "codex", model, { turnEndCompactTokens: 1 }), /threshold_percent":1/);
  assert.doesNotMatch(compactConfigScript(config, "codex", model, { turnEndCompactTokens: 0 }), /threshold_percent/);
  assert.deepEqual(claudeCompactEnv({ ...config, hardCompactTokens: 0 }), {});
});

test("bad compaction config warns once, falls back per harness and never weakens launch or live validation", (t) => {
  const warnings: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => { warnings.push(line); return true; });
  const model = "gpt-6.3-astra";
  for (const key of ["turnEndCompactTokens", "hardCompactTokens"] as const) {
    for (const value of ["not-a-token-count", 1.5, -1, null]) {
      const bad = { [key]: value } as CompactOptions;
      const config = { turnEndCompactTokens: 400_000, hardCompactTokens: 350_000, ...bad };
      warnings.length = 0;
      for (let i = 0; i < 2; i++) {
        const script = compactConfigScript(config, "codex", model);
        assert.match(script, key === "turnEndCompactTokens" ? /threshold_percent":24/ : /threshold_percent":48/);
        assert.match(script, key === "hardCompactTokens" ? /token_limit":255000/ : /token_limit":350000/);
        assert.equal(claudeCompactEnv(config).CLAUDE_CODE_AUTO_COMPACT_WINDOW, key === "hardCompactTokens" ? "400000" : "350000");
      }
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], new RegExp(key));
      assert.match(warnings[0], /non-negative whole number/);
      assert.doesNotMatch(warnings[0], /not-a-token-count/);
      for (const harness of ["codex", "claude", "antigravity"]) assert.throws(() => compactConfigScript({}, harness, model, bad), new RegExp(key));
      assert.throws(() => liveCompactScript(bad, model), new RegExp(key));
    }
  }
});

test("Codex compaction updates top-level keys without touching tables or duplicating lines", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "flotilla-codex-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "managed_config.toml");
  const tables = '[mcp_servers.flotilla]\ncommand = "flotilla"\n[profiles.test]\nmodel_auto_compact_token_limit = 123\n';
  writeFileSync(file, 'model = "gpt-6.3-astra"\nmodel_auto_compact_token_limit=900000\n' + tables);
  const check = (tokens: number, percent: number) => {
    const text = readFileSync(file, "utf8");
    assert.ok(text.endsWith(tables));
    const parsed = JSON.parse(execFileSync("python3", ["-c", "import json, sys, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))"], { input: text, encoding: "utf8" }));
    assert.equal(parsed.model, "gpt-6.3-astra");
    assert.equal(parsed.model_auto_compact_token_limit, tokens);
    assert.equal(parsed.model_post_turn_compact_threshold_percent, percent);
    return text;
  };
  await configureWorker(home, "codex", "gpt-6.3-astra");
  const once = check(255_000, 24);
  const inode = statSync(file).ino;
  await configureWorker(home, "codex", "gpt-6.3-astra");
  assert.equal(readFileSync(file, "utf8"), once);
  assert.equal(statSync(file).ino, inode, "a retry should not replace an unchanged file");
  await configureWorker(home, "codex", "gpt-6.3-astra", 300_000);
  check(300_000, 29);
  await configureWorker(home, "codex", "gpt-6.2-sol", 300_000, { turnEndCompactTokens: 200_000 });
  check(300_000, 24);
  await configureWorker(home, "codex", "gpt-6.3-astra", undefined, { hardCompactTokens: 500_000 });
  check(500_000, 24);
  await configureWorker(home, "codex", "gpt-6.3-astra", 0, { turnEndCompactTokens: 400_000, hardCompactTokens: 450_000 });
  check(450_000, 48);
  await configureWorker(home, "codex", "gpt-6.3-astra", 2_000_000);
  check(2_000_000, 100);
});

test("Codex gets only a token limit when the model's window is unknown", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "flotilla-codex-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await configureWorker(home, "codex", "unknown-model");
  assert.equal(readFileSync(join(home, "managed_config.toml"), "utf8").trim(), "model_auto_compact_token_limit = 255000");
});

test("Claude workers merge the compact window and cache lifetimes into existing settings", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "flotilla-claude-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".claude"));
  const file = join(home, ".claude/settings.json");
  writeFileSync(file, JSON.stringify({ theme: "dark", env: { KEEP: "yes", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" } }));
  await configureWorker(home, "claude");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "400000");
  await configureWorker(home, "claude", undefined, 300_000, { turnEndCompactTokens: 150_000, hardCompactTokens: 250_000 });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    theme: "dark",
    env: {
      KEEP: "yes",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "250000",
      CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
      CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
    },
  });
});

test("zero disables compaction and cache setup, including on launches from a cloud home or another boat", async () => {
  const { fake, fleet: f } = fleet();
  f.config.autoCompactTokens = 0;
  for (const agent of ["claude", "codex"]) await f.launch({ name: agent, agent });
  assert.equal(fake.calls.some((c) => c.path.endsWith("/commands")), false);
  assert.equal(cloudHomeConfig(f.config, { proxiedEnvs: {} }).autoCompactTokens, 0);
  assert.equal(boatConfig(f.config, []).autoCompactTokens, 0);
});

test("fleet defaults reach home and launching boats; MCP overrides only the named limit on one launch", async () => {
  const { fake, fleet: f } = fleet();
  f.config.turnEndCompactTokens = 200_000;
  f.config.hardCompactTokens = 350_000;
  for (const config of [cloudHomeConfig(f.config, { proxiedEnvs: {} }), boatConfig(f.config, [])]) {
    assert.equal(config.turnEndCompactTokens, 200_000);
    assert.equal(config.hardCompactTokens, 350_000);
  }
  const batch = fleetTools.find((t) => t.name === "fleet_launch_many")!;
  await batch.run(f, { boats: [{ name: "custom", agent: "codex", hard_compact_tokens: 500_000 }] });
  await f.launch({ name: "usual", agent: "codex" });
  const scripts = fake.calls.filter((c) => c.body?.command?.includes("FLOTILLA_COMPACT")).map((c) => c.body.command);
  assert.equal(scripts.length, 2);
  for (const script of scripts) assert.match(script, /threshold_percent"\s*:\s*24/);
  assert.match(scripts[0], /token_limit"\s*:\s*500000/);
  assert.match(scripts[1], /token_limit"\s*:\s*350000/);
});

test("invalid compaction limits fail before launch and zero skips each setting independently", async () => {
  const { fake, fleet: f } = fleet();
  for (const hardCompactTokens of [-1, 1.1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(f.launch({ name: "bad", agent: "codex", hardCompactTokens }), /hardCompactTokens/);
  }
  assert.equal(fake.calls.some((c) => c.method === "POST"), false);
  await f.launch({ name: "only-end", agent: "codex", hardCompactTokens: 0 });
  await f.launch({ name: "only-hard", agent: "codex", turnEndCompactTokens: 0 });
  await f.launch({ name: "neither", agent: "codex", turnEndCompactTokens: 0, hardCompactTokens: 0 });
  const scripts = fake.calls.filter((c) => c.body?.command?.includes("FLOTILLA_COMPACT")).map((c) => c.body.command);
  assert.equal(scripts.length, 2);
  assert.doesNotMatch(scripts[0], /model_auto_compact_token_limit/);
  assert.doesNotMatch(scripts[1], /model_post_turn_compact_threshold_percent/);
});

test("live compaction checks all conversations before editing and again before restarting only the Codex app-server", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "worker", agent: "codex", task: "start" });
  fake.calls.length = 0;
  const edit = () => f.setCompaction("worker", { turnEndCompactTokens: 200_000 });
  const commands = () => fake.calls.filter((c) => c.path.endsWith("/commands")).map((c) => c.body.command);
  const idle = { id: "c-new", running: false, prompts: 1 };
  const busy = { id: "other", running: true, prompts: 1 };
  f.boat.conversations = async () => [idle, busy];
  await assert.rejects(edit(), /idle|running/);
  f.boat.conversations = async () => [];
  await assert.rejects(edit(), /idle/);
  f.boat.conversations = async () => { throw new Error("unavailable"); };
  await assert.rejects(edit(), /unavailable|idle/);
  assert.deepEqual(commands(), []);

  f.boat.conversations = async () => [idle];
  fake.setEvents([{ type: "prompt", data: { status: "queued" } }]);
  await assert.rejects(edit(), /idle|queued/);
  assert.deepEqual(commands(), []);
  fake.setEvents([]);
  let reads = 0;
  f.boat.conversations = async () => ++reads === 1 ? [idle] : [idle, busy];
  await assert.rejects(edit(), /idle|running/);
  assert.equal(commands().length, 1);
  assert.doesNotMatch(commands()[0], /SIGTERM|pkill/);

  fake.calls.length = 0;
  f.boat.conversations = async () => [idle];
  await edit();
  const scripts = commands();
  assert.equal(scripts.length, 2);
  assert.match(scripts[0], /threshold_percent"\s*:\s*24/);
  assert.doesNotMatch(scripts[0], /model_auto_compact_token_limit/);
  assert.match(scripts[1], /app-server/);
  assert.match(scripts[1], /SIGTERM/);
  assert.doesNotMatch(scripts[1], /pkill|killall/);
  assert.equal(fake.calls.some((c) => /\/(prompt|interrupt)$/.test(c.path)), false);
  assert.equal((await f.find("worker")).conversationId, "c-new");
});

test("a prompt outside this Fleet that reaches the app-server after the last idle check cancels the restart", async (t) => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "worker", agent: "codex" });
  f.boat.conversations = async () => [];
  fake.calls.length = 0;
  await f.setCompaction("worker", { hardCompactTokens: 320_000 });
  const [edit, stop] = fake.calls.filter((c) => c.path.endsWith("/commands")).map((c) => c.body.command as string);
  assert.match(edit, /flock/);
  // Run the generated server check and stop against a synthetic proc tree.
  // Stub the entire pidfd/signal path: never inspect or signal actual processes.
  const home = mkdtempSync(join(tmpdir(), "flotilla-app-server-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (script: string) => {
    const isolated = script.replaceAll('"/proc"', '"proc"').replace("import os, select, signal", `import os, select, signal
os.pidfd_open = lambda pid: 12345
os.close = lambda fd: None
signal.pidfd_send_signal = lambda fd, sig: print("would stop", fd)
select.select = lambda *args: ([12345], [], [])`);
    assert.doesNotMatch(isolated, /\/proc|sudo/);
    assert.match(isolated, /signal.pidfd_send_signal = lambda/);
    return spawnSync("bash", ["-ec", isolated], { cwd: home, encoding: "utf8" });
  };
  const proc = join(home, "proc/123");
  mkdirSync(proc, { recursive: true });
  mkdirSync(join(home, "proc/100"));
  writeFileSync(join(home, "proc/100/comm"), "ascii-agents-se\n");
  writeFileSync(join(proc, "cmdline"), "/usr/bin/codex\0app-server\0--config\0");
  writeFileSync(join(proc, "comm"), "codex\n");
  writeFileSync(join(proc, "stat"), "123 (codex) S 100 " + "0 ".repeat(17) + "456");
  writeFileSync(join(proc, "io"), "rchar: 789\n");
  const capture = edit.slice(0, edit.indexOf("sudo"));
  assert.deepEqual(JSON.parse(run(capture).stdout), [[123, 456, 789]]);
  assert.match(run(stop).stdout, /would stop 12345/);
  writeFileSync(join(proc, "comm"), "codex-beta\n");
  assert.notEqual(run(capture).status, 0, "do not claim a server is absent when its binary is unexpected");
  writeFileSync(join(proc, "comm"), "codex\n");
  writeFileSync(join(proc, "io"), "rchar: 800\n");
  const raced = run(stop);
  assert.notEqual(raced.status, 0);
  assert.equal(raced.stdout, "");
  writeFileSync(join(home, "proc/100/comm"), "unrelated\n");
  assert.notEqual(run(capture).status, 0);
  rmSync(proc, { recursive: true });
  assert.deepEqual(JSON.parse(run(capture).stdout), []);
});

test("live compaction rejects unsupported or empty edits and never restarts after a failed write or missing snapshot", async () => {
  const { fleet: f } = fleet();
  await f.launch({ name: "claude", agent: "claude" });
  await f.launch({ name: "worker", agent: "codex", model: "unknown-model" });
  let calls = 0;
  f.boat.conversations = async () => [];
  f.boat.exec = async () => ({ exitCode: ++calls, stdout: "", stderr: "private output" });
  await assert.rejects(f.setCompaction("claude", { hardCompactTokens: 300_000 }), /Codex/);
  await assert.rejects(f.setCompaction("worker", {}), /limit/);
  await assert.rejects(f.setCompaction("worker", { turnEndCompactTokens: 200_000 }), /window/);
  assert.equal(calls, 0);
  await assert.rejects(f.setCompaction("worker", { hardCompactTokens: 300_000 }), /exit 1/);
  assert.equal(calls, 1);
  f.boat.exec = async () => ({ exitCode: 0, stdout: "unexpected output", stderr: "" });
  await assert.rejects(f.setCompaction("worker", { hardCompactTokens: 300_000 }), /restart not confirmed/);
});

test("launch refuses an account whose secret is missing, before creating anything", async () => {
  const { fake, fleet: f } = fleet();
  await assert.rejects(f.launch({ name: "g", agent: "neon" }), /account google: GEMINI_API_KEY is not set/);
  assert.equal(fake.calls.filter((c) => c.method === "POST").length, 0);
});

test("launch refuses a second boat of the same name and a bad name", async () => {
  const { fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude" });
  await assert.rejects(f.launch({ name: "alpha", agent: "codex" }), /already in the fleet/);
  await assert.rejects(f.launch({ name: "Bad Name", agent: "codex" }), /lower-case/);
});

test("worker rules and the first prompt say how to wait on each harness", async () => {
  for (const agent of ["codex", "claude", "neon-signin"]) {
    const { fake, fleet: f } = fleet();
    const task = "[coordinator] Check the build.";
    await f.launch({ name: "worker", agent, task });
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/sandboxes")!.body;
    const prompt = fake.calls.find((c) => c.path.endsWith("/prompt"))!.body.prompt as string;
    assert.ok(prompt.startsWith(task + "\n\n[flotilla] "));
    const rule = prompt.slice((task + "\n\n[flotilla] ").length);
    for (const path of ["AGENTS.md", "CLAUDE.md"]) {
      assert.ok(create.files.find((x: any) => x.path === path).content.includes(rule));
    }
    assert.match(rule, /one blocking command/);
    assert.match(rule, /never poll/);
    assert.match(rule, /failure line.*first gate.*no output/);
    assert.match(rule, /25 minutes.*look once.*block again/);
    if (agent === "codex") assert.match(rule, /yield_time_ms/);
    else if (agent === "claude") assert.match(rule, /Monitor/);
    else assert.doesNotMatch(rule, /Monitor|yield_time_ms/);

    // The feed and relay delivery checks still see the original message, not a steer.
    const event = normalizeEvent({ type: "prompt", data: { prompt } });
    assert.ok(event.kind === "prompt");
    assert.equal(event.text, task);
    assert.ok(!event.restatesSteer);
  }
});

test("the first prompt starts a conversation and later ones continue it", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "codex", model: "gpt-5.4-mini" });
  await f.prompt("alpha", "one");
  await f.prompt("alpha", "two");
  const prompts = fake.calls.filter((c) => c.path.endsWith("/prompt")).map((c) => c.body);
  const { prompt, ...options } = prompts[0];
  assert.match(prompt, /^one\n\n\[flotilla\] .*yield_time_ms/);
  assert.deepEqual(options, { provider: "codex", model: "gpt-5.4-mini", new: true });
  assert.deepEqual(prompts[1], { prompt: "two", provider: "codex", model: "gpt-5.4-mini", conversationId: "c-new" });
});

test("tell steers a running turn and prompts when none is running", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude", task: "start" });
  assert.deepEqual(await f.tell("alpha", "hi"), { how: "steered" });
  fake.setSteerStatus(409);
  const r = await f.tell("alpha", "hi again");
  assert.equal(r.how, "prompted");
  assert.equal(fake.calls.filter((c) => c.path.endsWith("/prompt")).at(-1)!.body.conversationId, "c-new");
});

test("ordinary boat prompts and tells cannot wake a cloud coordinator behind the page", async () => {
  const { fake, fleet: f } = fleet();
  const id = "bx_cloud";
  const name = "coord-ab12";
  fake.boxes.set(id, {
    id, name: "me-" + name, state: "ready",
    labels: { "flotilla.name": name, "flotilla.role": "coordinator", "flotilla.convo": "live" },
  });
  const results = await Promise.allSettled([f.prompt(name, "start"), f.tell(id, "more"), f.steer(name, "change course")]);
  assert.deepEqual(fake.calls.filter((c) => c.method !== "GET").map((c) => c.path), []);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /flotilla ask/);
  }
});

test("stop deletes the boat and it leaves the fleet", async () => {
  const { fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude" });
  await f.stop("alpha");
  assert.deepEqual(await f.list(), []);
  await assert.rejects(f.find("alpha"), /no boat named alpha; fleet: empty/);
});

test("a stream line becomes an event with its tool calls", () => {
  const line = JSON.stringify({
    type: "event",
    cursor: "c1",
    event: { id: "e1", type: "response", timestamp: 5, conversationId: "c", data: { content: "ok", model: "m", tools: [{ use: { name: "Bash", input: { command: "ls" } }, result: { content: "a\nb" } }] } },
  });
  assert.deepEqual(parseStreamLine(line), {
    cursor: "c1",
    event: { kind: "response", id: "e1", at: 5, conversationId: "c", text: "ok", model: "m", tools: [{ name: "Bash", input: { command: "ls" }, result: "a\nb" }] },
  });
  assert.deepEqual(parseStreamLine('{"type":"heartbeat"}').event, null);
  assert.deepEqual(parseStreamLine('{"type":"done","promptRun":{"status":"finished","promptId":"p"}}').event, { kind: "done", status: "finished", promptId: "p", conversationId: undefined });
  assert.equal(normalizeEvent({ id: "x", type: "prompt", timestamp: 1, data: { prompt: "do it", status: "running" } }).kind, "prompt");
});

test("house rules name the boat and carry the pack's rules", () => {
  const rules = houseRules("alpha", { rules: "Run the tests." }, "Peers: beta.");
  assert.match(rules, /boat `alpha`/);
  assert.match(rules, /Peers: beta\.\nRun the tests\./);
});

test("a boat with no flotilla labels still reads as a claude boat by its Boat name", () => {
  assert.deepEqual(toInfo({ id: "bx_9", name: "raw", state: "idle" }).harness, "claude");
});

test("a failed turn reports the harness's own error", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude", task: "start" });
  fake.setFailTurn(true);
  const r = await f.wait("alpha", "p1");
  assert.equal(r.status, "failed");
  assert.match(r.error ?? "", /No API key found for anthropic/);
});

test("a wait told to stop comes back at once and says the turn is still running", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude", task: "start" });
  fake.setTurnRunning(true);
  const stop = new AbortController();
  const started = Date.now();
  setTimeout(() => stop.abort(), 30);
  const r = await f.wait("alpha", "p1", 60_000, stop.signal);
  assert.equal(r.status, "still running");
  assert.ok(Date.now() - started < 1500, "the wait ended with the signal, not at its next poll");

  const out = (await fleetTools.find((t) => t.name === "fleet_wait")!.run(f, { name: "alpha", prompt_id: "p1" }, { signal: stop.signal })) as { status: string; note: string };
  assert.equal(out.status, "still running");
  assert.match(out.note, /the person sent a message/);

  // A turn that has ended is reported as ended, signal or not.
  fake.setTurnRunning(false);
  assert.equal((await f.wait("alpha", "p1", 60_000, stop.signal)).status, "finished");
});

test("a wait runs at most ten minutes, then says the turn is still running", async () => {
  const asked: number[] = [];
  const f = { wait: async (_n: string, _p: string, ms: number) => (asked.push(ms), { status: "timeout", text: "halfway" }) } as unknown as Fleet;
  const wait = fleetTools.find((t) => t.name === "fleet_wait")!;
  const out = (await wait.run(f, { name: "alpha", prompt_id: "p1", timeout_seconds: 2400 })) as { status: string; note: string };
  assert.equal(asked[0], 600_000);
  assert.equal(out.status, "still running");
  assert.match(out.note, /Waited 10 minutes, the longest one wait runs[\s\S]*wait again/);
  await wait.run(f, { name: "alpha", prompt_id: "p1", timeout_seconds: 90 });
  assert.equal(asked[1], 90_000);
});

test("a wait ended by news of the boats says so, and a finished one is marked seen", async () => {
  const f = { wait: async () => ({ status: "still running", text: "" }) } as unknown as Fleet;
  const wait = fleetTools.find((t) => t.name === "fleet_wait")!;
  const stop = new AbortController();
  stop.abort("page");
  const out = (await wait.run(f, { name: "alpha", prompt_id: "p1" }, { signal: stop.signal })) as { note: string };
  assert.match(out.note, /news from your boats arrived/);
  assert.doesNotMatch(out.note, /person sent/);

  const acks: string[][] = [];
  const finished = { wait: async () => ({ status: "finished", text: "done" }) } as unknown as Fleet;
  await wait.run(finished, { name: "alpha", prompt_id: "p1" }, { acknowledge: (b, p) => acks.push([b, p]) });
  await wait.run(f, { name: "beta", prompt_id: "p2" }, { acknowledge: (b, p) => acks.push([b, p]) });
  assert.deepEqual(acks, [["alpha", "p1"]]);
});

test("a steered turn's prompt shows the instruction, not Boat's preamble", () => {
  const wrapped = "This is a message from the user, the same person who gave you the original task. They\ntyped it while your last command was running.\n\nContinue.\n\nThe user's instruction: Also append STEERED.";
  assert.equal(unwrapSteer(wrapped), "Also append STEERED.");
  assert.equal(unwrapSteer("Write a file."), "Write a file.");
});

test("a message told mid-turn is listed once, not again as the prompt Boat rewrites around it", () => {
  const wrap = (text: string) => `This is a message from the user, the same person who gave you the original task. They\ntyped it while your last command was running.\n\nContinue.\n\nThe user's instruction: ${text}`;
  const raw = [
    { id: "p0", type: "prompt", timestamp: 1, taskId: "t0", data: { prompt: "Write a file.", status: "finished" } },
    { id: "steer-1", type: "steer", timestamp: 2, taskId: "s1", data: { message: "Also append STEERED.", native: true } },
    { id: "p1", type: "prompt", timestamp: 3, taskId: "t1", data: { prompt: wrap("Also append STEERED."), status: "running" } },
  ];
  const shown = dropSteerEchoes(raw.map(normalizeEvent));
  assert.deepEqual(shown.map((e) => (e as { id: string }).id), ["p0", "steer-1"]);

  // Live, the steer and its echo arrive apart: the set carries what was told between calls.
  const told = new Set<string>();
  const live = raw.flatMap((r) => dropSteerEchoes([normalizeEvent(r)], told));
  assert.deepEqual(live.map((e) => (e as { id: string }).id), ["p0", "steer-1"]);
});

test("a boat's history and its log say a message told mid-turn once", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude", task: "start" });
  fake.setEvents([
    { id: "steer-1", type: "steer", timestamp: 2, data: { message: "Also append STEERED." } },
    { id: "p1", type: "prompt", timestamp: 3, data: { prompt: "This is a message from the user, the same person who gave you the original task.\n\nThe user's instruction: Also append STEERED.", status: "running" } },
  ]);
  assert.deepEqual((await f.history("alpha")).map((e) => e.kind), ["steer"]);
  const log = String(await fleetTools.find((t) => t.name === "fleet_read")!.run(f, { name: "alpha" }));
  assert.equal(log.split("Also append STEERED.").length - 1, 1);
});

test("a rewritten prompt stays when no steer is listed for it, or when its turn failed", () => {
  const wrap = (text: string) => `This is a message from the user, the same person who gave you the original task.\n\nThe user's instruction: ${text}`;
  const lone: AgentEvent[] = [normalizeEvent({ id: "p1", type: "prompt", timestamp: 3, data: { prompt: wrap("Do it."), status: "running" } })];
  assert.equal(dropSteerEchoes(lone).length, 1);
  const failed = [
    normalizeEvent({ id: "steer-1", type: "steer", timestamp: 2, data: { message: "Do it." } }),
    normalizeEvent({ id: "p1", type: "prompt", timestamp: 3, data: { prompt: wrap("Do it."), status: "failed", error: "No API key found" } }),
  ];
  assert.equal(dropSteerEchoes(failed).length, 2);
  // A task that happens to repeat a steer's words is a task, not an echo.
  const plain = [failed[0], normalizeEvent({ id: "p2", type: "prompt", timestamp: 4, data: { prompt: "Do it.", status: "running" } })];
  assert.equal(dropSteerEchoes(plain).length, 2);
});

test("an Antigravity boat gets the CLI installed before its first prompt, and other harnesses do not", async () => {
  const { fake, fleet: f } = fleet(undefined, { FLOTILLA_ALLOW_AGY_INSTALL: "1" });
  await f.launch({ name: "n", agent: "neon-signin", task: "go" });
  const paths = fake.calls.filter((c) => c.method === "POST").map((c) => c.path.replace(/^\/sandboxes\/[^/]+/, ""));
  assert.deepEqual(paths, ["/sandboxes", "/commands", "/prompt"]);
  assert.equal(fake.calls.find((c) => c.path.endsWith("/commands"))!.body.command, INSTALL_AGY);
  assert.match(INSTALL_AGY, /^command -v agy >\/dev\/null && exit 0; curl /);
  assert.match(INSTALL_AGY, /tail -n 30 \/tmp\/agy-install\.log >&2/);
  assert.deepEqual(fake.calls.find((c) => c.path === "/sandboxes")!.body.env, { FLOTILLA_BOAT: "n", FLOTILLA_DEPTH: "1" });
  assert.equal(fake.calls.find((c) => c.path.endsWith("/prompt"))!.body.provider, "antigravity");
  await f.launch({ name: "c", agent: "claude" });
  assert.equal(fake.calls.filter((c) => c.body?.command === INSTALL_AGY).length, 1);
});

test("boat.allowAntigravityInstall in the config installs the Antigravity CLI, and reaches cloud home and launching boats", async () => {
  const { fake, fleet: f } = fleet();
  f.config.boat.allowAntigravityInstall = true;
  await f.launch({ name: "n", agent: "neon-signin" });
  assert.deepEqual(fake.calls.filter((c) => c.path.endsWith("/commands")).map((c) => c.body.command), [INSTALL_AGY]);
  assert.equal(cloudHomeConfig(f.config, { proxiedEnvs: {} }).boat.allowAntigravityInstall, true);
  assert.equal(boatConfig(f.config, []).boat.allowAntigravityInstall, true);
});

test("a failed Antigravity CLI install reports its output and deletes the sandbox instead of leaving it behind", async () => {
  const fake = fakeBoat();
  const inner = fake.fetchImpl;
  fake.fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname.replace("/api/v1", "");
    if (path.endsWith("/commands")) {
      fake.calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ exitCode: 1, stdout: "", stderr: "Fatal: Could not connect to the release server" }), { status: 200 });
    }
    return inner(url, init);
  }) as typeof fetch;
  const { fleet: f } = fleet(fake, { FLOTILLA_ALLOW_AGY_INSTALL: "1" });
  const stopped: string[] = [];
  f.hooks = { onStop: async (name) => { stopped.push(name); } };
  await assert.rejects(
    f.launch({ name: "broken-agy", agent: "neon-signin" }),
    /installing the Antigravity CLI failed \(exit 1\): Fatal: Could not connect to the release server/,
  );
  // Sandbox was deleted and not left behind in the fleet.
  assert.deepEqual(await f.list(), []);
  assert.equal(fake.calls.some((c) => c.method === "DELETE" && c.path.startsWith("/sandboxes/")), true);
  assert.deepEqual(stopped, ["broken-agy"]);
});

test("a tool call's line uses whichever field the harness filled in", async () => {
  const { toolInput } = await import("../src/tools.ts");
  assert.equal(toolInput({ command: "ls -la" }), "ls -la");
  assert.equal(toolInput({ command: "", description: "sleep 25 && wc -l f" }), "sleep 25 && wc -l f");
  assert.equal(toolInput({ file_path: "/a.txt" }), "/a.txt");
  assert.equal(toolInput({ file_path: "" }), '{"file_path":""}');
  assert.equal(toolInput("raw"), "raw");
});

test("a boat works for the coordinator that launched it, and a boat's boats for its launcher's", async () => {
  const { fake, fleet: f } = fleet();
  const a = await f.launch({ name: "alpha", agent: "claude", coordinator: "kq2m" });
  assert.equal(a.coordinator, "kq2m");
  assert.equal(fake.calls.find((c) => c.path === "/sandboxes")!.body.labels["flotilla.coordinator"], "kq2m");
  assert.equal("FLOTILLA_COORDINATOR" in fake.calls.find((c) => c.path === "/sandboxes")!.body.env, false);
  await f.launch({ name: "loose", agent: "claude" });
  assert.deepEqual((await f.list()).map((b) => [b.name, b.coordinator]), [["alpha", "kq2m"], ["loose", undefined]]);
  await assert.rejects(f.launch({ name: "bad", agent: "claude", coordinator: "Not Ok" }), /coordinator "Not Ok" must be lower-case/);

  // On alpha, a launch takes alpha's coordinator as it is now, not as it was when alpha started.
  const onAlpha = new Fleet(f.config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant", FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1" }, async () => CATALOG);
  assert.equal((await onAlpha.launch({ name: "kid", agent: "claude" })).coordinator, "kq2m");
  await f.assign("alpha", "zz9p");
  assert.equal((await onAlpha.launch({ name: "kid-2", agent: "claude" })).coordinator, "zz9p");
  // A terminal or MCP server names its coordinator in FLOTILLA_COORDINATOR.
  const named = new Fleet(f.config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant", FLOTILLA_COORDINATOR: "term-cli" }, async () => CATALOG);
  assert.equal((await named.launch({ name: "cli", agent: "claude" })).coordinator, "term-cli");
});

test("a coordinator steers its own boats and those with none, and only reads another's", async () => {
  const { fleet: f } = fleet();
  await f.launch({ name: "mine", agent: "claude", coordinator: "c1" });
  await f.launch({ name: "theirs", agent: "claude", coordinator: "c2", task: "go" });
  await f.launch({ name: "loose", agent: "claude" });
  const tool = (n: string) => fleetTools.find((t) => t.name === n)!;
  const me = { coordinator: "c1" };

  assert.deepEqual(((await tool("fleet_list").run(f, {}, me)) as any[]).map((b) => [b.name, b.coordinator]), [["loose", "none"], ["mine", "you"]]);
  assert.deepEqual(((await tool("fleet_list").run(f, { all: true }, me)) as any[]).map((b) => [b.name, b.coordinator]), [["loose", "none"], ["mine", "you"], ["theirs", "c2"]]);
  assert.equal(((await tool("fleet_list").run(f, {})) as any[]).length, 3, "a terminal sees every boat");

  for (const [name, args] of [["fleet_tell", { text: "x" }], ["fleet_prompt", { text: "x" }], ["fleet_interrupt", {}], ["fleet_exec", { command: "ls" }], ["fleet_extend", {}], ["fleet_compaction", { hard_compact_tokens: 300_000 }], ["fleet_stop", {}]] as const) {
    await assert.rejects(tool(name).run(f, { name: "theirs", ...args }, me), /theirs is another coordinator's boat \(c2\)/, name);
  }
  assert.match(String(await tool("fleet_read").run(f, { name: "theirs" }, me)), /asked/);
  assert.equal(((await tool("fleet_tell").run(f, { name: "loose", text: "x" }, me)) as any).delivered, "as a new turn");
  assert.deepEqual(await tool("fleet_stop").run(f, { name: "mine" }, me), { stopped: "mine" });
  assert.deepEqual(await tool("fleet_stop").run(f, { name: "theirs" }), { stopped: "theirs" }, "a terminal may stop any boat");

  const r = (await tool("fleet_launch").run(f, { name: "new", agent: "claude" }, me)) as any;
  assert.equal((await f.find(r.boat)).coordinator, "c1");
});

test("moving a boat moves the boats it launched, and closing a coordinator leaves its boats with none", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude", coordinator: "c1" });
  const onAlpha = new Fleet(f.config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant", FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1" }, async () => CATALOG);
  await onAlpha.launch({ name: "kid", agent: "claude" });
  await f.launch({ name: "other", agent: "claude", coordinator: "c1", task: "go" });
  const whose = async () => Object.fromEntries((await f.list()).map((b) => [b.name, b.coordinator ?? null]));

  assert.deepEqual(await f.assign("alpha", "c2"), ["alpha", "kid"]);
  assert.deepEqual(await whose(), { alpha: "c2", kid: "c2", other: "c1" });
  assert.deepEqual(await f.assign("alpha", "c2"), [], "nothing to move");
  // A move keeps what else the labels say.
  assert.equal((await f.find("other")).conversationId, "c-new");
  await f.assign("other", "c2");
  assert.equal((await f.find("other")).conversationId, "c-new");
  await assert.rejects(f.assign("nope", "c2"), /no boat named nope/);

  assert.deepEqual((await f.release("c2")).sort(), ["alpha", "kid", "other"]);
  assert.deepEqual(await whose(), { alpha: null, kid: null, other: null });
  assert.equal((await f.find("kid")).parent, "alpha");

  await f.assign("other", "c1");
  assert.deepEqual((await f.claim("c3")).sort(), ["alpha", "kid"]);
  assert.deepEqual(await whose(), { alpha: "c3", kid: "c3", other: "c1" });
});

/** A Boat API that plays scripted answers to a boat's stream and to its prompt's status, and records what was asked and each pause. */
function scriptedStream(streams: (string[] | number | Error)[], statuses: (Record<string, unknown> | number)[] = []) {
  const asked: string[] = [];
  const pauses: number[] = [];
  const fetchImpl = (async (url: string | URL) => {
    const u = new URL(String(url));
    asked.push(u.pathname.replace("/api/v1", "") + u.search);
    if (u.pathname.endsWith("/events/stream")) {
      const next = streams.shift();
      if (next === undefined) throw new Error("no stream scripted");
      if (next instanceof Error) throw next;
      if (typeof next === "number") return new Response("down", { status: next });
      return new Response(next.map((l) => l + "\n").join(""), { status: 200 });
    }
    const s = statuses.shift() ?? { promptId: "p1", conversationId: "c", status: "running", done: false };
    return typeof s === "number" ? new Response("down", { status: s }) : new Response(JSON.stringify({ promptRun: s }), { status: 200 });
  }) as typeof fetch;
  const boat = new BoatClient({ apiKey: "k", fetch: fetchImpl, sleep: async (ms) => void pauses.push(ms) });
  return { boat, asked, pauses };
}

const said = (id: string, text: string, cursor: string) =>
  JSON.stringify({ type: "event", cursor, event: { id, type: "response", timestamp: 1, conversationId: "c", data: { content: text } } });
const STREAM_FAILED = JSON.stringify({ type: "error", error: "stream_failed" });
const STREAM_DONE = JSON.stringify({ type: "done", promptRun: { status: "finished", promptId: "p1", conversationId: "c" } });

async function drain(events: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const got: AgentEvent[] = [];
  for await (const e of events) got.push(e);
  return got;
}

test("a stream's own failure is not an event of the turn", () => {
  assert.deepEqual(parseStreamLine(STREAM_FAILED), { event: null, lost: "stream_failed" });
});

test("a stream Boat fails mid-turn is reopened from its cursor, and the turn's events carry on", async () => {
  const { boat, asked, pauses } = scriptedStream([[said("r1", "Working.", "cur1"), STREAM_FAILED], [said("r2", "All merged.", "cur2"), STREAM_DONE]]);
  const got = await drain(boat.stream("bx", { promptId: "p1" }));
  assert.deepEqual(got.map((e) => e.kind), ["response", "lost", "response", "done"]);
  assert.deepEqual(got[1], { kind: "lost", message: "stream_failed" });
  assert.deepEqual(asked, ["/sandboxes/bx/events/stream?promptId=p1", "/sandboxes/bx/prompts/p1", "/sandboxes/bx/events/stream?promptId=p1&cursor=cur1"]);
  assert.deepEqual(pauses, [1000]);
});

test("a stream lost after its turn ended gives the end the prompt's status holds, and is not reopened", async () => {
  const { boat, asked } = scriptedStream([[STREAM_FAILED]], [{ promptId: "p1", conversationId: "c", status: "failed", done: true }]);
  assert.deepEqual(await drain(boat.stream("bx", { promptId: "p1" })), [
    { kind: "lost", message: "stream_failed" },
    { kind: "done", status: "failed", promptId: "p1", conversationId: "c" },
  ]);
  assert.equal(asked.filter((p) => p.includes("/events/stream")).length, 1);
});

test("a stream closed early, a connection that breaks and a 5xx are each reopened, and a 404 is not", async () => {
  const { boat, pauses } = scriptedStream([[said("r1", "One.", "cur1")], new TypeError("fetch failed"), 503, [STREAM_DONE]]);
  const got = await drain(boat.stream("bx", { promptId: "p1" }));
  assert.deepEqual(got.map((e) => e.kind), ["response", "lost", "lost", "lost", "done"]);
  assert.match((got[1] as { message: string }).message, /closed before the turn ended/);
  assert.equal((got[2] as { message: string }).message, "fetch failed");
  assert.match((got[3] as { message: string }).message, /HTTP 503/);
  assert.deepEqual(pauses, [1000, 2000, 5000], "each reopening that brought nothing waits longer");

  const gone = scriptedStream([404]);
  await assert.rejects(drain(gone.boat.stream("bx", { promptId: "p1" })), /HTTP 404/);
  assert.deepEqual(gone.pauses, []);
});

test("a stream that stays lost is reopened at most every half minute, and an event starts the count again", async () => {
  const down = Array.from({ length: 8 }, () => [STREAM_FAILED]);
  const { boat, pauses } = scriptedStream([...down, [said("r1", "Back.", "cur1"), STREAM_FAILED], [STREAM_DONE]]);
  await drain(boat.stream("bx", { promptId: "p1" }));
  assert.deepEqual(pauses, [1000, 2000, 5000, 10_000, 20_000, 30_000, 30_000, 30_000, 1000]);
});

test("a lost stream is reopened even when Boat cannot say how the prompt stands", async () => {
  const { boat, asked } = scriptedStream([[STREAM_FAILED], [STREAM_DONE]], [500, 500, 500]);
  assert.deepEqual((await drain(boat.stream("bx", { promptId: "p1" }))).map((e) => e.kind), ["lost", "done"]);
  assert.equal(asked.filter((p) => p.endsWith("/prompts/p1")).length, 3, "the status is asked for as often as any GET");
});

test("a lost stream is not reopened once its reader has gone", async () => {
  const stop = new AbortController();
  const asked: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    asked.push(String(url));
    return new Response(STREAM_FAILED + "\n", { status: 200 });
  }) as typeof fetch;
  const boat = new BoatClient({ apiKey: "k", fetch: fetchImpl, sleep: async () => stop.abort() });
  assert.deepEqual((await drain(boat.stream("bx", { promptId: "p1", signal: stop.signal }))).map((e) => e.kind), ["lost"]);
  assert.equal(asked.length, 1);
});

test("a stream that follows a conversation is reopened after a failure without asking for any prompt", async () => {
  const { boat, asked } = scriptedStream([[STREAM_FAILED], [said("r1", "Still here.", "cur1")]]);
  const got: AgentEvent[] = [];
  for await (const e of boat.stream("bx", { conversation: "c" })) {
    got.push(e);
    if (e.kind === "response") break;
  }
  assert.deepEqual(got.map((e) => e.kind), ["lost", "response"]);
  assert.deepEqual(asked, ["/sandboxes/bx/events/stream?conversation=c", "/sandboxes/bx/events/stream?conversation=c"]);
});

test("a GET Boat answers with a 5xx or drops is asked again twice, and a call that changes something is asked once", async () => {
  let answers: (number | Error)[] = [];
  const asked: string[] = [];
  const pauses: number[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    asked.push(`${init.method ?? "GET"} ${new URL(String(url)).pathname.replace("/api/v1", "")}`);
    const a = answers.shift() ?? 200;
    if (a instanceof Error) throw a;
    return new Response(a === 200 ? JSON.stringify({ promptRun: { promptId: "p1", conversationId: "c", status: "running", done: false } }) : "Something went wrong", { status: a });
  }) as typeof fetch;
  const boat = new BoatClient({ apiKey: "k", fetch: fetchImpl, sleep: async (ms) => void pauses.push(ms) });

  answers = [500, new TypeError("fetch failed")];
  assert.equal((await boat.promptStatus("bx", "p1")).status, "running");
  assert.equal(asked.length, 3);
  assert.deepEqual(pauses, [300, 1500]);

  asked.length = 0;
  answers = [502, 502, 502, 200];
  await assert.rejects(boat.promptStatus("bx", "p1"), /HTTP 502/);
  assert.equal(asked.length, 3, "the third failure is the answer");

  asked.length = 0;
  answers = [404, 200];
  await assert.rejects(boat.promptStatus("bx", "p1"), /HTTP 404/);
  assert.equal(asked.length, 1, "an answer that asking again cannot change is not asked for again");

  asked.length = 0;
  answers = [500, 200];
  await assert.rejects(boat.steer("bx", "hello"), /HTTP 500/);
  assert.deepEqual(asked, ["POST /sandboxes/bx/steer"]);
});

test("waiting on a turn rides out Boat failing to answer, and still ends on an answer that will not change", async () => {
  const fake = fakeBoat();
  const inner = fake.fetchImpl;
  let failing = 0;
  let status = 500;
  fake.fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname;
    if (failing > 0 && (init.method ?? "GET") === "GET" && path.includes("/prompts/")) {
      failing--;
      return new Response("Something went wrong", { status });
    }
    return inner(url, init);
  }) as typeof fetch;
  const f = new Fleet(defaultConfig("me-"), new BoatClient({ apiKey: "k", fetch: fake.fetchImpl, sleep: async () => {} }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  await f.launch({ name: "alpha", agent: "claude", task: "go" });

  failing = 4;
  assert.equal((await f.wait("alpha", "p1", 60_000)).status, "finished", "four 500s outlast one call's retries, and the wait asks again");
  assert.equal(failing, 0);

  failing = 1;
  status = 404;
  await assert.rejects(f.wait("alpha", "p1", 60_000), /HTTP 404/);
});

test("without the opt-in, an Antigravity boat only checks for agy and never runs the unpinned remote installer", async () => {
  const fake = fakeBoat();
  const inner = fake.fetchImpl;
  fake.fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname.replace("/api/v1", "");
    if (path.endsWith("/commands")) {
      fake.calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ exitCode: 1, stdout: "", stderr: "" }), { status: 200 });
    }
    return inner(url, init);
  }) as typeof fetch;
  const { fleet: f } = fleet(fake);
  await assert.rejects(f.launch({ name: "no-agy", agent: "neon-signin" }), /agy\) is not on the boat.*FLOTILLA_ALLOW_AGY_INSTALL=1/);
  const commands = fake.calls.filter((c) => c.path.endsWith("/commands")).map((c) => c.body.command);
  assert.deepEqual(commands, ["command -v agy >/dev/null"]);
  assert.equal(commands.some((c) => c.includes("curl")), false);
});

test("a launch for a work item labels the boat with it, and a boat's own launches carry its item", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude", item: "wabc123" });
  const create = fake.calls.filter((c) => c.method === "POST" && c.path === "/sandboxes").at(-1)!.body;
  assert.equal(create.labels["flotilla.item"], "wabc123");
  assert.equal(create.env.FLOTILLA_ITEM, "wabc123");
  assert.equal((await f.find("alpha")).item, "wabc123");
  await assert.rejects(f.launch({ name: "beta", agent: "claude", item: "not an id" }), /not an item id/);
  // On the boat: its launches carry the item from FLOTILLA_ITEM without naming it.
  const onBoat = new Fleet(defaultConfig("me-"), new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant", FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1", FLOTILLA_ITEM: "wabc123" }, async () => CATALOG);
  const checked = await onBoat.check({ name: "child", agent: "claude" });
  assert.equal(checked.item, "wabc123");
  assert.equal(checked.parent, "alpha");
});

test("fleet_launch names its item, or makes one named after the boat, and the item records the boat", async () => {
  const { fleet: f } = fleet();
  const tool = fleetTools.find((t) => t.name === "fleet_launch")!;
  const [planned] = f.work.add([{ title: "API", coordinator: "c1" }], "c1");
  const r = (await tool.run(f, { name: "api", agent: "claude", item: planned.id }, { coordinator: "c1" })) as any;
  assert.equal(r.item, planned.id);
  const item = f.work.get(planned.id)!;
  assert.equal(item.state, "left", "it moves to now when Boat shows its first turn");
  assert.deepEqual(item.boats, ["api"]);
  const loose = (await tool.run(f, { name: "web", agent: "claude" }, { coordinator: "c1" })) as any;
  const made = f.work.get(loose.item)!;
  assert.deepEqual([made.title, made.coordinator, made.state, made.boats], ["web", "c1", "left", ["web"]]);
  const [other] = f.work.add([{ title: "theirs", coordinator: "c2" }], "c2");
  await assert.rejects(tool.run(f, { name: "x", agent: "claude", item: other.id }, { coordinator: "c1" }), /another coordinator's work item/);
});

test("fleet_launch with no accounts, or an empty list, gets the model's account and the default pack's accounts and hosts", async () => {
  const { fake, fleet: f } = fleet(undefined, { GH: "ghp_x", LIN: "lin_x" });
  f.config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "GH" } } };
  f.config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LIN" } } };
  f.config.packs.work = { repos: ["org/repo"], accounts: ["github", "linear"], networkAllow: ["cdn.sheetjs.com"] };
  f.config.defaultPack = "work";
  const tool = fleetTools.find((t) => t.name === "fleet_launch")!;
  for (const [name, accounts] of [["none", undefined], ["empty", []]] as const) {
    const r = (await tool.run(f, { name, agent: "claude", ...(accounts ? { accounts } : {}) }, { coordinator: "c1" })) as any;
    assert.deepEqual([...r.accounts].sort(), ["anthropic", "github", "linear"], name);
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/sandboxes" && c.body.name === `me-${name}`)!.body;
    assert.equal(create.env.GH_TOKEN, "ghp_x", name);
    assert.equal(create.env.LINEAR_API_KEY, "lin_x", name);
    for (const h of ["cdn.sheetjs.com", "api.linear.app"]) assert.ok(create.network.allow.includes(h), `${name}: ${h}`);
  }
});

test("a pack's model account is used when the launch names none, not added to the one the launch runs on", async () => {
  const { fleet: f } = fleet(undefined, { GH: "ghp_x" });
  f.config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "GH" } } };
  f.config.packs.work = { repos: ["org/repo"], accounts: ["anthropic", "github"] };
  f.config.defaultPack = "work";
  const codex = await f.check({ name: "on-openai", agent: "codex" });
  assert.deepEqual([...codex.accounts].sort(), ["github", "openai"]);
  const claude = await f.check({ name: "on-anthropic", agent: "claude" });
  assert.deepEqual([...claude.accounts].sort(), ["anthropic", "github"]);
});

test("a boat a home box lets launch gets no networkWrite: its launch-scoped key cannot set a network, so its boats use their environment's", () => {
  const { fleet: f } = fleet();
  const home = cloudHomeConfig(f.config, { proxiedEnvs: { anthropic: { environment: "flotilla-anthropic" } }, networkWrite: true });
  assert.equal(home.boat.networkWrite, true);
  assert.equal(home.boat.scopedKey, true);
  const kit = boatConfig(home, ["anthropic"], { anthropic: { environment: "flotilla-anthropic" } }, [], true);
  assert.equal(kit.boat.networkWrite, undefined);
  assert.equal(kit.boat.scopedKey, true);
  // A home box whose key cannot set networks says nothing it cannot do.
  assert.equal(cloudHomeConfig(f.config, { proxiedEnvs: {} }).boat.networkWrite, undefined);
});

test("a boat launched on an item with an open pull request is put on it, to push to its branch; \"new\" starts over, and a closed one is refused", async () => {
  const { fake, fleet: f } = fleet();
  const tool = fleetTools.find((t) => t.name === "fleet_launch")!;
  const [item] = f.work.add([{ title: "Slugify", coordinator: "c1" }], "c1");
  const open = { url: "https://github.com/o/r/pull/9", repo: "o/r", number: 9, state: "open" as const, branch: "slugify" };
  const closed = { url: "https://github.com/o/r/pull/4", repo: "o/r", number: 4, state: "closed" as const };
  f.work.update(item.id, { prs: [closed, open] }, "flotilla");

  const r = (await tool.run(f, { name: "fix", agent: "claude", item: item.id, task: "Answer the review." }, { coordinator: "c1" })) as any;
  assert.equal(r.pull_request, open.url);
  const create = fake.calls.filter((c) => c.method === "POST" && c.path === "/sandboxes").at(-1)!.body;
  const rules = create.files.find((x: any) => x.path === "CLAUDE.md").content as string;
  assert.match(rules, /continues an existing pull request instead of opening a new one: https:\/\/github\.com\/o\/r\/pull\/9 \(#9 in o\/r, branch `slugify`\)/);
  assert.match(rules, /gh pr checkout 9/);
  assert.match(rules, /git push origin HEAD:slugify/);
  assert.match(rules, /Do not open another pull request/);
  const prompt = fake.calls.filter((c) => c.path.endsWith("/prompt")).at(-1)!.body.prompt as string;
  assert.match(prompt, /^This boat continues an existing pull request[\s\S]*\n\nYour task:\nAnswer the review\.\n\n\[flotilla\] .*Monitor/);
  assert.deepEqual(f.work.get(item.id)!.boats, ["fix"]);

  const fresh = (await tool.run(f, { name: "redo", agent: "claude", item: item.id, pull_request: "new", task: "Start over." }, { coordinator: "c1" })) as any;
  assert.equal(fresh.pull_request, undefined);
  assert.match(fake.calls.filter((c) => c.path.endsWith("/prompt")).at(-1)!.body.prompt, /^Start over\.\n\n\[flotilla\] .*Monitor/);

  await assert.rejects(tool.run(f, { name: "late", agent: "claude", item: item.id, pull_request: "4" }, { coordinator: "c1" }), /pull request #4 is closed: a boat can be put only on an open one/);
  await assert.rejects(tool.run(f, { name: "lost", agent: "claude", item: item.id, pull_request: "#12" }, { coordinator: "c1" }), /has no pull request #12; its pull requests are #4 \(closed\), #9 \(open\)/);
  assert.deepEqual(f.work.get(item.id)!.boats, ["fix", "redo"], "a refused launch adds no boat to the item");
  // With no item, a pull request is named by its URL; a number alone means nothing.
  const loose = (await tool.run(f, { name: "any", agent: "claude", pull_request: "https://github.com/o/other/pull/3" }, { coordinator: "c1" })) as any;
  assert.equal(loose.pull_request, "https://github.com/o/other/pull/3");
  assert.deepEqual(f.work.get(loose.item)!.prs, [{ url: "https://github.com/o/other/pull/3", repo: "o/other", number: 3, state: "open" }], "the item follows the pull request from now on");
  await assert.rejects(
    tool.run(f, { name: "dup", agent: "claude", pull_request: "https://github.com/o/r/pull/9" }, { coordinator: "c1" }),
    new RegExp(`pull request #9 is on work item ${item.id} \\("Slugify"\\): launch the boat with item: "${item.id}" instead`),
  );
  const before = f.work.list().length;
  await assert.rejects(tool.run(f, { name: "num", agent: "claude", pull_request: "3" }, { coordinator: "c1" }), /pull request #3 needs its work item in `item`, or its URL/);
  assert.equal(f.work.list().length, before, "the item made for a refused launch is removed");
});

test("ontoPr picks the item's open pull request, or the one named, and none for an item with none open", () => {
  const open = { url: "https://github.com/o/r/pull/9", repo: "o/r", number: 9, state: "open" as const, branch: "a b; rm -rf /" };
  const merged = { url: "https://github.com/o/r/pull/8", repo: "o/r", number: 8, state: "merged" as const };
  assert.deepEqual(ontoPr({ id: "w1", prs: [merged, open] }, undefined), { url: open.url, repo: "o/r", number: 9 }, "an unsafe branch name is left out");
  assert.equal(ontoPr({ id: "w1", prs: [merged] }, ""), undefined);
  assert.equal(ontoPr({ id: "w1", prs: [open] }, "NEW"), undefined);
  assert.deepEqual(ontoPr({ id: "w1", prs: [open] }, "https://github.com/o/r/pull/9"), { url: open.url, repo: "o/r", number: 9 });
  assert.throws(() => ontoPr({ id: "w1", prs: [merged] }, 8), /#8 is merged/);
  assert.throws(() => ontoPr({ id: "w1" }, "main"), /URL or number/);
});

test("fleet_launch_many launches each boat side by side, reports each one that fails, and refuses a name given twice", async () => {
  const { fleet: f } = fleet();
  const tool = fleetTools.find((t) => t.name === "fleet_launch_many")!;
  const r = (await tool.run(f, { boats: [{ name: "a1", agent: "claude", task: "go" }, { name: "b2", agent: "claude" }, { name: "Bad Name", agent: "claude" }] }, { coordinator: "c1" })) as any;
  assert.deepEqual(r.launched.map((x: any) => x.boat).sort(), ["a1", "b2"]);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].name, "Bad Name");
  assert.ok(r.failed[0].error);
  assert.deepEqual((await f.list()).map((b) => b.name).sort(), ["a1", "b2"]);
  assert.equal(f.work.list().filter((i) => i.title === "Bad Name").length, 0, "no item is left for the one that failed");
  await assert.rejects(tool.run(f, { boats: [{ name: "c3", agent: "claude" }, { name: "c3", agent: "claude" }] }, {}), /each boat needs its own name: c3 is given twice/);
  await assert.rejects(launchMany([], async () => 1), /at least one/);
  await assert.rejects(launchMany(Array.from({ length: LAUNCH_MANY_MAX + 1 }, (_, i) => ({ name: `n${i}` })), async () => 1), /at most 8/);
  assert.equal((await f.list()).length, 2);
});

test("only selected workers get push CI in their rules and first prompt; options show the rollout", async () => {
  const { fake, fleet: f } = fleet();
  f.hooks.ciReady = () => true;
  const options = () => fleetTools.find((t) => t.name === "fleet_options")!.run(f, {}) as Promise<any>;
  assert.equal((await options()).push_ci, undefined);
  f.config.pushCi = { coordinators: ["harbor"], boats: ["solo"] };
  assert.deepEqual((await options()).push_ci, f.config.pushCi);
  for (const [name, coordinator, enabled] of [["solo", undefined, true], ["child", "harbor", true], ["other", "quay", false]] as const) {
    await f.launch({ name, coordinator, task: "Build it", agent: "codex" });
    const create = fake.calls.filter((c) => c.method === "POST" && c.path === "/sandboxes").at(-1)!.body;
    const prompt = fake.calls.filter((c) => c.path.endsWith("/prompt")).at(-1)!.body.prompt;
    assert.equal(Boolean(create.labels["flotilla.pushCi"]), enabled);
    for (const text of [create.files[0].content, create.files[1].content, prompt]) {
      assert.equal(text.includes("gh run rerun <run-id> --failed"), enabled);
      if (enabled) assert.match(text, /PASSING.*CI only.*review/i);
      if (enabled) {
        assert.match(text, /end your turn/i);
        assert.match(text, /do not poll GitHub/i);
        assert.match(text, /first failure/);
        assert.match(text, /never push an empty commit/i);
        assert.match(text, /PASSING/);
        assert.match(text, /review comments and conflicts/i);
        assert.match(text, /wait-pr.sh/);
      }
    }
    const ev = normalizeEvent({ type: "prompt", data: { prompt } });
    assert.ok(ev.kind === "prompt" && ev.text === "Build it");
  }
  assert.deepEqual(cloudHomeConfig(f.config, { proxiedEnvs: {} }).pushCi, f.config.pushCi);
  assert.deepEqual(boatConfig(f.config, []).pushCi, f.config.pushCi);
});

test("pushed CI uses the owner's conversation: steer while working, prompt while idle, never a replacement sandbox", async () => {
  const { fake, fleet: f } = fleet();
  f.config.pushCi = { boats: ["solo"] };
  f.hooks.ciReady = () => true;
  const b = await f.launch({ name: "solo", agent: "codex", task: "Build it" });
  const opts = { expectedId: b.id, sender: "Flotilla" };
  assert.equal((await f.tell("solo", "failed", opts)).how, "steered");
  fake.setSteerStatus(409);
  assert.equal((await f.tell("solo", "passed", opts)).how, "prompted");
  await assert.rejects(f.tell("solo", "wrong", { ...opts, expectedId: "bx_old" }), /replaced/);
  assert.equal(fake.calls.filter((c) => c.path.endsWith("/prompt")).length, 2);
});

test("CI push: unverified MCP and cloud launches omit the label, rules and first-prompt promise", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "flotilla-ci-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".flotilla"));
  const path = join(home, ".flotilla/push-ci.json");
  const selected = { coordinators: ["harbor"] };
  writeFileSync(path, JSON.stringify(selected));
  const tool = fleetTools.find((t) => t.name === "fleet_launch")!;
  for (const cloud of [false, true]) {
    const { fake, fleet: f } = fleet(undefined, cloud ? { HOME: home, FLOTILLA_COORDINATOR: "harbor", FLOTILLA_DEPTH: "0" } : {});
    if (!cloud) f.config.pushCi = selected;
    const result = await tool.run(f, { name: "lane", agent: "codex", task: "Build" }, { coordinator: "harbor" }) as any;
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/sandboxes")!.body;
    assert.equal(create.labels["flotilla.pushCi"], undefined);
    assert.match(result.warnings.join(" "), /cannot verify.*CI delivery.*off/i);
    const prompt = fake.calls.find((c) => c.path.endsWith("/prompt"))!.body.prompt;
    for (const text of [create.files[0].content, create.files[1].content, prompt]) {
      assert.doesNotMatch(text, /Flotilla will wake you|wait-pr.sh|gh run rerun/);
      assert.match(text, /one blocking command/);
    }
    if (cloud) {
      writeFileSync(path, "{}");
      const second = await f.launch({ name: "second", agent: "codex", task: "build" });
      assert.equal(second.pushCi, undefined);
      assert.doesNotMatch(JSON.stringify(second.warnings ?? []), /CI delivery/);
    }
  }
});

test("CI push: a page launch needs both the work tracker and the delivery bridge", async (t) => {
  const { serveUi } = await import("../src/ui/server.ts");
  const { fleet: f } = fleet();
  const dir = mkdtempSync(join(tmpdir(), "flotilla-ci-"));
  f.config.pushCi = { coordinators: ["harbor"] };
  const github = { pull: async () => undefined, pullForBranch: async () => undefined };
  const ui = await serveUi(f, { port: 0, coordinators: dir, saveConfig: () => {}, trackWork: { github } });
  t.after(async () => { await ui.close(); rmSync(dir, { recursive: true, force: true }); });
  const launch = (name: string) => f.launch({ name, coordinator: "harbor", agent: "codex", task: "Build" });
  assert.equal((await launch("before")).pushCi, undefined);
  f.hooks.ciNote = async () => {};
  assert.equal((await launch("during")).pushCi, true);
  delete f.hooks.ciNote;
  assert.equal((await launch("after")).pushCi, undefined);
  assert.equal((await f.find("during")).pushCi, true);
});
