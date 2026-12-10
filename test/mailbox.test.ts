import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { defaultConfig } from "../src/config.ts";
import type { BoatInfo, Fleet } from "../src/fleet.ts";
import { attachRelay, relayTools } from "../src/relay/bridge.ts";
import { relayCommand } from "../src/relay/cli.ts";
import { Mailbox } from "../src/relay/mailbox.ts";
import { BOAT_RELAY_SCRIPT, coordinatorDelivery, relayDelivery, relayRules } from "../src/relay/relaycast.ts";
import { fleetTools } from "../src/tools.ts";
import { serveUi } from "../src/ui/server.ts";

const tmp = (prefix = "flotilla-mb-") => mkdtempSync(join(tmpdir(), prefix));

/** Waits until `check` returns true, polling every 20ms up to `timeoutMs`. */
async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

/** Writes a boat's attached files into its fake home directory. */
function writeBoatFiles(home: string, files: { path: string; content: string }[]): void {
  for (const f of files) {
    const full = join(home, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content, "utf8");
  }
}

/** Runs `python3 ~/.flotilla/relay.py ...` asynchronously inside a boat's fake home directory. */
async function runRelayPyAsync(home: string, boat: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, FLOTILLA_BOAT: boat };
  delete env.FLOTILLA_RELAY_URL;
  delete env.FLOTILLA_RELAY_TOKEN;
  Object.assign(env, extraEnv);
  try {
    const { stdout, stderr } = await execFileAsync("python3", [join(home, ".flotilla/relay.py"), ...args], { env, encoding: "utf8" });
    return { status: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (e: any) {
    return { status: typeof e.code === "number" ? e.code : -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** Runs `python3 ~/.flotilla/relay.py ...` inside a boat's fake home directory. */
function runRelayPy(home: string, boat: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, FLOTILLA_BOAT: boat };
  delete env.FLOTILLA_RELAY_URL;
  delete env.FLOTILLA_RELAY_TOKEN;
  Object.assign(env, extraEnv);
  return spawnSync("python3", [join(home, ".flotilla/relay.py"), ...args], { env, encoding: "utf8" });
}

const execFileAsync = promisify(execFile);

/** Runs a Boat exec command locally against a fake boat's home directory without blocking the event loop. */
async function execInHome(home: string, command: string) {
  try {
    const { stdout, stderr } = await execFileAsync("bash", ["-c", command], { env: { ...process.env, HOME: home }, encoding: "utf8" });
    return { exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (e: any) {
    return { exitCode: typeof e.code === "number" ? e.code : -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** In-memory fleet where each boat has a real temp home directory and runs real commands. */
function localFleet() {
  const config = { ...defaultConfig(), coordinator: { apiKey: { fromCommand: "echo k" } } };
  const boats: BoatInfo[] = [];
  const homes = new Map<string, string>();
  const told: { name: string; text: string }[] = [];
  const execCalls: { name: string; command: string }[] = [];
  let tellDelay: ((name: string, text: string) => number) | undefined;
  let failExecFor: ((name: string, command: string) => boolean) | undefined;

  const fleet = {
    config,
    hooks: {},
    list: async () => boats.map((b) => ({ ...b })),
    find: async (name: string) => boats.find((b) => b.name === name) ?? Promise.reject(new Error(`no boat named ${name}`)),
    guard: async (name: string, coordinator?: string) => {
      const b = boats.find((x) => x.name === name);
      if (!b) throw new Error(`no boat named ${name}`);
      if (coordinator && b.coordinator && b.coordinator !== coordinator) throw new Error(`${name} is another coordinator's boat (${b.coordinator})`);
      return b;
    },
    history: async () => [],
    exec: async (name: string, command: string) => {
      execCalls.push({ name, command });
      if (failExecFor?.(name, command)) throw new Error("transient exec error");
      const home = homes.get(name);
      if (!home) throw new Error(`no boat named ${name}`);
      return execInHome(home, command);
    },
    tell: async (name: string, text: string) => {
      if (!boats.some((b) => b.name === name)) throw new Error(`no boat named ${name}`);
      const delay = tellDelay?.(name, text) ?? 0;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      told.push({ name, text });
      return { how: "steered" as const };
    },
  } as unknown as Fleet;

  const addBoat = async (name: string, opts: { coordinator?: string; state?: string } = {}) => {
    const home = tmp(`flotilla-boat-${name}-`);
    const attached = (await fleet.hooks.onLaunch?.(name)) ?? {};
    writeBoatFiles(home, attached.files ?? []);
    homes.set(name, home);
    boats.push({ id: `bx_${name}`, name, state: opts.state ?? "running", harness: "claude", accounts: [], coordinator: opts.coordinator });
    return { home, attached };
  };

  return {
    fleet,
    boats,
    homes,
    told,
    execCalls,
    addBoat,
    setTellDelay: (fn: (name: string, text: string) => number) => {
      tellDelay = fn;
    },
    setFailExec: (fn: ((name: string, command: string) => boolean) | undefined) => {
      failExecFor = fn;
    },
  };
}

/** Stands in for the Agent SDK: records prompts and finishes immediately. */
function recordingQuery() {
  const prompts: string[] = [];
  const run = ((arg: { prompt: AsyncIterable<any> }) =>
    (async function* () {
      const input = arg.prompt[Symbol.asyncIterator]();
      prompts.push((await input.next()).value.message.content);
      yield { type: "system", session_id: `s${prompts.length}` };
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  return { prompts, run };
}

test("without Agent Relay, attachRelay attaches the built-in mailbox with zero secrets on boats", async () => {
  const f = localFleet();
  const relay = attachRelay(f.fleet, null);
  assert.equal(relay.mode, "mailbox");
  assert.equal(relay.cast, undefined);
  assert.equal(relay.state, undefined);

  const a = await f.addBoat("alpha");
  assert.equal(a.attached.env, undefined);
  assert.equal(a.attached.fleetFiles, undefined);
  assert.deepEqual(a.attached.files!.map((x) => x.path), [".flotilla/relay.py", ".flotilla/peers.json"]);
  assert.match(a.attached.rules!, /built-in mailbox/);
  assert.match(a.attached.rules!, /Your name is `alpha`/);
  assert.match(a.attached.rules!, /`\[relay\]` is a message from another agent/);
  assert.match(a.attached.rules!, /`\[coordinator\]` is not a relay message/);
  assert.deepEqual(JSON.parse(readFileSync(join(a.home, ".flotilla/peers.json"), "utf8")), ["alpha", "coordinator"]);

  const b = await f.addBoat("beta");
  assert.deepEqual(JSON.parse(readFileSync(join(b.home, ".flotilla/peers.json"), "utf8")), ["alpha", "beta", "coordinator"]);
  assert.deepEqual(await relay.hub.status(), { up: true, mode: "mailbox", agents: ["alpha", "beta", "coordinator"] });
});

test("relay.py in mailbox mode writes ordered outbox files, keeps order on clock skew, and reads peers", () => {
  const home = tmp();
  writeBoatFiles(home, [
    { path: ".flotilla/relay.py", content: BOAT_RELAY_SCRIPT },
    { path: ".flotilla/peers.json", content: JSON.stringify(["alpha", "beta", "coordinator"]) + "\n" },
  ]);

  const agents = runRelayPy(home, "alpha", ["agents"]);
  assert.equal(agents.status, 0, agents.stderr);
  assert.deepEqual(agents.stdout.trim().split("\n"), ["alpha (you)", "beta", "coordinator"]);

  const inbox = runRelayPy(home, "alpha", ["inbox"]);
  assert.equal(inbox.status, 0, inbox.stderr);
  assert.equal(inbox.stdout.trim(), "no unread messages");

  const empty = runRelayPy(home, "alpha", ["send", " ", "hi"]);
  assert.notEqual(empty.status, 0);

  // Simulate a future timestamp already in outbox (wall clock stepped backward).
  const outbox = join(home, ".flotilla/outbox");
  mkdirSync(outbox, { recursive: true });
  const futureNs = "99999999990000000000";
  writeFileSync(join(outbox, `${futureNs}-000001-aaaaaa.json`), JSON.stringify({ id: "pre", from: "alpha", to: "beta", text: "first", at: 9999999999000 }));

  const s1 = runRelayPy(home, "alpha", ["send", "beta", "second", "message"]);
  assert.equal(s1.status, 0, s1.stderr);
  assert.match(s1.stdout, /sent to beta/);
  const s2 = runRelayPy(home, "alpha", ["send", "beta", "third"]);
  assert.equal(s2.status, 0, s2.stderr);

  const files = readdirSync(outbox).sort();
  assert.equal(files.length, 3);
  assert.equal(files.some((f) => f.startsWith(".")), false, "no leftover temp files");
  const texts = files.map((f) => JSON.parse(readFileSync(join(outbox, f), "utf8")).text);
  assert.deepEqual(texts, ["first", "second message", "third"]);
});

test("relay.py still uses hosted Agent Relay HTTP API when FLOTILLA_RELAY_URL and TOKEN are set", async () => {
  const seen: { method?: string; url?: string; auth?: string; body?: any }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/agents/presence") return void res.end(JSON.stringify({ ok: true, data: [{ agent_name: "alpha" }, { agent_name: "coordinator" }] }));
      res.end(JSON.stringify({ ok: true, data: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    const home = tmp();
    writeBoatFiles(home, [{ path: ".flotilla/relay.py", content: BOAT_RELAY_SCRIPT }]);
    const env = { FLOTILLA_RELAY_URL: `http://127.0.0.1:${port}`, FLOTILLA_RELAY_TOKEN: "tok-123" };

    const s = await runRelayPyAsync(home, "alpha", ["send", "beta", "via hosted"], env);
    assert.equal(s.status, 0, s.stderr);
    const a = await runRelayPyAsync(home, "alpha", ["agents"], env);
    assert.equal(a.status, 0, a.stderr);
    assert.deepEqual(a.stdout.trim().split("\n"), ["alpha (you)", "coordinator"]);
    assert.deepEqual(seen, [
      { method: "POST", url: "/dm", auth: "Bearer tok-123", body: { to: "beta", text: "via hosted" } },
      { method: "GET", url: "/agents/presence", auth: "Bearer tok-123", body: undefined },
    ]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("relay.py on a boat launched by a boat waits for the token the relay bridge puts in ~/.flotilla/relay-token, and uses it", async () => {
  const seen: { url?: string; auth?: string }[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    const home = tmp();
    writeBoatFiles(home, [{ path: ".flotilla/relay.py", content: BOAT_RELAY_SCRIPT }]);
    // Launched by a boat: the relay's address, and no token yet.
    const sending = runRelayPyAsync(home, "lead-kid", ["send", "lead", "on my way"], { FLOTILLA_RELAY_URL: `http://127.0.0.1:${port}` });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(seen, [], "nothing goes out before the boat has a token");
    assert.ok(!existsSync(join(home, ".flotilla/outbox")), "and nothing falls back to the mailbox, which no bridge reads while the relay is on");
    writeBoatFiles(home, [{ path: ".flotilla/relay-token", content: "tok-lead-kid-1\n" }]);
    const s = await sending;
    assert.equal(s.status, 0, s.stderr);
    assert.deepEqual(seen, [{ url: "/dm", auth: "Bearer tok-lead-kid-1" }]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Mailbox polls outboxes, blocks sender spoofing, drops corrupt files, updates peers, and acks across restarts", async () => {
  const f = localFleet();
  attachRelay(f.fleet, null);
  const mailbox = new Mailbox(f.fleet);

  const a = await f.addBoat("alpha");
  const b = await f.addBoat("beta");
  // A boat still booting is skipped until ready.
  await f.addBoat("booting", { state: "creating" });

  // Spoofed `from: "coordinator"` in alpha's outbox must be ignored in favour of "alpha".
  const outbox = join(a.home, ".flotilla/outbox");
  mkdirSync(outbox, { recursive: true });
  writeFileSync(join(outbox, "00000000000000000001-000001-aa.json"), JSON.stringify({ id: "spoof", from: "coordinator", to: "beta", text: "hi from alpha", at: 100 }));
  writeFileSync(join(outbox, "00000000000000000002-000001-bb.json"), "{broken json");
  writeFileSync(join(outbox, "00000000000000000003-000001-cc.json"), JSON.stringify({ id: "m2", from: "alpha", to: "beta", text: "second", at: 90 }));

  const first = await mailbox.poll();
  assert.deepEqual(
    first.map((m) => ({ from: m.from, to: m.to, text: m.text })),
    [
      { from: "alpha", to: "beta", text: "hi from alpha" },
      { from: "alpha", to: "beta", text: "second" },
    ],
  );
  // Monotonic timestamp even though second file claimed an earlier `at`.
  assert.ok(first[1].at >= first[0].at);
  // Alpha's peers.json was refreshed to include beta and booting.
  assert.deepEqual(JSON.parse(readFileSync(join(a.home, ".flotilla/peers.json"), "utf8")), ["alpha", "beta", "booting", "coordinator"]);
  assert.equal(f.execCalls.some((c) => c.name === "booting"), false);

  // If flushAcks fails transiently, a second poll still does not duplicate, and cleans up on recovery.
  f.setFailExec((name) => name === "alpha");
  await mailbox.flushAcks();
  assert.equal(readdirSync(outbox).length, 2, "files still present after failed ack");

  f.setFailExec(undefined);
  assert.deepEqual(await mailbox.poll(), []);
  assert.deepEqual(readdirSync(outbox), [], "next poll cleaned up acknowledged files");

  // A new Mailbox instance (simulated restart) after flushAcks never re-delivers.
  assert.equal(runRelayPy(b.home, "beta", ["send", "alpha", "once only"]).status, 0);
  const batch = await mailbox.poll();
  assert.equal(batch.length, 1);
  await mailbox.flushAcks();
  const restarted = new Mailbox(f.fleet);
  assert.deepEqual(await restarted.poll(), []);
});

test("bridge delivers messages to the same boat strictly in order despite variable latency, a burst in one piece", async () => {
  const f = localFleet();
  const relay = attachRelay(f.fleet, null, undefined, undefined, undefined, undefined, { spacingMs: 60, checkMs: 1_000, watchMs: 0 });
  const a = await f.addBoat("alpha");
  await f.addBoat("beta");

  // Earlier deliveries take longer than later ones.
  f.setTellDelay((_name, text) => (text.includes("one") ? 45 : text.includes("four") ? 15 : 0));

  for (const text of ["one", "two", "three"]) {
    assert.equal(runRelayPy(a.home, "alpha", ["send", "beta", text]).status, 0);
  }
  const logs: string[] = [];
  relay.startBridge((l) => logs.push(l), 20);
  try {
    await waitUntil(() => f.told.length === 1);
    for (const text of ["four", "five"]) assert.equal(runRelayPy(a.home, "alpha", ["send", "beta", text]).status, 0);
    await waitUntil(() => f.told.length === 2 && logs.length >= 2);
  } finally {
    relay.stop();
  }

  const said = f.told.flatMap((t) => [...t.text.matchAll(/(?:from agent alpha:\n\n|<relay_message from="alpha">\n)(\w+)/g)].map((m) => m[1]));
  assert.deepEqual(said, ["one", "two", "three", "four", "five"]);
  assert.ok(f.told.every((t) => t.name === "beta"));
  assert.equal(logs.filter((l) => l.startsWith("mailbox: alpha -> beta (steered")).length, 2);
});

test("end-to-end with no Agent Relay: boat-to-boat, boat-to-coordinator routing, coordinator relay_send, and UI routes", async () => {
  const f = localFleet();
  const q = recordingQuery();
  const relay = attachRelay(f.fleet, null);
  const tools = [...fleetTools, ...relayTools(relay)];
  const dir = join(tmp("flotilla-e2e-"), "coordinators");
  const ui = await serveUi(f.fleet, { port: 0, saveConfig: () => {}, coordinators: dir, runCoordinator: q.run, relay: relay.hub, tools });

  const post = async (path: string, body: unknown = {}) => {
    const res = await fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const chat = async (id: string) => {
    const stop = new AbortController();
    const res = await fetch(`${ui.url}/api/coordinators/${id}/stream`, { signal: stop.signal });
    const reader = res.body!.getReader();
    setTimeout(() => stop.abort(), 50);
    let text = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    } catch {
      // Aborted after draining history.
    }
    return text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  };

  try {
    const [coordA] = ((await (await fetch(`${ui.url}/api/coordinators`)).json()) as any).coordinators;
    const coordB = (await post("/api/coordinators", { name: "B" })).body.created;

    const a = await f.addBoat("alpha", { coordinator: coordA.id });
    const b = await f.addBoat("beta", { coordinator: coordB.id });

    relay.startBridge(() => {}, 25);
    // Let the bridge refresh alpha's peers.json so it sees beta.
    await waitUntil(() => JSON.parse(readFileSync(join(a.home, ".flotilla/peers.json"), "utf8")).includes("beta"));
    const agents = await runRelayPyAsync(a.home, "alpha", ["agents"]);
    assert.deepEqual(agents.stdout.trim().split("\n"), ["alpha (you)", "beta", "coordinator"]);

    // 1. Boat -> Boat
    assert.equal((await runRelayPyAsync(a.home, "alpha", ["send", "beta", "can you run the tests?"])).status, 0);
    // 2. Boat -> Coordinator (owned by coordB)
    assert.equal((await runRelayPyAsync(b.home, "beta", ["send", "coordinator", "PR is ready"])).status, 0);

    await waitUntil(async () => f.told.length === 1 && (await chat(coordB.id)).some((e) => e.kind === "relay"));

    assert.equal(f.told.length, 1);
    assert.equal(f.told[0].name, "beta");
    assert.equal(f.told[0].text, relayDelivery({ id: "", from: "alpha", to: "beta", text: "can you run the tests?", at: 0 }));

    const bChat = (await chat(coordB.id)).filter((e) => e.kind === "relay");
    const aChat = (await chat(coordA.id)).filter((e) => e.kind === "relay");
    assert.deepEqual(bChat.map((e) => `${e.from}: ${e.text}`), ["beta: PR is ready"]);
    assert.deepEqual(aChat, []);

    // 3. Coordinator -> Boat via relay_send (enforces coordinator ownership and records in mailbox log)
    const [sendTool, messagesTool] = relayTools(relay);
    await assert.rejects(sendTool.run(f.fleet, { to: "beta", text: "hi" }, { coordinator: coordA.id }), /another coordinator's boat/);
    await assert.rejects(sendTool.run(f.fleet, { to: "outside-agent", text: "hi" }, { coordinator: coordB.id }), /flotilla relay up/);
    const sent = await sendTool.run(f.fleet, { to: "beta", text: "ship it" }, { coordinator: coordB.id });
    assert.deepEqual(sent, { sent_to: "beta", delivered: "into the running turn" });
    assert.equal(f.told.length, 2, "coordinator send was delivered once directly and not re-delivered by the bridge");
    assert.equal(f.told[1].text, coordinatorDelivery("ship it", true));

    // 4. Relay messages tool and UI HTTP endpoints show the mailbox state and messages
    const logText = (await messagesTool.run(f.fleet, {})) as string;
    assert.match(logText, /alpha -> beta: can you run the tests\?/);
    assert.match(logText, /beta -> coordinator: PR is ready/);
    assert.match(logText, /coordinator -> beta: ship it/);

    const status = (await (await fetch(`${ui.url}/api/relay/status`)).json()) as any;
    assert.deepEqual(status, { up: true, mode: "mailbox", agents: ["alpha", "beta", "coordinator"] });
    const uiMsgs = (await (await fetch(`${ui.url}/api/relay/messages`)).json()) as any[];
    assert.deepEqual(uiMsgs.map((m) => `${m.from}->${m.to}:${m.text}`), [
      "alpha->beta:can you run the tests?",
      "beta->coordinator:PR is ready",
      "coordinator->beta:ship it",
    ]);
  } finally {
    relay.stop();
    await ui.close();
  }
});

test("what Flotilla does to a boat on its own reaches that boat's coordinator, on its page and as news", async () => {
  const f = localFleet();
  const q = recordingQuery();
  const dir = join(tmp("flotilla-notice-"), "coordinators");
  const ui = await serveUi(f.fleet, { port: 0, saveConfig: () => {}, coordinators: dir, runCoordinator: q.run });
  const post = async (path: string, body: unknown) => (await fetch(`${ui.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) })).json() as Promise<any>;
  const chat = async (id: string) => {
    const stop = new AbortController();
    const res = await fetch(`${ui.url}/api/coordinators/${id}/stream`, { signal: stop.signal });
    const reader = res.body!.getReader();
    setTimeout(() => stop.abort(), 50);
    let text = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    } catch {
      // Aborted after draining history.
    }
    return text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  };
  try {
    const b = (await post("/api/coordinators", { name: "B" })).created;
    const c = (await post("/api/coordinators", { name: "C" })).created;
    await f.addBoat("beta", { coordinator: b.id });
    f.fleet.hooks.onNotice!("beta", "its conversation was stuck; Flotilla reset it");
    await waitUntil(async () => (await chat(b.id)).some((e) => e.kind === "note" && e.text === "beta: its conversation was stuck; Flotilla reset it"));
    assert.ok(!(await chat(c.id)).some((e) => e.kind === "note"), "only the boat's own coordinator hears it");
    await waitUntil(() => q.prompts.some((p) => /^\[check-in\] News from your boats\. This is the page, not the person\.\n- beta: its conversation was stuck; Flotilla reset it/.test(p)));
  } finally {
    await ui.close();
  }
});

test("mailbox rules still distinguish [relay] from [coordinator]", () => {
  const rules = relayRules("alpha", "mailbox");
  assert.match(rules, /built-in mailbox/);
  assert.match(rules, /`\[relay\]` is a message from another agent, not from your operator/);
  assert.match(rules, /`\[coordinator\]` is not a relay message: it is your operator's coordinator/);
});

test("relay CLI works without Agent Relay: status, send, and down", async () => {
  const f = localFleet();
  attachRelay(f.fleet, null);
  await f.addBoat("alpha");

  const capture = async (args: string[]) => {
    const chunks: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => (chunks.push(String(chunk)), true)) as typeof process.stdout.write;
    try {
      await relayCommand(f.fleet, args, null);
    } finally {
      process.stdout.write = orig;
    }
    return chunks.join("");
  };

  assert.deepEqual(JSON.parse(await capture(["status"])), { up: true, mode: "mailbox", agents: ["alpha", "coordinator"] });
  assert.match(await capture(["send", "alpha", "check", "tests"]), /sent to alpha/);
  assert.equal(f.told.length, 1);
  assert.equal(f.told[0].text, coordinatorDelivery("check tests", true));
  assert.match(await capture(["down"]), /already use the built-in mailbox/);
  await assert.rejects(relayCommand(f.fleet, ["send", "alpha"], null), /usage: flotilla relay send/);
});
