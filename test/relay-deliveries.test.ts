// A relay message the bridge has read is pending until Boat takes it: saved with
// the Relaycast cursor, sent again when Boat fails in a way that can clear, and
// delivered once by message ID, across restarts and sends whose outcome is unknown.
// Issue #11. Every service here is an in-memory fake.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoatError, normalizeEvent, type AgentEvent } from "../src/boat.ts";
import { STUCK_NOTE, type Fleet, type TurnState } from "../src/fleet.ts";
import { BRIDGE_LIMIT, attachRelay, reached, retryable, type DeliveryTiming } from "../src/relay/bridge.ts";
import { loadRelayState, memoryAgentIds, relayBatchDelivery, relayDelivery, saveRelayState, type RelayState } from "../src/relay/relaycast.ts";

const STATE: RelayState = { url: "https://relay.test/v1", workspaceId: "w", workspaceKey: "wk", coordinatorToken: "tok", since: 0 };
const TIMING: DeliveryTiming = { spacingMs: 20, checkMs: 15, watchMs: 2_000, retryMs: [30], retryForMs: 5_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(5);
  }
}

/** A Relaycast workspace event log in memory; the bridge polls it from its cursor. */
function fakeRelay() {
  const events: any[] = [];
  const dm = (from: string, to: string, text: string) =>
    events.push({ seq: events.length + 1, type: "dm.received", created_at: "2026-12-10T07:00:00.000Z", payload: { conversation_id: `${from}|${to}`, message: { id: `m${events.length + 1}`, agent_name: from, text } } });
  const fetchImpl = (async (url: string | URL) => {
    const u = new URL(String(url));
    const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    if (u.pathname.endsWith("/workspace/events")) return ok({ events: events.filter((e) => e.seq > Number(u.searchParams.get("since"))), next_since: events.length });
    if (u.pathname.endsWith("/dm/conversations/all")) return ok([...new Set(events.map((e) => e.payload.conversation_id))].map((id) => ({ id, participants: id.split("|") })));
    if (u.pathname.endsWith("/agents")) return ok({ token: "tok-boat" });
    return ok({});
  }) as typeof fetch;
  return { dm, fetchImpl };
}

/** How one send to Boat goes: it goes through; it fails before Boat takes it; or Boat takes it and the answer is lost. */
type Outcome = "ok" | "fails" | "lost";

/** One boat, `lead`, as Boat keeps it: every text that reached its conversation, whichever run of the bridge sent it. Flotilla's notes to other boats are let through and not kept. */
function fakeBoat() {
  const got: string[] = [];
  const events = (): AgentEvent[] =>
    got.flatMap((text, i) => [
      normalizeEvent({ id: `s${i}`, type: "steer", timestamp: 10 * i + 1, data: { message: text } }),
      normalizeEvent({ id: `r${i}`, type: "response", timestamp: 10 * i + 2, data: { content: "on it" } }),
    ]);
  /** The fleet as one run of the bridge sees it, its sends going as `plan` says (then "ok"). */
  const fleet = (plan: Outcome[] | (() => Outcome)) => {
    const tries: string[] = [];
    const notices: string[] = [];
    const next = () => (typeof plan === "function" ? plan() : (plan.shift() ?? "ok"));
    const f = {
      hooks: { onNotice: (_name: string, text: string) => notices.push(text) },
      list: async () => [{ name: "lead" }],
      tell: async (name: string, text: string) => {
        if (name !== "lead") return { how: "steered" as const };
        tries.push(text);
        const how = next();
        if (how === "fails") throw new BoatError(503, "upstream unavailable", "steer boat bx_1");
        got.push(text);
        if (how === "lost") throw new TypeError("fetch failed");
        return { how: "steered" as const };
      },
      turnState: async (): Promise<TurnState> => ({ running: false, stuck: false, events: events() }),
      interrupt: async () => {},
    } as unknown as Fleet;
    return { fleet: f, tries, notices };
  };
  return { got, fleet };
}

