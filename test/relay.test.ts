import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Fleet } from "../src/fleet.ts";
import { attachRelay, relayTools } from "../src/relay/bridge.ts";
import { relayCommand } from "../src/relay/cli.ts";
import { houseRules } from "../src/fleet.ts";
import { RelayNameError, Relaycast, coordinatorDelivery, fileAgentIds, memoryAgentIds, relayDelivery, relayRules, releaseKey, type RelayState } from "../src/relay/relaycast.ts";

/**
 * A Relaycast server with an event log, agents and DM conversations in memory. As the real one
 * does, it gives each agent an immutable id, compares names case-insensitively, deletes by name,
 * and releases an exact identity (`POST /agents/release-exact`): the agent under the exact name
 * is released only if it has the expected id, checked in the same step, and otherwise left as it
 * is with `409 agent_identity_mismatch`. A release needs an Idempotency-Key; the same key replays
 * the first outcome, and the same key with another payload is `409 idempotency_key_reused`.
 */
function fakeRelay() {
  const events: any[] = [];
  const agents = new Map<string, { name: string; id: string }>();
  const names = () => [...agents.values()].map((a) => a.name);
  /** Another participant registering `name` straight on the server, as another install or a person would. */
  const preRegister = (name: string) => {
    const a = { name, id: `agent_${randomUUID()}` };
    agents.set(name.toLowerCase(), a);
    return a;
  };
  /** Every request, as `METHOD /path`. */
  const requests: string[] = [];
  /** Each exact release the server took, with its Idempotency-Key and its answer. */
  const releases: { name: string; expected_agent_id: string; key: string; status: number; code?: string; replayed?: boolean }[] = [];
  const invocations = new Map<string, { payload: string; status: number; body: any }>();
  /** Names whose agents a live host holds: a release of one is handed to the host, not completed, until `hostReleases`. */
  const hosted = new Set<string>();
  const hostReleases = (name: string) => {
    hosted.delete(name.toLowerCase());
    for (const inv of invocations.values()) {
      if (inv.body.data?.input?.name !== name || inv.body.data.status !== "dispatched") continue;
      agents.delete(name.toLowerCase());
      inv.body.data.status = "completed";
    }
  };
  const control = {
    /** Runs once a request that takes an agent off the relay has arrived and before it is applied: another participant acting in between. */
    beforeRemoval: undefined as (() => void) | undefined,
    /** The answer to the next exact release is lost on the way back, after the server applied it. */
    loseNextReleaseAnswer: false,
  };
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
    const headers = new Headers(init.headers);
    const token = headers.get("authorization")?.replace("Bearer ", "") ?? "";
    requests.push(`${method} ${path}`);
    const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    const fail = (status: number, code: string, message: string) => new Response(JSON.stringify({ ok: false, error: { code, message } }), { status });
    const notFound = () => new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "Agent not found" } }), { status: 404 });
    if (method === "POST" && path === "/agents") {
      if (agents.has(body.name.toLowerCase())) return new Response(JSON.stringify({ ok: false, error: { code: "agent_already_exists", message: "exists" } }), { status: 409 });
      const a = preRegister(body.name);
      return ok({ id: a.id, name: body.name, token: `tok-${body.name}-${++minted}` });
    }
    if (method === "DELETE" && path.startsWith("/agents/")) {
      control.beforeRemoval?.();
      if (!agents.delete(decodeURIComponent(path.slice(8)).toLowerCase())) return notFound();
      return new Response("");
    }
    if (method === "POST" && path === "/agents/release-exact") {
      const key = headers.get("idempotency-key")?.trim();
      if (!key) return fail(400, "idempotency_key_required", "Idempotency-Key is required for exact agent release");
      if (!body?.name || !body?.expected_agent_id) return fail(400, "invalid_request", "name and expected_agent_id are required");
      const payload = JSON.stringify(body);
      const prior = invocations.get(key);
      if (prior) {
        if (prior.payload !== payload) return fail(409, "idempotency_key_reused", "Idempotency-Key was used with another payload");
        releases.push({ name: body.name, expected_agent_id: body.expected_agent_id, key, status: prior.status, code: prior.body.error?.code, replayed: true });
        return new Response(JSON.stringify(prior.body), { status: prior.status, headers: { "idempotency-replayed": "true" } });
      }
      control.beforeRemoval?.();
      const answer = (status: number, res: any) => {
        invocations.set(key, { payload, status, body: res });
        releases.push({ name: body.name, expected_agent_id: body.expected_agent_id, key, status, code: res.error?.code });
        if (control.loseNextReleaseAnswer) {
          control.loseNextReleaseAnswer = false;
          throw new TypeError("fetch failed");
        }
        return new Response(JSON.stringify(res), { status });
      };
      const invocation = (status: string) => ({ ok: true, data: { invocation_id: `inv_${invocations.size + 1}`, action_name: "release", handler_agent_id: null, handler_node_id: null, dispatched_node_id: null, input: body, status, created_at: "2026-12-10T00:00:00.000Z" } });
      const a = agents.get(body.name.toLowerCase());
      // As the real server does: the exact name and the exact immutable id, in one step. Anything else is left as it is.
      if (!a || a.name !== body.name || a.id !== body.expected_agent_id) {
        const message = a?.name === body.name ? `Agent "${body.name}" no longer matches the expected immutable identity` : `Agent "${body.name}" with expected identity is absent`;
        return answer(409, { ok: false, error: { code: "agent_identity_mismatch", message } });
      }
      if (hosted.has(a.name.toLowerCase())) return answer(201, invocation("dispatched"));
      if (body.delete_agent !== true) return answer(503, { ok: false, error: { code: "agent_host_unavailable", message: `Agent "${body.name}" has no live host node; cannot dispatch release` } });
      // Released: the real server keeps the row as a tombstone under another name, so the name is free.
      agents.delete(a.name.toLowerCase());
      return answer(201, invocation("completed"));
    }
    if (method === "GET" && path.startsWith("/agents/") && path !== "/agents/presence") {
      const a = agents.get(decodeURIComponent(path.slice(8)).toLowerCase());
      return a ? ok({ ...a, type: "agent", status: "offline" }) : notFound();
    }
    if (method === "GET" && path === "/agents") return ok([...agents.values()].map((a) => ({ name: a.name, id: a.id })));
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
  return Object.assign(control, { events, agents, names, preRegister, requests, releases, hosted, hostReleases, sent, dm, fetchImpl });
}

