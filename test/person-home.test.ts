// Who started each boat and coordinator (`person`, the `flotilla.by` label), and which install (home box)
// each boat belongs to (`home`, the `flotilla.home` label): written at launch, read back, shown in
// `flotilla ls`, `flotilla tree` and /tree, and used so two home boxes on one Boat account list only
// their own boats.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { AuditLog, launchedSandboxIds } from "../src/audit.ts";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { cloudHomeConfig } from "../src/cloud.ts";
import { cleanPerson, defaultConfig, ensureHome, personOf, type Config } from "../src/config.ts";
import { Fleet, boatConfig, ownedHere, toInfo, type BoatInfo } from "../src/fleet.ts";
import { boatTable } from "../src/ls.ts";
import { ensureConfig } from "../src/setup.ts";
import { buildTree, treeHtml, treeText } from "../src/tree.ts";
import { serveUi } from "../src/ui/server.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));

/** A Boat API with sandboxes in memory. PATCH replaces a sandbox's labels whole, as Boat does (docs/FINDINGS.md). */
function fakeBoat() {
  const calls: { method: string; path: string; body?: any }[] = [];
  const boxes = new Map<string, any>();
  let n = 0;
  const state = { failPatch: false };
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (method === "POST" && path === "/sandboxes") {
      const id = `bx_${++n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels });
      return json(202, { id });
    }
    if (method === "GET" && path.startsWith("/sandboxes?")) return json(200, { sandboxes: [...boxes.values()].filter((b) => b.labels?.flotilla === "1"), pageInfo: { hasMore: false } });
    if (m && !m[2] && method === "GET") return json(200, boxes.get(m[1]));
    if (m && !m[2] && method === "PATCH") {
      if (state.failPatch) return json(503, { code: "unavailable" });
      return Object.assign(boxes.get(m[1]), body), json(200, {});
    }
    if (m && !m[2] && method === "DELETE") return boxes.delete(m[1]), json(200, {});
    if (m && m[2] === "/commands") return json(200, { exitCode: 0, stdout: body.command.startsWith("cat ~/.flotilla/step.exit") ? "0\n" : "", stderr: "" });
    if (method === "POST" && path === "/api-keys/scoped") return json(201, { apiKey: { id: "sak_1", name: body.name }, secret: "boat_scoped_1" });
    return json(404, { path });
  }) as typeof fetch;
  /** Puts a sandbox on the account as another install, or an older flotilla, left it. */
  const put = (name: string, labels: Record<string, string>) => {
    const id = `bx_${++n}`;
    boxes.set(id, { id, name, state: "ready", labels: { flotilla: "1", "flotilla.name": name.replace(/^me-/, ""), "flotilla.harness": "claude", ...labels } });
    return id;
  };
  return { calls, boxes, fetchImpl, put, state };
}

function config(over: Partial<Config> = {}): Config {
  const c = { ...defaultConfig("me-"), ...over };
  // Model keys go to boats directly: no AI proxy to set up in these tests.
  c.boat.aiProxy = false;
  return c;
}

function fleetOn(fake: ReturnType<typeof fakeBoat>, cfg: Config, env: Record<string, string> = {}, audit?: AuditLog) {
  const f = new Fleet(cfg, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl, ...(audit ? { audit } : {}) }), { ANTHROPIC_API_KEY: "sk-ant", ...env }, async () => CATALOG);
  f.pollMs = 1;
  // No test reads the git email of the machine it runs on.
  f.gitEmail = () => undefined;
  return f;
}

const created = (fake: ReturnType<typeof fakeBoat>) => fake.calls.filter((c) => c.method === "POST" && c.path === "/sandboxes").map((c) => c.body);

test("a launch writes who started it and its home as labels, and the fleet reads them back", async () => {
  const fake = fakeBoat();
  const f = fleetOn(fake, config({ person: "ada@example.com", home: "h-ada" }));
  const info = await f.launch({ name: "alpha", agent: "claude" });
  const [body] = created(fake);
  assert.equal(body.labels["flotilla.by"], "ada@example.com");
  assert.equal(body.labels["flotilla.home"], "h-ada");
  assert.deepEqual([info.by, info.home], ["ada@example.com", "h-ada"]);
  const [listed] = await f.list();
  assert.deepEqual([listed.name, listed.by, listed.home], ["alpha", "ada@example.com", "h-ada"]);

  // Moving it between coordinators rewrites its labels whole; who started it and its home stay.
  await f.assign("alpha", "c1");
  const labels = [...fake.boxes.values()][0].labels;
  assert.deepEqual([labels["flotilla.coordinator"], labels["flotilla.by"], labels["flotilla.home"]], ["c1", "ada@example.com", "h-ada"]);
});

test("with no person in the config, git's user.email is who started it; with neither, no label and it reads unknown", async () => {
  const fake = fakeBoat();
  const f = fleetOn(fake, config({ home: "h1" }));
  f.gitEmail = () => "  grace@example.com \n";
  await f.launch({ name: "alpha", agent: "claude" });
  assert.equal(created(fake)[0].labels["flotilla.by"], "grace@example.com");

  // The config's person comes first.
  f.config.person = "Lin <lin@example.com>";
  await f.launch({ name: "beta", agent: "claude" });
  assert.equal(created(fake)[1].labels["flotilla.by"], "Lin <lin@example.com>");

  delete f.config.person;
  f.gitEmail = () => undefined;
  await f.launch({ name: "gamma", agent: "claude" });
  assert.equal("flotilla.by" in created(fake)[2].labels, false);
  const gamma = (await f.list()).find((b) => b.name === "gamma")!;
  assert.equal(gamma.by, undefined);
  assert.match(boatTable([gamma], new Map()), /\n\S+\s+ready\s+claude\s+.*\bunknown\s+none\n$/);

  assert.equal(personOf({}, () => "x@y.z"), "x@y.z");
  assert.equal(personOf({ person: "  " }, () => "x@y.z"), "x@y.z");
  assert.equal(personOf({}, () => undefined), undefined);
  assert.equal(cleanPerson("a\nb\u0007c"), "a b c");
  assert.equal(cleanPerson("x".repeat(500))!.length, 100);
});

test("a boat's boats are started by the same person and belong to the same home", async () => {
  const fake = fakeBoat();
  const laptop = config({ person: "ada@example.com", home: "h-ada" });
  const kit = boatConfig(laptop, [], {}, [], true, {}, { person: "ada@example.com", home: "h-ada" });
  assert.deepEqual([kit.person, kit.home], ["ada@example.com", "h-ada"]);
  // The launcher's own person goes in when the config has none (it came from git there).
  const fromGit = boatConfig(config({ home: "h-ada" }), [], {}, [], true, {}, { person: "git@example.com" });
  assert.deepEqual([fromGit.person, fromGit.home], ["git@example.com", "h-ada"]);

  const parent = fleetOn(fake, laptop);
  await parent.launch({ name: "alpha", agent: "claude" });
  // On alpha: a config with no person (an older kit), its git email someone else's.
  const onBoat = fleetOn(fake, config({ home: "h-ada" }), { FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1" });
  onBoat.gitEmail = () => "bot@users.noreply.github.com";
  const child = await onBoat.launch({ name: "beta", agent: "claude" });
  assert.deepEqual([child.parent, child.by, child.home], ["alpha", "ada@example.com", "h-ada"]);
  assert.deepEqual((await parent.list()).map((b) => [b.name, b.by]), [["alpha", "ada@example.com"], ["beta", "ada@example.com"]]);
});

test("two home boxes on one Boat account list only their own boats, and older boats are not listed", async () => {
  const fake = fakeBoat();
  const zach = fleetOn(fake, config({ person: "zach@example.com", home: "h-zach" }));
  const rystic = fleetOn(fake, config({ person: "ops@example.com", home: "h-rystic" }));
  await zach.launch({ name: "z1", agent: "claude" });
  await rystic.launch({ name: "r1", agent: "claude" });
  // Same name prefix, so only the home label tells them apart; and an older boat with no home label.
  fake.put("me-old", { "flotilla.coordinator": "khq4" });
  assert.deepEqual((await zach.list()).map((b) => b.name), ["z1"]);
  assert.deepEqual((await rystic.list()).map((b) => b.name), ["r1"]);
  await assert.rejects(zach.find("r1"), /no boat named r1; fleet: z1/);
  // A name taken on the other home is free here.
  await zach.launch({ name: "r1", agent: "claude" });
  assert.deepEqual((await zach.list()).map((b) => [b.name, b.by]), [["r1", "zach@example.com"], ["z1", "zach@example.com"]]);
  assert.deepEqual((await rystic.list()).map((b) => [b.name, b.by]), [["r1", "ops@example.com"]]);
  // A config with no home (none written yet) lists every boat, as before.
  assert.equal((await fleetOn(fake, config()).list()).length, 4);
});

test("on startup a box labels the older boats its own records claim, and never another's", async () => {
  const fake = fakeBoat();
  const auditDir = mkdtempSync(join(tmpdir(), "flotilla-test-own-audit-"));
  const audit = new AuditLog(auditDir);
  // Before home labels: this box launched `byhand` (its audit log says so) and its coordinators Jetty (jt01) and Quay (qy02) had boats.
  const before = fleetOn(fake, config(), {}, audit);
  await before.launch({ name: "byhand", agent: "claude" });
  const byhand = [...fake.boxes.keys()][0];
  delete fake.boxes.get(byhand).labels["flotilla.home"];
  const jetty = fake.put("me-jetty-1", { "flotilla.coordinator": "jt01", "flotilla.item": "w000001", custom: "kept" });
  fake.put("me-quay-1", { "flotilla.coordinator": "qy02" });
  fake.put("me-coord-qy02", { "flotilla.role": "coordinator" });
  // A boat a coordinator's boat launched, named by its launcher.
  fake.put("me-quay-kid", { "flotilla.parent": "quay-1" });
  // Another box's: its coordinators, a boat it launched by hand, and one already labelled with its home.
  fake.put("me-khq4-1", { "flotilla.coordinator": "khq4" });
  fake.put("me-ebpt-1", { "flotilla.coordinator": "ebpt" });
  fake.put("me-theirs", {});
  fake.put("me-gvwy-1", { "flotilla.coordinator": "jt01", "flotilla.home": "h-rystic" });

  const ids = launchedSandboxIds(auditDir);
  assert.deepEqual([...ids], [byhand]);

  const zach = fleetOn(fake, config({ home: "h-zach" }));
  const labelled = zach.adopt(ownedHere([{ id: "jt01" }, { id: "qy02", cloud: { sandboxId: "bx_none" } }], auditDir));
  // Listing waits for the labels, so none of the box's own boats is missed meanwhile.
  const listed = zach.list();
  assert.deepEqual(await labelled, ["byhand", "coord-qy02", "jetty-1", "quay-1", "quay-kid"]);
  assert.deepEqual((await listed).map((b) => b.name), ["byhand", "coord-qy02", "jetty-1", "quay-1", "quay-kid"]);
  // Only the home label is added; every other label stays.
  assert.deepEqual(fake.boxes.get(jetty).labels, { flotilla: "1", "flotilla.name": "jetty-1", "flotilla.harness": "claude", "flotilla.coordinator": "jt01", "flotilla.item": "w000001", custom: "kept", "flotilla.home": "h-zach" });
  // The other box's boats are not touched: no label written, none listed here.
  const patched = fake.calls.filter((c) => c.method === "PATCH").map((c) => fake.boxes.get(c.path.split("/")[2]).name);
  assert.deepEqual(patched.sort(), ["me-byhand", "me-coord-qy02", "me-jetty-1", "me-quay-1", "me-quay-kid"]);
  for (const b of fake.boxes.values()) if (/khq4|ebpt|theirs/.test(b.name)) assert.equal(b.labels["flotilla.home"], undefined, b.name);
  assert.equal([...fake.boxes.values()].find((b) => b.name === "me-gvwy-1").labels["flotilla.home"], "h-rystic");

  // A second start finds nothing more to label.
  assert.deepEqual(await zach.adopt(ownedHere([{ id: "jt01" }, { id: "qy02" }], auditDir)), []);
});

test("a boat whose label Boat would not take stays listed for this process, and is tried again next start", async () => {
  const fake = fakeBoat();
  fake.put("me-jetty-1", { "flotilla.coordinator": "jt01" });
  fake.put("me-other", { "flotilla.coordinator": "zz99" });
  fake.state.failPatch = true;
  const f = fleetOn(fake, config({ home: "h-zach" }));
  assert.deepEqual(await f.adopt({ coordinators: ["jt01"], sandboxIds: [] }), []);
  assert.deepEqual((await f.list()).map((b) => b.name), ["jetty-1"]);
  fake.state.failPatch = false;
  const next = fleetOn(fake, config({ home: "h-zach" }));
  assert.deepEqual(await next.adopt({ coordinators: ["jt01"], sandboxIds: [] }), ["jetty-1"]);
  assert.deepEqual((await next.list()).map((b) => b.name), ["jetty-1"]);
});

test("a config gets its own home id once, and keeps the rest of the file as it was", () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-test-home-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ envFiles: [], person: "zach@example.com", boat: { namePrefix: "z-" } }, null, 2) + "\n");
  const id = ensureHome(path);
  assert.match(id!, /^h[0-9a-f]{12}$/);
  const raw = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(raw, { home: id, envFiles: [], person: "zach@example.com", boat: { namePrefix: "z-" } });
  assert.equal(ensureHome(path), id, "written once");
  assert.equal(ensureConfig(path).home, id);
  // A fresh config gets one too; two installs never share one.
  const other = join(dir, "other.json");
  const made = ensureConfig(other).home;
  assert.match(made!, /^h[0-9a-f]{12}$/);
  assert.notEqual(made, id);
  assert.equal(defaultConfig().home, undefined, "loading a config never makes up a home");
});

test("a cloud home box records the person who started it and gets its own home, not this machine's", () => {
  const local = config({ person: "zach@example.com", home: "h-laptop" });
  const home = cloudHomeConfig(local, { proxiedEnvs: {}, person: "zach@example.com", home: "h-cloud" });
  assert.deepEqual([home.person, home.home], ["zach@example.com", "h-cloud"]);
  // Without one given it makes its own when it first starts (ensureConfig), never this machine's.
  assert.equal(cloudHomeConfig(local, { proxiedEnvs: {} }).home, undefined);
});

test("flotilla ls has a by column, unknown for a boat from before the label", () => {
  const boats: BoatInfo[] = [
    { id: "bx_1", name: "alpha", state: "running", harness: "claude", model: "opus-5-5", accounts: ["anthropic"], by: "zach@example.com", coordinator: "jt01" },
    { id: "bx_2", name: "beta", state: "idle", harness: "codex", accounts: [], parent: "alpha" },
  ];
  const lines = boatTable(boats, new Map([["jt01", "Jetty"]])).split("\n");
  assert.match(lines[0], /^boat\s+state\s+harness\s+model\s+accounts\s+by\s+coordinator$/);
  assert.match(lines[1], /^alpha\s+running\s+claude\s+opus-5-5\s+anthropic\s+zach@example\.com\s+Jetty \(jt01\)$/);
  assert.match(lines[2], /^beta\s+idle\s+codex\s+unknown\s+none {3}launched by alpha$/);
  // The by column lines up.
  assert.equal(lines[1].indexOf("zach@"), lines[2].indexOf("unknown"));
  assert.equal(boatTable([], new Map()), "");
  assert.equal(toInfo({ id: "bx_9", name: "x", state: "ready", labels: { "flotilla.by": "a@b.c", "flotilla.home": "h1" } }).by, "a@b.c");
});

/** A tree with one coordinator of each kind: one that records who started it, one from before that, and boats with and without the label. */
function personTree() {
  return buildTree({
    coordinators: [
      { id: "jt01", name: "Jetty", person: "zach@example.com", goal: { text: "Checkout live", setAt: 1 }, createdAt: 1 },
      { id: "qy02", name: "Quay", createdAt: 2 },
    ],
    boats: [
      { name: "cart-boat", state: "running", coordinator: "jt01", item: "w000001", by: "zach@example.com", glance: { working: true } },
      { name: "loose", state: "running", coordinator: "qy02" },
    ],
    items: [{ id: "w000001", title: "Cart API", coordinator: "jt01", group: "Cart", state: "now", boats: ["cart-boat"], history: [], createdAt: 1, updatedAt: 1 }],
  });
}

test("the tree names who started each coordinator and each boat row, unknown for ones from before", () => {
  const tree = personTree();
  const [jetty, quay] = tree.owners;
  assert.deepEqual([jetty.label, jetty.by, quay.label, quay.by], ["Jetty", "zach@example.com", "Quay", "unknown"]);
  assert.match(jetty.title, /\nStarted by zach@example\.com\n/);
  const cart = jetty.branches[0].items[0];
  assert.deepEqual([cart.l, cart.by], ["Cart API", "zach@example.com"]);
  assert.match(cart.t, /Boats: cart-boat \(working, started by zach@example\.com\)/);
  const loose = quay.branches[0].items[0];
  assert.deepEqual([loose.l, loose.by], ["loose", "unknown"]);
  assert.match(loose.t, /\nStarted by unknown(\n|$)/);
  // Work no open coordinator owns names who started its boats.
  const closed = buildTree({ coordinators: [], boats: [{ name: "b", state: "running", coordinator: "gone", by: "ops@example.com" }], items: [] });
  assert.equal(closed.owners[0].by, "ops@example.com");

  const text = treeText(tree);
  assert.match(text, /\n {2}Jetty \(started by zach@example\.com\)\n/);
  assert.match(text, /Cart API {2}\[by zach@example\.com\]\n/);
  assert.match(text, /\nQuay \(started by unknown\)\n/);
  assert.match(text, /loose {2}\[by unknown\]\n/);
});

test("the /tree page shows who started each coordinator under its box and each boat row in its own column", () => {
  type El = { tag: string; attrs: Record<string, string>; children: El[]; text: string };
  const el = (tag: string): El => {
    const e: any = { tag, attrs: {}, children: [], text: "", style: {} };
    e.setAttribute = (k: string, v: unknown) => void (e.attrs[k] = String(v));
    e.appendChild = (c: El) => void e.children.push(c);
    e.addEventListener = () => {};
    Object.defineProperty(e, "textContent", { get: () => e.text, set: (v: string) => void ((e.text = String(v)), (e.children = [])) });
    return e;
  };
  const ids: Record<string, El> = {};
  const html = treeHtml(personTree());
  const open = html.indexOf("<script>") + "<script>".length;
  const noop = () => 0;
  runInNewContext(html.slice(open, html.indexOf("</script>", open)), {
    document: { getElementById: (id: string) => (ids[id] ??= el(id)), createElement: el, createElementNS: (_: string, tag: string) => el(tag), createTextNode: (text: string) => Object.assign(el("#text"), { text }), title: "" },
    localStorage: { getItem: () => null, setItem: noop },
    history: { replaceState: noop },
    location: { hash: "", pathname: "/tree", search: "" },
    setInterval: noop,
    setTimeout: noop,
    clearTimeout: noop,
  });
  const svg = ids.tree.children[0];
  const nodes = svg.children[1].children;
  assert.deepEqual(nodes.filter((n) => n.tag === "text").map((n) => n.text).at(-1), "Started by");
  assert.equal(svg.attrs.viewBox.split(" ")[2], "1690");
  // Under each coordinator's box: who started it.
  const captions = nodes.filter((g) => g.tag === "g").flatMap((g) => g.children.filter((c) => c.attrs.class === "by").map((c) => [g.children.find((x) => x.tag === "text")!.text, c.text]));
  assert.deepEqual(captions, [["Jetty", "by zach@example.com"], ["Quay", "by unknown"]]);
  // Each boat row: who started its boat, whole in the hover.
  const cells = nodes.filter((g) => g.attrs.class === "bycell").map((g) => [g.children[0].text, g.attrs["data-tip"]]);
  assert.deepEqual(cells, [["zach@example.com", "Started by zach@example.com"], ["unknown", "Started by unknown"]]);

  // A tree saved before people were recorded draws as it did.
  const old = personTree();
  for (const o of old.owners) {
    delete o.by;
    for (const b of o.branches) for (const i of b.items) delete i.by;
  }
  assert.doesNotMatch(treeHtml(old).slice(treeHtml(old).indexOf("var BAKED")), /"by":/);
});

test("a coordinator record carries the person who started it, and the page and tree show it", async () => {
  const boats: BoatInfo[] = [{ id: "bx_1", name: "alpha", state: "running", harness: "claude", accounts: [], by: "zach@example.com", home: "h-zach" }];
  const fleet = {
    config: { ...defaultConfig(), coordinator: { apiKey: { fromCommand: "echo k" } } },
    hooks: {},
    person: "zach@example.com",
    list: async () => boats.map((b) => ({ ...b })),
    find: async (name: string) => boats.find((b) => b.name === name) ?? Promise.reject(new Error(`no boat named ${name}`)),
    history: async () => [],
  } as unknown as Fleet;
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-test-person-")), "coordinators");
  // A coordinator from before people were recorded.
  const legacyDir = dir;
  const { CoordinatorStore } = await import("../src/coordinator.ts");
  new CoordinatorStore(legacyDir).save({ info: { id: "old1", name: "Wake", createdAt: 1 }, memory: {}, log: [] });
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {}, coordinators: dir, runCoordinator: (() => (async function* () {})()) as any });
  try {
    const res = await fetch(`${ui.url}/api/coordinators`, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify({}) });
    const made = ((await res.json()) as any).created;
    const saved = JSON.parse(readFileSync(join(dir, `${made.id}.json`), "utf8"));
    assert.equal(saved.info.person, "zach@example.com");
    assert.equal(made.person, "zach@example.com");
    const listed = ((await (await fetch(`${ui.url}/api/coordinators`)).json()) as any).coordinators;
    assert.deepEqual(listed.map((c: any) => [c.name, c.person ?? null]), [["Wake", null], [made.name, "zach@example.com"]]);
    // Each coordinator with a boat has its group on the tree.
    boats[0].coordinator = made.id;
    boats.push({ id: "bx_2", name: "beta", state: "running", harness: "claude", accounts: [], coordinator: "old1", home: "h-zach" });
    const tree = (await (await fetch(`${ui.url}/api/tree`)).json()) as any;
    const byOwner = Object.fromEntries(tree.owners.map((o: any) => [o.label, o.by]));
    assert.equal(byOwner[made.name], "zach@example.com");
    assert.equal(byOwner.Wake, "unknown");
    assert.ok(readdirSync(dir).includes(`${made.id}.json`));
  } finally {
    await ui.close();
  }
});
