import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fleetToolsFor } from "../src/tools.ts";
import { WorkStore, asRead, guardItem, prTruth } from "../src/work.ts";
import type { Fleet } from "../src/fleet.ts";

const freshPath = () => join(mkdtempSync(join(tmpdir(), "flotilla-work-")), "work.json");

test("work items are written to work.json and read back by another store on the same file", () => {
  const path = freshPath();
  let t = 1000;
  const a = new WorkStore(path, () => t);
  const [one, two] = a.add([{ title: "Checkout page", group: "Checkout", coordinator: "c1" }, { title: "Webhook handler", coordinator: "c1", notes: "needs stripe" }], "c1");
  assert.match(one.id, /^w[0-9a-f]{6}$/);
  assert.equal(one.state, "left");
  assert.equal(two.group, "Webhook handler", "the group defaults to the title");
  assert.deepEqual(one.history, [{ at: 1000, to: "left", by: "c1", why: "planned" }]);
  const b = new WorkStore(path, () => t);
  assert.deepEqual(b.list().map((i) => i.title), ["Checkout page", "Webhook handler"]);
  t = 2000;
  b.update(one.id, { state: "now", boats: ["api"] }, "flotilla", "api launched", { derived: true });
  // The first store sees the second's change: the file is re-read, not cached.
  const seen = a.get(one.id)!;
  assert.equal(seen.state, "now");
  assert.deepEqual(seen.boats, ["api"]);
  assert.deepEqual(seen.history.at(-1), { at: 2000, from: "left", to: "now", by: "flotilla", why: "api launched" });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).items.length, 2);
});

test("two processes adding and changing items at once keep every item and every change", async () => {
  const path = freshPath();
  const seed = new WorkStore(path).add([{ title: "shared" }])[0];
  const store = new URL("../src/work.ts", import.meta.url).href;
  const script = (tag: string) =>
    `const { WorkStore } = await import(${JSON.stringify(store)}); const s = new WorkStore(${JSON.stringify(path)});` +
    `for (let i = 0; i < 100; i++) { s.add([{ title: "${tag}" + i }]); s.update(${JSON.stringify(seed.id)}, { boats: ["${tag}" + i] }); }`;
  const { spawn } = await import("node:child_process");
  const run = (tag: string) =>
    new Promise<number>((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script(tag)], { stdio: "inherit" }).on("exit", (c) => resolve(c ?? 1)));
  assert.deepEqual(await Promise.all([run("a"), run("b")]), [0, 0]);
  const after = new WorkStore(path);
  assert.equal(after.list().length, 201);
  assert.equal(after.get(seed.id)!.boats.length, 200);
});

test("an item's branch and pull request stay on it, and an unchanged update writes nothing", () => {
  const store = new WorkStore(freshPath());
  const [i] = store.add([{ title: "x" }]);
  const pr = { url: "https://github.com/o/r/pull/7", repo: "o/r", number: 7, state: "open" as const, branch: "feat/x" };
  const after = store.update(i.id, { branch: "feat/x", repo: "o/r", pr });
  assert.deepEqual(after.pr, pr);
  const again = store.update(i.id, { branch: "feat/x", pr });
  assert.equal(again.updatedAt, after.updatedAt);
  assert.equal(again.history.length, 1);
});

test("a bad state or empty title is refused", () => {
  const store = new WorkStore(freshPath());
  assert.throws(() => store.add([{ title: " " }]), /needs a title/);
  const [i] = store.add([{ title: "x" }]);
  assert.throws(() => store.update(i.id, { state: "finished" as any }), /state must be one of/);
  assert.throws(() => store.update("wnope", { state: "done" }), /no work item wnope/);
});

