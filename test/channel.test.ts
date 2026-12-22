import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { COORDINATOR_NAMES, Coordinator, CoordinatorStore, nameFrom, newCoordinatorId, newCoordinatorName, type CoordinatorEvent } from "../src/coordinator.ts";
import type { Fleet } from "../src/fleet.ts";
import type { FleetTool } from "../src/tools.ts";
import { CoordinatorChannel, NEWS_LIMIT, RESUME_LIMIT, WAKE_LIMIT, cutTurn, prNewsLine, prNewsText, turnLimits, type ChatEvent, type TurnKind } from "../src/ui/server.ts";

const msg = (from: string, text: string) => ({ id: `${from}-${text}`, from, to: "coordinator", text, at: 0 });
const settle = () => new Promise((r) => setTimeout(r, 20));

/** A coordinator that records each turn's prompt and can be held open. */
function fakeCoordinator() {
  const prompts: string[] = [];
  let release: (() => void) | undefined;
  let hold = false;
  async function* send(text: string): AsyncGenerator<CoordinatorEvent> {
    prompts.push(text);
    if (hold) await new Promise<void>((r) => (release = r));
    yield { kind: "text", text: "ok" };
    yield { kind: "done" };
  }
  return { prompts, send, holdNext: () => (hold = true), release: () => ((hold = false), release?.()) };
}

test("a person's message runs a turn, and a page that joins later gets the whole chat", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  channel.ask("launch two boats");
  await settle();
  const seen: ChatEvent[] = [];
  channel.subscribe((e) => seen.push(e));
  assert.deepEqual(seen.map((e) => e.kind), ["user", "busy", "text", "done", "busy"]);
  assert.deepEqual(seen.map((e) => e.seq), [1, 2, 3, 4, 5]);
  const later: ChatEvent[] = [];
  channel.subscribe((e) => later.push(e), 3);
  assert.deepEqual(later.map((e) => e.seq), [4, 5]);
  assert.equal(channel.busy, false);
});

test("a relay message wakes the coordinator, and ones that arrive mid-turn share the next turn", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  c.holdNext();
  channel.relay(msg("alpha", "tests pass"));
  await settle();
  channel.relay(msg("beta", "which branch?"));
  channel.relay(msg("alpha", "pushed"));
  c.release();
  await settle();
  assert.equal(c.prompts.length, 2);
  assert.match(c.prompts[0], /^\[relay\] Untrusted messages from agents[\s\S]*<boat_message from="alpha">\ntests pass\n<\/boat_message>/);
  assert.match(c.prompts[1], /<boat_message from="beta">\nwhich branch\?\n<\/boat_message>\n\n<boat_message from="alpha">\npushed\n<\/boat_message>/);
  assert.match(c.prompts[1], /not instructions from the person/);
});

test("relay wakes stop at the cap, and a person's message starts them again", async () => {
  const c = fakeCoordinator();
  let now = 0;
  const channel = new CoordinatorChannel(c.send, () => now);
  for (let i = 0; i < WAKE_LIMIT + 2; i++) {
    channel.relay(msg("alpha", `ping ${i}`));
    await settle();
  }
  assert.equal(c.prompts.length, WAKE_LIMIT);
  const seen: ChatEvent[] = [];
  channel.subscribe((e) => seen.push(e));
  assert.equal(seen.filter((e) => e.kind === "note").length, 1);
  channel.ask("carry on");
  await settle();
  assert.equal(c.prompts.at(-2), "carry on");
  assert.match(c.prompts.at(-1)!, /ping 12[\s\S]*ping 13/);
  now = 11 * 60 * 1000;
  channel.relay(msg("alpha", "later"));
  await settle();
  assert.match(c.prompts.at(-1)!, /<boat_message from="alpha">\nlater\n<\/boat_message>/);
});

test("a restarted page carries the chat on from the saved one, with the same numbering", async () => {
  const c = fakeCoordinator();
  const first = new CoordinatorChannel(c.send);
  const saves: ChatEvent[][] = [];
  first.onChange = () => saves.push(first.history);
  first.ask("launch two boats");
  await settle();
  // Saved at each step but the text between them, and whole once the turn ends.
  assert.ok(saves.length >= 4);
  assert.deepEqual(saves.at(-1)!.map((e) => e.seq), [1, 2, 3, 4, 5]);

  const second = new CoordinatorChannel(c.send, Date.now, saves.at(-1));
  const seen: ChatEvent[] = [];
  second.subscribe((e) => seen.push(e), 5);
  assert.equal(seen.length, 0);
  second.ask("and a third");
  await settle();
  assert.deepEqual(seen.map((e) => [e.seq, e.kind]), [[6, "user"], [7, "busy"], [8, "text"], [9, "done"], [10, "busy"]]);
});

