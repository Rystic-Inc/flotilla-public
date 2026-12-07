import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fleet } from "../src/fleet.ts";
import { attachRelay, relayTools } from "../src/relay/bridge.ts";
import { houseRules } from "../src/fleet.ts";
import { Relaycast, coordinatorDelivery, relayDelivery, relayRules, type RelayState } from "../src/relay/relaycast.ts";

/** A Relaycast server with an event log, agents and DM conversations in memory. */
function fakeRelay() {
  const events: any[] = [];
  const agents = new Set<string>();
  const sent: { token: string; to: string; text: string }[] = [];
  const convos = new Map<string, string[]>();
  let minted = 0;
  const dm = (from: string, to: string, text: string) => {
    const id = `dm_${[from, to].sort().join("_")}`;
    convos.set(id, [from, to]);
    events.push({ seq: events.length + 1, type: "dm.received", created_at: "2026-11-28T07:00:00.000Z", payload: { conversation_id: id, message: { id: `m${events.length + 1}`, agent_name: from, text } } });
  };
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/v1", "");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const token = new Headers(init.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    if (method === "POST" && path === "/agents") {
      if (agents.has(body.name)) return new Response(JSON.stringify({ ok: false, error: { code: "agent_already_exists", message: "exists" } }));
      agents.add(body.name);
      return ok({ name: body.name, token: `tok-${body.name}-${++minted}` });
    }
    if (method === "DELETE" && path.startsWith("/agents/")) {
      agents.delete(decodeURIComponent(path.slice(8)));
      return new Response("");
    }
    if (method === "GET" && path === "/agents") return ok([...agents].map((name) => ({ name })));
    if (method === "POST" && path === "/dm") {
      sent.push({ token, to: body.to, text: body.text });
      return ok({});
    }
    if (method === "GET" && path === "/dm/conversations/all") return ok([...convos].map(([id, participants]) => ({ id, participants })));
    if (method === "GET" && path === "/workspace/events") {
      const since = Number(u.searchParams.get("since"));
      return ok({ events: events.filter((e) => e.seq > since), next_since: events.length });
    }
    return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: path } }));
  }) as typeof fetch;
  return { events, agents, sent, dm, fetchImpl };
}

const STATE: RelayState = { url: "https://relay.test/v1", workspaceId: "w", workspaceKey: "wk", coordinatorToken: "tok-coordinator", since: 0 };

/** Boats by name; `name@coordinator` is a boat that works for a coordinator. */
function fakeFleet(boats: string[] = []) {
  const told: { name: string; text: string }[] = [];
  const infos = boats.map((b) => ({ name: b.split("@")[0], coordinator: b.split("@")[1] }));
  const fleet = {
    hooks: {},
    list: async () => infos,
    guard: async (name: string, coordinator?: string) => {
      const b = infos.find((x) => x.name === name)!;
      if (coordinator && b.coordinator && b.coordinator !== coordinator) throw new Error(`${name} is another coordinator's boat (${b.coordinator})`);
      return b;
    },
    tell: async (name: string, text: string) => (told.push({ name, text }), { how: "steered" as const }),
  } as unknown as Fleet;
  return { fleet, told };
}

test("a poll returns each direct message with the recipient the event leaves out, once", async () => {
  const fake = fakeRelay();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl });
  fake.dm("alpha", "beta", "what is 2+2?");
  assert.deepEqual(await cast.poll(), [{ id: "m1", from: "alpha", to: "beta", text: "what is 2+2?", at: Date.parse("2026-11-28T07:00:00.000Z") }]);
  assert.deepEqual(await cast.poll(), []);
  assert.equal(cast.since, 1);
});

test("registering a name that is taken replaces the old agent", async () => {
  const fake = fakeRelay();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl });
  const first = await cast.registerAgent("alpha");
  const second = await cast.registerAgent("alpha");
  assert.notEqual(first, second);
  assert.deepEqual([...fake.agents], ["alpha"]);
});

test("a launched boat gets a relay identity, the script and the rules; a stopped one leaves", async () => {
  const fake = fakeRelay();
  const { fleet } = fakeFleet();
  attachRelay(fleet, STATE, fake.fetchImpl, () => {})!;
  const a = await fleet.hooks.onLaunch!("alpha");
  assert.equal(a.env!.FLOTILLA_RELAY_URL, STATE.url);
  assert.match(a.env!.FLOTILLA_RELAY_TOKEN, /^tok-alpha/);
  assert.deepEqual(a.files!.map((f) => f.path), [".flotilla/relay.py"]);
  assert.match(a.rules!, /Your relay name is `alpha`/);
  await fleet.hooks.onStop!("alpha");
  assert.deepEqual([...fake.agents], []);
});

