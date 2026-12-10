// Issue #10: a boat that launches boats holds no Relay workspace key. Its relay.json says where the relay
// is and nothing more, its boats are labelled to join, and the bridge where the key is registers each,
// never under the coordinator's name, a live boat's, or one another agent holds. In-memory fakes only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Fleet, type BoatInfo } from "../src/fleet.ts";
import { attachRelay, relayTools } from "../src/relay/bridge.ts";
import { relayCommand } from "../src/relay/cli.ts";
import { RELAY_TOKEN_FILE, memoryAgentIds, type RelayMembership, type RelayState } from "../src/relay/relaycast.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));

const WORKSPACE_KEY = "rk_live_workspace_key_sample_0001";
const COORDINATOR_TOKEN = "at_live_coordinator_token_sample_0001";
const STATE: RelayState = { url: "https://relay.test/v1", workspaceId: "ws_1", workspaceKey: WORKSPACE_KEY, coordinatorToken: COORDINATOR_TOKEN, since: 7 };

/**
 * A Relaycast server in memory: each agent's current token (by name, as the real one compares names,
 * case-insensitively) and immutable id, and every call with the key it came with.
 */
function fakeRelay() {
  const held = new Map<string, { name: string; id: string; token: string }>();
  const agents = {
    get: (name: string) => held.get(name.toLowerCase())?.token,
    has: (name: string) => held.has(name.toLowerCase()),
    /** Another participant registering `name` straight on the server, as an agent outside this install would. */
    put: (name: string, token: string) => void held.set(name.toLowerCase(), { name, id: `agent_${++ids}`, token }),
  };
  const calls: { method: string; path: string; auth: string }[] = [];
  let minted = 0;
  let ids = 0;
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/v1", "");
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    calls.push({ method, path, auth });
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
    if (auth !== WORKSPACE_KEY) return new Response(JSON.stringify({ ok: false, error: { code: "unauthorized", message: "workspace key required" } }));
    const notFound = () => new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "Agent not found" } }), { status: 404 });
    if (method === "POST" && path === "/agents") {
      if (held.has(body.name.toLowerCase())) return new Response(JSON.stringify({ ok: false, error: { code: "agent_already_exists", message: "exists" } }), { status: 409 });
      const a = { name: body.name, id: `agent_${++ids}`, token: `tok-${body.name}-${++minted}` };
      held.set(body.name.toLowerCase(), a);
      return ok(a);
    }
    if (method === "DELETE" && path.startsWith("/agents/")) {
      return held.delete(decodeURIComponent(path.slice("/agents/".length)).toLowerCase()) ? new Response("") : notFound();
    }
    // Releases the agent only while it has the expected immutable id, as the relay does; otherwise it stays.
    if (method === "POST" && path === "/agents/release-exact") {
      if (!new Headers(init.headers).get("idempotency-key")) return new Response(JSON.stringify({ ok: false, error: { code: "idempotency_key_required", message: "Idempotency-Key is required" } }), { status: 400 });
      const a = held.get(String(body.name).toLowerCase());
      if (!a || a.name !== body.name || a.id !== body.expected_agent_id) {
        return new Response(JSON.stringify({ ok: false, error: { code: "agent_identity_mismatch", message: "no longer matches the expected immutable identity" } }), { status: 409 });
      }
      held.delete(a.name.toLowerCase());
      return new Response(JSON.stringify({ ok: true, data: { action_name: "release", input: body, status: "completed" } }), { status: 201 });
    }
    if (method === "GET" && path.startsWith("/agents/")) {
      const a = held.get(decodeURIComponent(path.slice("/agents/".length)).toLowerCase());
      return a ? ok({ name: a.name, id: a.id }) : notFound();
    }
    if (method === "GET" && path === "/agents") return ok([...held.values()].map((a) => ({ name: a.name, id: a.id })));
    if (method === "GET" && path === "/workspace/events") return ok({ events: [], next_since: Number(u.searchParams.get("since")) });
    return ok({});
  }) as typeof fetch;
  return { agents, calls, fetchImpl };
}