test("a coordinator may change its own items and those no coordinator has, not another's", () => {
  const store = new WorkStore(freshPath());
  const [mine, theirs, loose] = [...store.add([{ title: "a", coordinator: "c1" }]), ...store.add([{ title: "b", coordinator: "c2" }]), ...store.add([{ title: "c" }])];
  assert.equal(guardItem(store, mine.id, "c1").id, mine.id);
  assert.equal(guardItem(store, loose.id, "c1").id, loose.id);
  assert.throws(() => guardItem(store, theirs.id, "c1"), /another coordinator's work item \(c2\)/);
  assert.equal(guardItem(store, theirs.id).id, theirs.id, "the person may change any");
});

test("work tools: a coordinator records its plan, lists its own items and updates them, and is refused another's", async () => {
  const store = new WorkStore(freshPath());
  const fleet = { work: store } as unknown as Fleet;
  const tools = fleetToolsFor();
  const tool = (n: string) => tools.find((t) => t.name === n)!;
  const made = (await tool("work_add").run(fleet, { items: [{ title: "Checkout page", group: "Checkout" }, { title: "Ship it", group: "Goal" }] }, { coordinator: "c1" })) as any[];
  assert.deepEqual(made.map((i) => [i.state, i.coordinator]), [["left", "c1"], ["left", "c1"]]);
  store.add([{ title: "other's", coordinator: "c2" }]);
  const listed = (await tool("work_list").run(fleet, {}, { coordinator: "c1" })) as any[];
  assert.deepEqual(listed.map((i) => [i.title, i.coordinator]), [["Checkout page", "you"], ["Ship it", "you"]]);
  assert.equal(((await tool("work_list").run(fleet, { all: true }, { coordinator: "c1" })) as any[]).length, 3);
  const updated = (await tool("work_update").run(fleet, { id: made[0].id, state: "done", why: "no PR needed" }, { coordinator: "c1" })) as any;
  assert.equal(updated.state, "done");
  assert.deepEqual(updated.history.at(-1).by, "c1");
  const other = store.list({ coordinator: "c2" })[0];
  await assert.rejects(tool("work_update").run(fleet, { id: other.id, state: "done" }, { coordinator: "c1" }), /another coordinator's/);
});

test("the page lists, adds, changes and removes work items", async () => {
  const { serveUi } = await import("../src/ui/server.ts");
  const { defaultConfig } = await import("../src/config.ts");
  const store = new WorkStore(freshPath());
  const ui = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {}, work: store, catalog: async () => ({}) as any });
  try {
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(ui.url + path, { method, headers: { "content-type": "application/json", "x-flotilla": "1" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const made = await call("POST", "/api/work", { items: [{ title: "Checkout", coordinator: "c1" }, { title: "Docs" }] });
    assert.equal(made.status, 200);
    assert.equal(made.body.items.length, 2);
    const id = made.body.items[0].id;
    assert.deepEqual((await call("GET", "/api/work?coordinator=c1")).body.items.map((i: any) => i.title), ["Checkout"]);
    const changed = await call("POST", `/api/work/${id}`, { state: "you", why: "needs a look" });
    assert.equal(changed.body.state, "you");
    assert.deepEqual(changed.body.history.at(-1).by, "person");
    assert.equal((await call("POST", `/api/work/${id}`, { state: "finished" })).status, 400);
    assert.equal((await call("POST", "/api/work/wnope00", { state: "done" })).status, 404);
    assert.equal((await call("GET", "/api/work?state=bad")).status, 400);
    assert.equal((await call("DELETE", `/api/work/${id}`)).status, 200);
    assert.equal(store.list().length, 1);
  } finally {
    await ui.close();
  }
});

test("an item names the items it waits for; one that is not there, or itself, is refused", () => {
  const store = new WorkStore(freshPath());
  const [a] = store.add([{ title: "Nightly diff" }]);
  const [b] = store.add([{ title: "Validated end to end", after: [a.id, a.id] }]);
  assert.deepEqual(b.after, [a.id], "each once");
  assert.equal(a.after, undefined);
  assert.throws(() => store.add([{ title: "x", after: ["wnope00"] }]), /after names no work item wnope00/);
  assert.throws(() => store.update(b.id, { after: [b.id] }), /cannot wait for itself/);
  assert.deepEqual(store.update(b.id, { after: [] }).after, []);
  assert.deepEqual(new WorkStore(store.path).get(b.id)!.after, []);
  assert.equal(store.update(a.id, { state: "waiting" }, "c1", "parked").state, "waiting");
});

test("as read: a failing check on an item a coordinator has is waiting; ready for review moves a waiting item to the person", () => {
  const pr = (extra = {}) => ({ url: "https://github.com/o/r/pull/4", repo: "o/r", number: 4, state: "open" as const, ...extra });
  const item = (state: "left" | "now" | "waiting" | "you" | "done", p: ReturnType<typeof pr>, coordinator?: string) => ({ state, pr: p, ...(coordinator ? { coordinator } : {}) });
  assert.deepEqual(prTruth(item("left", pr({ checks: "failing" }), "c1")), { state: "waiting", why: "pull request #4 has a failing check", at: undefined });
  assert.equal(prTruth(item("left", pr({ checks: "failing" })))?.state, "you", "no coordinator to fix it");
  assert.equal(prTruth(item("left", pr({ checks: "failing" }), "c1"), true)?.state, "now", "a boat is working on it");
  assert.equal(prTruth(item("waiting", pr({ checks: "failing" }), "c1")), undefined);
  assert.equal(prTruth(item("waiting", pr({ checks: "green" }), "c1"))?.state, "you");
  assert.equal(prTruth(item("waiting", pr({ automerge: true, checks: "pending" }), "c1"))?.state, "now");
  assert.equal(prTruth(item("you", pr({ checks: "failing" }), "c1")), undefined, "a boat's ask stays the person's");
  const store = new WorkStore(freshPath());
  const [w] = store.add([{ title: "Parked", coordinator: "c1", state: "waiting" }], "c1");
  assert.equal(asRead(w).state, "waiting", "no pull request says nothing against it");
});
