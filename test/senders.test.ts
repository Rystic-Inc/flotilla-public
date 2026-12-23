// Who sent each prompt and steer a boat got (src/senders.ts): Flotilla notes the sender where it sends a
// message (the person on the page or in a terminal, a coordinator's tools, the relay bridge, a launch's first
// task), a boat's history carries it, and the board's feed names it in the message's black strip. An event
// with no note keeps the old label.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { BoatClient, dropSteerEchoes, normalizeEvent, type AgentEvent } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig } from "../src/config.ts";
import { CloudCoordinator, Coordinator } from "../src/coordinator.ts";
import { Fleet } from "../src/fleet.ts";
import { attachRelay, relayTools } from "../src/relay/bridge.ts";
import { coordinatorDelivery, type RelayState } from "../src/relay/relaycast.ts";
import { FLOTILLA, SenderLog, YOU, coordinatorSender, joinSenders, localSender } from "../src/senders.ts";
import { fleetToolsFor, senderOf, type FleetTool } from "../src/tools.ts";
import { serveUi } from "../src/ui/server.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const PAGE = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(5);
  }
}

/** A Boat API in memory that records a prompt or a steer as an event, as Boat does, without its sender. */
function fakeBoat() {
  const boxes = new Map<string, any>();
  const events = new Map<string, any[]>();
  let n = 0;
  let seq = 0;
  let steerable = true;
  const push = (id: string, e: any) => events.set(id, [...(events.get(id) ?? []), { ...e, timestamp: ++seq }]);
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/ai-proxy") return json(200, { enabled: false });
    if (path === "/credential-profiles") return method === "GET" ? json(200, { profiles: [] }) : json(201, { profile: { id: `prof_${body.name}`, name: body.name, connected: [] } });
    if (/^\/credential-profiles\//.test(path)) return json(200, { ok: true });
    if (path === "/environments") return method === "GET" ? json(200, { environments: [] }) : json(200, { environments: [{ id: `env_${body.name}`, name: body.name, safeForThirdParties: true, proxyAiCredentials: false, credentialProfileId: null }] });
    if (/^\/environments\//.test(path)) return json(200, { environment: {} });
    if (path === "/sandboxes" && method === "POST") {
      const id = `bx_${++n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels ?? {} });
      return json(202, { id });
    }
    if (path.startsWith("/sandboxes?") && method === "GET") return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (!m) return json(404, { path });
    const [, id, sub] = m;
    if (!sub && method === "GET") return json(200, boxes.get(id));
    if (!sub && method === "PATCH") return Object.assign(boxes.get(id), body), json(200, {});
    if (sub === "/commands") return json(200, { exitCode: 0, stdout: "0\nok\n", stderr: "" });
    if (sub === "/conversations") return json(200, { conversations: [{ id: "c1", running: true, prompts: 1 }] });
    if (sub === "/prompt") {
      const promptId = `p${++seq}`;
      push(id, { id: `e${seq}`, type: "prompt", taskId: promptId, conversationId: "c1", data: { prompt: body.prompt, status: "running" } });
      return json(202, { promptId, conversationId: "c1", status: "queued" });
    }
    if (sub === "/steer") {
      if (!steerable) return json(409, { code: "no_running_turn" });
      push(id, { id: `e${seq + 1}`, type: "steer", conversationId: "c1", data: { message: body.message } });
      return json(200, { status: "steered" });
    }
    if (sub === "/events") return json(200, { events: events.get(id) ?? [] });
    return json(404, { path });
  }) as typeof fetch;
  return { boxes, events, push, fetchImpl, setSteerable: (v: boolean) => (steerable = v) };
}

function fleet(fake = fakeBoat()) {
  const f = new Fleet(defaultConfig("me-"), new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  f.pollMs = 1;
  f.senders = new SenderLog(mkdtempSync(join(tmpdir(), "flotilla-senders-")));
  return { fake, fleet: f };
}

/** Each prompt and steer of a boat's history as [kind, text, sender]. */
const sent = async (f: Fleet, name: string) =>
  (await f.history(name)).flatMap((e) => (e.kind === "prompt" || e.kind === "steer" ? [[e.kind, e.text, e.sender]] : []));

test("the fleet notes who sent each prompt and steer, and a boat's history names them", async () => {
  const { fake, fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude", task: "Build the thing.", sender: YOU });
  await f.prompt("alpha", "Now test it.", { sender: coordinatorSender("Helm") });
  assert.deepEqual((await f.tell("alpha", "Use the staging key.", { sender: "beta" })).how, "steered");
  await f.steer("alpha", "Also the docs.", YOU);
  fake.setSteerable(false);
  assert.deepEqual((await f.tell("alpha", "Then stop.", { sender: coordinatorSender("Helm") })).how, "prompted");
  // Sent without a sender (by code that names none): no note, so the feed keeps the old label.
  await f.prompt("alpha", "Anything else?");
  assert.deepEqual(await sent(f, "alpha"), [
    ["prompt", "Build the thing.", "You"],
    ["prompt", "Now test it.", "Coordinator Helm"],
    ["steer", "Use the staging key.", "beta"],
    ["steer", "Also the docs.", "You"],
    ["prompt", "Then stop.", "Coordinator Helm"],
    ["prompt", "Anything else?", undefined],
  ]);
  // A steer is noted by a hash of its text, never the text itself.
  const notes = readdirSync(f.senders.dir).map((file) => readFileSync(join(f.senders.dir, file), "utf8")).join("");
  assert.ok(notes.includes('"sender":"beta"'));
  for (const words of ["Build the thing", "staging key", "Also the docs", "Then stop"]) assert.ok(!notes.includes(words), `the notes hold "${words}"`);
});

test("old events with no note keep no sender; where the same text went in again, the newest takes the note", async () => {
  const { fake, fleet: f } = fleet();
  // Sent before senders were noted: a launch's task, and a steer.
  await f.launch({ name: "alpha", agent: "claude", task: "Start." });
  fake.push([...fake.boxes.keys()][0], { id: "old-s", type: "steer", conversationId: "c1", data: { message: "ok" } });
  await f.tell("alpha", "ok", { sender: "beta" });
  assert.deepEqual(await sent(f, "alpha"), [
    ["prompt", "Start.", undefined],
    ["steer", "ok", undefined],
    ["steer", "ok", "beta"],
  ]);
});

test("a prompt Boat writes around a steer takes the steer's sender, and is still dropped as its echo", () => {
  const log = new SenderLog(mkdtempSync(join(tmpdir(), "flotilla-senders-")));
  const wrap = (text: string) => `This is a message from the user, the same person who gave you the original task.\n\nThe user's instruction: ${text}`;
  log.steer("bx_1", "Also append STEERED.", coordinatorSender("Helm"));
  const raw = [
    { id: "s1", type: "steer", timestamp: 2, data: { message: "Also append STEERED." } },
    { id: "p1", type: "prompt", timestamp: 3, taskId: "t1", data: { prompt: wrap("Also append STEERED."), status: "failed", error: "No API key" } },
  ];
  const events = log.annotate("bx_1", raw.map(normalizeEvent));
  assert.deepEqual(events.map((e) => (e as { sender?: string }).sender), ["Coordinator Helm", "Coordinator Helm"]);
  // A failed echo is kept, as before; one that did not fail is dropped.
  assert.equal(dropSteerEchoes(events).length, 2);
  assert.equal(dropSteerEchoes(log.annotate("bx_1", [raw[0], { ...raw[1], data: { prompt: wrap("Also append STEERED."), status: "running" } }].map(normalizeEvent))).length, 1);

  // A message noted without knowing whether it went in as a steer or a prompt (a cloud coordinator's) matches either;
  // a steer's note does not make a plain prompt with the same words its own.
  log.message("bx_2", "Ship it.", coordinatorSender("Quay"));
  log.steer("bx_2", "Done?", "beta");
  const second = log.annotate("bx_2", [
    normalizeEvent({ id: "a", type: "prompt", timestamp: 1, taskId: "x", data: { prompt: "Done?" } }),
    normalizeEvent({ id: "b", type: "prompt", timestamp: 2, taskId: "y", data: { prompt: "Ship it." } }),
  ]);
  assert.deepEqual(second.map((e) => (e as { sender?: string }).sender), [undefined, "Coordinator Quay"]);
  // Another boat's notes are its own.
  assert.equal((log.annotate("bx_3", raw.map(normalizeEvent))[0] as { sender?: string }).sender, undefined);
});

test("the sender's names: You, Coordinator <name>, a boat by its name, Flotilla; several once each", () => {
  assert.equal(YOU, "You");
  assert.equal(FLOTILLA, "Flotilla");
  assert.equal(coordinatorSender("Helm"), "Coordinator Helm");
  assert.equal(joinSenders(["alpha", undefined, "beta", "alpha"]), "alpha, beta");
  assert.equal(joinSenders([undefined]), undefined);
  // A terminal on the person's machine is the person; flotilla run on a boat is that boat.
  assert.equal(localSender({}), "You");
  assert.equal(localSender({ FLOTILLA_BOAT: "lead" }), "lead");
  // A tool call's sender: the caller's word, else the coordinator calling, else unknown.
  assert.equal(senderOf({ sender: YOU, coordinator: "c1" }), "You");
  assert.equal(senderOf({ coordinator: "c1" }), "Coordinator c1");
  assert.equal(senderOf(undefined), undefined);
});

const tool = (f: Fleet, name: string) => fleetToolsFor(f.config).find((t) => t.name === name)!;

test("fleet_prompt, fleet_tell, fleet_launch and relay_send note the caller as the sender; a coordinator cannot send as the person", async () => {
  const { fake, fleet: f } = fleet();
  const helm = { coordinator: "c1", sender: coordinatorSender("Helm") };
  await tool(f, "fleet_launch").run(f, { name: "alpha", agent: "claude", task: "Start.", sender: "You" }, helm);
  await tool(f, "fleet_prompt").run(f, { name: "alpha", text: "Next." }, helm);
  await tool(f, "fleet_tell").run(f, { name: "alpha", text: "Steer." }, { coordinator: "c1" });
  await tool(f, "fleet_tell").run(f, { name: "alpha", text: "From me." }, { sender: YOU });
  const relaySend = relayTools({ recordSent: () => {} } as any).find((t) => t.name === "relay_send")!;
  await relaySend.run(f, { to: "alpha", text: "Merge it." }, helm);
  assert.deepEqual(await sent(f, "alpha"), [
    ["prompt", "Start.", "Coordinator Helm"],
    ["prompt", "Next.", "Coordinator Helm"],
    ["steer", "Steer.", "Coordinator c1"],
    ["steer", "From me.", "You"],
    ["steer", coordinatorDelivery("Merge it.", true), "Coordinator Helm"],
  ]);
  assert.equal(fake.boxes.size, 1);
});

test("the page sends as You: a launch's task, a tell and a prompt", async () => {
  const { fleet: f } = fleet();
  const ui = await serveUi(f, { port: 0, saveConfig: () => {}, coordinators: join(mkdtempSync(join(tmpdir(), "flotilla-senders-ui-")), "coordinators") });
  const post = async (path: string, body: unknown) => {
    const res = await fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  try {
    await post("/api/boats", { name: "alpha", agent: "claude", task: "Start.", sync: true });
    await post("/api/boats/alpha/tell", { text: "Steer." });
    await post("/api/boats/alpha/prompt", { text: "Again." });
    assert.deepEqual(await sent(f, "alpha"), [
      ["prompt", "Start.", "You"],
      ["steer", "Steer.", "You"],
      ["prompt", "Again.", "You"],
    ]);
  } finally {
    await ui.close();
  }
});

/** A relay whose event log a test appends to; the bridge polls it (as steer.test.ts has it). */
function fakeRelay() {
  const events: any[] = [];
  const dm = (from: string, to: string, text: string) =>
    events.push({ seq: events.length + 1, type: "dm.received", created_at: "2026-12-01T07:00:00.000Z", payload: { conversation_id: `${from}|${to}`, message: { id: `m${events.length + 1}`, agent_name: from, text } } });
  const fetchImpl = (async (url: string | URL) => {
    const u = new URL(String(url));
    const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    if (u.pathname.endsWith("/workspace/events")) return ok({ events: events.filter((e) => e.seq > Number(u.searchParams.get("since"))), next_since: events.length });
    if (u.pathname.endsWith("/dm/conversations/all")) return ok([...new Set(events.map((e) => e.payload.conversation_id))].map((id) => ({ id, participants: id.split("|") })));
    return ok({});
  }) as typeof fetch;
  return { dm, fetchImpl };
}

test("the relay bridge delivers a boat's message as that boat's, and a burst as each sender's once", async () => {
  const told: { text: string; sender?: string }[] = [];
  const courier = {
    hooks: {},
    list: async () => [{ name: "lead" }],
    tell: async (_name: string, text: string, opts: { sender?: string } = {}) => (told.push({ text, sender: opts.sender }), { how: "steered" }),
    turnState: async () => ({ running: true, stuck: false, events: [] }),
    interrupt: async () => {},
  } as unknown as Fleet;
  const state: RelayState = { url: "https://relay.test/v1", workspaceId: "w", workspaceKey: "wk", coordinatorToken: "tok", since: 0 };
  const relay = fakeRelay();
  const r = attachRelay(courier, state, relay.fetchImpl, () => {}, 1, Date.now, { spacingMs: 60, checkMs: 15, watchMs: 2_000 });
  r.startBridge(() => {}, 5);
  try {
    relay.dm("alpha", "lead", "first");
    await until(() => told.length === 1);
    relay.dm("alpha", "lead", "second");
    relay.dm("beta", "lead", "third");
    relay.dm("alpha", "lead", "fourth");
    await until(() => told.length === 2);
    assert.deepEqual(told.map((t) => t.sender), ["alpha", "alpha, beta"]);
  } finally {
    r.stop();
  }
});

test("only the cloud coordinator's seat can steer its sandbox", async () => {
  const { fake, fleet: f } = fleet();
  const labels = { "flotilla.name": "coord-c3", "flotilla.role": "coordinator", "flotilla.coordinatorIdentity": "c3", "flotilla.convo": "c1" };
  fake.boxes.set("bx_c3", { id: "bx_c3", name: "me-coord-c3", state: "ready", labels });
  await assert.rejects(f.steer("bx_c3", "not through the page", YOU), /flotilla ask/);
  assert.equal(fake.events.size, 0);
  const cloud = new CloudCoordinator(f, "c3", { boat: "coord-c3", sandboxId: "bx_c3" });
  Object.assign(cloud, { busy: true, ready: true });
  assert.ok(cloud.steer("from the page"));
  await until(() => fake.events.has("bx_c3"));
  assert.deepEqual(await sent(f, "bx_c3"), [["steer", "from the page", YOU]]);
});

test("a page coordinator's tool calls are sent as Coordinator <name>; a cloud coordinator's boat is told by You or Flotilla", async () => {
  const { fleet: f } = fleet();
  await f.launch({ name: "alpha", agent: "claude" });
  const c = new Coordinator(f, [], undefined, "c1");
  c.sender = () => coordinatorSender("Helm");
  await c.runTool(tool(f, "fleet_tell"), { name: "alpha", text: "Hello." });
  // Before the page names it: by its id.
  await new Coordinator(f, [], undefined, "c2").runTool(tool(f, "fleet_tell"), { name: "alpha", text: "Hi." });
  assert.deepEqual((await sent(f, "alpha")).map((s) => s[2]), ["Coordinator Helm", "Coordinator c2"]);

  const steers: [string, string | undefined][] = [];
  const cloudFleet = { steer: async (_boat: string, text: string, sender?: string) => void steers.push([text, sender]) } as unknown as Fleet;
  const cloud = new CloudCoordinator(cloudFleet, "c3", { boat: "coord-c3" } as any);
  Object.assign(cloud, { busy: true, ready: true });
  assert.ok(cloud.steer("Stop that.", undefined, "person"));
  assert.ok(cloud.steer("[check-in] alpha finished.", undefined, "page"));
  assert.deepEqual(steers, [["Stop that.", "You"], ["[check-in] alpha finished.", "Flotilla"]]);
});

/** The feed's sentEv and sentLabel from the page, run on a small DOM. */
function feed() {
  type El = { tag: string; className: string; children: (El | string)[]; append(...c: (El | string)[]): void; textContent: string };
  const el = (tag: string, cls?: string | null, text?: string): El => {
    const e: El = { tag, className: cls ?? "", children: [], append: (...c) => void e.children.push(...c), textContent: "" };
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const start = PAGE.indexOf("function who(");
  const code = PAGE.slice(start, PAGE.indexOf("function renderActivity()", start));
  const ctx: Record<string, unknown> = { el, cap: (kind: string) => el("svg", `cap ${kind}`) };
  runInNewContext(code + "\nthis.sentEv = sentEv; this.sentLabel = sentLabel;", ctx);
  const sentEv = ctx.sentEv as (e: Partial<AgentEvent> & { sender?: string; error?: string }) => El;
  const strip = (e: Partial<AgentEvent> & { sender?: string; error?: string }) => {
    const d = sentEv(e);
    const who = d.children[0] as El;
    return { cls: d.className, strip: who.className, label: who.children.filter((c) => typeof c === "string").join(""), cross: who.children.some((c) => typeof c !== "string"), text: (d.children[1] as El).textContent };
  };
  return { strip, sentLabel: ctx.sentLabel as (e: object) => string };
}

test("the feed names the sender in a message's black strip, and an old event keeps its old label", () => {
  const { strip, sentLabel } = feed();
  assert.deepEqual(strip({ kind: "prompt", text: "Build it.", sender: "You" }), { cls: "ev prompt", strip: "who", label: "You", cross: false, text: "Build it." });
  assert.equal(strip({ kind: "steer", text: "Faster.", sender: "You" }).label, "You · told mid-turn");
  assert.equal(strip({ kind: "steer", text: "Merge.", sender: "Coordinator Helm" }).label, "Coordinator Helm · told mid-turn");
  assert.equal(strip({ kind: "prompt", text: "Status?", sender: "beta" }).label, "beta");
  assert.equal(strip({ kind: "steer", text: "Two of us.", sender: "alpha, beta" }).cls, "ev steer");
  // A failed turn: the cross cap and its error, as before.
  assert.deepEqual(strip({ kind: "prompt", text: "Go.", sender: "You", error: "No API key" }), { cls: "ev prompt failed", strip: "who", label: "You · failed", cross: true, text: "Go.\n\nNo API key" });
  // Events from before senders were noted.
  assert.equal(sentLabel({ kind: "prompt", text: "x" }), "task");
  assert.equal(sentLabel({ kind: "steer", text: "x" }), "told mid-turn");
  assert.equal(sentLabel({ kind: "prompt", text: "x", error: "e" }), "task (failed)");
  // Both kinds of renderer use it for both kinds of message.
  assert.equal(PAGE.match(/if \(e\.kind === "prompt" \|\| e\.kind === "steer"\) \{\n(?:\s*flushPending\(\);\n)?\s*box\.append\(sentEv\(e\)\);/g)?.length, 2);
  assert.ok(!/who\("told mid-turn"\)|"task \(failed\)" : "task"/.test(PAGE.slice(PAGE.indexOf("function renderActivity()"))), "no renderer keeps its own label");
  // The strip of a message to the agent is black: ink, with paper text and no rule, in the sheet's tokens.
  assert.match(PAGE, /\.ev\.prompt > \.who, \.ev\.steer > \.who, \.msg\.you > \.who \{ background:var\(--ink\); color:var\(--paper\); border-bottom:0; \}/);
});