/** A request that would take an agent off the relay: a DELETE by name, or a release by id. */
const removes = (c: { method: string; path: string }) => (c.method === "DELETE" && c.path.startsWith("/agents/")) || (c.method === "POST" && c.path === "/agents/release-exact");

/** A Boat with sandboxes, scoped keys, commands and file uploads in memory. */
function fakeBoat() {
  const calls: { method: string; path: string; body?: any }[] = [];
  const boxes = new Map<string, any>();
  const uploads: { id: string; path: string; content: string }[] = [];
  let failUploads = 0;
  let n = 0;
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    if (u.host === "upload.test") {
      uploads.push({ id: u.pathname.slice(1), path: u.searchParams.get("path")!, content: new TextDecoder().decode(init.body as Uint8Array) });
      return new Response("", { status: 200 });
    }
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (path === "/ai-proxy") return json(200, { enabled: true });
    if (path === "/credential-profiles" && method === "GET") return json(200, { profiles: [] });
    if (path === "/credential-profiles" && method === "POST") return json(201, { profile: { id: `prof_${body.name}`, name: body.name } });
    if (/^\/credential-profiles\/[^/]+\/keys\//.test(path)) return json(200, { ok: true });
    if (path === "/environments" && method === "GET") return json(200, { environments: [] });
    if (path === "/environments" && method === "POST") return json(200, { environments: [{ id: `env_${body.name}`, name: body.name }] });
    if (/^\/environments\/[^/]+$/.test(path)) return json(200, { environment: body });
    if (path === "/api-keys/scoped" && method === "POST") return json(201, { apiKey: { id: `sak_${++n}`, name: body.name }, secret: `boat_scoped_${n}` });
    if (path === "/sandboxes" && method === "POST") {
      const id = `bx_${++n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels });
      return json(202, { id });
    }
    if (path.startsWith("/sandboxes?")) return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    const up = /^\/sandboxes\/([^/]+)\/files\/upload-url$/.exec(path);
    if (up && method === "POST") {
      if (failUploads > 0) return failUploads--, json(409, { code: "not_ready", message: "the sandbox is still starting" });
      return json(200, { url: `https://upload.test/${up[1]}?path=${encodeURIComponent(body.path)}`, method: "PUT" });
    }
    const sm = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?$/.exec(path);
    if (sm && !sm[2] && method === "GET") return json(200, boxes.get(sm[1]));
    if (sm && !sm[2] && method === "DELETE") return boxes.delete(sm[1]), json(200, {});
    if (sm && sm[2] === "/commands") return json(200, { exitCode: 0, stdout: body.command.startsWith("cat ~/.flotilla/step.exit") ? "0\n" : "", stderr: "" });
    return json(404, { path });
  }) as typeof fetch;
  /** Puts a sandbox in the fleet as a boat's flotilla could, whatever its labels say. */
  const put = (name: string, labels: Record<string, string>, state = "ready") => {
    const id = `bx_${++n}`;
    boxes.set(id, { id, name: `test-${name}`, state, labels: { flotilla: "1", "flotilla.name": name, "flotilla.harness": "claude", ...labels } });
    return id;
  };
  return { calls, boxes, uploads, fetchImpl, put, failNextUploads: (k: number) => void (failUploads = k) };
}

function controllerConfig(): Config {
  const config = defaultConfig("test-");
  config.boat.source = "https://example.test/flotilla.git";
  config.packs.lead = { canLaunch: true };
  return config;
}