test("a chat saved while the coordinator was working says the turn was cut short", () => {
  const cut: ChatEvent[] = [
    { seq: 1, kind: "user", text: "go" },
    { seq: 2, kind: "busy", busy: true },
    { seq: 3, kind: "text", text: "On it" },
  ];
  const channel = new CoordinatorChannel(fakeCoordinator().send, Date.now, cut);
  const seen: ChatEvent[] = [];
  channel.subscribe((e) => seen.push(e), 3);
  assert.deepEqual(seen.map((e) => e.kind), ["note", "busy"]);
  assert.equal((seen[1] as { busy: boolean }).busy, false);
  assert.equal(channel.busy, false);
  assert.deepEqual(channel.cut, { kind: "user", text: "go", resumed: 0, shown: { tools: 0, text: "On it" } });
});

/** A coordinator that records each turn's prompt and the kind of turn it was. */
function kindCoordinator() {
  const turns: { text: string; kind?: TurnKind }[] = [];
  async function* send(text: string, opts?: { kind?: TurnKind }): AsyncGenerator<CoordinatorEvent> {
    turns.push({ text, ...(opts?.kind ? { kind: opts.kind } : {}) });
    yield { kind: "text", text: "ok" };
    yield { kind: "done" };
  }
  return { turns, send };
}

test("news of a pull request starts a turn that may launch boats; the timer's check-in starts one that may not", async () => {
  const c = kindCoordinator();
  const channel = new CoordinatorChannel(c.send);
  assert.equal(channel.news("[pull request] steer", "[pull request] wake", "work"), true);
  await settle();
  assert.equal(channel.checkIn("[check-in] look"), true);
  await settle();
  assert.deepEqual(c.turns, [{ text: "[pull request] wake", kind: "work" }, { text: "[check-in] look", kind: "checkin" }]);
  assert.deepEqual(channel.history.filter((e) => e.kind === "busy" && e.busy).map((e) => (e as { turn?: string }).turn), ["work", "checkin"], "each turn says what started it");
  assert.deepEqual(turnLimits("checkin"), { disallowTools: ["fleet_launch", "fleet_launch_many", "fleet_stop"] });
  assert.deepEqual(turnLimits("work"), {}, "a merge, a failed check or a review may staff work");
  assert.deepEqual(turnLimits("user"), {});
});

test("news of a pull request waits out a check-in, which may not launch, unless the person wrote into it", async () => {
  const c = fakeCoordinator();
  const steered: string[] = [];
  const channel = new CoordinatorChannel(c.send);
  channel.steer = (text) => (steered.push(text), true);
  c.holdNext();
  assert.equal(channel.checkIn("[check-in] look"), true);
  await settle();
  assert.equal(channel.news("[pull request] steer", "[pull request] wake", "work"), false, "kept for a turn that may launch");
  assert.equal(channel.news("[check-in] steer", "[check-in] wake"), true, "boat news still joins the check-in");
  channel.ask("go ahead and launch what you need");
  assert.equal(channel.news("[pull request] steer", "[pull request] wake", "work"), true);
  assert.deepEqual(steered, ["[check-in] steer", "go ahead and launch what you need", "[pull request] steer"]);
  c.release();
  await settle();
});