/** relay.json in memory: every save replaces it, and each is kept to look at. */
function fakeDisk(initial: RelayState = STATE) {
  const saves: RelayState[] = [];
  return {
    saves,
    save: (s: RelayState) => void saves.push(structuredClone(s)),
    get last(): RelayState {
      return saves.at(-1) ?? initial;
    },
  };
}

/** One run of the bridge (a process), from `state`, saving to `disk`. */
function run(fleet: Fleet, relay: ReturnType<typeof fakeRelay>, state: RelayState, disk: ReturnType<typeof fakeDisk>, timing = TIMING) {
  const lines: string[] = [];
  const r = attachRelay(fleet, structuredClone(state), relay.fetchImpl, disk.save, 1, Date.now, timing, memoryAgentIds());
  r.startBridge((l) => lines.push(l), 5);
  return { lines, stop: () => r.stop() };
}

const delivery = (id: string, from: string, text: string) => relayDelivery({ id, from, to: "lead", text, at: 0 });

test("issue #11: a send Boat fails is tried again, and a restart from the saved cursor delivers the message no second time", async () => {
  const relay = fakeRelay();
  const boat = fakeBoat();
  const disk = fakeDisk();
  relay.dm("alpha", "lead", "what is 2+2?");
  // Boat answers the first send with a temporary error, then recovers.
  const first = boat.fleet(["fails", "ok"]);
  const one = run(first.fleet, relay, STATE, disk);
  try {
    await until(() => boat.got.length === 1 && disk.last.pending?.length === 0);
  } finally {
    one.stop();
  }
  const text = delivery("m1", "alpha", "what is 2+2?");
  assert.deepEqual(first.tries, [text, text], "sent again after the temporary failure");
  assert.deepEqual(boat.got, [text]);
  assert.ok(one.lines.some((l) => /^relay: alpha -> lead not delivered yet: steer boat bx_1: HTTP 503 upstream unavailable; trying again in 1s$/.test(l)));

  // The cursor moved past the message in the same save that kept it pending, and no save ever had it past the message without it.
  assert.deepEqual(disk.saves[0].since, 1);
  assert.deepEqual(disk.saves[0].pending?.map((p) => [p.to, p.message.id]), [["lead", "m1"]]);
  for (const s of disk.saves) assert.ok(s.pending?.some((p) => p.message.id === "m1") || s.delivered?.includes("lead m1"), JSON.stringify(s));
  assert.deepEqual([disk.last.since, disk.last.pending, disk.last.delivered], [1, [], ["lead m1"]]);

  // Restart from the saved cursor, and from the log's start (a log that gives the message again): it is not delivered twice.
  for (const since of [disk.last.since, 0]) {
    const next = boat.fleet(() => "ok");
    const two = run(next.fleet, relay, { ...disk.last, since }, fakeDisk());
    await sleep(100);
    two.stop();
    assert.deepEqual(next.tries, [], `nothing sent after a restart from ${since}`);
    if (since === 0) assert.ok(two.lines.includes("relay: alpha -> lead: message m1 came again; it is delivered once"));
  }
  assert.deepEqual(boat.got, [text], "delivered exactly once");
});

test("a message still pending when the bridge goes down with Boat failing is sent by the next run, once", async () => {
  const relay = fakeRelay();
  const boat = fakeBoat();
  const disk = fakeDisk();
  relay.dm("alpha", "lead", "deploy is green");
  const down = boat.fleet(() => "fails");
  const one = run(down.fleet, relay, STATE, disk);
  await until(() => down.tries.length >= 2);
  const left = structuredClone(disk.last); // what a crash now leaves on disk
  one.stop();
  assert.equal(left.since, 1, "the cursor is past the message");
  assert.deepEqual(left.pending?.map((p) => [p.to, p.message.id]), [["lead", "m1"]], "because the message is saved as pending");
  assert.deepEqual(boat.got, []);

  const up = boat.fleet(() => "ok");
  const two = run(up.fleet, relay, left, fakeDisk(left));
  try {
    await until(() => boat.got.length === 1);
    await sleep(100);
  } finally {
    two.stop();
  }
  assert.deepEqual(boat.got, [delivery("m1", "alpha", "deploy is green")]);
  assert.equal(up.tries.length, 1);
});

