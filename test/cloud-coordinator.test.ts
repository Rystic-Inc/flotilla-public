import { tempCompactScript } from "./setup.ts";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BoatClient, BoatError, normalizeEvent, type AgentEvent } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig } from "../src/config.ts";
import {
  COORDINATOR_NAMES,
  CloudCoordinator,
  DEFAULT_CLOUD_COORDINATOR_TTL_MINUTES,
  DEFAULT_CLOUD_COORDINATOR_TYPE,
  coordinatorSystemPrompt,
  keyPacksOf,
  type CoordinatorEvent,
} from "../src/coordinator.ts";
import { FLOTILLA_BUNDLE_FILE, Fleet, STUCK_NOTE, flotillaMcpConfigScript } from "../src/fleet.ts";
import { listCoordinators, restartCoordinator } from "../src/home-cli.ts";
import { RemoteClient } from "../src/remote.ts";
import type { RelayMessage } from "../src/relay/hub.ts";
import { Notifier } from "../src/notify.ts";
import { OpenStore, openIdOf } from "../src/open.ts";
import { fleetToolsFor } from "../src/tools.ts";
import { serveUi } from "../src/ui/server.ts";
import { coordinatorDelivery } from "../src/relay/relaycast.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const PAGE = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");

interface FakeBoatOptions {
  /** Whether /api-keys/scoped returns 403 (triggers permissive fallback). */
  forbidScopedKey?: boolean;
  /** Override the response to a setup command, if any. */
  command?: (command: string) => Response | undefined;
  /** Scripted NDJSON stream lines emitted when the coordinator boat is prompted; undefined plays the usual turn. */
  streamLines?: (promptText: string, promptId: string, convoId: string) => string[] | undefined;
  /** The raw events a boat's history holds. */
  events?: () => unknown[];
}

function fakeCloudBoat(opts: FakeBoatOptions = {}) {
  const boxes = new Map<string, any>();
  const createdRequests: any[] = [];
  const commands: { id: string; command: string }[] = [];
  const prompts: { id: string; body: any }[] = [];
  const steers: { id: string; body: any }[] = [];
  const interrupts: string[] = [];
  const deleted: string[] = [];
  let n = 0;
  let promptSeq = 0;
  const promptRuns = new Map<string, { status: string; done: boolean; conversationId: string; text: string }>();

  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });

    if (path === "/api-keys/scoped" && method === "POST") {
      if (opts.forbidScopedKey) return json(403, { error: "api_key_action_forbidden" });
      return json(201, { apiKey: { id: "key_scoped_1", name: body.name }, secret: "boat_scoped_secret" });
    }
    if (/^\/api-keys\//.test(path) && method === "DELETE") return json(200, { ok: true });
    if (path === "/ai-proxy") return json(200, { enabled: true });
    if (path === "/credential-profiles") return method === "GET" ? json(200, { profiles: [] }) : json(201, { profile: { id: `prof_${body.name}`, name: body.name, connected: [] } });
    if (/^\/credential-profiles\//.test(path)) return json(200, { ok: true });
    if (path === "/environments") return method === "GET" ? json(200, { environments: [] }) : json(200, { environments: [{ id: `env_${body.name}`, name: body.name, safeForThirdParties: true, proxyAiCredentials: false, credentialProfileId: null }] });
    if (/^\/environments\//.test(path)) return json(200, { environment: {} });

    if (path === "/sandboxes" && method === "POST") {
      const id = `bx_${++n}`;
      createdRequests.push(body);
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels ?? {}, type: body.type, ttlSeconds: body.ttlSeconds, network: body.network });
      return json(202, { id });
    }
    if (path.startsWith("/sandboxes?") && method === "GET") {
      return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    }
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z-]+(?:\/[^/?]+)?)?/.exec(path);
    if (m) {
      const [, id, sub] = m;
      const box = boxes.get(id);
      if (!sub && method === "GET") return box ? json(200, box) : json(404, { error: "not found" });
      if (!sub && method === "PATCH") {
        if (!box) return json(404, { error: "not found" });
        Object.assign(box, body);
        return json(200, {});
      }
      if (!sub && method === "DELETE") {
        deleted.push(id);
        boxes.delete(id);
        return json(200, {});
      }
      if (sub === "/commands" && method === "POST") {
        commands.push({ id, command: String(body.command ?? "") });
        if (body.command.includes("FLOTILLA_STOP_CODEX")) return json(200, { exitCode: 0, stdout: "not-running\n" });
        return opts.command?.(body.command) ?? json(200, { exitCode: 0, stdout: "0\nok\n", stderr: "" });
      }
      if (sub === "/prompt" && method === "POST") {
        prompts.push({ id, body });
        const pid = `p_${++promptSeq}`;
        const cid = body.conversationId ?? `c_${id}`;
        promptRuns.set(pid, { status: "finished", done: true, conversationId: cid, text: String(body.prompt ?? "") });
        return json(200, { promptId: pid, conversationId: cid, status: "running" });
      }
      if (sub === "/steer" && method === "POST") {
        steers.push({ id, body });
        return json(200, { status: "steered" });
      }
      if (sub === "/interrupt" && method === "POST") {
        interrupts.push(id);
        return json(200, {});
      }
      if (sub?.startsWith("/prompts/") && method === "GET") {
        const pid = sub.slice("/prompts/".length);
        const run = promptRuns.get(pid);
        return run ? json(200, { promptId: pid, ...run }) : json(404, { error: "not found" });
      }
      if (sub === "/events/stream" && method === "GET") {
        const pid = u.searchParams.get("promptId") ?? "";
        const run = promptRuns.get(pid);
        const lines = opts.streamLines?.(run?.text ?? "", pid, run?.conversationId ?? "c_1") ?? [
              JSON.stringify({ type: "text_delta", text: "Launching worker…" }),
              JSON.stringify({
                type: "event",
                cursor: "cur1",
                event: {
                  id: "r1",
                  type: "response",
                  timestamp: Date.now(),
                  conversationId: run?.conversationId ?? "c_1",
                  data: {
                    content: "Launching worker…",
                    model: "opus-5-5",
                    tools: [{ use: { name: "mcp__flotilla__fleet_launch", input: { name: "date-bot", agent: "claude-fast" } } }],
                  },
                },
              }),
              JSON.stringify({
                type: "event",
                cursor: "cur2",
                event: {
                  id: "r2",
                  type: "response",
                  timestamp: Date.now() + 1,
                  conversationId: run?.conversationId ?? "c_1",
                  data: { content: "Worker finished: Tue Dec 1 06:00:00 UTC 2026", model: "opus-5-5", tools: [] },
                },
              }),
              JSON.stringify({ type: "done", promptRun: { status: "finished", promptId: pid, conversationId: run?.conversationId ?? "c_1" } }),
            ];
        return new Response(lines.join("\n") + "\n", { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      if (sub === "/conversations" && method === "GET") return json(200, { conversations: [] });
      if (sub === "/events" && method === "GET") return json(200, { events: opts.events?.() ?? [] });
    }
    return json(404, { path });
  }) as typeof fetch;

  return { boxes, createdRequests, commands, prompts, steers, interrupts, deleted, fetchImpl };
}