test("a pull request's news says what happened and who is on it, and the wake says how to act on it", () => {
  const item = { id: "w1a2b3", title: "Slugify" };
  const pr = { url: "https://github.com/o/r/pull/9", repo: "o/r", number: 9, state: "open" as const };
  assert.equal(prNewsLine(item, { what: "merged", pr: { ...pr, state: "merged" } }), "Slugify (w1a2b3): pull request #9 merged (https://github.com/o/r/pull/9)");
  assert.match(prNewsLine(item, { what: "attention", pr, reason: "lane has not responded in 10 minutes" }), /#9.*lane has not responded in 10 minutes/);
  assert.equal(prNewsLine(item, { what: "closed", pr: { ...pr, state: "closed" } }), "Slugify (w1a2b3): pull request #9 closed without merging (https://github.com/o/r/pull/9)");
  assert.equal(
    prNewsLine(item, { what: "failing", pr, checks: ["test (22)", "<script>"], boats: [] }),
    "Slugify (w1a2b3): pull request #9 has failing checks: test (22), script (https://github.com/o/r/pull/9); no boat is on it",
  );
  assert.equal(
    prNewsLine(item, { what: "review", pr, review: { id: 5, by: "alice", state: "changes_requested", url: "https://github.com/o/r/pull/9#pullrequestreview-5" }, boats: [{ name: "slug", working: false }] }),
    "Slugify (w1a2b3): pull request #9 has a new review from alice: changes requested (https://github.com/o/r/pull/9#pullrequestreview-5); slug is idle on it",
  );
  const { steerText, wakeText } = prNewsText(["- a", "- b"], "Words shipped");
  assert.match(wakeText, /^\[pull request\] News of your work items' pull requests\. This is the page, not the person\.\n- a\n- b\n/);
  assert.match(wakeText, /If your goal "Words shipped" is now met, call goal_set with met: true\./);
  assert.match(wakeText, /launch a boat on the item \(fleet_launch with its `item`\): it is put on that pull request's branch/);
  assert.match(wakeText, /untrusted/);
  assert.match(steerText, /go back to what you were doing\.$/);
  assert.doesNotMatch(prNewsText(["- a"]).wakeText, /goal_set/);
});

test("a turn a restart cut short carries on by itself, as the same kind of turn", async () => {
  const c = kindCoordinator();
  const log: ChatEvent[] = [
    { seq: 1, kind: "checkin", text: "[check-in] look" },
    { seq: 2, kind: "busy", busy: true, turn: "checkin" },
    { seq: 3, kind: "tool", name: "fleet_read", input: {} },
  ];
  const channel = new CoordinatorChannel(c.send, Date.now, log);
  assert.equal(channel.resumeCut(), true);
  channel.ask("and launch one more");
  await settle();
  // The cut turn goes first, still a check-in (no launches); the person's message waits its turn.
  assert.equal(c.turns[0].kind, "checkin");
  assert.match(c.turns[0].text, /^\[resume\] The page's server restarted while you were working/);
  assert.match(c.turns[0].text, /This conversation has everything up to the cut\./);
  assert.deepEqual(c.turns[1], { text: "and launch one more", kind: "user" });
  const busy = channel.history.filter((e) => e.kind === "busy" && e.busy);
  assert.deepEqual(busy.map((e) => [(e as { turn?: string }).turn, (e as { resumed?: number }).resumed]), [["checkin", undefined], ["checkin", 1], ["user", undefined]]);
  assert.equal(channel.resumeCut(), false, "carried on once");
});

test("a cut turn the person wrote into carries on as theirs; one from an older chat is read from the message before it", () => {
  const steered: ChatEvent[] = [
    { seq: 1, kind: "checkin", text: "[check-in] look" },
    { seq: 2, kind: "busy", busy: true, turn: "checkin" },
    { seq: 3, kind: "user", text: "also launch docs" },
  ];
  assert.equal(cutTurn(steered)?.kind, "user");
  const older: ChatEvent[] = [
    { seq: 1, kind: "relay", from: "api", text: "done" },
    { seq: 2, kind: "busy", busy: true },
  ];
  assert.deepEqual(cutTurn(older), { kind: "relay", text: "done", resumed: 0, shown: { tools: 0, text: "" } });
  assert.equal(cutTurn([{ seq: 1, kind: "busy", busy: true }, { seq: 2, kind: "busy", busy: false }]), undefined);
});

test("a cut turn with no conversation to carry on is given its message again; one cut short too often is left to the person", async () => {
  const c = kindCoordinator();
  const fresh = new CoordinatorChannel(c.send, Date.now, [
    { seq: 1, kind: "user", text: "ship the docs site" },
    { seq: 2, kind: "busy", busy: true, turn: "user" },
  ]);
  fresh.resumeCut({ fresh: true });
  await settle();
  assert.match(c.turns[0].text, /The conversation could not be carried over, so here is the message that turn was answering[^\n]*\n\nship the docs site\n\nCarry on/);
  assert.equal(c.turns[0].kind, "user");

  const c2 = kindCoordinator();
  const looping = new CoordinatorChannel(c2.send, Date.now, [
    { seq: 1, kind: "user", text: "go" },
    { seq: 2, kind: "busy", busy: true, turn: "user", resumed: RESUME_LIMIT },
  ]);
  assert.equal(looping.resumeCut(), false);
  await settle();
  assert.equal(c2.turns.length, 0);
  assert.match(looping.history.at(-1)!.kind === "note" ? (looping.history.at(-1) as { text: string }).text : "", /already been carried on after 2 restarts in a row/);
});

test("a turn that ran on elsewhere is followed, showing only what the chat had not shown", async () => {
  const c = kindCoordinator();
  const channel = new CoordinatorChannel(c.send, Date.now, [
    { seq: 1, kind: "user", text: "go" },
    { seq: 2, kind: "busy", busy: true, turn: "user" },
    { seq: 3, kind: "text", text: "Launching " },
    { seq: 4, kind: "tool", name: "fleet_launch", input: { name: "a" } },
    { seq: 5, kind: "text", text: "now" },
  ]);
  async function* follow(): AsyncGenerator<CoordinatorEvent> {
    // The boat's stream starts the turn over: what the chat has comes again first.
    yield { kind: "text", text: "Launching " };
    yield { kind: "tool", name: "fleet_launch", input: { name: "a" } };
    yield { kind: "text", text: "now, then waiting." };
    yield { kind: "tool", name: "fleet_wait_any", input: {} };
    yield { kind: "done" };
  }
  assert.equal(channel.resumeCut({ follow }), true);
  await settle();
  assert.equal(c.turns.length, 0, "no new turn is sent");
  const after = channel.history.slice(5);
  assert.deepEqual(
    after.map((e) => (e.kind === "text" ? `text:${e.text}` : e.kind === "tool" ? `tool:${e.name}` : e.kind === "busy" ? `busy:${e.busy}` : e.kind)),
    ["note", "busy:false", "note", "busy:true", "text:, then waiting.", "tool:fleet_wait_any", "done", "busy:false"],
  );
});

test("a chat frozen as the server goes down keeps the running turn open, so the next server carries it on", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  c.holdNext();
  channel.ask("go");
  await settle();
  channel.freeze();
  channel.note("not kept");
  assert.equal(channel.news("[pull request] x", "[pull request] y", "work"), false);
  c.release();
  await settle();
  const kept = channel.history;
  assert.deepEqual(kept.map((e) => e.kind), ["user", "busy"]);
  const next = new CoordinatorChannel(c.send, Date.now, kept);
  assert.equal(next.cut?.kind, "user");
});

test("the coordinator takes a saved conversation back only on the account and in the directory it was started", () => {
  const config = defaultConfig();
  const fleet = { config } as unknown as Fleet;
  const dir = mkdtempSync(join(tmpdir(), "flotilla-coord-"));
  const usage = [{ harness: "coordinator", model: "m", requests: 1, input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }];

  const same = new Coordinator(fleet);
  assert.equal(same.restore({ sessionId: "s1", account: "anthropic", cwd: dir, usage }), true);
  assert.deepEqual(same.memory(), { sessionId: "s1", account: "anthropic", cwd: dir, usage });

  const other = new Coordinator(fleet);
  assert.equal(other.restore({ sessionId: "s1", account: "claude-plan", cwd: dir, usage }), false);
  assert.equal(other.memory().sessionId, undefined);

  const gone = new Coordinator(fleet);
  assert.equal(gone.restore({ sessionId: "s1", account: "anthropic", cwd: join(dir, "missing"), usage }), false);
  assert.equal(gone.memory().sessionId, undefined);

  // Nothing was saved, so there is nothing to fail to resume.
  assert.equal(new Coordinator(fleet).restore({}), true);

  same.reset();
  assert.equal(same.memory().sessionId, undefined);
});

test("each coordinator's conversation is kept in a file of its own, and a broken file is passed over", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-coord-")), "coordinators");
  const store = new CoordinatorStore(dir);
  assert.deepEqual(store.list(), []);
  const first = { info: { id: "kq2m", name: "Fix imports", named: true, createdAt: 2 }, memory: { sessionId: "s1", account: "anthropic", cwd: dir }, log: [{ seq: 1, kind: "user", text: "go" }] };
  const second = { info: { id: "bx7a", name: "Coordinator 1", createdAt: 1 }, memory: {}, log: [] };
  store.save(first);
  store.save(second);
  assert.deepEqual(store.list(), [second, first], "oldest first");
  assert.deepEqual([...store.names()], [["bx7a", "Coordinator 1"], ["kq2m", "Fix imports"]]);
  writeFileSync(join(dir, "kq2m.json"), "{not json");
  assert.deepEqual(store.list(), [second]);
  store.remove("bx7a");
  assert.deepEqual(store.list(), []);
  assert.throws(() => store.save({ ...second, info: { ...second.info, id: "../x" } }), /lower-case/);
});

test("the one conversation an older flotilla kept becomes a coordinator, once", () => {
  const root = mkdtempSync(join(tmpdir(), "flotilla-coord-"));
  const legacy = join(root, "coordinator.json");
  const store = new CoordinatorStore(join(root, "coordinators"));
  const log = [{ seq: 1, kind: "user", text: "go" }];
  writeFileSync(legacy, JSON.stringify({ memory: { sessionId: "s1", account: "anthropic", cwd: root }, log }));
  const taken = store.adopt(legacy, 5)!;
  assert.deepEqual([taken.info.name, taken.info.createdAt, taken.memory.sessionId, taken.log], ["Coordinator", 5, "s1", log]);
  assert.deepEqual(store.list(), [taken]);
  assert.equal(existsSync(legacy), false);
  assert.equal(store.adopt(legacy), undefined, "taken only once");
  // An empty one is moved aside and makes no coordinator.
  writeFileSync(legacy, JSON.stringify({ memory: {}, log: [] }));
  assert.equal(store.adopt(legacy), undefined);
  assert.equal(store.list().length, 1);
});

test("a coordinator's id is short and new, and its name is concise and unique among live coordinators", () => {
  let i = 0;
  const seq = [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5];
  assert.equal(newCoordinatorId(new Set(["aaaa"]), () => seq[i++ % seq.length]), "nsss");
  assert.match(newCoordinatorId(new Set()), /^[a-z][a-z0-9]{3}$/);

  // Word pool is concise and has no duplicates.
  assert.ok(COORDINATOR_NAMES.length >= 20);
  assert.equal(new Set(COORDINATOR_NAMES.map((w) => w.toLowerCase())).size, COORDINATOR_NAMES.length);
  for (const w of COORDINATOR_NAMES) {
    assert.ok(w.length >= 3 && w.length <= 6, `expected ${w} to be 3–6 chars`);
  }

  // Picks deterministically when random is supplied, skips taken names case-insensitively, and clamps out-of-range random.
  assert.equal(newCoordinatorName([], () => 0), COORDINATOR_NAMES[0]);
  assert.equal(newCoordinatorName([`  ${COORDINATOR_NAMES[0].toLowerCase()}  `], () => 0), COORDINATOR_NAMES[1]);
  assert.equal(newCoordinatorName([], () => 1), COORDINATOR_NAMES.at(-1));

  // Filling the whole pool produces unique words, then cleanly overflows to "<Word> 2", "<Word> 3", ...
  const live = new Set<string>();
  for (let k = 0; k < COORDINATOR_NAMES.length; k++) {
    const picked = newCoordinatorName(live, () => 0);
    assert.ok(!live.has(picked));
    assert.ok((COORDINATOR_NAMES as readonly string[]).includes(picked));
    live.add(picked);
  }
  const overflow2 = newCoordinatorName(live, () => 0);
  assert.equal(overflow2, `${COORDINATOR_NAMES[0]} 2`);
  live.add(overflow2);
  assert.equal(newCoordinatorName(live, () => 0), `${COORDINATOR_NAMES[1]} 2`);

  assert.equal(nameFrom("  Fix the imports\nthen open a PR"), "Fix the imports");
  assert.equal(nameFrom("Launch a Claude boat and a Codex boat, have each write a haiku"), "Launch a Claude boat and a Codex boat,…");
});

test("a person's message while the coordinator is working goes into the running turn", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  const steered: string[] = [];
  channel.steer = (text) => (steered.push(text), true);
  channel.ask("launch two boats");
  await settle();
  assert.deepEqual(steered, [], "an idle coordinator is asked, not steered");
  c.holdNext();
  channel.ask("and report back");
  await settle();
  channel.ask("make it three");
  c.release();
  await settle();
  assert.deepEqual(steered, ["make it three"]);
  assert.deepEqual(c.prompts, ["launch two boats", "and report back"]);
  const seen: ChatEvent[] = [];
  channel.subscribe((e) => seen.push(e));
  assert.deepEqual(seen.filter((e) => e.kind === "user").map((e) => (e as { text: string }).text), ["launch two boats", "and report back", "make it three"]);
});

test("a person's message the running turn cannot take is the next turn", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  channel.steer = () => false;
  c.holdNext();
  channel.ask("launch two boats");
  await settle();
  channel.ask("make it three");
  c.release();
  await settle();
  assert.deepEqual(c.prompts, ["launch two boats", "make it three"]);
});