test("a send whose answer was lost after Boat took it is not sent again, in the same run or after a restart", async () => {
  {
    const relay = fakeRelay();
    const boat = fakeBoat();
    const disk = fakeDisk();
    relay.dm("alpha", "lead", "ship it");
    const f = boat.fleet(["lost"]);
    const one = run(f.fleet, relay, STATE, disk);
    try {
      await until(() => disk.last.delivered?.includes("lead m1") ?? false);
      await sleep(80);
    } finally {
      one.stop();
    }
    assert.equal(f.tries.length, 1, "Boat's events showed it got there, so it was not sent again");
    assert.equal(boat.got.length, 1);
    assert.ok(one.lines.includes("relay: alpha -> lead (Boat took it though the send failed; not sent again)"));
  }
  {
    const relay = fakeRelay();
    const boat = fakeBoat();
    const disk = fakeDisk();
    relay.dm("alpha", "lead", "ship it");
    // This run does not live to try again: it goes down right after the send.
    const f = boat.fleet(["lost"]);
    const one = run(f.fleet, relay, STATE, disk, { ...TIMING, retryMs: [60_000] });
    await until(() => f.tries.length === 1);
    await sleep(10);
    const left = structuredClone(disk.last);
    one.stop();
    assert.equal(left.pending?.[0]?.tried, delivery("m1", "alpha", "ship it"), "what was being sent is saved before Boat answers");

    const g = boat.fleet(() => "ok");
    const two = run(g.fleet, relay, left, fakeDisk(left));
    await sleep(120);
    two.stop();
    assert.deepEqual(g.tries, []);
    assert.equal(boat.got.length, 1, "delivered exactly once");
  }
});

test("what arrives while a send is failing goes with its next try, in order", async () => {
  const relay = fakeRelay();
  const boat = fakeBoat();
  const f = boat.fleet(["fails"]);
  relay.dm("alpha", "lead", "first");
  const one = run(f.fleet, relay, STATE, fakeDisk(), { ...TIMING, retryMs: [80] });
  try {
    await until(() => f.tries.length === 1);
    relay.dm("beta", "lead", "second");
    await until(() => boat.got.length === 1);
  } finally {
    one.stop();
  }
  assert.deepEqual(boat.got, [
    relayBatchDelivery([
      { id: "m1", from: "alpha", to: "lead", text: "first", at: 0 },
      { id: "m2", from: "beta", to: "lead", text: "second", at: 0 },
    ]),
  ]);
});

test("when Boat keeps failing past retryForMs the bridge gives up, tells the coordinator, and keeps nothing pending", async () => {
  const relay = fakeRelay();
  const boat = fakeBoat();
  const disk = fakeDisk();
  relay.dm("alpha", "lead", "hello");
  const f = boat.fleet(() => "fails");
  const one = run(f.fleet, relay, STATE, disk, { ...TIMING, spacingMs: 5, retryMs: [10], retryForMs: 60 });
  try {
    await until(() => f.notices.length === 1);
  } finally {
    one.stop();
  }
  assert.ok(f.tries.length >= 2);
  assert.match(f.notices[0], /^1 relay message from alpha could not be delivered: Boat kept failing for \d+s \(steer boat bx_1: HTTP 503 upstream unavailable\)\. Read it with relay_messages/);
  assert.ok(one.lines.includes("relay: alpha -> lead not delivered: steer boat bx_1: HTTP 503 upstream unavailable"));
  assert.deepEqual([disk.last.pending, disk.last.delivered], [[], ["lead m1"]]);
});

test("a failure that would only happen again (no such boat) is not tried again", async () => {
  const relay = fakeRelay();
  const disk = fakeDisk();
  let tries = 0;
  const fleet = {
    hooks: {},
    tell: async () => {
      tries++;
      throw new Error("no boat named lead; fleet: empty");
    },
  } as unknown as Fleet;
  relay.dm("alpha", "lead", "hello");
  const one = run(fleet, relay, STATE, disk);
  try {
    await until(() => disk.last.delivered?.length === 1);
    await sleep(80);
  } finally {
    one.stop();
  }
  assert.equal(tries, 1);
  assert.ok(one.lines.includes("relay: alpha -> lead not delivered: no boat named lead; fleet: empty"));
  assert.deepEqual(disk.last.pending, []);
});