async function openUi(fake: ReturnType<typeof fakeCloudBoat>, opts: { checkInMinutes?: number; watchSeconds?: number; relay?: Parameters<typeof serveUi>[1]["relay"]; aiProxy?: boolean; coordinators?: string; open?: OpenStore; notifier?: Notifier } = {}) {
  const config = defaultConfig("me-");
  config.boat.aiProxy = opts.aiProxy ?? false;
  config.coordinator = { apiKey: { fromCommand: "echo k" }, checkInMinutes: opts.checkInMinutes, watchSeconds: opts.watchSeconds };
  const fleet = new Fleet(config, new BoatClient({ apiKey: "boat_full_secret", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant-test", OPENAI_API_KEY: "sk-oai-test" }, async () => CATALOG);
  fleet.boatKey = "boat_full_secret";
  fleet.pollMs = 1;
  const dir = opts.coordinators ?? join(mkdtempSync(join(tmpdir(), "flotilla-cc-")), "coordinators");
  if (opts.open) fleet.openItems = opts.open;
  const ui = await serveUi(fleet, { port: 0, relay: opts.relay, saveConfig: () => {}, coordinators: dir, ...(opts.open ? { open: opts.open } : {}), ...(opts.notifier ? { notifier: opts.notifier } : {}) });
  const post = async (path: string, body: unknown = {}) => {
    const res = await fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const get = async (path: string) => {
    const res = await fetch(ui.url + path);
    return { status: res.status, body: (await res.json()) as any };
  };
  const chat = async (id: string) => {
    const stop = new AbortController();
    const res = await fetch(`${ui.url}/api/coordinators/${id}/stream`, { signal: stop.signal });
    const reader = res.body!.getReader();
    setTimeout(() => stop.abort(), 80);
    let text = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    } catch {
      // Aborted after reading buffered SSE events.
    }
    return text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  };
  return { fleet, ui, dir, post, get, chat };
}

test("cloud coordinator launches a dedicated coordinator boat with coordinator prompt, bundle, MCP config, and permissive fallback", async () => {
  const fake = fakeCloudBoat({ forbidScopedKey: true });
  const p = await openUi(fake, { aiProxy: false });
  try {
    const created = await p.post("/api/coordinators", { mode: "cloud", sync: true });
    assert.equal(created.status, 200);
    const cc = created.body.created;
    assert.equal(cc.mode, "cloud");
    assert.ok(COORDINATOR_NAMES.includes(cc.name), `expected concise maritime name, got ${cc.name}`);
    assert.equal(cc.starting, false);
    assert.equal(cc.cloud.boat, `coord-${cc.id}`);
    assert.equal(cc.cloud.type, DEFAULT_CLOUD_COORDINATOR_TYPE);
    assert.equal(cc.cloud.ttlMinutes, DEFAULT_CLOUD_COORDINATOR_TTL_MINUTES);
    assert.equal(cc.cloud.harness, "claude");
    assert.equal(cc.cloud.sandboxId, "bx_1");

    // Verify sandbox creation payload.
    assert.equal(fake.createdRequests.length, 1);
    const req = fake.createdRequests[0];
    assert.equal(req.name, `me-coord-${cc.id}`);
    assert.equal(req.type, "small");
    assert.equal(req.ttlSeconds, DEFAULT_CLOUD_COORDINATOR_TTL_MINUTES * 60);
    assert.equal(req.network.mode, "open");
    assert.equal(req.labels["flotilla.role"], "coordinator");
    assert.equal(req.labels["flotilla.coordinator"], undefined);
    assert.equal(req.env.FLOTILLA_COORDINATOR, cc.id);
    assert.equal(req.env.FLOTILLA_DEPTH, "0");
    assert.equal(req.env.FLOTILLA_BOAT, undefined);
    assert.equal(req.env.MCP_TOOL_TIMEOUT, "660000");
    assert.equal(req.env.FLOTILLA_K_BOAT_API_KEY, "boat_full_secret");
    assert.equal(req.env.FLOTILLA_K_ANTHROPIC_ANTHROPIC_API_KEY, "sk-ant-test");

    // Coordinator instructions (not worker house rules) + local bundle + config.
    const claudeMd = req.files.find((f: any) => f.path === "CLAUDE.md")?.content ?? "";
    const agentsMd = req.files.find((f: any) => f.path === "AGENTS.md")?.content ?? "";
    assert.match(claudeMd, /You coordinate a fleet of boats/);
    assert.match(claudeMd, new RegExp(`coordinator id \`${cc.id}\``));
    assert.doesNotMatch(claudeMd, /A coordinator launched you|25 minutes/);
    assert.equal(claudeMd, agentsMd);
    const allCmds = fake.commands.map((c) => c.command).join("\n");
    const bundledInline = req.files.some((f: any) => f.path === FLOTILLA_BUNDLE_FILE);
    const bundledByExec = allCmds.includes(`>> ~/${FLOTILLA_BUNDLE_FILE}`);
    assert.ok(bundledInline || bundledByExec, "delivers local flotilla bundle inline or via chunked exec upload");
    assert.ok(req.files.some((f: any) => f.path === ".config/flotilla/config.json"), "includes launch kit config");

    // Startup scripts unpacked the bundle and registered flotilla MCP.
    assert.match(allCmds, /bundle\.gz\.b64/);
    assert.match(allCmds, /\.claude\.json/);
    assert.match(allCmds, /FLOTILLA_COORDINATOR/);
    assert.ok(allCmds.includes("CLAUDE_CODE_AUTO_COMPACT_WINDOW"), "the coordinator's own boat gets compaction too");

    // Cloud coordinator boat is hidden from the worker boats sidebar, fleet_list, and waitAny, and guarded against coordinator actions.
    assert.deepEqual((await p.get("/api/boats")).body, []);
    const tools = fleetToolsFor(p.fleet.config);
    const listTool = tools.find((t) => t.name === "fleet_list")!;
    assert.deepEqual(await listTool.run(p.fleet, {}, { coordinator: cc.id }), []);
    await assert.rejects(p.fleet.guard(cc.cloud.boat, cc.id), /cloud coordinator boat/);

    // Ask the cloud coordinator and verify streamed text + tool calls without duplicating delta text.
    const asked = await p.post(`/api/coordinators/${cc.id}/ask`, { text: "Launch a small claude-fast boat to run date" });
    assert.equal(asked.status, 200);
    assert.equal(asked.body.name, cc.name, "first message does not overwrite maritime coordinator name");
    await new Promise((r) => setTimeout(r, 80));
    const events = await p.chat(cc.id);
    const texts = events.filter((e) => e.kind === "text").map((e) => e.text);
    const toolsSeen = events.filter((e) => e.kind === "tool").map((e) => e.name);
    assert.deepEqual(texts, ["Launching worker…", "Worker finished: Tue Dec 1 06:00:00 UTC 2026"]);
    assert.deepEqual(toolsSeen, ["fleet_launch"]);
    assert.equal(fake.prompts.length, 1);
    assert.equal(fake.prompts[0].body.prompt, "Launch a small claude-fast boat to run date");

    // Worker boats launched for this coordinator appear under its coordinator id.
    fake.boxes.set("bx_worker", {
      id: "bx_worker",
      name: "me-date-bot",
      state: "idle",
      labels: { flotilla: "1", "flotilla.name": "date-bot", "flotilla.harness": "claude", "flotilla.coordinator": cc.id },
    });
    const boats = (await p.get("/api/boats")).body;
    assert.deepEqual(boats.map((b: any) => [b.name, b.coordinator]), [["date-bot", cc.id]]);

    // Account switching and image attachments are rejected cleanly on cloud coordinators.
    assert.equal((await p.post(`/api/coordinators/${cc.id}/account`, { account: "anthropic" })).status, 400);
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=";
    assert.equal((await p.post(`/api/coordinators/${cc.id}/ask`, { text: "look", images: [{ mediaType: "image/png", data: png1x1 }] })).status, 400);

    // Server restart preserves the cloud coordinator and its boat identity.
    await p.ui.close();
    const p2 = await openUi(fake, { aiProxy: false, coordinators: p.dir });
    try {
      const listed = (await p2.get("/api/coordinators")).body.coordinators;
      const restored = listed.find((c: any) => c.id === cc.id);
      assert.equal(restored.mode, "cloud");
      assert.equal(restored.cloud.boat, cc.cloud.boat);
      assert.equal(restored.starting, false);

      // Closing the cloud coordinator stops its Boat sandbox and releases its worker boats.
      const closed = await p2.post(`/api/coordinators/${cc.id}/close`);
      assert.equal(closed.status, 200);
      assert.equal(closed.body.stoppedBoat, cc.cloud.boat);
      assert.deepEqual(closed.body.released, ["date-bot"]);
      assert.ok(fake.deleted.includes("bx_1"), "cloud coordinator sandbox was deleted");
      assert.equal(fake.boxes.get("bx_worker").labels["flotilla.coordinator"], undefined);
    } finally {
      await p2.ui.close();
    }
  } finally {
    await p.ui.close();
  }
});

test("a Codex cloud coordinator gets its 38% threshold even if Boat drops the compaction command once", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "flotilla-cc-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (script: string) => execFileSync("bash", ["-ec", script], { cwd: home, env: { HOME: home, PATH: process.env.PATH } });
  let attempts = 0;
  const fake = fakeCloudBoat({
    command(cmd) {
      // Run just the two edits to Codex's config, in launch order, under a clean HOME.
      const mcp = cmd.match(/FLOTILLA_CMD=[\s\S]*?(?=\nFLOTILLA_STEP_EOF_)/);
      if (mcp) run(mcp[0]);
      if (cmd.includes("FLOTILLA_COMPACT")) {
        if (++attempts === 1) return new Response("unavailable", { status: 503 });
        run(tempCompactScript(cmd, join(home, "managed_config.toml")));
      }
    },
  });
  const p = await openUi(fake);
  t.after(() => p.ui.close());
  const created = await p.post("/api/coordinators", { mode: "cloud", harness: "codex", model: "gpt-6.3-astra", account: "openai", sync: true });
  assert.equal(created.status, 200);
  const cc = created.body.created;
  assert.equal(cc.cloud.model, "gpt-6.3-astra");
  assert.equal(cc.starting, false);
  const config = JSON.parse(execFileSync("python3", ["-c", "import json, sys, tomllib; print(json.dumps(tomllib.load(open(sys.argv[1], 'rb'))))", join(home, ".codex/config.toml")], { encoding: "utf8" }));
  assert.equal(config.mcp_servers.flotilla.env.FLOTILLA_COORDINATOR, cc.id);
  assert.equal(config.model_auto_compact_token_limit, undefined);
  const managed = readFileSync(join(home, "managed_config.toml"), "utf8");
  assert.match(managed, /model_post_turn_compact_threshold_percent = 38/);
  assert.match(managed, /model_auto_compact_token_limit = 400000/);
  assert.equal(attempts, 2);
  assert.ok(!created.body.warnings?.some((w: string) => w.includes("compaction")));
});

test("remote compaction overrides at launch and on an idle boat", async (t) => {
  const fake = fakeCloudBoat();
  const p = await openUi(fake);
  t.after(() => p.ui.close());
  const client = new RemoteClient({ url: p.ui.url });
  const req = { name: "worker", agent: "codex", model: "gpt-6.3-astra", hardCompactTokens: 350_000, postTurnCompactTokens: 200_000 };
  assert.equal((await p.post("/api/boats/preview", { ...req, hardCompactTokens: "bad" })).status, 400);
  await client.launch(req);
  const setup = fake.commands.find((c) => c.command.includes("FLOTILLA_COMPACT"))!.command;
  assert.match(setup, /"model_auto_compact_token_limit":350000/);
  assert.match(setup, /"model_post_turn_compact_threshold_percent":24/);
  assert.equal((await client.setCompaction("worker", { hardCompactTokens: 380_000 })).codexServer, "not-running");
  assert.match(fake.commands.at(-2)!.command, /"model_auto_compact_token_limit":380000/);
  assert.match(fake.commands.at(-1)!.command, /app-server/);
  assert.equal((await p.post("/api/boats/worker/compaction", {})).status, 400);
});

test("the remote CLI passes compaction flags on launch and to the idle-only change command", async (t) => {
  const fake = fakeCloudBoat();
  const p = await openUi(fake);
  t.after(() => p.ui.close());
  const home = mkdtempSync(join(tmpdir(), "flotilla-compact-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, "config.json");
  writeFileSync(config, "{}");
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["bin/flotilla.mjs", "--remote", ...args], {
    env: { HOME: home, PATH: process.env.PATH, FLOTILLA_CONFIG: config, FLOTILLA_REMOTE_URL: p.ui.url, FLOTILLA_AUTH_TOKEN: "fake" },
  });
  await cli("launch", "cli", "--agent", "codex", "--model", "gpt-6.3-astra", "--post-turn-compact-tokens", "200000");
  assert.match(fake.commands.at(-1)!.command, /"model_post_turn_compact_threshold_percent":24/);
  await cli("compaction", "cli", "--hard-compact-tokens", "290000");
  assert.match(fake.commands.at(-2)!.command, /"model_auto_compact_token_limit":290000/);
  assert.doesNotMatch(fake.commands.at(-2)!.command, /model_post_turn/);
});

test("compaction warns after a second outage and does not retry a refusal", async (t) => {
  for (const status of [503, 403, 200]) {
    const fake = fakeCloudBoat({
      command(cmd) {
        if (!cmd.includes("FLOTILLA_COMPACT")) return;
        return status === 200 ? Response.json({ exitCode: 1, stderr: "private output" }) : new Response("private output", { status });
      },
    });
    const p = await openUi(fake);
    t.after(() => p.ui.close());
    const created = await p.post("/api/coordinators", { mode: "cloud", harness: "codex", model: "gpt-6.3-astra", account: "openai", sync: true });
    assert.equal(created.status, 200);
    assert.equal(fake.commands.filter((c) => c.command.includes("FLOTILLA_COMPACT")).length, status === 503 ? 2 : 1);
    const reason = status === 200 ? "exit 1" : `HTTP ${status}`;
    assert.ok(created.body.warnings.includes(`could not configure codex context compaction on ${created.body.created.cloud.boat} (${reason})`));
  }
});

test("the page resets a cloud coordinator's boat that drops a turn by itself, and the chat says so instead of failing", async () => {
  const failed = new Set<string>();
  const fake = fakeCloudBoat({
    // The agent server fails the first prompt the way it does once a steer has left its abort signal set.
    streamLines: (_text, pid, cid) => {
      if (pid !== "p_1") return undefined;
      failed.add(pid);
      return [JSON.stringify({ type: "done", promptRun: { status: "failed", promptId: pid, conversationId: cid } })];
    },
    events: () => [...failed].map((pid) => ({ id: `e_${pid}`, type: "prompt", timestamp: 1, taskId: pid, data: { prompt: "check the boats", status: "failed", error: "Operation aborted" } })),
  });
  const p = await openUi(fake);
  try {
    const cc = (await p.post("/api/coordinators", { mode: "cloud", sync: true })).body.created;
    assert.equal((await p.post(`/api/coordinators/${cc.id}/ask`, { text: "check the boats" })).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    const events = await p.chat(cc.id);
    assert.deepEqual(fake.interrupts, ["bx_1"]);
    assert.deepEqual(fake.prompts.map((x) => x.body.prompt), ["check the boats", STUCK_NOTE + "check the boats"]);
    assert.equal(events.filter((e) => e.kind === "error").length, 0);
    assert.match(events.find((e) => e.kind === "note" && /ended that turn by itself/.test(e.text))?.text ?? "", /\(Operation aborted\)\. Its conversation was reset and the message was sent again\./);
    assert.deepEqual(events.filter((e) => e.kind === "text").map((e) => e.text), ["Launching worker…", "Worker finished: Tue Dec 1 06:00:00 UTC 2026"]);
    assert.equal((await p.get("/api/coordinators")).body.coordinators.find((c: any) => c.id === cc.id).busy, false);
  } finally {
    await p.ui.close();
  }
});

test("POST /api/coordinators validates cloud coordinator TTL, type, and mode", async () => {
  const fake = fakeCloudBoat();
  const p = await openUi(fake);
  try {
    assert.equal((await p.post("/api/coordinators", { mode: "weird" })).status, 400);
    assert.equal((await p.post("/api/coordinators", { mode: "cloud", ttl_minutes: 0 })).status, 400);
    assert.equal((await p.post("/api/coordinators", { mode: "cloud", ttl_minutes: 2000 })).status, 400);
    assert.equal((await p.post("/api/coordinators", { mode: "cloud", type: "giant" })).status, 400);
    assert.equal(fake.createdRequests.length, 0);
  } finally {
    await p.ui.close();
  }
});

test("flotillaMcpConfigScript generates per-harness MCP registration with FLOTILLA_COORDINATOR and preserves existing MCP servers", () => {
  const claude = flotillaMcpConfigScript("claude", "ab12");
  assert.match(claude, /\.claude\.json/);
  assert.match(claude, /FLOTILLA_COORDINATOR/);
  assert.match(claude, /ab12/);

  const codex = flotillaMcpConfigScript("codex", "ab12");
  assert.match(codex, /\.codex\/config\.toml/);
  assert.match(codex, /tool_timeout_sec = 660/);
  assert.match(codex, /FLOTILLA_COORDINATOR = "ab12"/);

  const agy = flotillaMcpConfigScript("antigravity", "ab12");
  assert.match(agy, /\.gemini\/config\/mcp_config\.json/);

  // Execute the Claude and Codex scripts against a temp HOME with an existing `computer` MCP server.
  const home = mkdtempSync(join(tmpdir(), "flotilla-mcp-home-"));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { computer: { type: "stdio", command: "/bin/true", args: [] } } }) + "\n");
  execFileSync("bash", ["-euo", "pipefail", "-c", claude], { env: { ...process.env, HOME: home } });
  const parsed = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
  assert.ok(parsed.mcpServers.computer, "preserves existing computer MCP server");
  assert.deepEqual(parsed.mcpServers.flotilla.args, ["mcp"]);
  assert.deepEqual(parsed.mcpServers.flotilla.env, { FLOTILLA_COORDINATOR: "ab12" });

  execFileSync("bash", ["-euo", "pipefail", "-c", codex], { env: { ...process.env, HOME: home } });
  const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\.flotilla\]/);
  assert.match(toml, /tool_timeout_sec = 660/);
  assert.match(toml, /FLOTILLA_COORDINATOR = "ab12"/);
});