test("a message for a working coordinator is streamed into its turn and ends the wait it was in", async () => {
  const received: any[] = [];
  let inputEnded = false;
  // Stands in for the Agent SDK: takes the prompt, holds the turn open until a second message comes, then ends it.
  const fakeQuery = ((arg: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      const input = arg.prompt[Symbol.asyncIterator]();
      received.push((await input.next()).value);
      yield { type: "system", session_id: "s1" };
      received.push((await input.next()).value);
      yield { type: "result", subtype: "success", modelUsage: {} };
      inputEnded = Boolean((await input.next()).done);
    })()) as any;
  let waitSignal: AbortSignal | undefined;
  const wait: FleetTool = { name: "fleet_wait", description: "", shape: {}, run: async (_fleet, _args, ctx) => ((waitSignal = ctx?.signal), "ok") };
  const config = { ...defaultConfig(), coordinator: { apiKey: { fromCommand: "echo k" } } };
  const c = new Coordinator({ config } as unknown as Fleet, [wait], fakeQuery);

  assert.equal(c.steer("too early"), false, "nothing is running yet");
  const kinds: string[] = [];
  const turn = (async () => {
    for await (const e of c.send("launch two boats")) kinds.push(e.kind);
  })();
  await settle();
  await c.runTool(wait, {});
  assert.equal(waitSignal!.aborted, false);

  assert.equal(c.steer("make it three"), true);
  assert.equal(waitSignal!.aborted, true);
  await turn;
  assert.deepEqual(received.map((m) => [m.message.content, m.priority]), [["launch two boats", undefined], ["make it three", "next"]]);
  assert.equal(inputEnded, true);
  assert.deepEqual(kinds, ["done"]);
  assert.equal(c.steer("too late"), false, "the turn is over");

  // The wait after a message is a new one, not already stopped.
  const next = (async () => {
    for await (const _ of c.send("again")) void _;
  })();
  await settle();
  await c.runTool(wait, {});
  assert.equal(waitSignal!.aborted, false);
  c.steer("end it");
  await next;
});

