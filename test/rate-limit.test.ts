// The bridge's loop protection: at most BRIDGE_LIMIT relay messages a window go on
// to one boat. What comes past that waits in a bounded queue and goes out as the
// window frees up; past the queue's bound it is refused, and the sender and the
// coordinator are told. Nothing is dropped without anyone hearing of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fleet } from "../src/fleet.ts";
import { BRIDGE_HOLD_LIMIT, BRIDGE_LIMIT, BRIDGE_WINDOW_MS, attachRelay, relayTools } from "../src/relay/bridge.ts";
import { relayBatchDelivery, relayDelivery, type RelayState } from "../src/relay/relaycast.ts";

const STATE: RelayState = { url: "https://relay.test/v1", workspaceId: "w", workspaceKey: "wk", coordinatorToken: "tok", since: 0 };
const TIMING = { spacingMs: 60, checkMs: 15, watchMs: 2_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(5);
  }
}
const msg = (from: string, to: string, text: string) => ({ id: "", from, to, text, at: 0 });

/** A relay whose event log a test appends to, a fleet that records what each boat is told and what its coordinator hears, and the bridge between them. */
function bridge() {
  const events: any[] = [];
  const dm = (from: string, to: string, text: string) =>
    events.push({ seq: events.length + 1, type: "dm.received", created_at: "2026-12-10T07:00:00.000Z", payload: { conversation_id: `${from}|${to}`, message: { id: `m${events.length + 1}`, agent_name: from, text } } });
  const fetchImpl = (async (url: string | URL) => {
    const u = new URL(String(url));
    const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    if (u.pathname.endsWith("/workspace/events")) return ok({ events: events.filter((e) => e.seq > Number(u.searchParams.get("since"))), next_since: events.length });
    if (u.pathname.endsWith("/dm/conversations/all")) return ok([...new Set(events.map((e) => e.payload.conversation_id))].map((id) => ({ id, participants: id.split("|") })));
    return ok({});
  }) as typeof fetch;

  const told: { name: string; text: string }[] = [];
  const notices: { name: string; text: string }[] = [];
  const fleet = {
    hooks: { onNotice: (name: string, text: string) => notices.push({ name, text }) },
    list: async () => [],
    tell: async (name: string, text: string) => (told.push({ name, text }), { how: "steered" as const }),
    // Every turn the bridge steered into ended with the agent having taken it.
    turnState: async () => ({ running: false, stuck: false, events: [] }),
    interrupt: async () => {},
  } as unknown as Fleet;

  // The bridge's clock runs with real time, from wherever the test sets it.
  let skew = 0;
  const now = () => Date.now() + skew;
  const t0 = now();
  const lines: string[] = [];
  const relay = attachRelay(fleet, STATE, fetchImpl, () => {}, 1, now, TIMING);
  relay.startBridge((l) => lines.push(l), 5);
  return {
    dm,
    fleet,
    relay,
    lines,
    notices,
    to: (name: string) => told.filter((t) => t.name === name).map((t) => t.text),
    /** Sets the bridge's clock to `ms` after it started. */
    at: (ms: number) => (skew += t0 + ms - now()),
  };
}

