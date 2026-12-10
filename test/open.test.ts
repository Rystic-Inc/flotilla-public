// The open queue (src/open.ts): rulings and follow-ups a coordinator records with open_add are kept in
// open.json past its boats and its goal, listed rulings first, snoozed until due, put to the person again
// on Slack once they wait too long, and settled from the page's /api/open or `flotilla open`; approving or
// answering one wakes its coordinator with the answer. The home box here is a real page served in this
// process with a Boat API in memory, and its coordinator's turns call the tools it was given.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, saveConfig } from "../src/config.ts";
import { SYSTEM_PROMPT, coordinatorSystemPrompt } from "../src/coordinator.ts";
import { Fleet } from "../src/fleet.ts";
import { Notifier } from "../src/notify.ts";
import { OpenStore, RULING_REMIND_MS, isOverdue, newOpenItem, openIdOf, reminderDigest, snoozeUntil, type OpenItem } from "../src/open.ts";
import type { RelayMessage } from "../src/relay/hub.ts";
import { fleetToolsFor, notifyOnRuling, openTools, type FleetTool } from "../src/tools.ts";
import { buildTree, treeText } from "../src/tree.ts";
import { serveUi } from "../src/ui/server.ts";
import { WorkStore } from "../src/work.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const LAUNCHER = fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url));
const TOKEN = "home-box-access-token-open-0123456789";
const HOME_KEY = "boat_home_key";
const HOUR = 3_600_000;