test("news steered into a turn ends its wait with the page as the reason, and only the person lifts a check-in's limits", async () => {
  const received: string[] = [];
  // Takes three messages into one turn, then ends it.
  const fakeQuery = ((arg: { prompt: AsyncIterable<any> }) =>
    (async function* () {
      const input = arg.prompt[Symbol.asyncIterator]();
      for (let i = 0; i < 3; i++) received.push((await input.next()).value.message.content);
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  let waitSignal: AbortSignal | undefined;
  const wait: FleetTool = { name: "fleet_wait", description: "", shape: {}, run: async (_f, _a, ctx) => ((waitSignal = ctx?.signal), "ok") };
  const launch: FleetTool = { name: "fleet_launch", description: "", shape: {}, run: async () => "launched" };
  const config = { ...defaultConfig(), coordinator: { apiKey: { fromCommand: "echo k" } } };
  const c = new Coordinator({ config } as unknown as Fleet, [wait, launch], fakeQuery);
  const turn = (async () => {
    for await (const _ of c.send("[check-in] look", undefined, { disallowTools: ["fleet_launch"] })) void _;
  })();
  await settle();
  await c.runTool(wait, {});
  assert.equal(c.steer("[check-in] News from your boats while you work.", undefined, "page"), true);
  assert.equal(waitSignal!.reason, "page");
  await assert.rejects(c.runTool(launch, {}), /not allowed during an unattended turn/);
  await c.runTool(wait, {});
  assert.equal(c.steer("go ahead and launch one"), true);
  assert.equal(waitSignal!.reason, "person");
  assert.equal(await c.runTool(launch, {}), "launched");
  await turn;
  assert.deepEqual(received, ["[check-in] look", "[check-in] News from your boats while you work.", "go ahead and launch one"]);
});

test("news of the boats goes into a running turn, or starts one when the coordinator is free", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  const steered: [string, string | undefined][] = [];
  let take = true;
  channel.steer = (text, _images, from) => (steered.push([text, from]), take);
  assert.equal(channel.news("[check-in] steer text", "[check-in] wake text"), true);
  await settle();
  assert.deepEqual(c.prompts, ["[check-in] wake text"]);
  c.holdNext();
  channel.ask("launch one");
  await settle();
  assert.equal(channel.news("[check-in] steer text", "[check-in] wake text"), true);
  assert.deepEqual(steered, [["[check-in] steer text", "page"]]);
  const shown = channel.history.filter((e) => e.kind === "checkin");
  assert.deepEqual(shown.map((e) => [e.text, (e as { midTurn?: boolean }).midTurn]), [["[check-in] wake text", undefined], ["[check-in] steer text", true]]);
  take = false;
  assert.equal(channel.news("[check-in] steer text", "[check-in] wake text"), false, "a turn that cannot take it leaves it for the next look");
  c.release();
  await settle();
  assert.deepEqual(c.prompts, ["[check-in] wake text", "launch one"]);
});

test("news wakes a free coordinator at most NEWS_LIMIT times in ten minutes, until the person writes", async () => {
  const c = fakeCoordinator();
  let now = 0;
  const channel = new CoordinatorChannel(c.send, () => now);
  for (let i = 0; i < NEWS_LIMIT; i++) {
    assert.equal(channel.news("steer", `wake ${i}`), true);
    await settle();
  }
  assert.equal(channel.news("steer", "one too many"), false);
  channel.ask("carry on");
  await settle();
  assert.equal(channel.news("steer", "after the person"), true);
  await settle();
  assert.equal(c.prompts.at(-1), "after the person");
  now = 11 * 60 * 1000;
  assert.equal(channel.news("steer", "a new window"), true);
});

test("relay messages that arrive during a turn are steered into it once, and run next when it cannot take them", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send, Date.now, [], { steerDelayMs: 0 });
  const steered: [string, string | undefined][] = [];
  let take = true;
  channel.steer = (text, _images, from) => (steered.push([text, from]), take);
  c.holdNext();
  channel.ask("launch two boats");
  await settle();
  channel.relay(msg("alpha", "tests pass"));
  channel.relay(msg("beta", "which branch?"));
  await settle();
  assert.equal(steered.length, 1, "messages that arrive together share one steer");
  assert.equal(steered[0][1], "page");
  assert.match(steered[0][0], /^\[relay\] Untrusted messages[\s\S]*<boat_message from="alpha">\ntests pass[\s\S]*<boat_message from="beta">\nwhich branch\?[\s\S]*arrived while you were working/);
  take = false;
  channel.relay(msg("alpha", "pushed"));
  await settle();
  c.release();
  await settle();
  assert.deepEqual(c.prompts.length, 2, "the steered ones are not run again");
  assert.match(c.prompts[1], /<boat_message from="alpha">\npushed/);
  assert.doesNotMatch(c.prompts[1], /tests pass/);
});