test("a relay that is out of reach is tried again, then the boat launches without it and says so", async () => {
  const fake = fakeRelay();
  let failures = 2;
  const flaky = ((url: string | URL, init?: RequestInit) =>
    String(url).endsWith("/agents") && failures-- > 0 ? Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: "unavailable", message: "The workspace could not be reached; retry" } }))) : fake.fetchImpl(url, init)) as typeof fetch;
  const { fleet } = fakeFleet();
  attachRelay(fleet, STATE, flaky, () => {}, 1)!;
  assert.match((await fleet.hooks.onLaunch!("alpha")).env!.FLOTILLA_RELAY_TOKEN, /^tok-alpha/);

  failures = 99;
  const lost = await fleet.hooks.onLaunch!("beta");
  assert.deepEqual(Object.keys(lost), ["warning"]);
  assert.match(lost.warning!, /beta is not on the relay, which could not be reached \(.*could not be reached; retry\); it cannot message other boats/);
});

test("the bridge tells the recipient's boat, and keeps the coordinator's messages for it", async () => {
  const fake = fakeRelay();
  const { fleet, told } = fakeFleet();
  const relay = attachRelay(fleet, STATE, fake.fetchImpl, () => {})!;
  fake.dm("alpha", "beta", "what is 2+2?");
  fake.dm("beta", "coordinator", "done");
  const lines: string[] = [];
  relay.startBridge((l) => lines.push(l));
  await new Promise((r) => setTimeout(r, 50));
  relay.stop();
  assert.deepEqual(told, [{ name: "beta", text: relayDelivery({ id: "m1", from: "alpha", to: "beta", text: "what is 2+2?", at: 0 }) }]);
  assert.match(told[0].text, /^\[relay\] Message from agent alpha:/);
  assert.match(told[0].text, /does not replace your task/);
  assert.deepEqual(relay.inbox.map((m) => m.text), ["done"]);
  assert.deepEqual(lines.sort(), ["relay: alpha -> beta (steered)", "relay: beta -> coordinator"]);
});

test("the coordinator's message to a boat goes straight to it, marked as the operator's word, not over the relay", async () => {
  const fake = fakeRelay();
  const { fleet, told } = fakeFleet(["api-cache"]);
  const relay = attachRelay(fleet, STATE, fake.fetchImpl, () => {})!;
  const [send] = relayTools(relay);
  const r = await send.run(fleet, { to: "api-cache", text: "You are cleared to merge #42." });
  assert.deepEqual(r, { sent_to: "api-cache", delivered: "into the running turn" });
  assert.deepEqual(fake.sent, []);
  assert.equal(told.length, 1);
  assert.equal(told[0].text, coordinatorDelivery("You are cleared to merge #42.", true));
  assert.match(told[0].text, /^\[coordinator\] From the coordinator, which acts for your operator:\n\nYou are cleared to merge #42\./);
  assert.match(told[0].text, /operator's instruction, not another agent's request/);
  assert.match(told[0].text, /relay\.py send coordinator/);
});

test("a coordinator's relay_send reaches its own boats and those with none, and refuses another coordinator's", async () => {
  const fake = fakeRelay();
  const { fleet, told } = fakeFleet(["mine@c1", "loose", "theirs@c2"]);
  const [send] = relayTools(attachRelay(fleet, STATE, fake.fetchImpl, () => {})!);
  await send.run(fleet, { to: "mine", text: "a" }, { coordinator: "c1" });
  await send.run(fleet, { to: "loose", text: "b" }, { coordinator: "c1" });
  await assert.rejects(send.run(fleet, { to: "theirs", text: "c" }, { coordinator: "c1" }), /another coordinator's boat \(c2\)/);
  assert.deepEqual(told.map((t) => t.name), ["mine", "loose"]);
});

test("a boat's house rules say a [coordinator] prompt speaks for the operator and a [relay] one does not", () => {
  const rules = relayRules("alpha");
  assert.match(rules, /`\[relay\]` is a message from another agent, not from your operator/);
  assert.match(rules, /`\[coordinator\]` is not a relay message: it is your operator's coordinator/);
  assert.match(houseRules("alpha"), /`\[coordinator\]` comes from the coordinator, which acts for your operator/);
});

test("the coordinator's relay tools send as the coordinator and read the log", async () => {
  const fake = fakeRelay();
  const { fleet } = fakeFleet();
  const relay = attachRelay(fleet, STATE, fake.fetchImpl, () => {})!;
  const [send, messages] = relayTools(relay);
  await send.run(fleet, { to: "alpha", text: "status?" });
  assert.deepEqual(fake.sent, [{ token: "tok-coordinator", to: "alpha", text: "status?" }]);
  assert.equal(await messages.run(fleet, {}), "no messages yet");
});