const tmp = (what: string) => mkdtempSync(join(tmpdir(), `flotilla-open-${what}-`));
const until = async (cond: () => boolean, what: string, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A clock a test moves by hand. */
function clock(start = Date.parse("2026-12-10T09:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const tool = (tools: FleetTool[], name: string) => tools.find((t) => t.name === name)!;

test("open.json keeps rulings and follow-ups across processes, rulings first; the same ask twice is one item, and one raised after it was settled opens again", () => {
  const path = join(tmp("store"), "open.json");
  const c = clock();
  const a = new OpenStore(path, c.now);
  const follow = a.add({ coordinator: "y9tg", kind: "followup", title: "Flaky   checkout test\nin CI", recommendation: "Launch a boat to quarantine and fix it" }).item;
  c.advance(60_000);
  const ruling = a.add({ coordinator: "y9tg", kind: "ruling", title: "Ship the schema change behind a flag?", recommendation: "Ship it behind FLAG_X, default off", boat: "schema", item: "w123abc", pr: "#12" }).item;
  assert.equal(follow.title, "Flaky checkout test in CI", "a title is one line");
  assert.match(ruling.id, /^o[0-9a-f]{6}$/);
  assert.equal(ruling.id, openIdOf("y9tg", "ruling", "ship the schema change  behind a flag?"));
  assert.equal(ruling.status, "open");
  assert.deepEqual([ruling.boat, ruling.item, ruling.pr], ["schema", "w123abc", "#12"]);
  assert.equal(ruling.history[0].by, "y9tg");
  assert.equal(statSync(path).mode & 0o777, 0o600, "only the person reads it");

  // Another process (a new store on the same file) sees both, rulings first.
  const b = new OpenStore(path, c.now);
  assert.deepEqual(b.list().map((i) => i.id), [ruling.id, follow.id]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).items.map((i: OpenItem) => i.kind), ["followup", "ruling"]);

  // Asking again gives the same item back, its recommendation brought up to date.
  const again = b.add({ coordinator: "y9tg", kind: "ruling", title: "Ship the schema change behind a flag?", recommendation: "Ship it behind FLAG_X, default off; on Monday" });
  assert.equal(again.existing, true);
  assert.equal(again.item.id, ruling.id);
  assert.equal(a.list().length, 2);
  assert.equal(a.get(ruling.id)!.recommendation, "Ship it behind FLAG_X, default off; on Monday");
  // Another coordinator's same title is its own item.
  assert.notEqual(a.add({ coordinator: "k2mm", kind: "ruling", title: "Ship the schema change behind a flag?", recommendation: "Yes" }).item.id, ruling.id);

  const done = a.resolve(follow.id, "done", "y9tg", "launched fix-flake");
  assert.equal(done.status, "done");
  assert.equal(done.resolution, "launched fix-flake");
  assert.throws(() => a.resolve(follow.id, "dismissed", "person"), /already done/);
  assert.throws(() => a.resolve("o000000", "done", "person"), /no open item o000000/);
  assert.deepEqual(b.list({ status: "done" }).map((i) => i.id), [follow.id]);
  assert.equal(b.list({ status: "all" }).length, 3);
  assert.deepEqual(b.list({ coordinator: "k2mm" }).length, 1);

  // Raised again after it was settled: open again, with its old resolution kept in its history.
  const raised = b.add({ coordinator: "y9tg", kind: "followup", title: "Flaky checkout test in CI", recommendation: "Launch a boat to fix it" });
  assert.equal(raised.existing, false);
  assert.equal(raised.item.id, follow.id);
  assert.equal(raised.item.status, "open");
  assert.equal(raised.item.resolution, undefined);
  assert.match(raised.item.history.at(-1)!.why!, /raised again; it was settled: launched fix-flake/);
});

test("a snoozed item is hidden until its snooze runs out, then it is open again on the next read, and that is written down", () => {
  const path = join(tmp("snooze"), "open.json");
  const c = clock();
  const store = new OpenStore(path, c.now);
  const { item } = store.add({ coordinator: "y9tg", kind: "ruling", title: "Rename the package?", recommendation: "Rename it to @acme/checkout" });
  const snoozed = store.snooze(item.id, snoozeUntil("4h", c.now()), "person");
  assert.equal(snoozed.status, "snoozed");
  assert.equal(snoozed.snoozeUntil, "2026-12-10T13:00:00.000Z");
  assert.deepEqual(store.list(), []);
  assert.deepEqual(store.list({ status: "snoozed" }).map((i) => i.id), [item.id]);
  c.advance(4 * HOUR - 1000);
  assert.deepEqual(store.list(), [], "not yet due");
  c.advance(1000);
  const back = store.list();
  assert.deepEqual(back.map((i) => i.id), [item.id]);
  assert.equal(back[0].status, "open");
  assert.equal(back[0].snoozeUntil, undefined);
  assert.deepEqual(back[0].history.at(-1), { at: "2026-12-10T13:00:00.000Z", from: "snoozed", to: "open", by: "flotilla", why: "snoozed until 2026-12-10T13:00:00.000Z" });
  // Written down: the file says open, so any process reading it agrees.
  assert.equal(JSON.parse(readFileSync(path, "utf8")).items[0].status, "open");
  // A snooze ended by `reopenDue` (the page's timer) reports what it opened.
  store.snooze(item.id, snoozeUntil("30m", c.now()), "person");
  c.advance(31 * 60_000);
  assert.deepEqual(new OpenStore(path, c.now).reopenDue().map((i) => i.id), [item.id]);
  assert.throws(() => store.snooze(item.id, "2026-12-10T08:00:00Z", "person"), /in the future/);
  store.resolve(item.id, "dismissed", "person", "not needed");
  assert.throws(() => store.snooze(item.id, snoozeUntil("1h", c.now()), "person"), /already dismissed/);
});

test("a snooze takes a duration or an ISO time in the future, within a year", () => {
  const now = Date.parse("2026-12-10T09:00:00Z");
  assert.equal(snoozeUntil("30m", now), "2026-12-10T09:30:00.000Z");
  assert.equal(snoozeUntil("4h", now), "2026-12-10T13:00:00.000Z");
  assert.equal(snoozeUntil("1d", now), "2026-12-11T09:00:00.000Z");
  assert.equal(snoozeUntil("2w", now), "2026-12-24T09:00:00.000Z");
  assert.equal(snoozeUntil("2026-12-11T09:00Z", now), "2026-12-11T09:00:00.000Z");
  assert.throws(() => snoozeUntil("2026-12-09T09:00Z", now), /in the future/);
  assert.throws(() => snoozeUntil("soon", now), /duration \(30m, 4h, 1d, 2w\) or an ISO time/);
  assert.throws(() => snoozeUntil("400d", now), /within a year/);
});

test("a new item needs a coordinator id, a kind, a one-line title and a recommendation; one loaded from elsewhere may say when it was raised", () => {
  const ok = { coordinator: "y9tg", kind: "ruling", title: "Merge it?", recommendation: "Merge after CI" };
  assert.deepEqual(newOpenItem(ok), ok);
  assert.throws(() => newOpenItem({ ...ok, coordinator: "Not An Id" }), /coordinator must be a coordinator's id/);
  assert.throws(() => newOpenItem({ ...ok, kind: "question" }), /kind must be ruling or followup/);
  assert.throws(() => newOpenItem({ ...ok, title: " " }), /needs a title/);
  assert.throws(() => newOpenItem({ ...ok, title: "x".repeat(201) }), /at most 200 characters/);
  assert.throws(() => newOpenItem({ ...ok, recommendation: "" }), /needs a recommendation/);
  assert.throws(() => newOpenItem({ ...ok, boat: "two words" }), /boat must be one word/);
  assert.equal(newOpenItem({ ...ok, pr: 12 }).pr, "#12");
  const now = Date.parse("2026-12-10T09:00:00Z");
  assert.equal(newOpenItem({ ...ok, createdAt: "2026-12-09T09:00:00Z" }, now).createdAt, "2026-12-09T09:00:00.000Z");
  assert.throws(() => newOpenItem({ ...ok, createdAt: "2026-12-11T09:00:00Z" }, now), /cannot be in the future/);
  const store = new OpenStore(join(tmp("raised"), "open.json"), () => now);
  assert.equal(store.add({ ...(ok as any), createdAt: "2026-12-09T09:00:00Z" }).item.createdAt, "2026-12-09T09:00:00.000Z");
  assert.throws(() => store.addMany([ok as any, { ...ok, kind: "nope" } as any]), /item 2: kind must be/);
  assert.equal(store.list().length, 1, "a batch with one wrong item records none of it");
});

test("a ruling open past 4 hours is due for one reminder, then again only 4 hours later; follow-ups and snoozed rulings are not", () => {
  const c = clock();
  const store = new OpenStore(join(tmp("remind"), "open.json"), c.now);
  const r1 = store.add({ coordinator: "y9tg", kind: "ruling", title: "Merge #12?", recommendation: "Merge it" }).item;
  store.add({ coordinator: "y9tg", kind: "followup", title: "Bump lodash", recommendation: "Open a PR bumping it" });
  const r2 = store.add({ coordinator: "y9tg", kind: "ruling", title: "Delete the old bucket?", recommendation: "Delete it" }).item;
  store.snooze(r2.id, snoozeUntil("5h", c.now()), "person");
  assert.deepEqual(store.takeReminders(), []);
  c.advance(RULING_REMIND_MS);
  assert.ok(isOverdue(store.get(r1.id)!, c.now()));
  const due = store.takeReminders();
  assert.deepEqual(due.map((i) => i.id), [r1.id], "the follow-up and the snoozed ruling are not reminded");
  assert.equal(store.get(r1.id)!.remindedAt, new Date(c.now()).toISOString(), "kept, so a restart does not remind again");
  assert.deepEqual(store.takeReminders(), [], "at most once");
  // The snoozed ruling opens again at 5h, and its clock starts then; the first is reminded again 4 hours after its reminder.
  c.advance(HOUR);
  assert.deepEqual(store.takeReminders(), []);
  c.advance(3 * HOUR);
  assert.deepEqual(store.takeReminders().map((i) => i.id), [r1.id]);
  c.advance(HOUR);
  assert.deepEqual(store.takeReminders().map((i) => i.id), [r2.id]);
  assert.match(reminderDigest([store.get(r1.id)!, store.get(r2.id)!], (id) => (id === "y9tg" ? "Fjord" : id)), /^2 rulings have waited over 4 hours for you:\n• o[0-9a-f]{6} Merge #12\? \(Fjord\)\n• o[0-9a-f]{6} Delete the old bucket\? \(Fjord\)\nSettle them with `flotilla open`/);
});

test("open_add, open_list and open_resolve: a coordinator records, reads and closes its own items, and leaves another's alone", async () => {
  const store = new OpenStore(join(tmp("tools"), "open.json"));
  const fleet = { openItems: store } as unknown as Fleet;
  const tools = fleetToolsFor();
  for (const name of ["open_add", "open_list", "open_resolve"]) assert.ok(tools.some((t) => t.name === name), `${name} is a fleet tool`);
  const add = tool(tools, "open_add");
  const me = { coordinator: "y9tg" };
  const ruling = (await add.run(fleet, { kind: "ruling", title: "Drop IE11 support?", recommendation: "Drop it in the next release", boat: "polyfills" }, me)) as any;
  assert.equal(ruling.coordinator, "you");
  assert.equal(ruling.status, "open");
  const follow = (await add.run(fleet, { kind: "followup", title: "The docs build warns about 12 broken links", recommendation: "Launch a boat to fix the links" }, me)) as any;
  const twice = (await add.run(fleet, { kind: "followup", title: "The docs build warns about 12 broken links", recommendation: "Launch a boat to fix the links" }, me)) as any;
  assert.equal(twice.id, follow.id);
  assert.match(twice.note, /already in the open queue/);
  await assert.rejects(add.run(fleet, { kind: "ruling", title: "x", recommendation: "y", coordinator: "k2mm" }, me), /for yourself/);
  await assert.rejects(add.run(fleet, { kind: "ruling", title: "x", recommendation: "y" }, {}), /pass `coordinator`/);
  await assert.rejects(add.run(fleet, { kind: "idea", title: "x", recommendation: "y" }, me), /kind must be ruling or followup/);
  // Without a coordinator of its own (the person's agent on `flotilla mcp`), it names the coordinator.
  const theirs = (await add.run(fleet, { kind: "ruling", title: "Rotate the staging key?", recommendation: "Rotate it", coordinator: "k2mm" }, {})) as any;
  assert.equal(theirs.coordinator, "k2mm");

  const list = tool(tools, "open_list");
  assert.deepEqual(((await list.run(fleet, {}, me)) as any[]).map((i) => [i.id, i.coordinator]), [
    [ruling.id, "you"],
    [follow.id, "you"],
  ]);
  assert.deepEqual(((await list.run(fleet, { all: true }, me)) as any[]).map((i) => i.coordinator), ["you", "k2mm", "you"]);

  const resolve = tool(tools, "open_resolve");
  await assert.rejects(resolve.run(fleet, { id: theirs.id, status: "done" }, me), /another coordinator's open item \(k2mm\)/);
  const closed = (await resolve.run(fleet, { id: follow.id, status: "done", resolution: "launched fix-links" }, me)) as any;
  assert.equal(closed.status, "done");
  assert.equal(closed.history.at(-1).by, "y9tg");
  await assert.rejects(resolve.run(fleet, { id: "o000000", status: "done" }, me), /no open item o000000/);
  assert.deepEqual(((await list.run(fleet, { status: "done" }, me)) as any[]).map((i) => i.id), [follow.id]);
  assert.deepEqual(((await list.run(fleet, { status: "all" }, me)) as any[]).length, 2);
});

test("a new ruling messages the person on Slack, a follow-up or an item already open does not; a reminder is sent again when asked to repeat", async () => {
  const store = new OpenStore(join(tmp("notify"), "open.json"));
  const fleet = { openItems: store } as unknown as Fleet;
  const sent: string[] = [];
  const notifier = new Notifier(async (t) => void sent.push(t));
  const add = tool(notifyOnRuling(openTools, notifier, () => "Fjord"), "open_add");
  const r = (await add.run(fleet, { kind: "ruling", title: "Use Postgres 17?", recommendation: "Upgrade staging first, then prod on Monday" }, { coordinator: "y9tg" })) as any;
  assert.equal(r.notified, "the person, on Slack");
  await add.run(fleet, { kind: "followup", title: "Tidy the Makefile", recommendation: "Have a boat tidy it" }, { coordinator: "y9tg" });
  const again = (await add.run(fleet, { kind: "ruling", title: "Use Postgres 17?", recommendation: "Upgrade staging first, then prod on Monday" }, { coordinator: "y9tg" })) as any;
  assert.equal(again.notified, undefined);
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(`\\*Fjord\\*: Ruling needed \\(${r.id}\\): Use Postgres 17\\?\\nRecommended: Upgrade staging first, then prod on Monday\\nApprove: \`flotilla open approve ${r.id}\``));

  // The same text within the hour is dropped, unless it is a reminder owed again.
  assert.deepEqual(await notifier.send("2 rulings wait"), { sent: true });
  assert.equal((await notifier.send("2 rulings wait")).sent, false);
  assert.deepEqual(await notifier.send("2 rulings wait", { repeat: true }), { sent: true });
});

test("the tree counts open rulings and follow-ups in a line at the top, and says nothing of an empty queue", () => {
  const now = Date.now();
  const item = (kind: "ruling" | "followup", status: OpenItem["status"], ageMs = 0): OpenItem => ({
    id: `o${kind[0]}${status[0]}${ageMs}`,
    coordinator: "y9tg",
    kind,
    status,
    title: "t",
    recommendation: "r",
    createdAt: new Date(now - ageMs).toISOString(),
    updatedAt: new Date(now).toISOString(),
    history: [],
  });
  const tree = buildTree({ coordinators: [], boats: [], items: [], open: [item("ruling", "open", 5 * HOUR), item("ruling", "open"), item("followup", "open"), item("followup", "snoozed"), item("ruling", "done")] });
  assert.deepEqual(tree.meta.open, { rulings: 2, followups: 1, overdue: 1 });
  assert.equal(treeText(tree).split("\n")[0], "Open: 2 rulings (1 waiting over 4h), 1 follow-up · flotilla open");
  const quiet = buildTree({ coordinators: [], boats: [], items: [], open: [item("followup", "done")] });
  assert.equal("open" in quiet.meta, false);
  assert.equal(treeText(quiet).split("\n")[0], "Work tree");
});

test("the coordinator's instructions say to record every ruling, suggestion and follow-up with open_add, and a cloud coordinator is told of the tools", () => {
  assert.match(SYSTEM_PROMPT, /Never leave a decision, a suggestion or a follow-up only in your reply/);
  assert.match(SYSTEM_PROMPT, /kind "ruling" for a decision or approval only the person can give, kind "followup"/);
  assert.match(SYSTEM_PROMPT, /a concrete recommendation: the exact action you will take if they approve/);
  assert.match(SYSTEM_PROMPT, /a met goal does not clear them/);
  assert.match(coordinatorSystemPrompt({ notify: true }), /A ruling you record with open_add already messages them/);
  const cloud = coordinatorSystemPrompt({ cloud: { boatName: "coord-ab12", coordinatorId: "ab12" } });
  assert.match(cloud, /`open_add`, `open_list`, `open_resolve`/);
  assert.match(cloud, /reads your open_add and open_resolve calls from your turns/);
});

/** A Boat API in memory: boats a test adds, listed, read and deleted. */
function fakeBoat() {
  const boxes = new Map<string, any>();
  const deleted: string[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path.startsWith("/sandboxes?") && method === "GET") return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (m && !m[2] && method === "GET") return boxes.has(m[1]) ? json(200, boxes.get(m[1])) : json(404, {});
    if (m && !m[2] && method === "PATCH") return json(200, {});
    if (m && !m[2] && method === "DELETE") return boxes.delete(m[1]), deleted.push(m[1]), json(200, {});
    if (m && m[2] === "/events") return json(200, { events: [] });
    if (m && m[2] === "/conversations") return json(200, { conversations: [] });
    if (m && m[2] === "/commands") return json(200, { exitCode: 0, stdout: "", stderr: "" });
    return json(404, { path });
  }) as typeof fetch;
  const add = (name: string, coordinator: string) =>
    boxes.set(`bx_${name}`, { id: `bx_${name}`, name: `me-${name}`, state: "ready", labels: { flotilla: "1", "flotilla.name": `me-${name}`, "flotilla.harness": "claude", "flotilla.coordinator": coordinator } });
  return { boxes, deleted, fetchImpl, add };
}

type Call = (name: string, args: Record<string, unknown>) => Promise<string>;

/**
 * Stands in for the Agent SDK: each turn records its prompt and runs `script`, which calls the coordinator's
 * tools as the model would (through the tools the turn was given) and says what it returns.
 */
function scriptedQuery(script: (prompt: string, call: Call, n: number) => Promise<string | void>) {
  const prompts: string[] = [];
  const results: { tool: string; text: string }[] = [];
  const run = ((arg: { prompt: AsyncIterable<any>; options: any }) =>
    (async function* () {
      const first = await arg.prompt[Symbol.asyncIterator]().next();
      const prompt = String(first.value.message.content);
      prompts.push(prompt);
      yield { type: "system", session_id: "s1" };
      const registered = arg.options.mcpServers.flotilla.instance._registeredTools;
      const said: any[] = [];
      const call: Call = async (name, args) => {
        said.push({ type: "assistant", message: { id: `m${said.length}`, content: [{ type: "tool_use", name: `mcp__flotilla__${name}`, input: args }] } });
        const r = await registered[name].handler(args, {});
        const text = String(r.content[0].text);
        results.push({ tool: name, text });
        return text;
      };
      const reply = await script(prompt, call, prompts.length);
      yield* said;
      if (reply) yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: reply } } };
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  return { prompts, results, run };
}

function fakeHub() {
  const listeners = new Set<(m: RelayMessage) => void>();
  return {
    hub: { status: async () => ({ up: true }), recent: async () => [], onMessage: (fn: (m: RelayMessage) => void) => (listeners.add(fn), () => listeners.delete(fn)) },
    say: (from: string, text: string) => listeners.forEach((fn) => fn({ id: `${from}-${text}`, from, to: "coordinator", text, at: 0 })),
  };
}

/** The home box: a page with an access token, its own work items and open queue (on a clock the test moves), and a Boat in memory. */
async function homeBox(script: Parameters<typeof scriptedQuery>[0], opts: { notifier?: Notifier; relay?: ReturnType<typeof fakeHub> } = {}) {
  const dir = tmp("home");
  const boat = fakeBoat();
  const config = { ...defaultConfig("me-"), coordinator: { apiKey: { fromCommand: "echo k" } } };
  const fleet = new Fleet(config, new BoatClient({ apiKey: HOME_KEY, fetch: boat.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  fleet.pollMs = 1;
  fleet.formerKeys = () => [];
  const c = clock(Date.now());
  const open = new OpenStore(join(dir, "open.json"), c.now);
  const work = new WorkStore(join(dir, "work.json"));
  fleet.work = work;
  fleet.openItems = open;
  const q = scriptedQuery(script);
  const ui = await serveUi(fleet, {
    port: 0,
    authToken: TOKEN,
    saveConfig: () => {},
    coordinators: join(dir, "coordinators"),
    work,
    open,
    runCoordinator: q.run,
    openCheckMs: 3_600_000,
    ...(opts.notifier ? { notifier: opts.notifier } : {}),
    ...(opts.relay ? { relay: opts.relay.hub as any } : {}),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(ui.url + path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, ...(method === "GET" ? {} : { "content-type": "application/json", "x-flotilla": "1" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const coordinators = (await call("GET", "/api/coordinators")).body.coordinators as { id: string; name: string }[];
  return { dir, boat, fleet, open, work, clock: c, ui, call, q, coordinator: coordinators[0], close: async () => (await ui.close(), rmSync(dir, { recursive: true, force: true })) };
}

const RULING = { kind: "ruling", title: "Ship the schema change behind a flag?", recommendation: "Ship it behind FLAG_X, default off; turn it on Monday", boat: "schema" };
const FOLLOWUP = { kind: "followup", title: "Checkout tests are flaky on CI", recommendation: "Launch a boat to quarantine and fix the flaky tests", boat: "schema" };

test("a coordinator's open_add records a ruling (messaging the person) and a follow-up; both outlive its boat stopping and its goal met", async () => {
  const sent: string[] = [];
  const home = await homeBox(
    async (prompt, call) => {
      if (/^Ship checkout/.test(prompt)) {
        await call("goal_set", { goal: "Checkout shipped" });
        await call("open_add", RULING);
        await call("open_add", FOLLOWUP);
        return "Recorded a ruling and a follow-up.";
      }
      if (/^Wrap up/.test(prompt)) {
        await call("goal_set", { goal: "Checkout shipped", met: true });
        return "Goal met.";
      }
    },
    { notifier: new Notifier(async (t) => void sent.push(t)) },
  );
  try {
    const id = home.coordinator.id;
    home.boat.add("schema", id);
    assert.equal((await home.call("POST", `/api/coordinators/${id}/ask`, { text: "Ship checkout" })).status, 200);
    await until(() => home.q.results.length === 3, "the coordinator's goal_set and open_add calls");
    assert.deepEqual(home.q.results.map((r) => r.tool), ["goal_set", "open_add", "open_add"]);
    const [ruling, follow] = home.open.list();
    assert.deepEqual([ruling.kind, ruling.coordinator, ruling.title, ruling.boat], ["ruling", id, RULING.title, "schema"]);
    assert.deepEqual([follow.kind, follow.title], ["followup", FOLLOWUP.title]);
    assert.equal(sent.length, 1, "the ruling messages the person; the follow-up is recorded quietly");
    assert.match(sent[0], new RegExp(`Ruling needed \\(${ruling.id}\\): Ship the schema change behind a flag\\?`));

    // The boat stops and the goal is met: the queue keeps both.
    assert.equal((await home.call("POST", "/api/boats/me-schema/stop")).status, 200);
    assert.deepEqual(home.boat.deleted, ["bx_schema"]);
    await home.call("POST", `/api/coordinators/${id}/ask`, { text: "Wrap up" });
    await until(() => home.q.results.length === 4, "the second turn's goal_set");
    await until(() => (home.work.list({ coordinator: id }).find((i) => i.group === "Goal")?.state ?? "") === "done", "the goal met");
    const after = new OpenStore(home.open.path).list();
    assert.deepEqual(after.map((i) => [i.id, i.status]), [
      [ruling.id, "open"],
      [follow.id, "open"],
    ]);
    const tree = (await home.call("GET", "/api/tree")).body;
    assert.deepEqual(tree.meta.open, { rulings: 1, followups: 1, overdue: 0 });
  } finally {
    await home.close();
  }
});

test("/api/open lists, and records one item or many for a coordinator the page has; approve and reply wake that coordinator, snooze and dismiss wake no one", async () => {
  const home = await homeBox(async () => "On it.");
  try {
    const id = home.coordinator.id;
    // Records loaded from elsewhere: a full record for a coordinator this page has.
    const made = await home.call("POST", "/api/open", { coordinator: id, ...RULING, item: "w1a2b3c", pr: "https://github.com/acme/shop/pull/12" });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.existing, false);
    const ruling = made.body.item as OpenItem;
    assert.deepEqual([ruling.coordinator, ruling.kind, ruling.status, ruling.pr, ruling.history[0].by], [id, "ruling", "open", "https://github.com/acme/shop/pull/12", "person"]);
    assert.equal((await home.call("POST", "/api/open", { coordinator: id, ...RULING })).body.existing, true, "the same record again is the same item");
    const bulk = await home.call("POST", "/api/open", {
      items: [
        { coordinator: id, ...FOLLOWUP },
        { coordinator: id, kind: "followup", title: "Add a changelog", recommendation: "Have a boat write CHANGELOG.md", createdAt: "2026-12-01T10:00:00Z" },
      ],
    });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
    const [follow, changelog] = bulk.body.items as OpenItem[];
    assert.equal(changelog.createdAt, "2026-12-01T10:00:00.000Z");
    const unknown = await home.call("POST", "/api/open", { coordinator: "zz99", ...RULING });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error, new RegExp(`no coordinator zz99 on this page; the coordinators are ${id} \\(`));
    assert.match((await home.call("POST", "/api/open", { items: [{ coordinator: id, ...FOLLOWUP }, { coordinator: id, kind: "nope" }] })).body.error, /item 2: kind must be ruling or followup/);
    assert.equal((await home.call("POST", "/api/open", { coordinator: id, kind: "ruling", title: "x" })).status, 400);

    const listed = await home.call("GET", "/api/open");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.items.map((i: OpenItem) => i.id), [ruling.id, changelog.id, follow.id], "rulings first, then follow-ups oldest first");
    assert.deepEqual(listed.body.counts, { rulings: 1, followups: 2, overdue: 0 });
    assert.equal(listed.body.coordinators[id], home.coordinator.name);
    assert.equal((await home.call("GET", `/api/open/${ruling.id}`)).body.item.title, RULING.title);
    assert.equal((await home.call("GET", "/api/open/o000000")).status, 404);
    assert.equal((await home.call("GET", "/api/open?status=later")).status, 400);

    // Approve: done, and the coordinator is woken with the recommendation.
    const approved = await home.call("POST", `/api/open/${ruling.id}/approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.item.status, "done");
    assert.equal(approved.body.item.resolution, `approved: ${RULING.recommendation}`);
    assert.equal(approved.body.coordinator.id, id);
    assert.equal(approved.body.coordinator.busy, false, "it was idle: the approval starts its turn");
    await until(() => home.q.prompts.length === 1, "the coordinator woken by the approval");
    assert.match(home.q.prompts[0], new RegExp(`^Approved: Ship it behind FLAG_X, default off; turn it on Monday\\n\\n\\(The person approved your ruling ${ruling.id}, "Ship the schema change behind a flag\\?"`));
    assert.equal((await home.call("POST", `/api/open/${ruling.id}/approve`)).status, 409, "settled once");
    assert.equal((await home.call("POST", `/api/open/${ruling.id}/reply`, { text: "again" })).status, 409);

    // Reply: done, and the coordinator is woken with the person's own words.
    assert.equal((await home.call("POST", `/api/open/${follow.id}/reply`, {})).status, 400, "a reply needs text");
    const replied = await home.call("POST", `/api/open/${follow.id}/reply`, { text: "Fix them, but do not quarantine any" });
    assert.equal(replied.status, 200);
    assert.equal(replied.body.item.resolution, "replied: Fix them, but do not quarantine any");
    await until(() => home.q.prompts.length === 2, "the coordinator woken by the reply");
    assert.match(home.q.prompts[1], new RegExp(`^Fix them, but do not quarantine any\\n\\n\\(The person's answer to your follow-up ${follow.id}`));

    // Snooze hides it until due; dismiss closes it. Neither wakes the coordinator.
    const snoozed = await home.call("POST", `/api/open/${changelog.id}/snooze`, { until: "4h" });
    assert.equal(snoozed.status, 200);
    assert.equal(snoozed.body.item.snoozeUntil, new Date(home.clock.now() + 4 * HOUR).toISOString());
    assert.deepEqual((await home.call("GET", "/api/open")).body.items, []);
    assert.equal((await home.call("POST", `/api/open/${changelog.id}/snooze`, { until: "yesterday" })).status, 400);
    home.clock.advance(4 * HOUR);
    assert.deepEqual((await home.call("GET", "/api/open")).body.items.map((i: OpenItem) => i.id), [changelog.id], "open again once the snooze runs out");
    const dismissed = await home.call("POST", `/api/open/${changelog.id}/dismiss`, { reason: "we keep release notes in the wiki" });
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.item.status, "dismissed");
    assert.equal(dismissed.body.item.resolution, "we keep release notes in the wiki");
    assert.equal((await home.call("GET", "/api/open?status=all")).body.items.length, 3);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(home.q.prompts.length, 2, "snooze and dismiss woke no one");

    // An item for a coordinator the page no longer has cannot wake it.
    const gone = home.open.add({ coordinator: "zz99", kind: "ruling", title: "Orphan", recommendation: "Do it" }).item;
    const r = await home.call("POST", `/api/open/${gone.id}/approve`);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /coordinator zz99, which is not on this page/);
    assert.equal(home.open.get(gone.id)!.status, "open", "nothing is settled when no coordinator can be woken");
  } finally {
    await home.close();
  }
});

test("rulings waiting over 4 hours go to the person in one Slack digest, at most once per 4 hours, past the duplicate-message drop", async () => {
  const sent: string[] = [];
  const home = await homeBox(async () => undefined, { notifier: new Notifier(async (t) => void sent.push(t)) });
  try {
    const id = home.coordinator.id;
    await home.call("POST", "/api/open", { items: [{ coordinator: id, ...RULING }, { coordinator: id, ...FOLLOWUP }, { coordinator: id, kind: "ruling", title: "Merge #12?", recommendation: "Merge it" }] });
    await home.ui.openCheck();
    assert.equal(sent.length, 0, "nothing has waited long");
    home.clock.advance(RULING_REMIND_MS);
    await home.ui.openCheck();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /2 rulings have waited over 4 hours for you:/);
    assert.match(sent[0], new RegExp(`Ship the schema change behind a flag\\? \\(${home.coordinator.name}\\)`));
    assert.doesNotMatch(sent[0], /flaky/i, "follow-ups are not reminded");
    await home.ui.openCheck();
    assert.equal(sent.length, 1, "at most one digest");
    home.clock.advance(RULING_REMIND_MS);
    await home.ui.openCheck();
    assert.equal(sent.length, 2, "the same digest again 4 hours later, past the duplicate drop");
    assert.equal((await home.call("GET", "/api/open")).body.counts.overdue, 2);
    assert.deepEqual((await home.call("GET", "/api/tree")).body.meta.open, { rulings: 2, followups: 1, overdue: 2 });
  } finally {
    await home.close();
  }
});

test("a coordinator settles its own ruling as done only in a turn the person started; it may dismiss one that no longer applies", async () => {
  const relay = fakeHub();
  let target = "";
  let moot = "";
  const home = await homeBox(
    async (prompt, call) => {
      if (/^\[relay\]/.test(prompt)) {
        await call("open_resolve", { id: target, status: "done", resolution: "I decided myself" });
        await call("open_resolve", { id: moot, status: "dismissed", resolution: "the boat found the bucket already empty" });
        return;
      }
      if (/^Settle it/.test(prompt)) await call("open_resolve", { id: target, status: "done", resolution: "the person said yes in chat" });
    },
    { relay },
  );
  try {
    const id = home.coordinator.id;
    target = home.open.add({ coordinator: id, kind: "ruling", title: "Delete the old bucket?", recommendation: "Delete it" }).item.id;
    moot = home.open.add({ coordinator: id, kind: "ruling", title: "Empty the bucket first?", recommendation: "Empty it" }).item.id;
    relay.say("me-schema", "done with the bucket");
    await until(() => home.q.results.length === 2, "the relay turn's open_resolve calls");
    assert.match(home.q.results[0].text, /is a ruling: only the person can settle it/);
    assert.equal(home.open.get(target)!.status, "open");
    assert.equal(home.open.get(moot)!.status, "dismissed");
    assert.equal(home.open.get(moot)!.resolution, "the boat found the bucket already empty");
    await home.call("POST", `/api/coordinators/${id}/ask`, { text: "Settle it: yes, delete it" });
    await until(() => home.q.results.length === 3, "the person's turn's open_resolve");
    assert.equal(home.open.get(target)!.status, "done");
    assert.equal(home.open.get(target)!.resolution, "the person said yes in chat");
  } finally {
    await home.close();
  }
});

/** The person's machine: a config whose home box is the page (the default target), its own open queue, no Boat key. */
function mac(url: string) {
  const dir = tmp("mac");
  const tokenFile = join(dir, "cloud.auth");
  writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  const config = defaultConfig();
  config.cloud = { sandboxId: "bx_throwaway", name: "throwaway", url, port: 4517, authToken: { fromFile: tokenFile }, defaultRemote: true };
  const configPath = join(dir, "config.json");
  saveConfig(config, configPath);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    FLOTILLA_CONFIG: configPath,
    FLOTILLA_WORK: join(dir, "work.json"),
    FLOTILLA_OPEN: join(dir, "open.json"),
    ...(process.env.FLOTILLA_AUDIT_DIR ? { FLOTILLA_AUDIT_DIR: process.env.FLOTILLA_AUDIT_DIR } : {}),
  };
  const run = (args: string[], timeoutMs = 20_000) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [LAUNCHER, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`flotilla ${args.join(" ")} did not finish; stdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  return { dir, env, run, local: new OpenStore(join(dir, "open.json")), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("flotilla open, through the home box: lists rulings first, the tree counts them, approve and reply wake the coordinator, snooze hides until due, dismiss wakes no one", async () => {
  const home = await homeBox(async () => "Understood.");
  const m = mac(home.ui.url);
  try {
    const id = home.coordinator.id;
    const follow = home.open.add({ coordinator: id, ...(FOLLOWUP as any) }).item;
    home.clock.advance(60_000);
    const ruling = home.open.add({ coordinator: id, ...(RULING as any) }).item;
    home.clock.advance(1000);
    const second = home.open.add({ coordinator: id, kind: "ruling", title: "Rename the package?", recommendation: "Rename it to @acme/checkout" }).item;
    const third = home.open.add({ coordinator: id, kind: "followup", title: "Add a changelog", recommendation: "Have a boat write CHANGELOG.md" }).item;
    m.local.add({ coordinator: "mac1", kind: "ruling", title: "Only on the Mac", recommendation: "Nothing" });

    const ls = await m.run(["open"]);
    assert.equal(ls.code, 0, ls.stderr);
    const lines = ls.stdout.split("\n");
    assert.match(lines[0], /^id +kind +age +coordinator +title$/);
    const at = (s: string) => lines.findIndex((l) => l.startsWith(s));
    assert.ok(at(ruling.id) > 0 && at(second.id) > at(ruling.id) && at(follow.id) > at(second.id) && at(third.id) > at(follow.id), `rulings first:\n${ls.stdout}`);
    assert.match(lines[at(ruling.id)], new RegExp(`^${ruling.id} +ruling +\\d+m +${home.coordinator.name} \\(${id}\\) +Ship the schema change behind a flag\\?$`));
    assert.match(lines[at(ruling.id) + 1], /^ +recommend: Ship it behind FLAG_X, default off; turn it on Monday$/);
    assert.match(lines[at(follow.id)], /followup/);
    assert.doesNotMatch(ls.stdout, /Only on the Mac/, "the home box's queue, not this machine's");
    assert.match(ls.stdout, /approve: flotilla open approve <id>/);
    const json = JSON.parse((await m.run(["open", "--json"])).stdout);
    assert.deepEqual(json.map((i: OpenItem) => i.id), [ruling.id, second.id, follow.id, third.id]);

    const tree = await m.run(["tree"]);
    assert.equal(tree.code, 0, tree.stderr);
    assert.equal(tree.stdout.split("\n")[0], "Open: 2 rulings, 2 follow-ups · flotilla open");

    const approve = await m.run(["open", "approve", ruling.id]);
    assert.equal(approve.code, 0, approve.stderr);
    assert.match(approve.stdout, new RegExp(`^approved ${ruling.id} \\(Ship the schema change behind a flag\\?\\): it is done, and ${home.coordinator.name} \\(${id}\\) is woken with the approval\n`));
    await until(() => home.q.prompts.length === 1, "the coordinator woken by approve");
    assert.match(home.q.prompts[0], /^Approved: Ship it behind FLAG_X, default off; turn it on Monday\n/);
    assert.equal(home.open.get(ruling.id)!.status, "done");

    const reply = await m.run(["open", "reply", second.id, "Keep the name; add an alias instead"]);
    assert.equal(reply.code, 0, reply.stderr);
    await until(() => home.q.prompts.length === 2, "the coordinator woken by reply");
    assert.match(home.q.prompts[1], /^Keep the name; add an alias instead\n/);
    assert.equal(home.open.get(second.id)!.status, "done");
    const twice = await m.run(["open", "approve", ruling.id]);
    assert.equal(twice.code, 1);
    assert.match(twice.stderr, new RegExp(`${ruling.id} is already done`));

    const snooze = await m.run(["open", "snooze", follow.id, "4h"]);
    assert.equal(snooze.code, 0, snooze.stderr);
    assert.match(snooze.stdout, new RegExp(`^snoozed ${follow.id} \\(Checkout tests are flaky on CI\\) until \\S+Z; it is open again after`));
    const hidden = await m.run(["open"]);
    assert.doesNotMatch(hidden.stdout, new RegExp(follow.id), "hidden until due");
    assert.match(hidden.stdout, /1 snoozed \(flotilla open --all\)/);
    assert.match((await m.run(["open", "--all"])).stdout, new RegExp(`${follow.id} +followup +snoozed`));
    home.clock.advance(4 * HOUR + 1000);
    assert.match((await m.run(["open"])).stdout, new RegExp(`^${follow.id} +followup`, "m"), "open again once the snooze runs out");
    assert.equal((await m.run(["open", "snooze", follow.id, "whenever"])).code, 1);

    const dismiss = await m.run(["open", "dismiss", third.id, "release notes live in the wiki"]);
    assert.equal(dismiss.code, 0, dismiss.stderr);
    assert.equal(dismiss.stdout, `dismissed ${third.id} (Add a changelog): release notes live in the wiki; no coordinator was woken\n`);
    assert.equal(home.open.get(third.id)!.status, "dismissed");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(home.q.prompts.length, 2, "dismiss woke no one");

    assert.equal((await m.run(["tree"])).stdout.split("\n")[0], "Open: 1 follow-up · flotilla open");
    const missing = await m.run(["open", "approve", "o000000"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /no open item o000000/);

    // --local reads this machine's own queue.
    const local = await m.run(["open", "--local"]);
    assert.match(local.stdout, /Only on the Mac/);
    assert.equal(m.local.list().length, 1);
  } finally {
    await home.close();
    m.cleanup();
  }
});