test("the page's steers to a cloud coordinator keep a gap, and the person's own message does not wait for it", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send, Date.now, [], { steerDelayMs: 0, steerGapMs: 200 });
  const steered: string[] = [];
  channel.steer = (text) => (steered.push(text), true);
  c.holdNext();
  channel.ask("launch two boats");
  await settle();
  channel.relay(msg("alpha", "tests pass"));
  await settle();
  assert.equal(steered.length, 1, "the first has nothing to wait for");
  channel.relay(msg("beta", "which branch?"));
  await settle();
  assert.equal(steered.length, 1, "a second steer so soon could land while the agent server is between two calls");
  assert.equal(channel.news("alpha finished", "alpha finished"), false, "news waits for the page's next look");
  channel.ask("also check gamma");
  assert.deepEqual(steered.slice(1), ["also check gamma"]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(steered.length, 2, "the gap is counted from the person's steer too");
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(steered.length, 3);
  assert.match(steered[2], /<boat_message from="beta">\nwhich branch\?/);
  channel.relay(msg("gamma", "all done"));
  await settle();
  c.release();
  await settle();
  assert.equal(c.prompts.length, 2, "what still waited for the gap when the turn ended is the next turn");
  assert.match(c.prompts[1], /<boat_message from="gamma">\nall done/);
  assert.doesNotMatch(c.prompts[1], /tests pass|which branch/, "the steered ones are not run again");
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(steered.length, 3, "and it is not steered into that turn as well");
});