test("21 messages to one worker inside BRIDGE_WINDOW_MS: the 21st waits, its sender and the coordinator hear why, and it goes out once the window frees", async () => {
  const b = bridge();
  try {
    for (let i = 1; i <= BRIDGE_LIMIT; i++) b.dm("lead", "worker", `task ${i}`);
    await until(() => b.to("worker").length === 1);
    assert.equal(b.to("worker")[0], relayBatchDelivery(Array.from({ length: BRIDGE_LIMIT }, (_, i) => msg("lead", "worker", `task ${i + 1}`))));

    // The 21st, sent while the first 20 are still inside the window.
    b.at(BRIDGE_WINDOW_MS - 1_000);
    b.dm("lead", "worker", `task ${BRIDGE_LIMIT + 1}`);
    await until(() => b.to("lead").length === 1);
    assert.equal(b.to("worker").length, 1, "the worker has had its 20 for this window");
    assert.ok(b.lines.includes(`relay: lead -> worker held (rate limit: ${BRIDGE_LIMIT} messages in 10m; 1 waiting)`));
    assert.ok(!b.lines.some((l) => /(dropped|refused) \(rate limit/.test(l)), "nothing is dropped or refused");
    // The sender learns its message waits, and not to send it again.
    assert.match(b.to("lead")[0], /^\[flotilla\] Your relay message to worker has not reached it yet\. worker has had 20 relay messages in the last 10 minutes/);
    assert.match(b.to("lead")[0], /Do not send it again\./);
    // The coordinator hears once that the worker's messages are being held.
    assert.deepEqual(b.notices.map((n) => n.name), ["worker"]);
    assert.match(b.notices[0].text, /^20 relay messages reached it in 10 minutes, the most Flotilla hands one agent \(two agents may be looping\); more for it wait and go out in order/);

    // Once the window frees, the 21st goes out on the bridge's own timer, with no further message to prompt it.
    await until(() => b.to("worker").length === 2);
    assert.equal(b.to("worker")[1], relayDelivery(msg("lead", "worker", `task ${BRIDGE_LIMIT + 1}`)));
    assert.equal(b.notices.length, 1, "nothing was refused, so there is nothing more to report");
    assert.equal(b.to("lead").length, 1);
  } finally {
    b.relay.stop();
  }
});

test("past BRIDGE_HOLD_LIMIT waiting, a message is refused and its sender and the coordinator are told; what waits goes out when the bridge stops", async () => {
  const b = bridge();
  let stopped = false;
  try {
    const total = BRIDGE_LIMIT + BRIDGE_HOLD_LIMIT + 1;
    for (let i = 1; i <= total; i++) b.dm("alpha", "beta", `ping ${i}`);
    await until(() => b.to("alpha").length === 1 && b.to("beta").length === 1);
    assert.match(b.to("beta")[0], new RegExp(`^\\[relay\\] ${BRIDGE_LIMIT} messages from agents \\(alpha\\)`));
    assert.equal(b.lines.filter((l) => l.includes("held (rate limit")).length, BRIDGE_HOLD_LIMIT);
    assert.deepEqual(
      b.lines.filter((l) => l.includes("refused (rate limit")),
      [`relay: alpha -> beta refused (rate limit: ${BRIDGE_LIMIT} messages in 10m and ${BRIDGE_HOLD_LIMIT} waiting)`],
    );
    // The sender hears in one delivery that its messages wait and that the last was refused.
    const note = b.to("alpha")[0];
    assert.match(note, /^\[flotilla\] Your relay message to beta has not reached it yet\./);
    assert.match(note, /\[flotilla\] Your relay message to beta was not delivered\. beta has had 20 relay messages in the last 10 minutes and 20 more wait for it, so Flotilla refused yours/);
    // So does the coordinator.
    assert.deepEqual(b.notices.map((n) => n.name), ["beta", "beta"]);
    assert.match(b.notices[1].text, /^a relay message from alpha to it was refused, not delivered: 20 already wait past the rate limit \(20 in 10 minutes\); alpha was told\. Read it with relay_messages/);

    // More from the same sender are refused and counted, not reported again; another sender hears for itself.
    b.dm("alpha", "beta", `ping ${total + 1}`);
    b.dm("gamma", "beta", "hello");
    await until(() => b.to("gamma").length === 1);
    assert.match(b.to("gamma")[0], /^\[flotilla\] Your relay message to beta was not delivered\./);
    assert.equal(b.lines.filter((l) => l.includes("refused (rate limit")).length, 3);
    assert.equal(b.notices.length, 3);
    assert.match(b.notices[2].text, /^a relay message from gamma to it was refused/);
    await sleep(TIMING.spacingMs * 2);
    assert.equal(b.to("alpha").length, 1, "the sender was told once");
    assert.equal(b.to("beta").length, 1, "the held messages still wait for the window");

    // What was refused is still in the log the coordinator reads.
    const [, messages] = relayTools(b.relay);
    const read = String(await messages.run(b.fleet, { last: 500 }));
    for (const text of [`ping ${total}`, `ping ${total + 1}`, "hello"]) assert.ok(read.includes(`-> beta: ${text}`), text);

    // Stopping the bridge hands over what waits, in order, rather than losing it; the coordinator gets the count of what was refused.
    b.relay.stop();
    stopped = true;
    await until(() => b.to("beta").length === 2);
    const order = [...b.to("beta")[1].matchAll(/ping (\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(order, Array.from({ length: BRIDGE_HOLD_LIMIT }, (_, i) => BRIDGE_LIMIT + i + 1));
    assert.ok(b.lines.includes(`relay: -> beta: the bridge is stopping, so the ${BRIDGE_HOLD_LIMIT} held by the rate limit go now`));
    assert.equal(b.notices.length, 4);
    assert.match(b.notices[3].text, /^its relay queue has room again; while it was full, 3 relay messages to it were refused, not delivered \(2 from alpha, 1 from gamma\)/);
  } finally {
    if (!stopped) b.relay.stop();
  }
});

test("a message for a boat with messages held waits behind them, so order is kept as the window frees", async () => {
  const b = bridge();
  try {
    for (let i = 1; i <= BRIDGE_LIMIT + 2; i++) b.dm("alpha", "beta", `ping ${i}`);
    await until(() => b.to("alpha").length === 1 && b.to("beta").length === 1);
    // The window frees; before the bridge's timer looks, another message arrives.
    b.at(BRIDGE_WINDOW_MS + 1_000);
    b.dm("gamma", "beta", "after");
    await until(() => b.to("beta").length === 2);
    assert.equal(
      b.to("beta")[1],
      relayBatchDelivery([msg("alpha", "beta", `ping ${BRIDGE_LIMIT + 1}`), msg("alpha", "beta", `ping ${BRIDGE_LIMIT + 2}`), msg("gamma", "beta", "after")]),
    );
    assert.equal(b.to("gamma").length, 0, "gamma's message never waited");
  } finally {
    b.relay.stop();
  }
});