test("the coordinator is told which packs carry keys, how a boat gets them, and when it cannot send them", () => {
  assert.equal(/env file of the person's keys/.test(coordinatorSystemPrompt({ peers: true })), false);
  const opt = coordinatorSystemPrompt({ keyPacks: [{ pack: "work", send: "optIn", always: [] }] });
  assert.match(opt, /Pack `work` has an env file of the person's keys.*pass `allow_env_files: true` to fleet_launch/);
  assert.match(opt, /cannot be given them later/);
  assert.match(coordinatorSystemPrompt({ keyPacks: [{ pack: "work", send: "always", always: [] }] }), /Pack `work` has an env file of the person's keys.*Every boat of this pack gets them/);
  assert.match(coordinatorSystemPrompt({ keyPacks: [{ pack: "work", send: "never", always: [] }] }), /Pack `work` has an env file of the person's keys.*From here you cannot send them.*forwardEnvFiles/);
  // A pack's alwaysSend list is named, and the opt-in is then only for the rest of the file.
  const some = coordinatorSystemPrompt({ keyPacks: [{ pack: "work", send: "optIn", always: ["STORE_*"] }] });
  assert.match(some, /Every boat of this pack gets these with nothing asked: STORE_\*\. A boat gets the rest of the file only when you pass `allow_env_files: true`/);
  assert.match(coordinatorSystemPrompt({ keyPacks: [{ pack: "work", send: "never", always: ["STORE_*"] }] }), /gets these with nothing asked: STORE_\*\. From here you cannot send the rest of the file/);
});

test("keyPacksOf reads a person's packs for a local coordinator and the forwarded ones for a cloud coordinator", () => {
  const config = defaultConfig("me-");
  config.packs.plain = { repos: ["a/b"] };
  config.packs.keys = { envFiles: ["~/.env"] };
  config.packs.always = { envFiles: ["~/.env"], allowEnvFiles: true, forwardEnvFiles: true };
  config.packs.keys.alwaysSend = ["STORE_*"];
  assert.deepEqual(keyPacksOf(config, false), [{ pack: "keys", send: "optIn", always: ["STORE_*"] }, { pack: "always", send: "always", always: [] }]);
  assert.deepEqual(keyPacksOf(config, true), [{ pack: "keys", send: "never", always: ["STORE_*"] }, { pack: "always", send: "always", always: [] }]);
});

test("coordinatorSystemPrompt reuses SYSTEM_PROMPT for both local and cloud coordinators", () => {
  const local = coordinatorSystemPrompt({ peers: true });
  const cloud = coordinatorSystemPrompt({ peers: true, cloud: { boatName: "coord-ab12", coordinatorId: "ab12" } });
  assert.ok(cloud.startsWith(local));
  assert.match(cloud, /coord-ab12/);
  assert.match(cloud, /flotilla` MCP server/);
});

test("UI exposes the New coordinator menu with local and cloud options and visible security trade-off", () => {
  assert.match(PAGE, /id="newCoordPop"/);
  assert.match(PAGE, /id="newLocalCoordBtn"/);
  assert.match(PAGE, /id="cloudCoordForm"/);
  assert.match(PAGE, /id="cloudCoordWarn"/);
  assert.match(PAGE, /Security trade-off:/);
  assert.match(PAGE, /copies of your Boat API key and account keys/);
  assert.match(PAGE, /id="ccTtl"[^>]*value="240"/);
});

/** A fleet that plays scripted turns to a cloud coordinator and records what it is sent; `errors` is why a prompt's turn failed, `recent` the boat's newest events. */
function scriptedFleet(
  turns: (() => AsyncGenerator<AgentEvent>)[],
  errors: Record<string, string> = {},
  now?: () => number,
  recent: AgentEvent[] = [],
  more: { promptFails?: Error[]; running?: boolean; ended?: { status: string; error?: string } } = {},
) {
  const sent = { prompts: [] as string[], checked: [] as boolean[], steers: [] as string[], interrupts: 0, pauses: [] as number[] };
  const fleet = {
    async prompt(_boat: string, text: string, opts: { checked?: boolean } = {}) {
      sent.prompts.push(text);
      sent.checked.push(Boolean(opts.checked));
      const fail = more.promptFails?.shift();
      if (fail) throw fail;
      return { promptId: `p${sent.prompts.length}`, conversationId: "c1" };
    },
    async *events(_boat: string, opts: { promptId?: string }) {
      yield* (turns[Number(opts.promptId!.slice(1)) - 1] ?? turns[turns.length - 1])();
    },
    async steer(_boat: string, text: string) {
      sent.steers.push(text);
    },
    async interrupt() {
      sent.interrupts++;
    },
    async turnError(_boat: string, promptId: string) {
      return errors[promptId];
    },
    async turnState() {
      return { running: Boolean(more.running), stuck: false, events: recent, ...(more.ended ? { ended: more.ended } : {}) };
    },
  };
  const coordinator = new CloudCoordinator(fleet as unknown as Fleet, "ab12", { boat: "coord-ab12", harness: "claude" }, undefined, now, async (ms) => void sent.pauses.push(ms));
  coordinator.restore({ conversationId: "c1" });
  return { coordinator, sent };
}

test("a cloud coordinator follows a turn that ran on while the page's server restarted, to its end, with no new prompt", async () => {
  const recent: AgentEvent[] = [
    { kind: "prompt", id: "e1", at: 1, taskId: "p7", conversationId: "c1", text: "launch the docs boat" },
    { kind: "response", id: "r1", at: 1, text: "Launching.", tools: [{ name: "mcp__flotilla__fleet_launch", input: { name: "docs" } }] },
  ];
  const replay = async function* (): AsyncGenerator<AgentEvent> {
    yield { kind: "response", id: "r1", at: 1, text: "Launching.", tools: [{ name: "mcp__flotilla__fleet_launch", input: { name: "docs" } }] };
    yield { kind: "response", id: "r2", at: 2, text: "Docs boat is up.", tools: [] };
    yield { kind: "done", status: "finished" };
  };
  const followed: string[] = [];
  const { coordinator, sent } = scriptedFleet([replay], {}, undefined, recent, { running: true });
  const events: CoordinatorEvent[] = [];
  const fleet = (coordinator as unknown as { fleet: { events: (b: string, o: { promptId?: string }) => AsyncGenerator<AgentEvent> } }).fleet;
  const inner = fleet.events.bind(fleet);
  fleet.events = (b, o) => (followed.push(o.promptId!), inner(b, { promptId: "p1" }));
  for await (const e of coordinator.follow()) events.push(e);
  assert.deepEqual(followed, ["p7"], "the running turn's own prompt is watched");
  assert.deepEqual(sent.prompts, []);
  assert.deepEqual(events.map((e) => (e.kind === "text" ? `text:${e.text}` : e.kind === "tool" ? `tool:${e.name}` : e.kind)), ["text:Launching.", "tool:fleet_launch", "text:Docs boat is up.", "done"]);
});

test("a cloud coordinator's turn that ended while the page's server was down is shown as it ended", async () => {
  const recent: AgentEvent[] = [
    { kind: "prompt", id: "e1", at: 1, taskId: "p7", text: "launch the docs boat" },
    { kind: "response", id: "r1", at: 1, text: "Launching.", tools: [{ name: "mcp__flotilla__fleet_launch", input: { name: "docs" } }] },
    { kind: "response", id: "r2", at: 2, text: "Docs boat is up.", tools: [] },
  ];
  const ended = scriptedFleet([fineTurn], {}, undefined, recent, { ended: { status: "finished" } });
  const events: CoordinatorEvent[] = [];
  for await (const e of ended.coordinator.follow()) events.push(e);
  assert.deepEqual(events, [{ kind: "tool", name: "fleet_launch", input: { name: "docs" } }, { kind: "text", text: "Docs boat is up." }, { kind: "done" }]);
  assert.deepEqual(ended.sent.prompts, []);

  const failed = scriptedFleet([fineTurn], {}, undefined, recent.slice(0, 2), { ended: { status: "failed", error: "Operation aborted" } });
  const said: CoordinatorEvent[] = [];
  for await (const e of failed.coordinator.follow()) said.push(e);
  assert.deepEqual(said.map((e) => e.kind), ["tool", "text", "error", "done"]);

  const none = scriptedFleet([fineTurn]);
  const nothing: CoordinatorEvent[] = [];
  for await (const e of none.coordinator.follow()) nothing.push(e);
  assert.deepEqual(nothing, [{ kind: "note", text: "The coordinator's boat shows no turn to follow." }, { kind: "done" }]);
});

const droppedTurn = async function* (): AsyncGenerator<AgentEvent> {
  yield { kind: "done", status: "failed" };
};
const fineTurn = async function* (): AsyncGenerator<AgentEvent> {
  yield { kind: "response", id: "r1", at: 1, text: "On it.", tools: [] };
  yield { kind: "done", status: "finished" };
};

test("a cloud coordinator whose boat drops a turn by itself is reset and sent the message again", async () => {
  const { coordinator, sent } = scriptedFleet([droppedTurn, fineTurn], { p1: "Operation aborted" });
  const events: CoordinatorEvent[] = [];
  for await (const e of coordinator.send("check the boats")) events.push(e);
  assert.deepEqual(sent.prompts, ["check the boats", STUCK_NOTE + "check the boats"]);
  assert.deepEqual(sent.checked, [false, true], "the fleet looks for a stuck conversation itself only the first time");
  assert.equal(sent.interrupts, 1, "an interrupt is what lets the conversation take a turn again");
  assert.deepEqual(events.map((e) => e.kind), ["note", "text", "done"]);
  assert.equal(coordinator.running, false);
});

test("a cloud coordinator's boat that drops the turn again is reported once, and another failure is not retried", async () => {
  const stuck = scriptedFleet([droppedTurn], { p1: "Operation aborted", p2: "Operation aborted" });
  const events: CoordinatorEvent[] = [];
  for await (const e of stuck.coordinator.send("check the boats")) events.push(e);
  assert.equal(stuck.sent.prompts.length, 2);
  assert.equal(stuck.sent.interrupts, 1);
  assert.deepEqual(events.filter((e) => e.kind === "error"), [{ kind: "error", message: "Operation aborted" }]);
  assert.equal(events.at(-1)?.kind, "done");

  const other = scriptedFleet([droppedTurn], { p1: "the login expired" });
  const said: CoordinatorEvent[] = [];
  for await (const e of other.coordinator.send("check the boats")) said.push(e);
  assert.deepEqual(other.sent.prompts, ["check the boats"]);
  assert.equal(other.sent.interrupts, 0);
  assert.deepEqual(said, [{ kind: "error", message: "the login expired" }, { kind: "done" }]);
});

test("messages told to a cloud coordinator just before its boat drops the turn are sent again, not the prompt it had answered", async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const first = async function* (): AsyncGenerator<AgentEvent> {
    yield { kind: "response", id: "r1", at: 1, text: "Waiting on the boats.", tools: [] };
    await gate;
    yield { kind: "done", status: "failed" };
  };
  let now = 100_000;
  const { coordinator, sent } = scriptedFleet([first, fineTurn], { p1: "Operation aborted" }, () => now);
  const turn = coordinator.send("check the boats");
  const events: CoordinatorEvent[] = [(await turn.next()).value];
  assert.equal(coordinator.steer("old news", undefined, "page"), true);
  now += 60_000;
  assert.equal(coordinator.steer("alpha: tests pass", undefined, "page"), true);
  assert.equal(coordinator.steer("beta: which branch?", undefined, "page"), true);
  open();
  for await (const e of turn) events.push(e);
  assert.deepEqual(sent.steers, ["old news", "alpha: tests pass", "beta: which branch?"]);
  assert.equal(sent.interrupts, 1);
  assert.deepEqual(sent.prompts, ["check the boats", STUCK_NOTE + "alpha: tests pass\n\nbeta: which branch?"], "what the turn had time to act on is not repeated");
  assert.deepEqual(events.map((e) => e.kind), ["text", "note", "text", "done"]);
});

test("a cloud coordinator's turn its boat drops with nothing to send again is reported, and the boat is still reset", async () => {
  const first = async function* (): AsyncGenerator<AgentEvent> {
    yield { kind: "response", id: "r1", at: 1, text: "Waiting on the boats.", tools: [] };
    yield { kind: "done", status: "failed" };
  };
  const { coordinator, sent } = scriptedFleet([first], { p1: "Operation aborted" });
  const events: CoordinatorEvent[] = [];
  for await (const e of coordinator.send("check the boats")) events.push(e);
  assert.deepEqual(sent.prompts, ["check the boats"]);
  assert.equal(sent.interrupts, 1);
  assert.deepEqual(events.map((e) => e.kind), ["text", "error", "done"]);
});

test("a cloud coordinator whose live stream drops says so once and carries on, with no failure", async () => {
  const turn = async function* (): AsyncGenerator<AgentEvent> {
    yield { kind: "response", id: "r1", at: 1, text: "Waiting on the boats.", tools: [] };
    yield { kind: "lost", message: "stream_failed" };
    yield { kind: "lost", message: "stream boat bx: HTTP 500 Something went wrong" };
    yield { kind: "response", id: "r2", at: 2, text: "All merged.", tools: [] };
    yield { kind: "done", status: "finished" };
  };
  const { coordinator, sent } = scriptedFleet([turn]);
  const events: CoordinatorEvent[] = [];
  for await (const e of coordinator.send("check the boats")) events.push(e);
  assert.deepEqual(events.map((e) => e.kind), ["text", "note", "text", "done"]);
  assert.match((events[1] as { text: string }).text, /stream_failed/);
  assert.match((events[1] as { text: string }).text, /turn carries on/);
  assert.deepEqual(sent.prompts, ["check the boats"], "the turn is not prompted again");
  assert.equal(sent.interrupts, 0);
});

test("a cloud coordinator's turn that ended while its stream was down shows the last message the stream missed", async () => {
  const turn = async function* (): AsyncGenerator<AgentEvent> {
    yield { kind: "response", id: "r1", at: 1, text: "Waiting on the boats.", tools: [] };
    yield { kind: "lost", message: "stream_failed" };
    yield { kind: "done", status: "finished" };
  };
  const recent: AgentEvent[] = [
    { kind: "response", id: "r0", at: 0, text: "An older turn's answer.", tools: [] },
    { kind: "prompt", id: "e1", at: 1, taskId: "p1", text: "check the boats" },
    { kind: "response", id: "r1", at: 1, text: "Waiting on the boats.", tools: [] },
    { kind: "response", id: "r2", at: 2, text: "All merged. Summary: three pull requests landed.", tools: [] },
  ];
  const { coordinator } = scriptedFleet([turn], {}, undefined, recent);
  const events: CoordinatorEvent[] = [];
  for await (const e of coordinator.send("check the boats")) events.push(e);
  assert.deepEqual(events.map((e) => e.kind), ["text", "note", "text", "done"]);
  assert.equal((events[2] as { text: string }).text, "All merged. Summary: three pull requests landed.");

  const shown = scriptedFleet([turn], {}, undefined, recent.slice(0, 3));
  const said: CoordinatorEvent[] = [];
  for await (const e of shown.coordinator.send("check the boats")) said.push(e);
  assert.deepEqual(said.map((e) => e.kind), ["text", "note", "done"], "a last message the stream did show is not shown twice");

  const silent = scriptedFleet([turn], {}, undefined, recent.slice(0, 2));
  const none: CoordinatorEvent[] = [];
  for await (const e of silent.coordinator.send("check the boats")) none.push(e);
  assert.deepEqual(none.map((e) => e.kind), ["text", "note", "done"], "an earlier turn's answer is not this turn's");
});

test("a prompt Boat fails to take for a moment is given to the cloud coordinator again, and one it will never take is reported", async () => {
  const { coordinator, sent } = scriptedFleet([fineTurn], {}, undefined, [], { promptFails: [new TypeError("fetch failed"), new BoatError(502, "Something went wrong", "prompt boat bx")] });
  const events: CoordinatorEvent[] = [];
  for await (const e of coordinator.send("check the boats")) events.push(e);
  assert.deepEqual(sent.prompts, ["check the boats", "check the boats", "check the boats"]);
  assert.deepEqual(sent.pauses, [2000, 10_000]);
  assert.deepEqual(events.map((e) => e.kind), ["text", "done"]);

  const down = scriptedFleet([fineTurn], {}, undefined, [], { promptFails: Array.from({ length: 4 }, () => new TypeError("fetch failed")) });
  const said: CoordinatorEvent[] = [];
  for await (const e of down.coordinator.send("check the boats")) said.push(e);
  assert.equal(down.sent.prompts.length, 4, "three more tries, then the failure stands");
  assert.deepEqual(said, [{ kind: "error", message: "fetch failed" }]);

  const gone = scriptedFleet([fineTurn], {}, undefined, [], { promptFails: [new Error("no boat named coord-ab12; fleet: empty")] });
  const heard: CoordinatorEvent[] = [];
  for await (const e of gone.coordinator.send("check the boats")) heard.push(e);
  assert.equal(gone.sent.prompts.length, 1);
  assert.deepEqual(heard.map((e) => e.kind), ["error"]);
});

test("a prompt whose answer was lost is not given twice when the cloud coordinator's boat shows it took it", async () => {
  const taken: AgentEvent[] = [{ kind: "prompt", id: "e1", at: 1, conversationId: "c1", taskId: "p1", text: "check the boats", status: "running" }];
  const { coordinator, sent } = scriptedFleet([fineTurn], {}, undefined, taken, { promptFails: [new TypeError("fetch failed")], running: true });
  const events: CoordinatorEvent[] = [];
  for await (const e of coordinator.send("check the boats")) events.push(e);
  assert.deepEqual(sent.prompts, ["check the boats"], "the turn the boat is running is followed instead");
  assert.deepEqual(events.map((e) => e.kind), ["text", "done"]);
});

test("a cloud coordinator's goal_set, read from its turn's stream, is its goal on the page and kept over a restart", async () => {
  const response = (id: string, cid: string, tools: unknown[]) =>
    JSON.stringify({ type: "event", cursor: id, event: { id, type: "response", timestamp: Date.now(), conversationId: cid, data: { content: "", model: "opus-5-5", tools } } });
  const fake = fakeCloudBoat({
    streamLines: (text, pid, cid) => [
      response("g1", cid, [{ use: { name: "mcp__flotilla__goal_set", input: text.includes("done") ? { goal: "Checkout shipped", met: true } : { goal: "Checkout shipped" } } }]),
      JSON.stringify({ type: "done", promptRun: { status: "finished", promptId: pid, conversationId: cid } }),
    ],
  });
  const p = await openUi(fake);
  try {
    const cc = (await p.post("/api/coordinators", { mode: "cloud", sync: true })).body.created;
    assert.equal(cc.goal, null);
    const claudeMd = fake.createdRequests[0].files.find((f: any) => f.path === "CLAUDE.md")?.content ?? "";
    assert.match(claudeMd, /call goal_set/);
    await p.post(`/api/coordinators/${cc.id}/ask`, { text: "Build the Stripe checkout" });
    const coord = async () => (await p.get("/api/coordinators")).body.coordinators.find((c: any) => c.id === cc.id);
    for (let i = 0; i < 50 && !(await coord()).goal; i++) await new Promise((r) => setTimeout(r, 20));
    const set = (await coord()).goal;
    assert.equal(set.text, "Checkout shipped");
    assert.equal(set.met, undefined);
    for (let i = 0; i < 50 && (await coord()).busy; i++) await new Promise((r) => setTimeout(r, 20));
    await p.post(`/api/coordinators/${cc.id}/ask`, { text: "is it done?" });
    for (let i = 0; i < 50 && !(await coord()).goal?.met; i++) await new Promise((r) => setTimeout(r, 20));
    const met = (await coord()).goal;
    assert.deepEqual([met.text, met.met, met.setAt], ["Checkout shipped", true, set.setAt]);
    const saved = JSON.parse(readFileSync(join(p.dir, `${cc.id}.json`), "utf8"));
    assert.equal(saved.info.goal.text, "Checkout shipped");
    assert.equal(saved.info.goal.met, true);
  } finally {
    await p.ui.close();
  }
});

test("a cloud coordinator's open_add and open_resolve, read from its turn, are recorded in the home box's open queue under the same ids", async () => {
  const response = (id: string, cid: string, tools: unknown[]) =>
    JSON.stringify({ type: "event", cursor: id, event: { id, type: "response", timestamp: Date.now(), conversationId: cid, data: { content: "", model: "opus-5-5", tools } } });
  const ruling = { kind: "ruling", title: "Drop the v1 API?", recommendation: "Drop it after the 1 March deprecation date" };
  const follow = { kind: "followup", title: "The v1 docs are stale", recommendation: "Have a boat delete the v1 docs pages" };
  const fake = fakeCloudBoat({
    streamLines: (text, pid, cid) => [
      text.startsWith("wrap up")
        ? response("r2", cid, [
            { use: { name: "flotilla.open_resolve", input: { id: openIdOf(currentId, "followup", follow.title), status: "done", resolution: "docs deleted" } } },
            { use: { name: "mcp__flotilla__open_resolve", input: { id: openIdOf(currentId, "ruling", ruling.title), status: "done", resolution: "I decided" } } },
          ])
        : response("r1", cid, [
            { use: { name: "mcp__flotilla__open_add", input: ruling } },
            { use: { name: "mcp__flotilla__open_add", input: follow } },
          ]),
      JSON.stringify({ type: "done", promptRun: { status: "finished", promptId: pid, conversationId: cid } }),
    ],
  });
  let currentId = "";
  const open = new OpenStore(join(mkdtempSync(join(tmpdir(), "flotilla-cc-open-")), "open.json"));
  const sent: string[] = [];
  const p = await openUi(fake, { open, notifier: new Notifier(async (t) => void sent.push(t)) });
  try {
    const cc = (await p.post("/api/coordinators", { mode: "cloud", sync: true })).body.created;
    currentId = cc.id;
    await p.post(`/api/coordinators/${cc.id}/ask`, { text: "plan the v1 removal" });
    for (let i = 0; i < 100 && open.list().length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    const items = open.list();
    assert.deepEqual(items.map((i) => [i.id, i.kind, i.coordinator]), [
      [openIdOf(cc.id, "ruling", ruling.title), "ruling", cc.id],
      [openIdOf(cc.id, "followup", follow.title), "followup", cc.id],
    ]);
    assert.equal(sent.length, 1, "the ruling messages the person from the home box");
    assert.match(sent[0], /Ruling needed \(o[0-9a-f]{6}\): Drop the v1 API\?/);
    const coord = async () => (await p.get("/api/coordinators")).body.coordinators.find((c: any) => c.id === cc.id);
    for (let i = 0; i < 50 && (await coord()).busy; i++) await new Promise((r) => setTimeout(r, 20));
    // Its open_resolve calls close the items here too (under another harness's tool name as well).
    await p.post(`/api/coordinators/${cc.id}/ask`, { text: "wrap up" });
    for (let i = 0; i < 100 && open.get(items[1].id)!.status === "open"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(open.get(items[1].id)!.status, "done");
    assert.equal(open.get(items[1].id)!.resolution, "docs deleted");
    // The person's own message started that turn, so the ruling is settled in it too.
    for (let i = 0; i < 100 && open.get(items[0].id)!.status === "open"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(open.get(items[0].id)!.status, "done");
  } finally {
    await p.ui.close();
  }
});

test("a cloud coordinator's messages to a boat, read from its turn, are noted on the home box as the coordinator's", async () => {
  const response = (id: string, cid: string, tools: unknown[]) =>
    JSON.stringify({ type: "event", cursor: id, event: { id, type: "response", timestamp: Date.now(), conversationId: cid, data: { content: "", model: "opus-5-5", tools } } });
  const fake = fakeCloudBoat({
    streamLines: (_text, pid, cid) => [
      response("r1", cid, [
        { use: { name: "mcp__flotilla__fleet_tell", input: { name: "worker", text: "Use the staging key." } } },
        { use: { name: "flotilla.relay_send", input: { to: "worker", text: "Merge it." } } },
      ]),
      JSON.stringify({ type: "done", promptRun: { status: "finished", promptId: pid, conversationId: cid } }),
    ],
    // What Boat holds for the worker: the two messages, as steers, with no sender; and one from before.
    events: () => [
      { id: "s0", type: "steer", timestamp: 1, data: { message: "Earlier." } },
      { id: "s1", type: "steer", timestamp: 2, data: { message: "Use the staging key." } },
      { id: "s2", type: "steer", timestamp: 3, data: { message: coordinatorDelivery("Merge it.", true) } },
    ],
  });
  const p = await openUi(fake);
  try {
    assert.equal((await p.post("/api/boats", { name: "worker", agent: "claude", sync: true })).status, 200);
    const cc = (await p.post("/api/coordinators", { mode: "cloud", sync: true })).body.created;
    await p.post(`/api/coordinators/${cc.id}/ask`, { text: "tell the worker" });
    const senders = async () => (await p.fleet.history("worker")).map((e) => (e.kind === "steer" ? e.sender : "?"));
    for (let i = 0; i < 100 && (await senders()).filter(Boolean).length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await senders(), [undefined, `Coordinator ${cc.name}`, `Coordinator ${cc.name}`]);
    // The person's message to the coordinator's own boat is noted as theirs (the worker had no task: it is the first prompt).
    const own = fake.prompts.find((q) => q.body.prompt === "tell the worker")!.id;
    const prompt = normalizeEvent({ id: "e1", type: "prompt", taskId: "p_1", timestamp: 1, data: { prompt: "tell the worker" } });
    assert.equal((p.fleet.senders.annotate(own, [prompt])[0] as { sender?: string }).sender, "You");
  } finally {
    await p.ui.close();
  }
});

test("a cloud coordinator's goal_set counts under another harness's tool name", async () => {
  const response = (id: string, cid: string, tools: unknown[]) =>
    JSON.stringify({ type: "event", cursor: id, event: { id, type: "response", timestamp: Date.now(), conversationId: cid, data: { content: "", model: "gpt", tools } } });
  const fake = fakeCloudBoat({
    streamLines: (_text, pid, cid) => [
      response("g1", cid, [{ use: { name: "flotilla.goal_set", input: { goal: "Docs site live" } } }]),
      JSON.stringify({ type: "done", promptRun: { status: "finished", promptId: pid, conversationId: cid } }),
    ],
  });
  const p = await openUi(fake);
  try {
    const cc = (await p.post("/api/coordinators", { mode: "cloud", sync: true })).body.created;
    const coord = async () => (await p.get("/api/coordinators")).body.coordinators.find((c: any) => c.id === cc.id);
    await p.post(`/api/coordinators/${cc.id}/ask`, { text: "Write the docs site" });
    for (let i = 0; i < 50 && !(await coord()).goal; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await coord()).goal?.text, "Docs site live");
  } finally {
    await p.ui.close();
  }
});

test("a cloud coordinator's tool calls the dropped live stream missed are read back from the boat, so its goal_set still counts", async () => {
  const dropped = async function* (): AsyncGenerator<AgentEvent> {
    yield { kind: "response", id: "r1", at: 1, text: "", tools: [{ name: "mcp__flotilla__fleet_list", input: {} }] };
    yield { kind: "lost", message: "the stream closed before the turn ended" };
    yield { kind: "done", status: "finished" };
  };
  const recent: AgentEvent[] = [
    { kind: "prompt", id: "e1", at: 1, text: "rescope" },
    { kind: "response", id: "r1", at: 2, text: "", tools: [{ name: "mcp__flotilla__fleet_list", input: {} }, { name: "mcp__flotilla__goal_set", input: { goal: "Refunds shipped" } }] },
  ];
  const { coordinator } = scriptedFleet([dropped], {}, undefined, recent);
  const events: CoordinatorEvent[] = [];
  for await (const e of coordinator.send("rescope")) events.push(e);
  assert.deepEqual(
    events.filter((e) => e.kind === "tool"),
    [
      { kind: "tool", name: "fleet_list", input: {} },
      { kind: "tool", name: "goal_set", input: { goal: "Refunds shipped" } },
    ],
    "the call the stream showed is not repeated",
  );
});

test("a cloud coordinator itself never gets the worker CI rule", async (t) => {
  const fake = fakeCloudBoat();
  const p = await openUi(fake);
  t.after(() => p.ui.close());
  p.fleet.config.pushCi = { boats: ["coord-test"] };
  const coord = new CloudCoordinator(p.fleet, "test", { boat: "coord-test", harness: "claude" });
  await coord.start();
  for (const file of fake.createdRequests[0].files.filter((f: any) => f.path.endsWith(".md"))) assert.doesNotMatch(file.content, /wait-pr.sh|gh run rerun/);
  for await (const _ of coord.send("Hello")) { /* drain the streamed turn */ }
  assert.equal(fake.prompts[0].body.prompt, "Hello");
});

test("CI push: options updates a running cloud launcher's worker selectors without touching the coordinator's own rules", async (t) => {
  const fake = fakeCloudBoat();
  const p = await openUi(fake);
  t.after(() => p.ui.close());
  const { id, cloud } = (await p.post("/api/coordinators", { mode: "cloud", sync: true })).body.created;
  const home = mkdtempSync(join(tmpdir(), "flotilla-live-ci-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const enabled of [true, false]) {
    const changed = await p.post("/api/options/push-ci", { enabled, coordinator: id });
    assert.equal(changed.status, 200);
    const last = fake.commands.at(-1)!;
    assert.equal(last.id, cloud.sandboxId);
    assert.match(last.command, /push-ci.json/);
    execFileSync("bash", ["-ec", last.command], { env: { PATH: process.env.PATH, HOME: home } });
    const policy = JSON.parse(readFileSync(join(home, ".flotilla/push-ci.json"), "utf8"));
    assert.equal(Boolean(policy.coordinators?.includes(id)), enabled);
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function worker(id: string) {
  return {
    id: "bx_worker", name: "me-worker", state: "idle",
    labels: { flotilla: "1", "flotilla.name": "worker", "flotilla.harness": "claude", "flotilla.coordinator": id },
  };
}

async function cloudPage(t: TestContext, opts: Parameters<typeof openUi>[1] = {}, launch = {}) {
  const fake = fakeCloudBoat();
  const p = await openUi(fake, opts);
  t.after(() => p.ui.close());
  const made = await p.post("/api/coordinators", { mode: "cloud", sync: true, ...launch });
  assert.equal(made.status, 200, made.body.error);
  const cc = made.body.created;
  const id = cc.id as string;
  const path = `/api/coordinators/${id}`;
  const view = async () => (await p.get(path + "/account")).body;
  const history = async () => (await p.get(path + "/history")).body.events as any[];
  const saved = () => JSON.parse(readFileSync(join(p.dir, id + ".json"), "utf8"));
  return { ...p, fake, cc, id, path, view, history, saved };
}

test("a confirmed expiry is saved and shown once; asks, check-ins and relays cannot wake it", async (t) => {
  let say!: (m: RelayMessage) => void;
  const relay = { status: async () => ({ up: true }), recent: async () => [], onMessage: (fn: typeof say) => (say = fn, () => {}) };
  const p = await cloudPage(t, { relay });
  p.fake.boxes.delete(p.cc.cloud.sandboxId);
  p.fake.boxes.set("bx_worker", worker(p.id));
  await Promise.all([p.ui.checkIn(), p.ui.watch()]);
  const command = `flotilla coordinator restart ${p.id}`;
  const ended = await p.view();
  assert.equal(typeof ended.cloud.endedAt, "number");
  assert.equal(ended.restartCommand, command);
  assert.equal(p.saved().info.cloud.endedAt, ended.cloud.endedAt);
  await p.ui.checkIn();
  say({ id: "msg", from: "worker", to: "coordinator", text: "ready", at: 0 });
  p.fleet.hooks.onNotice?.("worker", "news");
  const ask = await p.post(p.path + "/ask", { text: "any news?" });
  assert.equal(ask.status, 409);
  const chat = await p.history();
  const notes = chat.filter((e) => e.kind === "note" && e.text.includes(command));
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /sandbox.*ended/i);
  assert.equal(ask.body.error, notes[0].text);
  assert.ok(chat.some((e) => e.kind === "relay"));
  assert.ok(!chat.some((e) => ["busy", "checkin", "error"].includes(e.kind)));
  const client = new RemoteClient({ url: p.ui.url });
  let out = "";
  const o = { out: (s: string) => void (out += s), err: () => {} };
  await listCoordinators(client, { o });
  assert.match(out, new RegExp(`${p.id} .*ended.*${command}`));
  out = "";
  await listCoordinators(client, { o, json: true });
  assert.equal(JSON.parse(out).find((c: any) => c.id === p.id).cloud.endedAt, ended.cloud.endedAt);
  assert.match(PAGE, /c\.restartCommand/);
});

test("a list outage, missing row, or failed sandbox read is not proof of expiry", async (t) => {
  const p = await cloudPage(t);
  const ids: string[] = [];
  const read = p.fleet.boat.get.bind(p.fleet.boat);
  p.fleet.boat.get = async (id) => { ids.push(id); return read(id); };
  p.fleet.list = async () => { throw new Error("outage"); };
  await p.ui.checkIn();
  assert.deepEqual(ids, []);
  p.fleet.list = async () => [];
  await p.ui.watch();
  assert.deepEqual(ids, [p.cc.cloud.sandboxId]);
  for (const err of [new BoatError(503, "unavailable", "get"), new BoatError(403, "denied", "get"), new Error("proxy 404")]) {
    p.fleet.boat.get = async () => { throw err; };
    await p.ui.checkIn();
    assert.equal((await p.view()).cloud.endedAt, undefined);
  }
});

test("expiry during a turn ends the watch and never steers the missing sandbox", async (t) => {
  const p = await cloudPage(t);
  const watching = deferred<AbortSignal | undefined>();
  const finish = deferred<void>();
  t.after(() => finish.resolve());
  p.fleet.events = async function* (_, opts) {
    watching.resolve(opts?.signal);
    await finish.promise;
    throw new Error("no boat named coord");
  };
  await p.post(p.path + "/ask", { text: "start" });
  const signal = await watching.promise;
  p.fake.boxes.clear();
  await p.ui.watch();
  assert.equal(signal?.aborted, true);
  assert.equal((await p.post(p.path + "/ask", { text: "hello" })).status, 409);
  finish.resolve();
  assert.equal((await p.view()).busy, false);
  assert.ok(!(await p.history()).some((e) => e.kind === "error"));
  assert.equal(p.fake.steers.length, 0);
});

test("an ended coordinator can retire and close without stopping a namesake", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  await p.ui.checkIn();
  const retired = await p.post(p.path + "/retire");
  assert.ok(retired.body.retired && retired.body.cloud.endedAt);
  p.fake.boxes.set("bx_worker", worker(p.id));
  p.fake.boxes.set("bx_other", { ...worker("else"), id: "bx_other", labels: { "flotilla.name": p.cc.cloud.boat } });
  const closed = await p.post(p.path + "/close");
  assert.equal(closed.status, 200);
  assert.deepEqual(closed.body.released, ["worker"]);
  assert.deepEqual(p.fake.deleted, []);
  assert.equal((await p.get(p.path + "/account")).status, 404);
});

test("an ask before the next look confirms a missing sandbox instead of printing no boat named", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  await p.post(p.path + "/ask", { text: "hello" });
  const chat = await p.history();
  assert.ok(chat.some((e) => e.kind === "note" && e.text.includes("flotilla coordinator restart")));
  assert.ok(!chat.some((e) => e.kind === "error"));
});

test("restart keeps identity, launch settings, all accounts, boats, work, open items and pause, not the conversation", async (t) => {
  const accounts = ["anthropic", "openai"];
  const p = await cloudPage(t, {}, { accounts, harness: "claude", effort: "high", type: "large", ttl_minutes: 1440 });
  assert.deepEqual(p.saved().info.cloud.accounts, accounts);
  await p.post(p.path + "/ask", { text: "before" });
  assert.ok(p.saved().memory.conversationId);
  p.fake.boxes.clear();
  p.fake.boxes.set("bx_worker", worker(p.id));
  const [work] = p.fleet.work.add([{ title: "Ship it", coordinator: p.id }]);
  const { item } = p.fleet.openItems.add({ coordinator: p.id, kind: "ruling", title: "Ship?", recommendation: "Yes" });
  await p.ui.checkIn();
  assert.equal((await p.post(`/api/open/${item.id}/approve`)).status, 409, "the answer would be lost");
  await p.post(p.path + "/pause");
  p.fleet.config.pushCi = { coordinators: [p.id] };
  const result = await p.post(p.path + "/restart", { sync: true });
  assert.equal(result.status, 200, result.body.error);
  const restarted = result.body.restarted;
  assert.equal(restarted.id, p.id);
  assert.equal(restarted.name, p.cc.name);
  assert.equal(restarted.paused, true);
  assert.equal(restarted.cloud.endedAt, undefined);
  assert.notEqual(restarted.cloud.sandboxId, p.cc.cloud.sandboxId);
  for (const k of ["boat", "type", "ttlMinutes", "harness", "model", "effort", "accounts"]) {
    assert.deepEqual(restarted.cloud[k], p.cc.cloud[k], k);
  }
  assert.equal(p.saved().memory.conversationId, undefined);
  assert.equal(p.saved().info.cloud.sandboxId, restarted.cloud.sandboxId);
  const launch = p.fake.createdRequests[1];
  assert.equal(launch.name, "me-coord-" + p.id);
  assert.equal(launch.env.FLOTILLA_COORDINATOR, p.id);
  assert.ok(launch.env.FLOTILLA_K_BOAT_API_KEY && launch.env.FLOTILLA_K_ANTHROPIC_ANTHROPIC_API_KEY);
  const config = JSON.parse(launch.files.find((f: any) => f.path === ".config/flotilla/config.json").content);
  assert.deepEqual(config.pushCi, { coordinators: [p.id] });
  assert.ok(launch.files.find((f: any) => f.path === "AGENTS.md").content.includes("You coordinate a fleet"));
  const setup = p.fake.commands.filter((c) => c.id === restarted.cloud.sandboxId).map((c) => c.command).join("\n");
  assert.ok(setup.includes(".claude.json") && setup.includes("CLAUDE_CODE_AUTO_COMPACT_WINDOW"));
  assert.equal((await p.fleet.find("worker")).coordinator, p.id);
  assert.equal(p.fleet.work.get(work.id)?.coordinator, p.id);
  assert.equal(p.fleet.openItems.get(item.id)?.coordinator, p.id);
  assert.equal(p.fleet.openItems.get(item.id)?.status, "open");
  assert.ok((await p.history()).some((e) => e.kind === "note" && /restarted.*earlier conversation.*gone/i.test(e.text)));

  // Restart the page before the first prompt: the notice still belongs on that turn only.
  await p.ui.close();
  const again = await openUi(p.fake, { coordinators: p.dir });
  t.after(() => again.ui.close());
  for (const text of ["first", "second"]) {
    assert.equal((await again.post(p.path + "/ask", { text })).status, 200);
    assert.equal((await again.get(p.path + "/history")).body.busy, false);
  }
  assert.match(p.fake.prompts[1].body.prompt, /^[^\n]*restarted.*earlier conversation.*gone\.\n+first$/i);
  assert.equal(p.fake.prompts[1].body.conversationId, undefined);
  assert.equal(p.fake.prompts[2].body.prompt, "second");
});

test("restart loads pre-change state and requires the complete account list, never just info.account", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-old-cloud-"));
  const cloud = { boat: "coord-old", sandboxId: "bx_gone", harness: "claude", model: "opus-5-5", type: "small", ttlMinutes: 75 };
  const info = { id: "old", name: "Older", createdAt: 1, account: "anthropic", cloud };
  writeFileSync(join(dir, "old.json"), JSON.stringify({ info, memory: { conversationId: "previous" }, log: [] }));
  const fake = fakeCloudBoat();
  const p = await openUi(fake, { coordinators: dir });
  t.after(() => p.ui.close());
  const path = "/api/coordinators/old/restart";
  assert.deepEqual((await p.get("/api/coordinators/old/account")).body.cloud, cloud);
  const refused = await p.post(path);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /--account/);
  const accounts = ["openai", "anthropic"];
  for (const ttl_minutes of [0, 1441, "no"]) assert.equal((await p.post(path, { accounts, ttl_minutes })).status, 400);
  assert.equal(fake.createdRequests.length, 0);
  const result = await p.post(path, { accounts, ttl_minutes: 90, sync: true });
  assert.equal(result.status, 200, result.body.error);
  assert.equal(fake.createdRequests[0].ttlSeconds, 5400);
  const saved = JSON.parse(readFileSync(join(dir, "old.json"), "utf8"));
  assert.equal(saved.info.account, accounts[0]);
  assert.deepEqual(saved.info.cloud.accounts, accounts);
  assert.equal(saved.info.cloud.ttlMinutes, 90);
  fake.boxes.clear();
  assert.equal((await p.post(path, { sync: true })).status, 200);
  assert.equal(fake.createdRequests[1].labels["flotilla.accounts"], accounts.join(","));
});

test("restart refuses a local, live or unverifiable sandbox and a running turn", async (t) => {
  const p = await cloudPage(t);
  const local = (await p.get("/api/coordinators")).body.coordinators.find((c: any) => c.mode === "local");
  assert.equal((await p.post(`/api/coordinators/${local.id}/restart`)).status, 400);
  const restart = () => p.post(p.path + "/restart");
  const live = await restart();
  assert.equal(live.status, 409);
  assert.match(live.body.error, /still exists/);
  p.fleet.boat.get = async () => { throw new BoatError(503, "outage", "get"); };
  assert.equal((await restart()).status, 503);
  assert.equal((await p.view()).cloud.endedAt, undefined);
  const finish = deferred<void>();
  t.after(() => finish.resolve());
  p.fleet.events = async function* () { await finish.promise; };
  await p.post(p.path + "/ask", { text: "run" });
  const busy = await restart();
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /working|turn/);
  assert.equal(p.fake.createdRequests.length, 1);
});

test("restart reserves the seat before checking Boat; a second restart, close and check-in cannot race it", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  p.fake.boxes.set("bx_worker", worker(p.id));
  const get = p.fleet.boat.get.bind(p.fleet.boat);
  const entered = deferred<void>();
  const finish = deferred<void>();
  t.after(() => finish.resolve());
  let reads = 0;
  p.fleet.boat.get = async (id) => {
    if (++reads === 1) {
      entered.resolve();
      await finish.promise;
    }
    return get(id);
  };
  const first = p.post(p.path + "/restart", { sync: true });
  assert.equal(await Promise.race([first.then((r) => r.status), entered.promise]), undefined);
  assert.equal((await p.view()).starting, true);
  for (const action of ["restart", "close", "ask"]) {
    const r = await p.post(p.path + "/" + action, { text: "hello" });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /starting/);
  }
  await p.ui.checkIn();
  assert.equal(reads, 1, "the look must not race the restart's sandbox read, even if the channel is offline");
  assert.ok(!(await p.history()).some((e) => e.kind === "checkin"));
  finish.resolve();
  assert.equal((await first).status, 200);
  assert.equal(p.fake.createdRequests.length, 2);
});

test("a stale missing read cannot end a replacement; a failed restart stays ended and can retry", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  const path = p.path + "/restart";
  assert.equal((await p.post(path, { accounts: ["unknown"], sync: true })).status, 400);
  assert.ok((await p.view()).cloud.endedAt);
  assert.equal((await p.post(path, { sync: true })).status, 200);
  p.fake.boxes.clear();
  const get = p.fleet.boat.get.bind(p.fleet.boat);
  const entered = deferred<void>();
  const finish = deferred<void>();
  t.after(() => finish.resolve());
  p.fleet.boat.get = async (id) => {
    p.fleet.boat.get = get;
    entered.resolve();
    await finish.promise;
    return get(id);
  };
  const look = p.ui.watch();
  await entered.promise;
  assert.equal((await p.post(path, { sync: true })).status, 200);
  finish.resolve();
  await look;
  assert.equal((await p.view()).cloud.endedAt, undefined);
});

async function expiringPage(t: TestContext, opts: Parameters<typeof openUi>[1] = {}) {
  const p = await cloudPage(t, opts, { ttl_minutes: 1440 });
  const box = p.fake.boxes.get(p.cc.cloud.sandboxId);
  box.createdAt = new Date(Date.now() - 23 * 3600_000).toISOString();
  box.archiveAfter = new Date(Date.now() + 3600_000).toISOString();
  p.fleet.config.boat.maxLifetimeSeconds = 3600;
  const calls: [string, number | null][] = [];
  p.fleet.boat.extend = async (id, ttl) => { calls.push([id, ttl]); };
  return { ...p, box, calls };
}

test("the watch timer keeps a cloud coordinator on past the worker ceiling with check-ins off", { timeout: 3000 }, async (t) => {
  const p = await expiringPage(t, { checkInMinutes: 0, watchSeconds: 0.05 });
  const extended = deferred<void>();
  const extend = p.fleet.boat.extend;
  p.fleet.boat.extend = async (id, ttl) => {
    await extend(id, ttl);
    extended.resolve();
  };
  p.fake.boxes.set("bx_worker", worker(p.id));
  await extended.promise;
  assert.deepEqual(p.calls, [[p.box.id, 86400]]);
  assert.ok(!(await p.history()).some((e) => e.kind === "checkin"));
});

test("unfinished work and outstanding open items each keep a cloud coordinator on without boats", async (t) => {
  const p = await expiringPage(t);
  const [work] = p.fleet.work.add([{ title: "Waiting", state: "waiting", coordinator: p.id }]);
  await p.ui.watch();
  assert.deepEqual(p.calls, [[p.box.id, 86400]]);
  p.fleet.work.update(work.id, { state: "done" });
  const open = p.fleet.openItems;
  const { item } = open.add({ coordinator: p.id, kind: "ruling", title: "Release?", recommendation: "Ship it" });
  await p.ui.checkIn();
  assert.equal(p.calls.length, 2);
  open.snooze(item.id, new Date(Date.now() + 3600_000).toISOString(), "person");
  await p.ui.watch();
  assert.equal(p.calls.length, 3);
  open.resolve(item.id, "dismissed", "person");
  await p.ui.watch();
  assert.equal(p.calls.length, 3, "done and dismissed items do not count");
});

test("renewal skips idle, retired, disabled and long-lived coordinators; an extend failure retries next look", async (t) => {
  const p = await expiringPage(t);
  p.fake.boxes.set("bx_worker", worker("other"));
  p.fleet.work.add([{ title: "Not mine", coordinator: "other" }]);
  await p.ui.watch();
  p.fake.boxes.set("bx_worker", { ...worker(p.id), state: "archived" });
  await p.ui.watch();
  p.fake.boxes.set("bx_worker", worker(p.id));
  const soon = p.box.archiveAfter;
  for (const end of [undefined, "unknown", new Date(Date.now() + 3 * 3600_000).toISOString()]) {
    p.box.archiveAfter = end;
    await p.ui.watch();
  }
  p.box.archiveAfter = soon;
  await p.post(p.path + "/retire");
  await p.ui.watch();
  await p.post(p.path + "/unretire");
  p.fleet.config.coordinator!.keepCloudAlive = false;
  await p.ui.watch();
  assert.deepEqual(p.calls, []);
  p.fleet.config.coordinator!.keepCloudAlive = true;
  const extend = p.fleet.boat.extend;
  let failed = false;
  p.fleet.boat.extend = async () => { failed = true; throw new Error("extend outage"); };
  await p.ui.watch();
  assert.ok(failed);
  p.fleet.boat.extend = extend;
  await p.ui.watch();
  assert.deepEqual(p.calls, [[p.box.id, 86400]]);
});

test("a reused boat name before the next look gets neither the coordinator's ask nor its pause", async (t) => {
  const p = await cloudPage(t);
  const original = p.fake.boxes.get(p.cc.cloud.sandboxId);
  p.fake.boxes.clear();
  p.fake.boxes.set("bx_other", { ...original, id: "bx_other" });
  await p.post(p.path + "/ask", { text: "hello" });
  assert.equal(p.fake.prompts.length, 0);
  assert.ok((await p.view()).cloud.endedAt);
  await p.post(p.path + "/pause");
  assert.deepEqual(p.fake.interrupts, []);
});

test("a failed close of an ended coordinator releases the restart lock", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  await p.ui.watch();
  const release = p.fleet.release;
  p.fleet.release = async () => { throw new Error("outage releasing boats"); };
  assert.equal((await p.post(p.path + "/close")).status, 500);
  p.fleet.release = release;
  assert.equal((await p.post(p.path + "/restart")).status, 200);
});

test("a starting coordinator refuses restart; a replacement shows starting instead of a second restart command", async (t) => {
  const p = await cloudPage(t);
  const ready = deferred<void>();
  t.after(() => ready.resolve());
  const launch = p.fleet.launch.bind(p.fleet);
  const starting = deferred<void>();
  p.fleet.launch = async (opts) => {
    if (opts.name === p.cc.cloud.boat) starting.resolve();
    await ready.promise;
    return launch(opts);
  };
  const made = (await p.post("/api/coordinators", { mode: "cloud" })).body.created;
  const refused = await p.post(`/api/coordinators/${made.id}/restart`);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /starting/);
  p.fake.boxes.clear();
  await p.ui.watch();
  const replacement = p.post(p.path + "/restart", { sync: true });
  await starting.promise;
  const view = await p.view();
  ready.resolve();
  assert.equal((await replacement).status, 200);
  assert.equal(view.starting, true);
  assert.equal(view.restartCommand, undefined);
});

test("restart rejects malformed overrides rather than silently using saved accounts or TTL", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  for (const invalid of [{ accounts: null }, { accounts: ["anthropic", ""] }, { ttl_minutes: null }, { ttl_minutes: 1441 }]) {
    assert.equal((await p.post(p.path + "/restart", invalid)).status, 400);
  }
  assert.equal(p.fake.createdRequests.length, 1);
});

test("the sandbox read distinguishes ended, inactive and starting, with or without a fleet row", async (t) => {
  for (const state of ["404", "deleted", "archived", "stopped", "failed", "error", "expired", "starting"]) {
    for (const listed of [false, true]) await t.test(`${state}, ${listed ? "listed" : "missing"}`, async (t) => {
      let say!: (m: RelayMessage) => void;
      const relay = { status: async () => ({ up: true }), recent: async () => [], onMessage: (fn: typeof say) => (say = fn, () => {}) };
      const p = await cloudPage(t, { relay });
      const old = p.cc.cloud.sandboxId;
      const box = p.fake.boxes.get(old);
      box.state = state === "404" ? "deleted" : state;
      if (!listed) p.fake.boxes.delete(old);
      p.fake.boxes.set("bx_worker", worker(p.id));
      const read = p.fleet.boat.get.bind(p.fleet.boat);
      p.fleet.boat.get = async (id) => {
        if (id !== old) return read(id);
        if (state === "404") throw new BoatError(404, "missing", "get");
        return box;
      };
      const before = await p.history();
      await p.ui.checkIn();
      if (state === "starting") {
        const { cloud } = await p.view();
        assert.equal(cloud.inactiveState, undefined);
        assert.equal(cloud.endedAt, undefined);
        const restart = await p.post(p.path + "/restart");
        assert.equal(restart.status, 409);
        assert.match(restart.body.error, /wait/i);
        assert.doesNotMatch(restart.body.error, /resume or remove/i);
        assert.deepEqual(await p.history(), before);
        return;
      }
      say({ id: "msg", from: "worker", to: "coordinator", text: "ready", at: 0 });
      const view = await p.view();
      const ended = ["404", "deleted", "archived"].includes(state);
      assert.equal(Boolean(view.cloud.endedAt), ended);
      assert.equal(view.cloud.inactiveState, ended ? undefined : state);
      const ask = await p.post(p.path + "/ask", { text: "hello" });
      assert.equal(ask.status, 409);
      assert.match(ask.body.error, ended ? /sandbox.*ended/ : new RegExp(state));
      const chat = await p.history();
      assert.ok(chat.some((e) => e.kind === "relay"));
      assert.ok(!chat.some((e) => ["checkin", "busy", "error"].includes(e.kind)));
      assert.equal(p.fake.prompts.length, 0);
      const result = await p.post(p.path + "/restart", { sync: true });
      if (ended) {
        assert.equal(result.status, 200, result.body.error);
        assert.notEqual(result.body.restarted.cloud.sandboxId, old);
      } else {
        assert.equal(result.status, 409);
        assert.match(result.body.error, new RegExp(state + ".*resume or remove", "i"));
        assert.equal(p.fake.createdRequests.length, 1);
      }
    });
  }
});

test("a look or restart recovers a temporarily missing sandbox once, keeping its conversation", async (t) => {
  for (const via of ["look", "restart"]) await t.test(via, async (t) => {
    const p = await cloudPage(t, { checkInMinutes: 0 });
    await p.post(p.path + "/ask", { text: "remember me" });
    const before = p.saved().memory.conversationId;
    assert.ok(before);
    const box = p.fake.boxes.get(p.cc.cloud.sandboxId);
    p.fake.boxes.clear();
    await p.ui.watch();
    assert.ok((await p.view()).cloud.endedAt);
    p.fake.boxes.set(box.id, box);
    if (via === "restart") {
      const result = await p.post(p.path + "/restart");
      assert.equal(result.status, 200, result.body.error);
      assert.match(result.body.message, /no restart.*needed/i);
    } else await p.ui.watch();
    assert.equal((await p.view()).cloud.endedAt, undefined);
    assert.equal(p.saved().info.cloud.endedAt, undefined);
    await p.ui.watch();
    const notes = (await p.history()).filter((e) => e.kind === "note" && /no restart.*needed/i.test(e.text));
    assert.equal(notes.length, 1);
    assert.equal((await p.post(p.path + "/ask", { text: "hello again" })).status, 200);
    assert.equal(p.fake.createdRequests.length, 1);
    assert.equal(p.fake.prompts[1].body.conversationId, before);
    assert.equal(p.fake.prompts[1].body.prompt, "hello again");
  });
});

test("a 60-minute sandbox renews below half its TTL, not on every look", async (t) => {
  const p = await cloudPage(t, {}, { ttl_minutes: 60 });
  const box = p.fake.boxes.get(p.cc.cloud.sandboxId);
  p.fake.boxes.set("bx_worker", worker(p.id));
  const calls: number[] = [];
  p.fleet.boat.extend = async (id, seconds) => {
    assert.equal(id, box.id);
    assert.ok(seconds);
    calls.push(seconds);
    box.archiveAfter = new Date(Date.now() + seconds * 1000).toISOString();
  };
  box.archiveAfter = new Date(Date.now() + 29 * 60_000).toISOString();
  await p.ui.watch();
  assert.deepEqual(calls, [3600]);
  // A minute of the new lease has passed by the next look.
  box.archiveAfter = new Date(Date.parse(box.archiveAfter) - 60_000).toISOString();
  await p.ui.watch();
  assert.deepEqual(calls, [3600]);
});

test("CLI restart returns before a slow launch times out; the seat stays reserved until ready", { timeout: 5000 }, async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  const launch = p.fleet.launch.bind(p.fleet);
  const finish = deferred<void>();
  const ready = deferred<void>();
  p.fleet.launch = async (opts) => {
    await finish.promise;
    const box = await launch(opts);
    ready.resolve();
    return box;
  };
  const client = new RemoteClient({ url: p.ui.url }, (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(1000) }));
  let out = "";
  try {
    await restartCoordinator(client, p.id, {}, { out: (s) => { out += s; }, err: () => {} });
    assert.match(out, /restarting/i);
    assert.equal((await p.view()).starting, true);
    assert.equal((await p.post(p.path + "/restart")).status, 409);
  } finally {
    finish.resolve();
    await ready.promise;
  }
  const view = await p.view();
  assert.equal(view.starting, false);
  assert.notEqual(view.cloud.sandboxId, p.cc.cloud.sandboxId);
  assert.ok((await p.history()).some((e) => e.kind === "note" && /restarted.*ready|ready.*restarted/i.test(e.text)));
});

test("a background restart reports launch failure in chat and unlocks for --wait", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  const launch = p.fleet.launch;
  p.fleet.launch = async () => { throw new Error("no capacity"); };
  const r = await p.post(p.path + "/restart");
  assert.equal(r.status, 200);
  assert.ok(r.body.restarting.starting);
  assert.ok((await p.history()).some((e) => e.kind === "note" && e.tone === "error" && /restart.*no capacity/i.test(e.text)));
  const failed = await p.view();
  assert.ok(!failed.starting && failed.ended);
  p.fleet.launch = launch;
  assert.equal((await p.post(p.path + "/restart", { sync: true })).body.restarted.starting, false);
});

test("a late 404 from an older look cannot undo recovery of the same sandbox", { timeout: 5000 }, async (t) => {
  const p = await cloudPage(t);
  const box = p.fake.boxes.get(p.cc.cloud.sandboxId);
  p.fake.boxes.clear();
  await p.ui.watch();
  const get = p.fleet.boat.get.bind(p.fleet.boat);
  const entered = deferred<void>();
  const finish = deferred<void>();
  p.fleet.boat.get = async () => {
    p.fleet.boat.get = get;
    entered.resolve();
    await finish.promise;
    throw new BoatError(404, "missing", "get");
  };
  const late = p.ui.watch();
  await entered.promise;
  p.fake.boxes.set(box.id, box);
  const result = await p.post(p.path + "/restart");
  finish.resolve();
  await late;
  assert.equal(result.status, 200);
  assert.equal((await p.view()).cloud.endedAt, undefined);
});

test("CLI restart --wait follows the view past the request deadline and reports ready or failure", { timeout: 8000 }, async (t) => {
  const p = await cloudPage(t);
  const launch = p.fleet.launch.bind(p.fleet);
  const bodies: any[] = [];
  let views = 0;
  const client = new RemoteClient({ url: p.ui.url }, (input, init) => {
    if (String(input).endsWith("/restart")) bodies.push(JSON.parse(String(init?.body)));
    if (String(input).endsWith("/account")) views++;
    return fetch(input, { ...init, signal: AbortSignal.timeout(1000) });
  });
  let out = "";
  const wait = () => restartCoordinator(client, p.id, { wait: true }, { out: (s) => { out += s; }, err: () => {} });
  p.fake.boxes.clear();
  p.fleet.launch = async (opts) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return launch(opts);
  };
  await wait();
  assert.ok(views >= 2, "reads the starting view and then the ready one");
  assert.match(out, /restarted.*bx_2/);
  assert.equal((await p.view()).starting, false);

  p.fake.boxes.clear();
  p.fleet.launch = async () => { throw new Error("no capacity"); };
  await assert.rejects(wait(), /no capacity/);
  assert.deepEqual(bodies, [{}, {}], "--wait never asks the page to hold the launch request open");
});

test("a background restart rejects an unknown account before starting a launch", async (t) => {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  let launches = 0;
  p.fleet.launch = async () => { launches++; throw new Error("must not launch"); };
  const r = await p.post(p.path + "/restart", { accounts: ["anthropic", "typo"] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no account named typo/);
  assert.equal(launches, 0);
  assert.equal((await p.view()).starting, false);
  assert.deepEqual(p.saved().info.cloud.accounts, p.cc.cloud.accounts);
});

async function interruptedRestart(t: TestContext) {
  const p = await cloudPage(t);
  p.fake.boxes.clear();
  // Boat calls the new sandbox ready, but the page dies in its first setup command.
  const setup = deferred<string>();
  p.fleet.boat.exec = async (id) => {
    setup.resolve(id);
    return new Promise<never>(() => {});
  };
  assert.equal((await p.post(p.path + "/restart")).status, 200);
  const leftover = await setup.promise;
  await p.ui.close();
  assert.equal(p.saved().info.cloud.sandboxId, p.cc.cloud.sandboxId);
  const again = await openUi(p.fake, { coordinators: p.dir });
  t.after(() => again.ui.close());
  return { ...p, again, leftover };
}

test("restart removes a leftover replacement stuck in setup and launches once from scratch", { timeout: 5000 }, async (t) => {
  const { again, path, fake, leftover, saved } = await interruptedRestart(t);
  const result = await again.post(path + "/restart", { sync: true });
  assert.equal(result.status, 200, result.body.error);
  assert.deepEqual(fake.deleted, [leftover]);
  assert.equal(fake.createdRequests.length, 3, "original, unfinished replacement, fresh launch");
  const fresh = result.body.restarted.cloud.sandboxId;
  assert.notEqual(fresh, leftover);
  assert.equal(saved().info.cloud.sandboxId, fresh);
  assert.equal(saved().info.cloud.endedAt, undefined);
  assert.ok(saved().log.some((e: any) => e.kind === "note" && /removed.*leftover replacement/i.test(e.text)));
  assert.ok(fake.commands.some((c) => c.id === fresh && c.command.includes("FLOTILLA_COORDINATOR")));
});

test("restart names the leftover and launches nothing when its removal fails", { timeout: 5000 }, async (t) => {
  const { again, path, fake, leftover, saved, cc } = await interruptedRestart(t);
  let launches = 0;
  again.fleet.boat.delete = async () => { throw new Error("removal failed"); };
  again.fleet.launch = async () => { launches++; throw new Error("must not launch"); };
  const result = await again.post(path + "/restart");
  assert.equal(result.status, 503);
  assert.ok(result.body.error.includes(leftover) && result.body.error.includes(cc.cloud.boat));
  assert.equal(launches, 0);
  assert.ok(fake.boxes.has(leftover));
  assert.ok(saved().info.cloud.endedAt);
  assert.equal(saved().info.cloud.sandboxId, cc.cloud.sandboxId);
});

test("restart refuses a live namesake with another or missing coordinator identity", async (t) => {
  const p = await cloudPage(t);
  const original = p.fake.boxes.get(p.cc.cloud.sandboxId);
  p.fake.boxes.clear();
  let launches = 0;
  p.fleet.launch = async () => { launches++; throw new Error("must not launch"); };
  for (const identity of ["someone-else", undefined]) {
    const box = { ...original, id: "bx_namesake", labels: { ...original.labels, "flotilla.coordinatorIdentity": identity } };
    p.fake.boxes.set(box.id, box);
    const result = await p.post(p.path + "/restart");
    assert.equal(result.status, 409);
    assert.ok(result.body.error.includes(box.id) && result.body.error.includes(p.cc.cloud.boat));
    assert.equal(p.saved().info.cloud.sandboxId, p.cc.cloud.sandboxId);
    assert.ok(p.saved().info.cloud.endedAt);
  }
  assert.equal(launches, 0);
  assert.deepEqual(p.fake.deleted, []);
  assert.equal(p.fake.prompts.length, 0);
});

test("transitional sandbox states leave an in-flight turn alone", { timeout: 5000 }, async (t) => {
  const p = await cloudPage(t);
  const watching = deferred<AbortSignal | undefined>();
  const finish = deferred<void>();
  t.after(() => finish.resolve());
  p.fleet.events = async function* (_, opts) {
    watching.resolve(opts?.signal);
    await finish.promise;
    yield { kind: "done", status: "finished" };
  };
  await p.post(p.path + "/ask", { text: "start" });
  const signal = await watching.promise;
  const before = await p.history();
  for (const state of ["creating", "starting", "booting", "launching"]) {
    p.fake.boxes.get(p.cc.cloud.sandboxId).state = state;
    await p.ui.watch();
    assert.equal(signal?.aborted, false, state);
    assert.deepEqual(await p.history(), before);
  }
  finish.resolve();
});