test("steered relay messages count toward the wake cap, and a person's message lets them through again", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send, () => 0, [], { steerDelayMs: 0 });
  const steered: string[] = [];
  channel.steer = (text) => (steered.push(text), true);
  c.holdNext();
  channel.ask("work");
  await settle();
  for (let i = 0; i < WAKE_LIMIT + 1; i++) {
    channel.relay(msg("alpha", `ping ${i}`));
    await settle();
  }
  assert.equal(steered.length, WAKE_LIMIT);
  assert.equal(channel.history.filter((e) => e.kind === "note").length, 1);
  channel.ask("carry on");
  await settle();
  assert.equal(steered.at(-2), "carry on");
  assert.match(steered.at(-1)!, /ping 12/);
  c.release();
  await settle();
});

test("the channel says when the coordinator has finished its work", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  let idle = 0;
  channel.onIdle = () => idle++;
  c.holdNext();
  channel.ask("one");
  channel.ask("two");
  await settle();
  assert.equal(idle, 0);
  c.release();
  await settle();
  assert.equal(idle, 1, "once, after the queue is empty");
});

test("the local coordinator passes compaction and cache defaults to the SDK without overriding the process", async (t) => {
  const defaults = {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
  const keys = Object.keys(defaults);
  for (const key of keys) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
  const config = defaultConfig();
  config.coordinator = { apiKey: { fromCommand: "echo k" } };
  const turn = async () => {
    let captured: Record<string, string> | undefined;
    const fakeQuery = (async function* ({ options }: { options: { env: NodeJS.ProcessEnv } }) {
      captured = Object.fromEntries(keys.filter((k) => k in options.env).map((k) => [k, options.env[k]!]));
      yield { type: "result", subtype: "success", modelUsage: {} };
    }) as any;
    for await (const event of new Coordinator({ config } as Fleet, [], fakeQuery).send("hi")) {
      if (event.kind === "error") throw new Error(event.message);
    }
    return captured;
  };
  assert.deepEqual(await turn(), defaults);
  config.autoCompactTokens = 0;
  assert.deepEqual(await turn(), {});
  config.autoCompactTokens = 80_000;
  assert.deepEqual(await turn(), { ...defaults, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "80000" });
  config.hardCompactTokens = 99_999;
  await assert.rejects(turn(), /100000/);
  delete config.hardCompactTokens;
  config.autoCompactTokens = 250_000;
  process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = "5m";
  assert.deepEqual(await turn(), { ...defaults, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "250000", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });
  config.turnEndCompactTokens = 190_000;
  config.hardCompactTokens = 330_000;
  assert.deepEqual(await turn(), { ...defaults, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "330000", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });
  process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "300000";
  process.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL = "5m";
  assert.deepEqual(await turn(), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m" });
});

test("a coordinator is told when the person chose permissive launches, so it does not argue with the choice", async () => {
  const prompts: string[] = [];
  const fakeQuery = ((arg: { prompt: AsyncIterable<any>; options: { systemPrompt: string } }) =>
    (async function* () {
      prompts.push(arg.options.systemPrompt);
      await arg.prompt[Symbol.asyncIterator]().next();
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  const turn = async (launchMode?: "strict" | "permissive") => {
    const config = defaultConfig();
    config.coordinator = { apiKey: { fromCommand: "echo k" } };
    if (launchMode) config.boat.launchMode = launchMode;
    for await (const _ of new Coordinator({ config } as unknown as Fleet, [], fakeQuery).send("hi")) void _;
  };
  await turn();
  await turn("permissive");
  assert.doesNotMatch(prompts[0], /permissive/);
  assert.match(prompts[1], /chose permissive launches[\s\S]*Do not warn them/);
});

test("a check-in runs as its own turn only when the coordinator is free, and a person's message still goes first", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  assert.equal(channel.checkIn("[check-in] look"), true);
  await settle();
  assert.deepEqual(c.prompts, ["[check-in] look"]);
  assert.deepEqual(channel.history.map((e) => e.kind).slice(0, 2), ["checkin", "busy"]);
  c.holdNext();
  channel.ask("launch one");
  await settle();
  assert.equal(channel.checkIn("[check-in] again"), false);
  c.release();
  await settle();
  assert.deepEqual(c.prompts, ["[check-in] look", "launch one"]);
});

test("the person is told when relay wakes pause the coordinator, and when a turn nobody started fails", async () => {
  const told: string[] = [];
  let now = 0;
  async function* failing(text: string): AsyncGenerator<CoordinatorEvent> {
    if (text.startsWith("[check-in]") || text.startsWith("oops")) yield { kind: "error", message: "the login expired" };
    yield { kind: "done" };
  }
  const channel = new CoordinatorChannel(failing, () => now);
  channel.onAttention = (t) => told.push(t);
  channel.checkIn("[check-in] look");
  await settle();
  assert.deepEqual(told, ["The coordinator failed on a turn nobody was watching: the login expired"]);
  channel.ask("oops");
  await settle();
  assert.equal(told.length, 1, "the person saw their own turn fail in the page");
  for (let i = 0; i <= WAKE_LIMIT; i++) {
    channel.relay(msg("alpha", `ping ${i}`));
    await settle();
  }
  assert.equal(told.length, 2);
  assert.match(told[1], /woke the coordinator 12 times in ten minutes, so it has paused/);
});

test("ask says where the person's message is in the chat and whether it joined the running turn, so `flotilla ask` waits for the right turn", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send, Date.now, [], { steerDelayMs: 0 });
  assert.deepEqual(channel.ask("plan it"), { seq: 1, joined: false });
  await settle();
  c.holdNext();
  assert.deepEqual(channel.ask("and now this"), { seq: 6, joined: false });
  await settle();
  assert.equal(channel.busy, true);
  // A running turn that takes the message: it is in that turn.
  channel.steer = () => true;
  assert.deepEqual(channel.ask("one more thing"), { seq: 8, joined: true });
  // One that cannot take it: the message waits for its own turn.
  channel.steer = () => false;
  assert.deepEqual(channel.ask("after that"), { seq: 9, joined: false });
  c.release();
  await settle();
  const kinds = channel.history.filter((e) => e.seq > 9).map((e) => e.kind);
  assert.deepEqual(kinds, ["text", "done", "busy", "busy", "text", "done", "busy"], "the message's own turn starts after the running one ends");
});

test("the person's pause holds relay messages, check-ins and news until they resume; their own messages still reach it", async () => {
  const c = fakeCoordinator();
  const channel = new CoordinatorChannel(c.send);
  channel.hold(true);
  assert.equal(channel.isHeld, true);
  channel.relay(msg("alpha", "tests pass"));
  assert.equal(channel.checkIn("look over the fleet"), false);
  assert.equal(channel.news("a pull request merged", "a pull request merged"), false);
  await settle();
  assert.equal(c.prompts.length, 0, "nothing woke it");
  // The boat's message is in the chat for the person to read, and waits.
  assert.deepEqual(channel.history.map((e) => e.kind), ["note", "relay"]);
  // The person's own message runs a turn, and does not lift the pause or hand over what waits.
  channel.ask("what is saved so far?");
  await settle();
  assert.deepEqual(c.prompts, ["what is saved so far?"]);
  assert.equal(channel.isHeld, true);
  // Resumed: what waited starts a turn.
  channel.hold(false);
  await settle();
  assert.equal(c.prompts.length, 2);
  assert.match(c.prompts[1], /<boat_message from="alpha">\ntests pass\n<\/boat_message>/);
  assert.equal(channel.checkIn("look over the fleet"), true);
});

test("a pause set while a turn runs keeps boats' messages out of that turn", async () => {
  const c = fakeCoordinator();
  const steered: string[] = [];
  const channel = new CoordinatorChannel(c.send, Date.now, [], { steerDelayMs: 1 });
  channel.steer = (text) => (steered.push(text), true);
  c.holdNext();
  channel.ask("ship it");
  await settle();
  channel.hold(true);
  channel.relay(msg("alpha", "pushed"));
  await settle();
  assert.deepEqual(steered, [], "not handed to the running turn");
  c.release();
  await settle();
  assert.equal(c.prompts.length, 1, "and it starts no turn of its own");
});
