import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultConfig, saveConfig } from "../src/config.ts";
import { COORDINATOR_NAMES, CoordinatorStore } from "../src/coordinator.ts";
import type { BoatInfo, Fleet } from "../src/fleet.ts";
import type { Glance } from "../src/checkin.ts";
import type { RelayMessage } from "../src/relay/hub.ts";
import { serveUi } from "../src/ui/server.ts";

const settle = () => new Promise((r) => setTimeout(r, 25));

/** Stands in for the Agent SDK: each turn records its prompt and holds until released. */
function holdingQuery() {
  const prompts: string[] = [];
  /** Messages handed to a turn while it ran. */
  const steered: string[] = [];
  const gates: (() => void)[] = [];
  const run = ((arg: { prompt: AsyncIterable<any> }) =>
    (async function* () {
      const input = arg.prompt[Symbol.asyncIterator]();
      prompts.push((await input.next()).value.message.content);
      void (async () => {
        for (let n = await input.next(); !n.done; n = await input.next()) steered.push(n.value.message.content);
      })();
      yield { type: "system", session_id: `s${prompts.length}` };
      await new Promise<void>((r) => gates.push(r));
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  return { prompts, steered, run, release: () => gates.splice(0).forEach((g) => g()) };
}

/** Boats in memory, each with the coordinator it works for. */
function boatFleet() {
  const config = { ...defaultConfig(), coordinator: { apiKey: { fromCommand: "echo k" } } };
  const boats: BoatInfo[] = [];
  const launched: any[] = [];
  const fleet = {
    config,
    hooks: {},
    list: async () => boats.map((b) => ({ ...b })),
    find: async (name: string) => boats.find((b) => b.name === name) ?? Promise.reject(new Error(`no boat named ${name}`)),
    history: async () => [],
    check: async (o: any) => ({ plan: { harness: o.harness, model: o.model }, accounts: [] }),
    launch: async (o: any) => {
      launched.push(o);
      boats.push({ id: `bx_${o.name}`, name: o.name, state: "idle", harness: o.harness, accounts: [], coordinator: o.coordinator });
      return boats.at(-1);
    },
    assign: async (name: string, coordinator?: string) => {
      if (!boats.some((b) => b.name === name)) throw new Error(`no boat named ${name}`);
      const moving = boats.filter((b) => (b.name === name || b.parent === name) && b.coordinator !== coordinator);
      for (const b of moving) b.coordinator = coordinator;
      return moving.map((b) => b.name);
    },
    release: async (coordinator: string) => {
      const theirs = boats.filter((b) => b.coordinator === coordinator);
      for (const b of theirs) b.coordinator = undefined;
      return theirs.map((b) => b.name);
    },
  };
  const add = (name: string, coordinator?: string) => boats.push({ id: `bx_${name}`, name, state: "running", harness: "claude", accounts: [], coordinator });
  return { fleet: fleet as unknown as Fleet, boats, launched, add };
}

function fakeHub() {
  const listeners = new Set<(m: RelayMessage) => void>();
  return {
    hub: { status: async () => ({ up: true }), recent: async () => [], onMessage: (fn: (m: RelayMessage) => void) => (listeners.add(fn), () => listeners.delete(fn)) },
    say: (from: string, text: string) => listeners.forEach((fn) => fn({ id: `${from}-${text}`, from, to: "coordinator", text, at: 0 })),
  };
}

async function page(opts: Partial<Parameters<typeof serveUi>[1]> = {}) {
  const f = boatFleet();
  const q = holdingQuery();
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-coords-")), "coordinators");
  const ui = await serveUi(f.fleet, { port: 0, saveConfig: () => {}, coordinators: dir, runCoordinator: q.run, ...opts });
  const post = async (path: string, body: unknown = {}) => {
    const res = await fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const list = async () => ((await (await fetch(`${ui.url}/api/coordinators`)).json()) as any).coordinators as any[];
  /** What a page opening this coordinator's chat is sent. */
  const chat = async (id: string) => {
    const stop = new AbortController();
    const res = await fetch(`${ui.url}/api/coordinators/${id}/stream`, { signal: stop.signal });
    const reader = res.body!.getReader();
    setTimeout(() => stop.abort(), 60);
    let text = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    } catch {
      // Aborted: everything kept was sent at once.
    }
    return text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  };
  return { ...f, q, ui, dir, post, list, chat };
}

test("coordinators run side by side with concise unique names, keep them across messages, and each is kept in its own file", async () => {
  const p = await page();
  try {
    const [first] = await p.list();
    assert.ok((COORDINATOR_NAMES as readonly string[]).includes(first.name), `unexpected initial name: ${first.name}`);
    assert.match(first.id, /^[a-z][a-z0-9]{3}$/);
    const made = await p.post("/api/coordinators", {});
    assert.equal(made.status, 200);
    assert.equal(made.body.coordinators.length, 2);
    const second = made.body.created;
    assert.ok((COORDINATOR_NAMES as readonly string[]).includes(second.name), `unexpected second name: ${second.name}`);
    assert.notEqual(second.name, first.name);
    assert.notEqual(second.id, first.id);

    // Sending a long first message does NOT overwrite the concise coordinator name.
    assert.equal((await p.post(`/api/coordinators/${first.id}/ask`, { text: "Fix the import pipeline\nand open a PR" })).body.name, first.name);
    await p.post(`/api/coordinators/${second.id}/ask`, { text: "Review open PRs" });
    await settle();
    // Both work at once: one does not wait for the other.
    assert.deepEqual((await p.list()).map((c) => [c.name, c.busy]), [[first.name, true], [second.name, true]]);
    assert.deepEqual(p.q.prompts, ["Fix the import pipeline\nand open a PR", "Review open PRs"]);
    assert.equal((await p.post(`/api/coordinators/${first.id}/close`)).status, 409, "a working coordinator is not closed");
    p.q.release();
    await settle();
    assert.deepEqual((await p.list()).map((c) => c.busy), [false, false]);
    assert.deepEqual((await p.chat(second.id)).filter((e) => e.kind === "user").map((e) => e.text), ["Review open PRs"]);

    // Manual rename still works.
    assert.equal((await p.post(`/api/coordinators/${second.id}/rename`, { name: "PR review" })).body.name, "PR review");
    assert.equal((await p.post(`/api/coordinators/${second.id}/rename`, { name: " " })).status, 400);
    assert.equal((await p.post("/api/coordinators/nope/ask", { text: "hi" })).status, 404);
    assert.deepEqual(readdirSync(p.dir).sort(), [`${first.id}.json`, `${second.id}.json`].sort());

    // A restarted page brings every coordinator back, under its name and id.
    await p.ui.close();
    const again = await serveUi(p.fleet, { port: 0, saveConfig: () => {}, coordinators: p.dir, runCoordinator: p.q.run });
    try {
      const back = ((await (await fetch(`${again.url}/api/coordinators`)).json()) as any).coordinators;
      assert.deepEqual(back.map((c: any) => [c.id, c.name]), [[first.id, first.name], [second.id, "PR review"]]);
    } finally {
      await again.close();
    }
  } finally {
    await p.ui.close();
  }
});

test("existing coordinators with old long names keep working alongside new concise names and overflow cleanly", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-legacy-names-")), "coordinators");
  const store = new CoordinatorStore(dir);
  const oldLong = "Launch a Claude boat and a Codex boat, have each write a haiku";
  store.save({ info: { id: "s8vn", name: oldLong, named: true, createdAt: 1 }, memory: {}, log: [] });
  store.save({ info: { id: "kq2m", name: "Coordinator 1", named: false, createdAt: 2 }, memory: {}, log: [] });

  const p = await page({ coordinators: dir });
  try {
    p.add("alpha", "s8vn");
    const listed = await p.list();
    assert.deepEqual(listed.map((c) => [c.id, c.name]), [["s8vn", oldLong], ["kq2m", "Coordinator 1"]]);

    // Existing coordinators keep their ids, boat ownership, and old names even when messaged.
    const askOld = await p.post("/api/coordinators/kq2m/ask", { text: "Very long prompt that should not overwrite an existing coordinator name" });
    assert.equal(askOld.status, 200);
    assert.equal(askOld.body.name, "Coordinator 1");
    p.q.release();
    await settle();
    assert.equal((await p.post("/api/boats/alpha/coordinator", { coordinator: "s8vn" })).status, 200);

    // Creating more coordinators than the base word pool yields unique short names and unique 4-char ids.
    const createdNames: string[] = [];
    for (let i = 0; i < COORDINATOR_NAMES.length + 2; i++) {
      const res = await p.post("/api/coordinators", {});
      assert.equal(res.status, 200);
      assert.match(res.body.created.id, /^[a-z][a-z0-9]{3}$/);
      createdNames.push(res.body.created.name);
    }
    assert.equal(new Set(createdNames.map((n) => n.toLowerCase())).size, createdNames.length);
    assert.ok(createdNames.some((n) => / 2$/.test(n)), "overflow names get a numbered suffix");
  } finally {
    p.q.release();
    await p.ui.close();
  }
});

test("a boat's relay message wakes the coordinator it works for; one with none wakes the coordinator last written to", async () => {
  const relay = fakeHub();
  const p = await page({ relay: relay.hub });
  try {
    const [a] = await p.list();
    const b = (await p.post("/api/coordinators", { name: "B" })).body.created;
    p.add("a1", a.id);
    p.add("b1", b.id);
    p.add("loose");
    relay.say("b1", "tests pass");
    relay.say("a1", "which branch?");
    await settle();
    const relayed = async (id: string) => (await p.chat(id)).filter((e) => e.kind === "relay").map((e) => `${e.from}: ${e.text}`);
    assert.deepEqual(await relayed(a.id), ["a1: which branch?"]);
    assert.deepEqual(await relayed(b.id), ["b1: tests pass"]);
    p.q.release();
    await settle();
    await p.post(`/api/coordinators/${a.id}/ask`, { text: "carry on" });
    p.q.release();
    await settle();
    relay.say("loose", "anyone?");
    await settle();
    assert.deepEqual(await relayed(a.id), ["a1: which branch?", "loose: anyone?"]);
  } finally {
    p.q.release();
    await p.ui.close();
  }
});

test("each coordinator's check-in looks at its own boats only", async () => {
  const glanced: string[][] = [];
  const p = await page({
    glance: async (boats) => (glanced.push(boats.map((b) => b.name)), boats.map((b) => ({ name: b.name, events: 3, working: true, failed: false }))),
  });
  try {
    const [a] = await p.list();
    const b = (await p.post("/api/coordinators", { name: "B" })).body.created;
    p.add("a1", a.id);
    p.add("a2", a.id);
    p.add("b1", b.id);
    p.add("loose");
    await p.ui.checkIn();
    assert.deepEqual(glanced, [["a1", "a2"], ["b1"]]);
    await settle();
    assert.equal(p.q.prompts.length, 2);
    assert.match(p.q.prompts[0], /^\[check-in\][\s\S]*- a1: working[\s\S]*- a2: working/);
    assert.doesNotMatch(p.q.prompts[0], /b1|loose/);
    assert.match(p.q.prompts[1], /- b1: working/);
    // Busy coordinators get no second check-in turn, and nothing that cannot wait happened.
    await p.ui.checkIn();
    assert.equal(p.q.prompts.length, 2);
    assert.deepEqual(p.q.steered, []);
    assert.deepEqual(glanced.slice(2), [["a1", "a2"], ["b1"]]);
  } finally {
    p.q.release();
    await p.ui.close();
  }
});

test("a working coordinator hears at once when one of its boats ends, and a check-in it missed runs when it is free", async () => {
  const state: Record<string, Partial<Glance>> = { a1: { events: 3, working: true }, a2: { events: 3, working: true }, b1: { events: 3, working: true } };
  const p = await page({ glance: async (boats) => boats.map((b) => ({ name: b.name, failed: false, events: 0, working: false, ...state[b.name] })) });
  try {
    const [a] = await p.list();
    const b = (await p.post("/api/coordinators", { name: "B" })).body.created;
    p.add("a1", a.id);
    p.add("a2", a.id);
    p.add("b1", b.id);
    await p.ui.checkIn();
    await settle();
    assert.equal(p.q.prompts.length, 2);
    // a1 finishes and a2 only moves along while A is still in its turn.
    state.a1 = { events: 6, working: false, status: "done", reason: "Opened PR #9." };
    state.a2 = { events: 5, working: true };
    await p.ui.watch();
    await settle();
    assert.equal(p.q.steered.length, 1, "B heard nothing; none of its boats ended");
    assert.match(p.q.steered[0], /^\[check-in\] News from your boats while you work[\s\S]*- a1: finished: Opened PR #9\./);
    assert.doesNotMatch(p.q.steered[0], /a2|b1/);
    assert.ok((await p.chat(a.id)).some((e) => e.kind === "checkin" && e.midTurn), "the page shows it arrived mid-turn");
    // The full look while A works is missed, and taken when A is free.
    await p.ui.checkIn();
    await settle();
    assert.equal(p.q.prompts.length, 2);
    p.q.release();
    await settle();
    assert.equal(p.q.prompts.length, 3, "A catches up; nothing moved on B's boat");
    assert.match(p.q.prompts[2], /^\[check-in\] The page's 10-minute look[\s\S]*- a2: working \(2 new events\)\nNothing new on: a1\./);
  } finally {
    p.q.release();
    await p.ui.close();
  }
});

test("a boat's relay message reaches a coordinator in the middle of a turn", async () => {
  const relay = fakeHub();
  const p = await page({ relay: relay.hub, steerDelayMs: 0 });
  try {
    const [a] = await p.list();
    p.add("a1", a.id);
    await p.post(`/api/coordinators/${a.id}/ask`, { text: "fix the tests" });
    await settle();
    relay.say("a1", "which branch?");
    await settle();
    assert.equal(p.q.prompts.length, 1);
    assert.match(p.q.steered[0] ?? "", /^\[relay\][\s\S]*<boat_message from="a1">\nwhich branch\?/);
    p.q.release();
    await settle();
    assert.equal(p.q.prompts.length, 1, "not run again after the turn");
  } finally {
    p.q.release();
    await p.ui.close();
  }
});

test("the page launches a boat for a coordinator, moves boats between them, and closing one leaves its boats with none", async () => {
  const p = await page();
  try {
    const [a] = await p.list();
    const b = (await p.post("/api/coordinators", { name: "B" })).body.created;
    assert.equal((await p.post("/api/boats", { name: "x", harness: "claude", model: "m", coordinator: "nope" })).status, 400);
    assert.equal((await p.post("/api/boats", { name: "x", harness: "claude", model: "m", coordinator: a.id })).status, 202);
    await settle();
    assert.equal(p.launched[0].coordinator, a.id);
    assert.deepEqual(((await (await fetch(`${p.ui.url}/api/boats`)).json()) as any[]).map((x) => [x.name, x.coordinator]), [["x", a.id]]);

    assert.deepEqual((await p.post("/api/boats/x/coordinator", { coordinator: b.id })).body, { moved: ["x"], coordinator: b.id });
    assert.equal((await p.post("/api/boats/x/coordinator", { coordinator: "nope" })).status, 400);
    assert.equal((await p.post("/api/boats/missing/coordinator", { coordinator: b.id })).status, 400);

    const closed = await p.post(`/api/coordinators/${b.id}/close`);
    assert.deepEqual([closed.body.closed, closed.body.released, closed.body.coordinators.map((c: any) => c.id)], [b.id, ["x"], [a.id]]);
    assert.equal(p.boats[0].coordinator, undefined);
    assert.deepEqual(readdirSync(p.dir), [`${a.id}.json`]);
    // The last one closed gives way to a fresh one, so the page always has a coordinator to talk to.
    const last = await p.post(`/api/coordinators/${a.id}/close`);
    assert.equal(last.body.coordinators.length, 1);
    assert.notEqual(last.body.coordinators[0].id, a.id);
  } finally {
    await p.ui.close();
  }
});

test("each coordinator runs on its own account, and a new one starts on the last chosen", async () => {
  const p = await page();
  p.fleet.config.accounts.plan = { vendor: "anthropic", env: {}, claudeConfigDir: "~/.claude-plan" };
  try {
    const [a] = await p.list();
    const b = (await p.post("/api/coordinators", {})).body.created;
    const changed = await p.post(`/api/coordinators/${b.id}/account`, { account: "plan" });
    assert.deepEqual([changed.body.account, changed.body.kind], ["plan", "login"]);
    assert.equal((await p.post(`/api/coordinators/${b.id}/account`, { account: "google" })).status, 400);
    assert.deepEqual((await p.list()).map((c) => c.account), ["anthropic", "plan"]);
    assert.equal(p.fleet.config.coordinator?.account, "plan");
    assert.equal(p.fleet.config.coordinator?.apiKey, undefined);
    const c = (await p.post("/api/coordinators", {})).body.created;
    assert.equal(c.account, "plan");
    assert.equal(a.account, "anthropic");
  } finally {
    await p.ui.close();
  }
});

for (const args of [[], ["up", "--no-open"], ["ui"], ["ls"], ["tree", "--json"], ["open", "ls"], ["coordinator", "ls"]]) {
  test(`CLI: ${["flotilla", ...args].join(" ")} leaves a running page's live coordinator alone`, async () => {
    const p = await page();
    const home = dirname(p.dir);
    try {
      const [first] = await p.list();
      await p.post(`/api/coordinators/${first.id}/ask`, { text: "keep working" });
      assert.equal((await p.list())[0].busy, true);
      assert.deepEqual(p.q.prompts, ["keep working"]);
      const file = join(p.dir, `${first.id}.json`);
      const before = readFileSync(file, "utf8");
      const inode = statSync(file).ino;
      const config = join(home, "config.json");
      saveConfig(defaultConfig(), config);
      const probe = new URL("./fixtures/seat-probe.ts", import.meta.url).href;
      const cli = fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url));
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--import", probe, cli, ...args], {
        cwd: home,
        timeout: 15_000,
        env: {
          HOME: home, USERPROFILE: home, PATH: home, BOAT_API_KEY: "test",
          FLOTILLA_PORT: new URL(p.ui.url).port, FLOTILLA_CONFIG: config, FLOTILLA_COORDINATORS: p.dir,
        },
      });
      if (!args.length || args[0] === "up" || args[0] === "ui") {
        assert.equal(stdout, "");
        assert.ok(stderr.includes(`flotilla is already running at ${p.ui.url}${args.length ? "" : "; opening it"}.`), stderr);
      }
      assert.deepEqual({
        calls: stderr.match(/seat probe: \w+/g) ?? [],
        resumed: stderr.includes("carrying on the turn the restart cut short"),
        rewritten: statSync(file).ino !== inode || readFileSync(file, "utf8") !== before,
      }, { calls: [], resumed: false, rewritten: false }, stderr);
      assert.deepEqual(readdirSync(p.dir), [`${first.id}.json`]);
      assert.equal((await p.list())[0].busy, true);
      assert.deepEqual(p.q.prompts, ["keep working"]);
      assert.deepEqual(p.q.steered, []);
    } finally {
      await p.ui.close();
      p.q.release();
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("an occupied port prevents legacy adoption, cloud follow and coordinator wake hooks", async () => {
  const owner = await page();
  const home = dirname(owner.dir);
  try {
    const legacy = join(home, "coordinator.json");
    writeFileSync(legacy, '{"log":[]}');
    const store = new CoordinatorStore(owner.dir);
    store.save({
      info: { id: "c123", name: "Cloud", createdAt: 1, cloud: { boat: "coord-c123", sandboxId: "bx_cloud" } },
      memory: { conversationId: "conversation" },
      log: [{ seq: 1, kind: "user", text: "keep working" }, { seq: 2, kind: "busy", busy: true, turn: "user" }],
    });
    const file = join(owner.dir, "c123.json");
    const before = readFileSync(file, "utf8");
    const { fleet } = boatFleet();
    const followed: string[] = [];
    fleet.turnState = async (name) => {
      followed.push(name);
      return { running: false, stuck: false, events: [] };
    };
    await assert.rejects(serveUi(fleet, {
      port: Number(new URL(owner.ui.url).port), coordinators: owner.dir, legacyCoordinator: legacy,
    }), { code: "EADDRINUSE" });
    assert.deepEqual({
      followed, migrated: !existsSync(legacy), rewritten: readFileSync(file, "utf8") !== before, wired: !!fleet.hooks.onNotice,
    }, { followed: [], migrated: false, rewritten: false, wired: false });
  } finally {
    await owner.ui.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the page binds before trying to save chats and releases the port if saving fails", async (t) => {
  const owner = await page();
  const home = dirname(owner.dir);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const port = Number(new URL(owner.ui.url).port);
  const file = join(home, "not-a-directory");
  writeFileSync(file, "");
  const start = () => serveUi(boatFleet().fleet, { port, coordinators: file });
  try {
    await assert.rejects(start(), { code: "EADDRINUSE" });
  } finally {
    await owner.ui.close();
  }
  await assert.rejects(start(), { code: "EEXIST" });
  const next = await serveUi(boatFleet().fleet, { port, coordinators: owner.dir });
  await next.close();
});

test("a restart of the page carries on the turn it cut short, and news of pull requests that had not reached the coordinator still does", async () => {
  const p = await page();
  let again: Awaited<ReturnType<typeof serveUi>> | undefined;
  try {
    const [first] = await p.list();
    await p.post(`/api/coordinators/${first.id}/ask`, { text: "ship the docs site" });
    await settle();
    assert.deepEqual(p.q.prompts, ["ship the docs site"]);
    await p.ui.close();
    const file = join(p.dir, `${first.id}.json`);
    const kept = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(kept.log.filter((e: any) => e.kind === "busy").map((e: any) => [e.busy, e.turn]), [[true, "user"]], "the chat is kept with its turn still open");
    // News that had not reached it yet is kept with its chat.
    writeFileSync(file, JSON.stringify({ ...kept, pending: ["- Docs (wd0c5aa): pull request #9 has failing checks: test (https://github.com/o/r/pull/9); no boat is on it"] }));

    const q = holdingQuery();
    again = await serveUi(p.fleet, { port: 0, saveConfig: () => {}, coordinators: p.dir, runCoordinator: q.run, trackWork: { github: { pull: async () => undefined, pullForBranch: async () => undefined } }, workSyncMs: 20 });
    await settle();
    assert.equal(q.prompts.length, 1);
    assert.match(q.prompts[0], /^\[resume\] The page's server restarted while you were working/);
    assert.match(q.prompts[0], /This conversation has everything up to the cut\./);
    // The news waits for the carried-on turn, which takes it as it arrives.
    for (let i = 0; i < 50 && !q.steered.length; i++) await settle();
    assert.match(q.steered[0] ?? "", /^\[pull request\] News of your work items' pull requests[\s\S]*#9 has failing checks: test/);
    q.release();
    await settle();
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(after.pending, undefined, "delivered news is not kept");
    const busy = after.log.filter((e: any) => e.kind === "busy" && e.busy).map((e: any) => [e.turn, e.resumed]);
    assert.deepEqual(busy, [["user", undefined], ["user", 1]]);
    const version = (await (await fetch(`${again.url}/api/version`)).json()) as any;
    assert.ok(Date.parse(version.startedAt) > 0);
    // The commit it runs, which `flotilla cloud update` reads to know the new code is up.
    if (version.commit !== undefined) assert.match(version.commit, /^[0-9a-f]{40}$/);
    assert.deepEqual(version.busy, []);
  } finally {
    p.q.release();
    await again?.close();
    await p.ui.close();
  }
});

test("pausing a coordinator interrupts and keeps its own boats, stops none, and holds their messages until it is resumed", async () => {
  const relay = fakeHub();
  const p = await page({ relay: relay.hub });
  try {
    const [a] = await p.list();
    const b = (await p.post("/api/coordinators", { name: "B" })).body.created;
    const soon = new Date(Date.now() + 10 * 60_000).toISOString();
    const later = new Date(Date.now() + 5 * 3600_000).toISOString();
    p.add("a1", a.id);
    p.add("a2", a.id);
    p.add("b1", b.id);
    p.boats[0].expiresAt = soon;
    p.boats[1].expiresAt = later;
    p.boats[2].expiresAt = soon;
    const interrupted: string[] = [];
    const extended: [string, number][] = [];
    const stopped: string[] = [];
    Object.assign(p.fleet, {
      interrupt: async (name: string) => void interrupted.push(name),
      stop: async (name: string) => void stopped.push(name),
      boat: { extend: async (id: string, ttl: number) => void extended.push([id, ttl]) },
    });

    const paused = await p.post(`/api/coordinators/${a.id}/pause`);
    assert.equal(paused.status, 200);
    assert.equal(paused.body.paused, true);
    assert.deepEqual(paused.body.boats.map((x: any) => [x.name, x.interrupted, Boolean(x.keptUntil)]), [["a1", true, true], ["a2", true, false]]);
    assert.deepEqual(interrupted.sort(), ["a1", "a2"], "only its own boats");
    assert.deepEqual(extended, [["bx_a1", 3600]], "the one that would end within the hour is given an hour");
    assert.deepEqual(stopped, [], "no boat is stopped");
    assert.equal((await p.list()).find((c) => c.id === a.id).paused, true);
    assert.equal((await p.list()).find((c) => c.id === b.id).paused, undefined);

    // Its boat's message is kept in the chat and wakes nothing; the other coordinator's boat still wakes it.
    relay.say("a1", "all pushed");
    relay.say("b1", "tests pass");
    await settle();
    assert.equal(p.q.prompts.length, 1);
    assert.match(p.q.prompts[0], /tests pass/);
    assert.ok((await p.chat(a.id)).some((e) => e.kind === "relay" && e.text === "all pushed"));

    // The pause is kept with the coordinator, so a restart of the page does not lift it.
    const saved = new CoordinatorStore(p.dir).list().find((s) => s.info.id === a.id);
    assert.equal(typeof saved?.info.heldAt, "number");

    const resumed = await p.post(`/api/coordinators/${a.id}/resume`);
    assert.equal(resumed.body.resumed, true);
    assert.equal(resumed.body.paused, undefined);
    await settle();
    assert.equal(p.q.prompts.length, 2, "what waited reaches it");
    assert.match(p.q.prompts[1], /all pushed/);
    assert.equal((await p.post(`/api/coordinators/${a.id}/resume`)).body.resumed, false);
  } finally {
    p.q.release();
    await p.ui.close();
  }
});