test("a boat that launches boats gets the relay without its workspace key, the coordinator's token or any pending message", async () => {
  const message = { id: "m9", from: "alpha", to: "lead", text: "private", at: 0 };
  const state: RelayState = { ...STATE, since: 9, pending: [{ to: "lead", message }], delivered: ["lead m8"] };
  const fleet = { hooks: {} } as unknown as Fleet;
  attachRelay(fleet, state, fakeRelay().fetchImpl, () => {}, 1, Date.now, TIMING, memoryAgentIds());
  const a = await fleet.hooks.onLaunch!("beta");
  // Where the relay is, and nothing more (issue #10): the bridge here registers the boats it launches.
  assert.deepEqual(JSON.parse(a.fleetFiles![0].content), { url: STATE.url, workspaceId: "w" });
});

test("the relay state is saved whole, readable only by its owner, with nothing left beside it", () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-relay-state-"));
  const path = join(dir, "relay.json");
  const state: RelayState = { ...STATE, since: 3, pending: [{ to: "lead", message: { id: "m3", from: "a", to: "lead", text: "t", at: 1 }, tried: "x" }], delivered: ["lead m2"] };
  saveRelayState(state, path);
  saveRelayState({ ...state, since: 4 }, path);
  assert.deepEqual(loadRelayState(path), { ...state, since: 4 });
  assert.deepEqual(readdirSync(dir), ["relay.json"]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("reached: a steer or prompt carrying the text, a prompt with a note before it included; retryable: failures that can clear", () => {
  const steer = normalizeEvent({ id: "s", type: "steer", timestamp: 1, data: { message: "hello" } });
  const prompt = normalizeEvent({ id: "p", type: "prompt", taskId: "t", timestamp: 2, data: { prompt: STUCK_NOTE + "again" } });
  assert.equal(reached([steer, prompt], "hello"), true);
  assert.equal(reached([steer, prompt], "again"), true);
  assert.equal(reached([steer, prompt], "other"), false);
  assert.equal(reached([], "hello"), false);
  for (const e of [new BoatError(503, "", "steer"), new BoatError(429, "", "steer"), new BoatError(409, "", "prompt"), new TypeError("fetch failed")]) assert.equal(retryable(e), true, e.message);
  for (const e of [new BoatError(404, "", "steer"), new BoatError(403, "", "steer"), new Error("no boat named x")]) assert.equal(retryable(e), false, e.message);
});

test("a message the rate limit holds is pending too, and a run after a crash delivers it once", async () => {
  const relay = fakeRelay();
  const boat = fakeBoat();
  const disk = fakeDisk();
  for (let i = 1; i <= BRIDGE_LIMIT + 1; i++) relay.dm("alpha", "lead", `update ${i}`);
  let crashed = false;
  const one = run(boat.fleet(() => (crashed ? "fails" : "ok")).fleet, relay, STATE, disk);
  await until(() => boat.got.length === 1 && disk.last.delivered?.length === BRIDGE_LIMIT);
  const left = structuredClone(disk.last); // what a crash now leaves on disk
  crashed = true; // and this run gets nothing more to Boat
  one.stop();
  const last = `m${BRIDGE_LIMIT + 1}`;
  assert.deepEqual([left.since, left.pending?.map((p) => p.message.id)], [BRIDGE_LIMIT + 1, [last]], "the held message is saved with the cursor past it");

  const next = boat.fleet(() => "ok");
  const two = run(next.fleet, relay, left, fakeDisk(left));
  try {
    await until(() => boat.got.length === 2);
    await sleep(100);
  } finally {
    two.stop();
  }
  assert.deepEqual(next.tries, [delivery(last, "alpha", `update ${BRIDGE_LIMIT + 1}`)]);
  assert.equal(boat.got.filter((t) => t.includes(`update ${BRIDGE_LIMIT + 1}\n`)).length, 1, "delivered exactly once");
  assert.equal(boat.got.length, 2);
});