/** Another participant taking `name` the moment before a removal: ours goes, and an agent of theirs with a new id has the name. */
function swapOnRemoval(fake: ReturnType<typeof fakeRelay>, name: string): { id?: string; name?: string } {
  const theirs: { id?: string; name?: string } = {};
  fake.beforeRemoval = () => {
    fake.beforeRemoval = undefined;
    fake.agents.delete(name.toLowerCase());
    Object.assign(theirs, fake.preRegister(name));
  };
  return theirs;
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

test("registering a name this install already holds replaces its own agent, proven by the agent's id", async () => {
  const fake = fakeRelay();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl });
  const first = await cast.registerAgent("alpha");
  const firstId = fake.agents.get("alpha")!.id;
  const second = await cast.registerAgent("alpha");
  assert.notEqual(first, second);
  assert.deepEqual(fake.names(), ["alpha"]);
  assert.notEqual(fake.agents.get("alpha")!.id, firstId);
  // The old agent is released by its id in one request, never deleted by name.
  assert.deepEqual(fake.requests, ["POST /agents", "POST /agents", "POST /agents/release-exact", "POST /agents"]);
  assert.deepEqual(fake.releases.map((r) => [r.name, r.expected_agent_id, r.status]), [["alpha", firstId, 201]]);
});

test("a release carries the agent's id and a key the relay can replay, and lets the relay finish it", async () => {
  const fake = fakeRelay();
  const bodies: any[] = [];
  const keys: (string | null)[] = [];
  const watch = (async (url: string | URL, init: RequestInit = {}) => {
    if (String(url).endsWith("/agents/release-exact")) {
      bodies.push(JSON.parse(String(init.body)));
      keys.push(new Headers(init.headers).get("idempotency-key"));
    }
    return fake.fetchImpl(url, init);
  }) as typeof fetch;
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: watch });
  await cast.registerAgent("alpha");
  const id = fake.agents.get("alpha")!.id;
  await cast.removeAgent("alpha");
  assert.deepEqual(bodies, [{ name: "alpha", expected_agent_id: id, delete_agent: true }]);
  assert.equal(keys[0], releaseKey("alpha", id));
  assert.match(keys[0]!, /^[\x21-\x7e]{1,255}$/, "a key the relay accepts: visible ASCII, at most 255");
  assert.notEqual(releaseKey("alpha", id), releaseKey("alpha", `${id}x`), "each identity's release has its own key");
});