function controller(boat: ReturnType<typeof fakeBoat>, relay: ReturnType<typeof fakeRelay>) {
  const clock = { t: 1_000_000 };
  const fleet = new Fleet(controllerConfig(), new BoatClient({ apiKey: "boat_full_admin", fetch: boat.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant-real" }, async () => CATALOG);
  fleet.boatKey = "boat_full_admin";
  fleet.pollMs = 1;
  fleet.commitCheck = async () => "yes";
  const saved: RelayState[] = [];
  const notices: string[] = [];
  fleet.hooks.onNotice = (name, text) => notices.push(`${name}: ${text}`);
  const r = attachRelay(fleet, STATE, relay.fetchImpl, (s) => saved.push(s), 1, () => clock.t, undefined, memoryAgentIds());
  return { fleet, relay: r, saved, notices, clock };
}

test("a boat that launches boats gets relay.json without the workspace key or the coordinator token; its own launches never call the relay", async () => {
  const boat = fakeBoat();
  const relay = fakeRelay();
  const home = controller(boat, relay);
  await home.fleet.launch({ name: "lead", agent: "claude", pack: "lead" });
  const create = boat.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  const relayJson = create.files.find((f: { path: string }) => f.path === ".config/flotilla/relay.json");
  assert.ok(relayJson, "a lead boat is told where the relay is");
  assert.deepEqual(JSON.parse(relayJson.content), { url: STATE.url, workspaceId: STATE.workspaceId });
  const all = JSON.stringify(create);
  assert.equal(all.includes(WORKSPACE_KEY), false, "no workspace key anywhere in the lead boat");
  assert.equal(all.includes(COORDINATOR_TOKEN), false, "no coordinator token anywhere in the lead boat");
  assert.match(create.env.FLOTILLA_RELAY_TOKEN, /^tok-lead-/, "the lead boat itself is on the relay, with its own token");

  // On the lead boat: its flotilla reads that relay.json and launches a child.
  const kitConfig = JSON.parse(create.files.find((f: { path: string }) => f.path === ".config/flotilla/config.json").content) as Config;
  const onBoat = new Fleet(kitConfig, new BoatClient({ apiKey: "boat_scoped_1", fetch: boat.fetchImpl }), { ...create.env }, async () => CATALOG);
  onBoat.pollMs = 1;
  const relayCalls = relay.calls.length;
  const member = attachRelay(onBoat, JSON.parse(relayJson.content) as RelayMembership, () => assert.fail("a boat's flotilla never calls the relay"));
  assert.equal(member.mode, "relay");
  assert.equal(member.cast, undefined, "no relay client: nothing to register, replace or remove agents with");
  assert.equal(member.state, undefined);
  assert.deepEqual(await member.hub.status(), { up: true, mode: "relay", url: STATE.url });
  await onBoat.launch({ name: "lead-kid", agent: "claude", pack: "none" });
  assert.equal(relay.calls.length, relayCalls, "launching a child made no relay call");
  const kid = boat.calls.filter((c) => c.path === "/sandboxes" && c.method === "POST").at(-1)!.body;
  assert.equal(kid.env.FLOTILLA_RELAY_URL, STATE.url);
  assert.equal(kid.env.FLOTILLA_RELAY_TOKEN, undefined, "the child's token comes from the bridge, not its launcher");
  assert.equal(kid.labels["flotilla.relay"], "join");
  assert.equal(kid.labels["flotilla.parent"], "lead");
  assert.ok(kid.files.some((f: { path: string }) => f.path === ".flotilla/relay.py"));
  assert.match(kid.files.find((f: { path: string }) => f.path === "AGENTS.md").content, /Your relay name is `lead-kid`/);
  await onBoat.stop("lead-kid");
  assert.equal(relay.calls.length, relayCalls, "stopping a child made no relay call either");
});

test("the bridge puts a boat's boat on the relay and hands it its token in a file, once", async () => {
  const boat = fakeBoat();
  const relay = fakeRelay();
  const home = controller(boat, relay);
  await home.fleet.launch({ name: "lead", agent: "claude", pack: "lead" });
  const kidId = boat.put("lead-kid", { "flotilla.parent": "lead", "flotilla.depth": "2", "flotilla.relay": "join" });
  // Still starting: not yet.
  const startingId = boat.put("slow-kid", { "flotilla.parent": "lead", "flotilla.relay": "join" }, "creating");
  // A boat launched from here, with no join label: its name came with its launch.
  boat.put("plain", {});

  await home.relay.enroll!();
  const token = relay.agents.get("lead-kid")!;
  assert.match(token, /^tok-lead-kid-/);
  assert.deepEqual(boat.uploads, [{ id: kidId, path: `/home/user/${RELAY_TOKEN_FILE}`, content: token + "\n" }]);
  assert.equal(relay.agents.has("slow-kid"), false);
  assert.equal(relay.agents.has("plain"), false);
  assert.deepEqual(home.saved.at(-1)!.enrolled, { "lead-kid": kidId });
  assert.equal(home.saved.at(-1)!.workspaceKey, WORKSPACE_KEY, "the key stays where it was");

  // Looked at again: nothing new. Once up, the slow one joins too.
  await home.relay.enroll!();
  assert.equal(boat.uploads.length, 1);
  assert.equal(relay.agents.get("lead-kid"), token);
  boat.boxes.get(startingId).state = "ready";
  await home.relay.enroll!();
  assert.deepEqual(boat.uploads.map((u) => u.id), [kidId, startingId]);
  // The upload carries the token; the audit-logged Boat calls never do.
  assert.equal(JSON.stringify(boat.calls).includes(token), false);
});

test("a boat's boat never takes the coordinator's name or another agent's: the bridge refuses it, and says so once", async () => {
  const boat = fakeBoat();
  const relay = fakeRelay();
  const home = controller(boat, relay);
  await home.fleet.launch({ name: "lead", agent: "claude", pack: "lead" });
  // An agent outside the fleet, and the coordinator, already on the relay.
  relay.agents.put("coordinator", COORDINATOR_TOKEN);
  relay.agents.put("reviewer", "tok-outside-reviewer");
  const leadToken = relay.agents.get("lead")!;
  // What a compromised lead boat could make with its launch key: boats named for them.
  boat.put("coordinator", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  boat.put("Coordinator", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  boat.put("reviewer", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  boat.put("lead", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  boat.put("Bad,Name", { "flotilla.parent": "lead", "flotilla.relay": "join" });

  const lines: string[] = [];
  await home.relay.enroll!((l) => lines.push(l));
  const asked = relay.calls.filter((c) => c.method === "POST" && c.path === "/agents").length;
  await home.relay.enroll!((l) => lines.push(l));
  assert.equal(relay.calls.filter((c) => c.method === "POST" && c.path === "/agents").length, asked, "a name the relay refused is not asked for at every look");
  home.clock.t += 10_001;
  await home.relay.enroll!((l) => lines.push(l));
  assert.equal(relay.calls.filter((c) => c.method === "POST" && c.path === "/agents").length, asked + 1, "but is asked for again later");
  assert.equal(relay.agents.get("coordinator"), COORDINATOR_TOKEN);
  assert.equal(relay.agents.get("reviewer"), "tok-outside-reviewer");
  assert.equal(relay.agents.get("lead"), leadToken);
  assert.equal(relay.agents.has("Bad,Name"), false);
  assert.equal(relay.calls.some(removes), false, "no agent was removed or released");
  assert.deepEqual(boat.uploads, [], "no token went to any of them");
  assert.deepEqual(home.notices.sort(), [
    "Bad,Name: not put on the relay: its name is not a boat name",
    "Coordinator: not put on the relay: the coordinator's name is not a boat's",
    "coordinator: not put on the relay: the coordinator's name is not a boat's",
    "lead: not put on the relay: another boat in the fleet has its name",
    "reviewer: not put on the relay: the relay name reviewer is held by an agent this install did not register, which was left in place",
  ]);
  assert.equal(lines.length, 5, "each is said once");
});

test("a name the bridge gave a boat that is gone goes to the next boat that asks for it, and the bridge never deletes it on its own", async () => {
  const boat = fakeBoat();
  const relay = fakeRelay();
  const home = controller(boat, relay);
  const firstId = boat.put("kid", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  await home.relay.enroll!();
  const first = relay.agents.get("kid")!;

  // The boat is gone (its launcher stopped it, or it expired): its agent stays until the name is asked for.
  boat.boxes.delete(firstId);
  await home.relay.enroll!();
  assert.equal(relay.agents.get("kid"), first);
  assert.deepEqual(home.saved.at(-1)!.enrolled, {});
  assert.equal(relay.calls.some(removes), false);
  const againId = boat.put("kid", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  await home.relay.enroll!();
  assert.notEqual(relay.agents.get("kid"), first, "a fresh token for the new boat");
  assert.deepEqual(home.saved.at(-1)!.enrolled, { kid: againId });

  // Gone again, and a boat launched from here takes the name: the bridge leaves its agent alone.
  boat.boxes.delete(againId);
  await home.fleet.launch({ name: "kid", agent: "claude", pack: "none" });
  const mine = relay.agents.get("kid")!;
  const removals = relay.calls.filter(removes).length;
  await home.relay.enroll!();
  await home.relay.enroll!();
  assert.equal(relay.agents.get("kid"), mine);
  assert.equal(relay.calls.filter(removes).length, removals);
  assert.equal(relay.calls.some((c) => c.method === "DELETE"), false, "an agent is only ever released by its id, never deleted by name");
  assert.deepEqual(home.saved.at(-1)!.enrolled, {});
});

test("a token that cannot be put on the boat gives the name back, and the bridge tries again", async () => {
  const boat = fakeBoat();
  const relay = fakeRelay();
  const home = controller(boat, relay);
  const id = boat.put("kid", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  boat.failNextUploads(1);
  const lines: string[] = [];
  await home.relay.enroll!((l) => lines.push(l));
  assert.equal(relay.agents.has("kid"), false);
  assert.match(lines.join("\n"), /kid: not on the relay yet: its token could not be put on the boat .*trying again/);
  assert.deepEqual(home.notices, [], "a passing failure is not news for the coordinator");
  await home.relay.enroll!((l) => lines.push(l));
  assert.equal(boat.uploads.length, 0, "not tried again at once");
  home.clock.t += 10_001;
  await home.relay.enroll!((l) => lines.push(l));
  assert.deepEqual(boat.uploads.map((u) => u.id), [id]);
  assert.equal(boat.uploads[0].content, relay.agents.get("kid") + "\n");
});

test("the bridge enrolls boats' boats on its own once started, and stops with it", async () => {
  const boat = fakeBoat();
  const relay = fakeRelay();
  const home = controller(boat, relay);
  boat.put("kid", { "flotilla.parent": "lead", "flotilla.relay": "join" });
  home.relay.startBridge(() => {}, 5);
  const deadline = Date.now() + 2000;
  while (!boat.uploads.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  home.relay.stop();
  assert.equal(boat.uploads.length, 1);
  assert.ok(relay.agents.has("kid"));
});

test("on a boat with no relay key, the relay tools and commands do only what needs none", async () => {
  const told: string[] = [];
  const fleet = {
    hooks: {},
    list: async () => [{ name: "mine" }] as BoatInfo[],
    guard: async () => ({}),
    tell: async (name: string) => (told.push(name), { how: "steered" as const }),
  } as unknown as Fleet;
  const membership: RelayMembership = { url: STATE.url, workspaceId: STATE.workspaceId };
  const member = attachRelay(fleet, membership, () => assert.fail("no relay call"));
  const [send, messages] = relayTools(member);
  await send.run(fleet, { to: "mine", text: "go" });
  assert.deepEqual(told, ["mine"]);
  await assert.rejects(send.run(fleet, { to: "elsewhere", text: "hi" }), /no boat named elsewhere here; this flotilla holds no relay key/);
  assert.equal(await messages.run(fleet, {}), "no messages yet");
  await assert.rejects(relayCommand(fleet, ["bridge"], membership), /holds no relay workspace key, so it cannot bridge/);
});
