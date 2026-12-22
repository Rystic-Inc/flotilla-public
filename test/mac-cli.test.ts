// The CLI on a person's machine reaching their home box: `work` (ls, add, set, attach, rm) and `stop` go
// through the home box's page when the default is remote, `ask` and `chat` read and answer a coordinator,
// `cloud open` prints the tree links, and a read-only tree link can view the tree and change nothing. The
// home box here is a real page served in this process, with a Boat API in memory; the CLI is run as a
// person runs it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BoatClient, BoatError } from "../src/boat.ts";
import { CATALOG_URL, parseCatalog } from "../src/catalog.ts";
import { defaultConfig, saveConfig, type CloudConfig } from "../src/config.ts";
import { BoatPermissionError, Fleet } from "../src/fleet.ts";
import { coordinatorRequest, newCoordinator } from "../src/home-cli.ts";
import { RemoteClient, treeViewToken } from "../src/remote.ts";
import { serveUi } from "../src/ui/server.ts";
import { WorkStore } from "../src/work.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const LAUNCHER = fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url));
const TOKEN = "home-box-access-token-0123456789";
const HOME_KEY = "boat_home_key";

/** A Boat API in memory: boats made by `HOME_KEY` are deleted with it; a boat made by another key only with that key. */
function fakeBoat() {
  const boxes = new Map<string, any>();
  const deleted: { id: string; key: string }[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const key = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (key === "expired") return json(401, { code: "api_key_expired" });
    if (path.startsWith("/sandboxes?") && method === "GET") return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (m && !m[2] && method === "GET") return json(200, boxes.get(m[1]));
    if (m && !m[2] && method === "PATCH") return Object.assign(boxes.get(m[1]) ?? {}, body), json(200, {});
    if (m && !m[2] && method === "DELETE") {
      const sb = boxes.get(m[1]);
      if (sb && sb.madeBy !== key) return json(403, { code: "forbidden", message: "Only the API key that created this sandbox can delete it." });
      boxes.delete(m[1]);
      deleted.push({ id: m[1], key });
      return json(200, {});
    }
    if (m && m[2] === "/events") return json(200, { events: [] });
    if (m && m[2] === "/conversations") return json(200, { conversations: [] });
    if (m && m[2] === "/commands") return json(200, { exitCode: 0, stdout: "", stderr: "" });
    return json(404, { path });
  }) as typeof fetch;
  /** A boat as a person launched it by hand (no item), made by `madeBy`. */
  const add = (id: string, name: string, madeBy = HOME_KEY) =>
    boxes.set(id, { id, name, state: "ready", madeBy, labels: { flotilla: "1", "flotilla.name": name, "flotilla.harness": "claude" } });
  return { boxes, deleted, fetchImpl, add };
}

/** Stands in for the Agent SDK: each turn says `reply` in two pieces, a moment apart, then ends. */
function talkingQuery(reply: string) {
  const prompts: string[] = [];
  const run = ((arg: { prompt: AsyncIterable<any> }) =>
    (async function* () {
      const first = await arg.prompt[Symbol.asyncIterator]().next();
      prompts.push(JSON.stringify(first.value ?? ""));
      yield { type: "system", session_id: "s1" };
      const half = Math.ceil(reply.length / 2);
      yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: reply.slice(0, half) } } };
      await new Promise((r) => setTimeout(r, 150));
      yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: reply.slice(half) } } };
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  return { run, prompts };
}