test("registering the coordinator's name is refused and the coordinator is never deleted (issue #12)", async () => {
  const fake = fakeRelay();
  const coordinator = fake.preRegister("coordinator");
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl });
  for (const name of ["coordinator", "Coordinator", "COORDINATOR"]) {
    await assert.rejects(cast.registerAgent(name), (e) => e instanceof RelayNameError && e.code === "agent_name_reserved" && /reserved for the coordinator/.test(e.message));
  }
  await cast.removeAgent("coordinator");
  assert.equal(fake.requests.filter((r) => r.startsWith("DELETE")).length, 0);
  assert.ok(!fake.requests.includes("DELETE /agents/coordinator"));
  assert.deepEqual(fake.releases, [], "nor released");
  assert.deepEqual(fake.agents.get("coordinator"), coordinator);
});

test("the coordinator is never released, even with an id kept for its name", async () => {
  const fake = fakeRelay();
  const coordinator = fake.preRegister("coordinator");
  const ids = memoryAgentIds();
  // However an id came to be kept under the coordinator's name, it proves nothing.
  ids.set("Coordinator", coordinator.id);
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: ids });
  await assert.rejects(cast.registerAgent("coordinator"), (e) => e instanceof RelayNameError && e.code === "agent_name_reserved");
  await cast.removeAgent("coordinator");
  await cast.removeAgent("COORDINATOR");
  assert.deepEqual(fake.requests, []);
  assert.deepEqual(fake.agents.get("coordinator"), coordinator);
});

test("registering a name another participant holds is refused, and that agent is left in place", async () => {
  const fake = fakeRelay();
  const theirs = fake.preRegister("alpha");
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl });
  await assert.rejects(cast.registerAgent("alpha"), (e) => e instanceof RelayNameError && e.code === "agent_name_taken" && /did not register/.test(e.message));
  // Relaycast compares names case-insensitively, so another casing is the same name.
  await assert.rejects(cast.registerAgent("ALPHA"), (e) => e instanceof RelayNameError && e.code === "agent_name_taken");
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.requests, ["POST /agents", "POST /agents"]);
  assert.deepEqual(fake.agents.get("alpha"), theirs);
});

test("an id this install kept proves nothing once another agent holds the name", async () => {
  const fake = fakeRelay();
  const ids = memoryAgentIds();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: ids });
  await cast.registerAgent("alpha");
  assert.equal(ids.get("alpha"), fake.agents.get("alpha")!.id);
  // Someone else removes it and takes the name: the same name, a new immutable id.
  fake.agents.delete("alpha");
  const theirs = fake.preRegister("alpha");
  fake.requests.length = 0;
  await assert.rejects(cast.registerAgent("alpha"), (e) => e instanceof RelayNameError && e.code === "agent_name_taken");
  await cast.removeAgent("alpha");
  // The relay refuses the release (their agent has another id) and the name stays taken.
  assert.deepEqual(fake.requests, ["POST /agents", "POST /agents/release-exact", "POST /agents"]);
  assert.deepEqual(fake.releases.map((r) => [r.status, r.code]), [[409, "agent_identity_mismatch"]]);
  assert.deepEqual(fake.agents.get("alpha"), theirs);
  assert.equal(ids.get("alpha"), undefined);
});

test("a name this install's agent no longer holds, and no one else does, is registered again", async () => {
  const fake = fakeRelay();
  const ids = memoryAgentIds();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: ids });
  await cast.registerAgent("alpha");
  // Ours is removed after the name was found taken and before the release: the relay finds no such identity.
  fake.beforeRemoval = () => void fake.agents.delete("alpha");
  fake.requests.length = 0;
  assert.match(await cast.registerAgent("alpha"), /^tok-alpha-/);
  assert.deepEqual(fake.requests, ["POST /agents", "POST /agents/release-exact", "POST /agents"]);
  assert.deepEqual(fake.releases.map((r) => [r.status, r.code]), [[409, "agent_identity_mismatch"]]);
  assert.equal(ids.get("alpha"), fake.agents.get("alpha")!.id);
});

test("a stopped boat's agent is removed only while it is the one this install registered", async () => {
  const fake = fakeRelay();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl });
  await cast.registerAgent("alpha");
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.names(), []);
  assert.deepEqual(fake.requests, ["POST /agents", "POST /agents/release-exact"]);
  // Once removed, a name taken by someone else afterwards is theirs.
  fake.preRegister("alpha");
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.names(), ["alpha"]);
  assert.equal(fake.releases.length, 1);
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")));
});

