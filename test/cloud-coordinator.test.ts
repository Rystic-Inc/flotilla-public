import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
      if (sub === "/events" && method === "GET") return json(200, { events: opts.events?.() ?? [] });
    }
    return json(404, { path });
  }) as typeof fetch;

  return { boxes, createdRequests, commands, prompts, steers, interrupts, deleted, fetchImpl };
}

async function openUi(fake: ReturnType<typeof fakeCloudBoat>, opts: { aiProxy?: boolean; coordinators?: string; open?: OpenStore; notifier?: Notifier } = {}) {
  const config = defaultConfig("me-");
  config.boat.aiProxy = opts.aiProxy ?? false;
  config.coordinator = { apiKey: { fromCommand: "echo k" } };
  const fleet = new Fleet(config, new BoatClient({ apiKey: "boat_full_secret", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant-test", OPENAI_API_KEY: "sk-oai-test" }, async () => CATALOG);
  fleet.boatKey = "boat_full_secret";
  fleet.pollMs = 1;
  const dir = opts.coordinators ?? join(mkdtempSync(join(tmpdir(), "flotilla-cc-")), "coordinators");
  if (opts.open) fleet.openItems = opts.open;
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {}, coordinators: dir, ...(opts.open ? { open: opts.open } : {}), ...(opts.notifier ? { notifier: opts.notifier } : {}) });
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
        run(cmd);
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
  assert.equal(config.model_post_turn_compact_threshold_percent, 38);
  assert.equal(config.model_auto_compact_token_limit, 400_000);
  assert.equal(attempts, 2);
  assert.ok(!created.body.warnings?.some((w: string) => w.includes("compaction")));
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