/** The home box: a page with an access token, its own work items, and a Boat in memory. */
async function homeBox() {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-mac-cli-home-"));
  const boat = fakeBoat();
  const config = { ...defaultConfig("me-"), coordinator: { apiKey: { fromCommand: "echo k" } } };
  const fleet = new Fleet(config, new BoatClient({ apiKey: HOME_KEY, fetch: boat.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  fleet.pollMs = 1;
  fleet.formerKeys = () => [];
  const work = new WorkStore(join(dir, "work.json"));
  fleet.work = work;
  const q = talkingQuery("The checkout is planned as two items.");
  const ui = await serveUi(fleet, { port: 0, authToken: TOKEN, saveConfig: () => {}, coordinators: join(dir, "coordinators"), work, runCoordinator: q.run });
  const get = async (path: string, headers: Record<string, string> = {}) => fetch(ui.url + path, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
  const coordinators = ((await (await get("/api/coordinators")).json()) as any).coordinators as { id: string; name: string }[];
  return { dir, boat, fleet, work, ui, get, coordinator: coordinators[0], prompts: q.prompts, close: async () => (await ui.close(), rmSync(dir, { recursive: true, force: true })) };
}

/** Answers Boat's model list with the fixture, so a CLI run never reaches the network. */
const OFFLINE_CATALOG = (() => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-mac-cli-catalog-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "offline-catalog.mjs");
  const fixture = fileURLToPath(new URL("./fixtures/provider-models.json", import.meta.url));
  writeFileSync(
    file,
    `import { readFileSync } from "node:fs";
const body = readFileSync(${JSON.stringify(fixture)}, "utf8");
const real = globalThis.fetch;
globalThis.fetch = (input, init) =>
  String(input instanceof Request ? input.url : input) === ${JSON.stringify(CATALOG_URL)}
    ? Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }))
    : real(input, init);
`,
  );
  return pathToFileURL(file).href;
})();

/** The person's machine: its own config pointing at the home box, its own (other) work items, no Boat key. */
function mac(url: string, cloud: Partial<CloudConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-mac-cli-"));
  const tokenFile = join(dir, "cloud.auth");
  writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  const config = defaultConfig();
  config.cloud = { sandboxId: "bx_throwaway", name: "throwaway", url, port: 4517, authToken: { fromFile: tokenFile }, defaultRemote: true, ...cloud };
  const configPath = join(dir, "config.json");
  saveConfig(config, configPath);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    FLOTILLA_CONFIG: configPath,
    FLOTILLA_WORK: join(dir, "work.json"),
    ...(process.env.FLOTILLA_AUDIT_DIR ? { FLOTILLA_AUDIT_DIR: process.env.FLOTILLA_AUDIT_DIR } : {}),
  };
  const run = (args: string[], timeoutMs = 20_000) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", OFFLINE_CATALOG, LAUNCHER, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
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
  return { dir, env, run, local: new WorkStore(join(dir, "work.json")), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("work ls, add, set, attach and rm, and stop, go through the home box when the default is remote; this machine's items stay its own", async () => {
  const home = await homeBox();
  const m = mac(home.ui.url);
  try {
    const [planned] = home.work.add([{ title: "Checkout shipped", group: "Checkout" }]);
    const [mine] = m.local.add([{ title: "Only on the Mac" }]);
    home.boat.add("bx_hand", "me-hand");

    const ls = await m.run(["work", "ls"]);
    assert.equal(ls.code, 0, ls.stderr);
    assert.match(ls.stdout, new RegExp(`^${planned.id} +left +Checkout +Checkout shipped`, "m"));
    assert.doesNotMatch(ls.stdout, /Only on the Mac/);
    // --local reads this machine's own.
    const local = await m.run(["work", "ls", "--local"]);
    assert.match(local.stdout, new RegExp(`^${mine.id} +left`, "m"));
    assert.doesNotMatch(local.stdout, /Checkout shipped/);

    const added = await m.run(["work", "add", "Refunds shipped", "--group", "Refunds"]);
    assert.equal(added.code, 0, added.stderr);
    assert.ok(home.work.list().some((i) => i.title === "Refunds shipped" && i.group === "Refunds"));

    const set = await m.run(["work", "set", planned.id, "--state", "you", "--note", "needs a decision"]);
    assert.equal(set.code, 0, set.stderr);
    assert.equal(home.work.get(planned.id)!.state, "you");
    assert.equal(home.work.get(planned.id)!.notes, "needs a decision");
    assert.equal(home.work.get(planned.id)!.history.at(-1)!.by, "person");

    // A boat launched by hand goes on the item: its label says so, and the item lists it.
    const attach = await m.run(["work", "attach", "me-hand", planned.id]);
    assert.equal(attach.code, 0, attach.stderr);
    assert.equal(attach.stdout, `me-hand is on ${planned.id} (Checkout shipped)\n`);
    assert.equal(home.boat.boxes.get("bx_hand").labels["flotilla.item"], planned.id);
    assert.equal(home.boat.boxes.get("bx_hand").labels["flotilla.name"], "me-hand", "every other label is kept");
    assert.deepEqual(home.work.get(planned.id)!.boats, ["me-hand"]);
    const missing = await m.run(["work", "attach", "no-such-boat", planned.id]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /no boat named no-such-boat/);

    // The home box deletes the boat it made.
    const stop = await m.run(["stop", "me-hand"]);
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(stop.stdout, "stopped me-hand\n");
    assert.deepEqual(home.boat.deleted, [{ id: "bx_hand", key: HOME_KEY }]);

    const rm = await m.run(["--remote", "work", "rm", planned.id]);
    assert.equal(rm.code, 0, rm.stderr);
    assert.equal(home.work.get(planned.id), undefined);
    assert.ok(m.local.get(mine.id), "this machine's item is untouched");

    // With the default local, a home box item is not found here, and the CLI says where it is.
    const cfgPath = m.env.FLOTILLA_CONFIG;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.cloud.defaultRemote = false;
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const [other] = home.work.add([{ title: "Another" }]);
    const notHere = await m.run(["work", "set", other.id, "--state", "done"]);
    assert.equal(notHere.code, 1);
    assert.match(notHere.stderr, new RegExp(`no work item ${other.id}\\n.*flotilla --remote work`));
    const there = await m.run(["work", "set", other.id, "--state", "done", "--remote"]);
    assert.equal(there.code, 0, there.stderr);
    assert.equal(home.work.get(other.id)!.state, "done");
  } finally {
    m.cleanup();
    await home.close();
  }
});

test("stop: a boat made by a key the install held before is deleted with that key; with none, Boat's refusal is explained", async () => {
  const boat = fakeBoat();
  const config = defaultConfig("me-");
  const fleet = new Fleet(config, new BoatClient({ apiKey: HOME_KEY, fetch: boat.fetchImpl }), {}, async () => CATALOG);
  boat.add("bx_old", "me-old", "boat_key_before_rotation");
  boat.add("bx_other", "me-other", "someone_elses_key");
  fleet.formerKeys = () => ["expired", "boat_key_before_rotation"];
  await fleet.stop("me-old");
  assert.deepEqual(boat.deleted, [{ id: "bx_old", key: "boat_key_before_rotation" }]);
  await assert.rejects(fleet.stop("me-other"), (e: Error) => {
    assert.ok(e instanceof BoatPermissionError);
    assert.match(e.message, /only the key that made a boat may delete it/);
    assert.match(e.message, /2 former keys tried too/);
    assert.match(e.message, /boat delete bx_other/);
    return true;
  });
  assert.ok(boat.boxes.has("bx_other"));
});

test("ask writes to a coordinator, prints its reply and ends when the turn ends; chat reads the chat back", async () => {
  const home = await homeBox();
  const m = mac(home.ui.url);
  try {
    const ask = await m.run(["ask", home.coordinator.id, "Plan", "the", "checkout"]);
    assert.equal(ask.code, 0, ask.stderr);
    assert.equal(ask.stdout, "The checkout is planned as two items.\n");
    assert.match(home.prompts[0], /Plan the checkout/);

    // By name, any case, as a person types it.
    const byName = await m.run(["ask", home.coordinator.name.toUpperCase(), "And refunds?"]);
    assert.equal(byName.code, 0, byName.stderr);
    assert.equal(byName.stdout, "The checkout is planned as two items.\n");

    const chat = await m.run(["chat", home.coordinator.id, "--last", "1"]);
    assert.equal(chat.code, 0, chat.stderr);
    assert.equal(chat.stdout, "> And refunds?\nThe checkout is planned as two items.\n");
    assert.match(chat.stderr, new RegExp(`${home.coordinator.id}\\).* idle`));
    const all = await m.run(["chat", home.coordinator.id, "--last", "0"]);
    assert.match(all.stdout, /^> Plan the checkout\nThe checkout is planned as two items\.\n> And refunds\?\n/);

    const none = await m.run(["ask", "nobody", "hi"]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, new RegExp(`no coordinator nobody; the coordinators are ${home.coordinator.id}`));

    const noWait = await m.run(["ask", home.coordinator.id, "Just so you know", "--no-wait"]);
    assert.equal(noWait.code, 0, noWait.stderr);
    assert.equal(noWait.stdout, "");
    assert.match(noWait.stderr, /^sent to /);
  } finally {
    m.cleanup();
    await home.close();
  }
});

test("coordinator new makes a coordinator on the home box, prints its id, name and the ask to run; ls lists it; ask reaches it", async () => {
  const home = await homeBox();
  const m = mac(home.ui.url);
  try {
    const made = await m.run(["coordinator", "new", "--name", "checkout"]);
    assert.equal(made.code, 0, made.stderr);
    const [line, follow] = made.stdout.split("\n");
    const id = /^([a-z0-9-]+)  checkout · local$/.exec(line)?.[1];
    assert.ok(id, made.stdout);
    assert.equal(follow, '  Give it its goal and work: flotilla ask checkout "…"');
    const listed = ((await (await home.get("/api/coordinators")).json()) as any).coordinators as { id: string; name: string }[];
    assert.deepEqual(listed.map((c) => c.name).sort(), [home.coordinator.name, "checkout"].sort());
    assert.ok(listed.some((c) => c.id === id && c.name === "checkout"));

    const json = await m.run(["coordinator", "new", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    const created = JSON.parse(json.stdout);
    assert.ok(created.id && created.name && created.id !== id);

    const ls = await m.run(["coordinator", "ls"]);
    assert.equal(ls.code, 0, ls.stderr);
    assert.match(ls.stdout, new RegExp(`^${id}  checkout  idle$`, "m"));
    assert.equal(ls.stdout.trim().split("\n").length, 3);
    const lsJson = await m.run(["coordinator", "ls", "--json"]);
    assert.equal(JSON.parse(lsJson.stdout).length, 3);

    const ask = await m.run(["ask", "checkout", "Plan", "the", "checkout"]);
    assert.equal(ask.code, 0, ask.stderr);
    assert.equal(ask.stdout, "The checkout is planned as two items.\n");

    const wrong = await m.run(["coordinator", "new", "--model", "opus"]);
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /--model is for a cloud coordinator: add --mode cloud/);
    const bad = await m.run(["coordinator", "new", "--mode", "moon"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--mode must be local or cloud/);
    const refused = await m.run(["coordinator", "new", "--account", "nobody"]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /a coordinator cannot run on nobody/);
    const noSub = await m.run(["coordinator"]);
    assert.equal(noSub.code, 1);
    assert.match(noSub.stderr, /coordinator needs new, ls or restart/);
  } finally {
    m.cleanup();
    await home.close();
  }
});

test("coordinator new --mode cloud sends the agent, model, effort, size, TTL and accounts, and prints the boat it starts on", async () => {
  assert.deepEqual(coordinatorRequest({}), { mode: "local" });
  assert.deepEqual(coordinatorRequest({ name: " a ", account: ["work"] }), { mode: "local", name: "a", account: "work" });
  assert.throws(() => coordinatorRequest({ account: ["a", "b"] }), /one --account/);
  assert.throws(() => coordinatorRequest({ mode: "cloud", ttl: "0" }), /--ttl must be minutes/);
  const req = coordinatorRequest({ mode: "cloud", harness: "claude", model: "opus", effort: "high", type: "large", ttl: "90", account: ["a", "b"] });
  assert.deepEqual(req, { mode: "cloud", accounts: ["a", "b"], harness: "claude", model: "opus", effort: "high", type: "large", ttl_minutes: 90 });

  const sent: { method?: string; url: string; headers: Headers; body: unknown }[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    sent.push({ method: init.method, url: String(url), headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined });
    const created = { id: "c7", name: "Coordinator 7", goal: null, busy: false, account: "a", mode: "cloud", starting: true, cloud: { boat: "coord-c7", harness: "claude", model: "opus", effort: "high", type: "large", ttlMinutes: 90 } };
    return new Response(JSON.stringify({ created, coordinators: [created], choices: [] }), { status: 200 });
  }) as typeof fetch;
  const client = new RemoteClient({ url: "http://home.invalid/", authToken: "t0k", hostToken: "h0st" }, fetchImpl);
  let out = "";
  let err = "";
  const c = await newCoordinator(client, req, { o: { out: (s) => void (out += s), err: (s) => void (err += s) } });
  assert.equal(c.id, "c7");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].url, "http://home.invalid/api/coordinators");
  assert.equal(sent[0].headers.get("authorization"), "Bearer t0k");
  assert.equal(sent[0].headers.get("cookie"), "_port_auth=h0st");
  assert.equal(sent[0].headers.get("x-flotilla"), "1");
  assert.deepEqual(sent[0].body, req);
  assert.equal(out, "c7  Coordinator 7 · cloud on coord-c7 (claude opus high · large · 90m TTL), starting\n  Give it its goal and work: flotilla ask 'Coordinator 7' \"…\"\n");
  assert.equal(err, "");
});

test("ask with no page to reach says how to start one", async () => {
  const m = mac("http://127.0.0.1:9");
  try {
    const r = await m.run(["ask", "c1", "hello"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /the home box's page at http:\/\/127\.0\.0\.1:9 did not answer/);
  } finally {
    m.cleanup();
  }
});

test("cloud open --tree prints the /tree link; --read-only prints a link that views the tree and refuses every change", async () => {
  const home = await homeBox();
  const hostFile = join(mkdtempSync(join(tmpdir(), "flotilla-mac-cli-host-")), "host");
  writeFileSync(hostFile, "edge-token\n");
  const m = mac(home.ui.url, { hostToken: { fromFile: hostFile } });
  try {
    const tree = await m.run(["cloud", "open", "--tree", "--no-open"]);
    assert.equal(tree.code, 0, tree.stderr);
    assert.equal(tree.stdout, `${home.ui.url}/tree?_token=edge-token#token=${TOKEN}\n`);
    assert.match(tree.stderr, /like a password/);

    const ro = await m.run(["cloud", "open", "--read-only", "--no-open"]);
    assert.equal(ro.code, 0, ro.stderr);
    const view = treeViewToken(TOKEN);
    assert.equal(ro.stdout, `${home.ui.url}/tree?_token=edge-token#token=${view}\n`);
    assert.ok(!ro.stdout.includes(TOKEN));
    assert.match(ro.stderr, /can only view the work tree/);

    // The link's token signs a browser in to the tree alone.
    const login = await fetch(`${home.ui.url}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify({ token: view }) });
    assert.equal(login.status, 200);
    assert.deepEqual(await login.json(), { ok: true, view: "tree" });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    assert.match(cookie, /^flotilla_view=/);
    const as = (path: string, init: RequestInit = {}) => fetch(home.ui.url + path, { redirect: "manual", ...init, headers: { cookie, "x-flotilla": "1", "content-type": "application/json", ...(init.headers as Record<string, string>) } });
    const viewPage = await as("/tree");
    assert.equal(viewPage.status, 200);
    // A read-only link has no board to go to, so its tree page has no link to one.
    assert.doesNotMatch(await viewPage.text(), /id="boardLink"/);
    const t = (await (await as("/api/tree")).json()) as any;
    assert.ok(Array.isArray(t.owners));
    const root = await as("/");
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/tree");
    for (const [method, path] of [
      ["GET", "/api/boats"],
      ["GET", "/api/work"],
      ["GET", "/api/coordinators"],
      ["GET", `/api/coordinators/${home.coordinator.id}/history`],
      ["POST", "/api/work"],
      ["POST", `/api/coordinators/${home.coordinator.id}/ask`],
      ["POST", "/api/boats/me-hand/stop"],
      ["POST", "/api/boats"],
      ["DELETE", "/api/work/w000000"],
    ] as const) {
      const r = await as(path, { method, ...(method === "POST" ? { body: JSON.stringify({ text: "hi", title: "x" }) } : {}) });
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.deepEqual(await r.json(), { error: "this link can only view the work tree" });
    }
    // As a bearer token (a script reading the tree), the same.
    assert.equal((await fetch(`${home.ui.url}/api/tree`, { headers: { authorization: `Bearer ${view}` } })).status, 200);
    assert.equal((await fetch(`${home.ui.url}/api/work`, { headers: { authorization: `Bearer ${view}` } })).status, 403);
    // Nothing else, and nothing at all without it.
    assert.equal((await fetch(`${home.ui.url}/api/tree`)).status, 401);
    assert.equal((await home.get("/api/work")).status, 200, "the access token still does everything");
    assert.equal(home.prompts.length, 0, "the read-only link never reached the coordinator");
  } finally {
    m.cleanup();
    await home.close();
  }
});

test("CI push: options changes one coordinator or boat on the running page for subsequent launches", async (t) => {
  const home = await homeBox();
  const m = mac(home.ui.url);
  t.after(() => m.cleanup());
  t.after(() => home.close());
  const change = async (...args: string[]) => {
    const r = await m.run(["options", "--push-ci", ...args]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /new launches/i);
  };
  await change("on", "--coordinator", home.coordinator.id);
  await change("on", "--boat", "lane");
  assert.deepEqual(home.fleet.config.pushCi, { coordinators: [home.coordinator.id], boats: ["lane"] });
  await change("off", "--coordinator", home.coordinator.id);
  assert.deepEqual(home.fleet.config.pushCi, { boats: ["lane"] });
  assert.notEqual((await m.run(["options", "--push-ci", "on"])).code, 0);
});

test("CI push: a local task launch fails before provisioning if there is no tracking page", async (t) => {
  const m = mac("https://unused.example");
  t.after(() => m.cleanup());
  const config = defaultConfig();
  config.pushCi = { boats: ["lane"] };
  saveConfig(config, m.env.FLOTILLA_CONFIG);
  const result = await m.run(["launch", "lane", "--agent", "codex", "--task", "Fix it", "--local", "--port", "1"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /CI delivery needs a running Flotilla page/);
});

test("coordinator restart resolves a name or id, sends every account and TTL, and prints the new sandbox", async (t) => {
  const home = await homeBox();
  const m = mac(home.ui.url);
  t.after(() => m.cleanup());
  t.after(() => home.close());
  let n = 0;
  home.fleet.launch = async (opts) => ({
    name: opts.name, harness: "claude", accounts: opts.accounts ?? [], id: "bx_" + ++n, state: "ready",
  });
  home.fleet.boat.get = async () => { throw new BoatError(404, "missing", "get"); };
  const made = await m.run(["coordinator", "new", "--mode", "cloud", "--harness", "claude", "--name", "Test ship", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const { id } = JSON.parse(made.stdout);
  const typo = await m.run(["coordinator", "restart", id, "--account", "typo"]);
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /no account named typo/);
  const result = await m.run(["coordinator", "restart", "TEST ship", "--wait", "--account", "anthropic", "--account", "openai", "--ttl", "90", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const restarted = JSON.parse(result.stdout);
  assert.equal(restarted.id, id);
  assert.deepEqual(restarted.cloud.accounts, ["anthropic", "openai"]);
  assert.equal(restarted.cloud.ttlMinutes, 90);
  assert.equal(restarted.cloud.sandboxId, "bx_2");
  const again = await m.run(["coordinator", "restart", id, "--wait"]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`Test ship.*coord-${id}.*bx_3`));
  const background = await m.run(["coordinator", "restart", id]);
  assert.equal(background.code, 0, background.stderr);
  assert.match(background.stdout, /restarting/i);
  assert.match((await m.run(["coordinator", "restart", id, "--ttl", "1441"])).stderr, /--ttl/);
});

test("compaction CLI launch and live updates reach the remote home box", async (t) => {
  const home = await homeBox();
  const m = mac(home.ui.url);
  t.after(async () => { m.cleanup(); await home.close(); });
  let launch;
  home.fleet.launch = async (opts) => {
    launch = [opts.turnEndCompactTokens, opts.hardCompactTokens];
    return { name: opts.name, id: "bx_test", harness: "claude", accounts: [], state: "ready" };
  };
  const start = await m.run(["launch", "small", "--agent", "claude", "--turn-end-compact-tokens", "240000", "--hard-compact-tokens", "310000"]);
  assert.equal(start.code, 0, start.stderr);
  assert.deepEqual(launch, [240000, 310000]);
  for (const flag of ["--hard-compact-tokens", "--turn-end-compact-tokens"]) {
    assert.notEqual((await m.run(["launch", "empty", "--agent", "claude", flag, ""])).code, 0);
  }
  home.boat.add("bx_test", "me-small");
  const update = await m.run(["compaction", "me-small", "--hard-compact-tokens", "275000"]);
  assert.equal(update.code, 0, update.stderr);
  assert.match(update.stdout, /275000/);
  assert.notEqual((await m.run(["compaction", "me-small", "--hard-compact-tokens", "bad"])).code, 0);
});