test("an agent swapped in under this install's name between the check and the release is not removed when a boat launches (issue #12)", async () => {
  const fake = fakeRelay();
  const ids = memoryAgentIds();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: ids });
  await cast.registerAgent("alpha");
  const ours = fake.agents.get("alpha")!;
  // The name is found taken and the kept id says it is ours; then, before the release lands, another
  // participant removes ours and registers alpha again: the same name, a new immutable id.
  const theirs = swapOnRemoval(fake, "alpha");
  await assert.rejects(cast.registerAgent("alpha"), (e) => e instanceof RelayNameError && e.code === "agent_name_taken");
  assert.ok(theirs.id && theirs.id !== ours.id);
  assert.deepEqual(fake.agents.get("alpha"), theirs, "their agent is untouched");
  assert.deepEqual(fake.releases.map((r) => [r.expected_agent_id, r.status, r.code]), [[ours.id, 409, "agent_identity_mismatch"]]);
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")), "no DELETE by name");
  assert.equal(ids.get("alpha"), undefined);
});

test("an agent swapped in under a stopped boat's name between the check and the release is not removed (issue #12)", async () => {
  const fake = fakeRelay();
  const ids = memoryAgentIds();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: ids });
  await cast.registerAgent("alpha");
  const ours = fake.agents.get("alpha")!;
  const theirs = swapOnRemoval(fake, "alpha");
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.agents.get("alpha"), theirs, "their agent is untouched");
  assert.deepEqual(fake.releases.map((r) => [r.expected_agent_id, r.status, r.code]), [[ours.id, 409, "agent_identity_mismatch"]]);
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")), "no DELETE by name");
  // Ours is gone, so its id proves nothing now, and a later stop sends nothing.
  assert.equal(ids.get("alpha"), undefined);
  await cast.removeAgent("alpha");
  assert.equal(fake.releases.length, 1);
  assert.deepEqual(fake.agents.get("alpha"), theirs);
});

test("a release whose answer is lost is asked again with the same key, and the relay replays it rather than releasing twice", async () => {
  const fake = fakeRelay();
  const ids = memoryAgentIds();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: ids });
  await cast.registerAgent("alpha");
  const id = fake.agents.get("alpha")!.id;
  fake.loseNextReleaseAnswer = true;
  await cast.removeAgent("alpha");
  // Released on the relay, but this install never heard so: the id is kept.
  assert.deepEqual(fake.names(), []);
  assert.equal(ids.get("alpha"), id);
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.releases.map((r) => [r.key, r.status, !!r.replayed]), [
    [releaseKey("alpha", id), 201, false],
    [releaseKey("alpha", id), 201, true],
  ]);
  assert.equal(ids.get("alpha"), undefined);
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")));
});

test("a release a live host has not finished keeps the id, registers nothing, and is finished by asking again", async () => {
  const fake = fakeRelay();
  const ids = memoryAgentIds();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: ids });
  await cast.registerAgent("alpha");
  const ours = fake.agents.get("alpha")!;
  fake.hosted.add("alpha");
  fake.requests.length = 0;
  // Not a refused name: worth trying again.
  await assert.rejects(cast.registerAgent("alpha"), (e) => !(e instanceof RelayNameError) && /dispatched, not completed/.test((e as Error).message));
  assert.deepEqual(fake.requests, ["POST /agents", "POST /agents/release-exact"]);
  assert.deepEqual(fake.agents.get("alpha"), ours);
  assert.equal(ids.get("alpha"), ours.id);
  await cast.removeAgent("alpha");
  assert.equal(ids.get("alpha"), ours.id, "still not finished");
  fake.hostReleases("alpha");
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.names(), []);
  assert.equal(ids.get("alpha"), undefined);
  assert.ok(fake.releases.slice(1).every((r) => r.replayed && r.key === releaseKey("alpha", ours.id)));
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")));
});

test("a relay without exact release leaves the agent and the id, and never falls back to a DELETE by name", async () => {
  const fake = fakeRelay();
  const oldRelay = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/agents/release-exact")) return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "Not found" } }), { status: 404 });
    return fake.fetchImpl(url, init);
  }) as typeof fetch;
  const ids = memoryAgentIds();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: oldRelay, agentIds: ids });
  await cast.registerAgent("alpha");
  const ours = fake.agents.get("alpha")!;
  await assert.rejects(cast.registerAgent("alpha"), (e) => !(e instanceof RelayNameError) && /release-exact/.test((e as Error).message));
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.agents.get("alpha"), ours);
  assert.equal(ids.get("alpha"), ours.id);
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")));
});

test("a relay that gives no agent id leaves nothing to prove ownership with, so a taken name is refused", async () => {
  const fake = fakeRelay();
  const noIds = (async (url: string | URL, init?: RequestInit) => {
    const res = await fake.fetchImpl(url, init);
    const d = JSON.parse((await res.text()) || "{}");
    if (d.data?.id && d.data?.token) delete d.data.id;
    return new Response(JSON.stringify(d), { status: res.status });
  }) as typeof fetch;
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: noIds });
  await cast.registerAgent("alpha");
  await assert.rejects(cast.registerAgent("alpha"), (e) => e instanceof RelayNameError && e.code === "agent_name_taken");
  await cast.removeAgent("alpha");
  assert.deepEqual(fake.names(), ["alpha"]);
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")));
  assert.deepEqual(fake.releases, []);
});

test("the coordinator registers on a new workspace and an existing one is never replaced", async () => {
  const fake = fakeRelay();
  const cast = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl });
  assert.match(await cast.registerCoordinator(), /^tok-coordinator-/);
  const coordinator = fake.agents.get("coordinator");
  await assert.rejects(cast.registerCoordinator(), /exists/);
  assert.ok(!fake.requests.some((r) => r.startsWith("DELETE")));
  assert.deepEqual(fake.agents.get("coordinator"), coordinator);
});

test("agent ids are kept in a file per workspace, so one process can remove what another registered", async () => {
  const fake = fakeRelay();
  const path = join(mkdtempSync(join(tmpdir(), "flotilla-relay-ids-")), "relay-agents.json");
  const launcher = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: fileAgentIds("w1", path) });
  await launcher.registerAgent("alpha");
  const id = fake.agents.get("alpha")!.id;
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { w1: { alpha: id } });
  // Another workspace's ids are not this one's.
  const elsewhere = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: fileAgentIds("w2", path) });
  await elsewhere.removeAgent("alpha");
  await assert.rejects(elsewhere.registerAgent("alpha"), (e) => e instanceof RelayNameError);
  assert.deepEqual(fake.names(), ["alpha"]);
  // The same workspace in another process (here, another instance) proves ownership through the file.
  const stopper = new Relaycast({ url: STATE.url, workspaceKey: "wk", fetch: fake.fetchImpl, agentIds: fileAgentIds("w1", path) });
  await stopper.removeAgent("alpha");
  assert.deepEqual(fake.names(), []);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {});
});

test("a boat named for the coordinator or for another's agent launches off the relay, without retrying or deleting anything", async () => {
  const fake = fakeRelay();
  const coordinator = fake.preRegister("coordinator");
  const theirs = fake.preRegister("beta");
  const { fleet } = fakeFleet();
  attachRelay(fleet, STATE, fake.fetchImpl, () => {}, 1, Date.now, undefined, memoryAgentIds());
  const c = await fleet.hooks.onLaunch!("coordinator");
  assert.deepEqual(Object.keys(c), ["warning"]);
  assert.match(c.warning!, /^coordinator is not on the relay: the relay name coordinator is reserved for the coordinator; it cannot message other boats/);
  const b = await fleet.hooks.onLaunch!("beta");
  assert.deepEqual(Object.keys(b), ["warning"]);
  assert.match(b.warning!, /^beta is not on the relay: the relay name beta is held by an agent this install did not register, which was left in place/);
  assert.doesNotMatch(b.warning!, /could not be reached/);
  await fleet.hooks.onStop!("coordinator");
  await fleet.hooks.onStop!("beta");
  // One registration attempt for beta, none for the coordinator's name, and no DELETE at all.
  assert.deepEqual(fake.requests, ["POST /agents"]);
  assert.deepEqual(fake.agents.get("coordinator"), coordinator);
  assert.deepEqual(fake.agents.get("beta"), theirs);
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
  // If it may launch boats: where the relay is, and no workspace key or coordinator token (issue #10).
  assert.deepEqual(a.fleetFiles!.map((f) => [f.path, JSON.parse(f.content)]), [[".config/flotilla/relay.json", { url: STATE.url, workspaceId: STATE.workspaceId }]]);
  assert.equal(a.joinRelay, undefined, "a boat launched here has its relay name already");
  await fleet.hooks.onStop!("alpha");
  assert.deepEqual(fake.names(), []);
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

test("Agent Relay refuses cloud coordinator destinations before publishing a CLI or tool message", async (t) => {
  const fake = fakeRelay();
  t.mock.method(globalThis, "fetch", fake.fetchImpl);
  const { fleet } = fakeFleet();
  fleet.list = async () => [{
    id: "bx_cloud", name: "coord-ab12", state: "running", harness: "claude", accounts: [], role: "coordinator", coordinatorIdentity: "ab12",
  }];
  await assert.rejects(relayCommand(fleet, ["send", "coord-ab12", "news"], STATE), /flotilla ask ab12/);
  const [send] = relayTools(attachRelay(fleet, STATE));
  for (const to of ["COORD-AB12", "bx_cloud"]) {
    await assert.rejects(send.run(fleet, { to, text: "news" }), /flotilla ask ab12/);
  }
  assert.deepEqual(fake.sent, []);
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
