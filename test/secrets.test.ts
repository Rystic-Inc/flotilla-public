import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkAccount, findKind } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { COORDINATOR_LOGIN_TERMS_NOTE, coordinatorAuth, coordinatorChoices } from "../src/coordinator.ts";
import {
  BOAT_ENV_FILE,
  BOAT_PROXY_SENTINEL,
  Fleet,
  LAUNCH_KEY_ACTIONS,
  MAX_NETWORK_ALLOW,
  boatResourceName,
  defaultNetworkAllow,
  normalizeAllowEntry,
  resolveNetworkPolicy,
} from "../src/fleet.ts";
import { serveUi } from "../src/ui/server.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));

type Call = { method: string; path: string; body?: any };

function fakeBoat(opts: { forbidProxy?: boolean; forbidScopedKeys?: boolean; forbidNetwork?: boolean; failCreate?: boolean } = {}) {
  const calls: Call[] = [];
  const boxes = new Map<string, any>();
  const profiles = new Map<string, any>();
  const environments = new Map<string, any>();
  const keys = new Map<string, any>();
  const revoked: string[] = [];
  let aiProxyEnabled = false;
  let boxN = 0;
  let keyN = 0;

  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });

    if (path === "/ai-proxy") {
      if (opts.forbidProxy) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform account.admin." });
      if (method === "GET") return json(200, { enabled: aiProxyEnabled });
      if (method === "PUT") return (aiProxyEnabled = Boolean(body.enabled)), json(200, { enabled: aiProxyEnabled });
    }
    if (path === "/credential-profiles") {
      if (opts.forbidProxy) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform account.admin." });
      if (method === "GET") return json(200, { profiles: [...profiles.values()] });
      if (method === "POST") {
        const p = { id: `prof_${body.name}`, name: body.name, connected: [] as string[], values: {} as Record<string, string> };
        profiles.set(body.name, p);
        return json(201, { profile: p });
      }
    }
    const pm = /^\/credential-profiles\/([^/]+)\/keys\/([^/]+)$/.exec(path);
    if (pm && method === "PUT") {
      if (opts.forbidProxy) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform account.admin." });
      const p = profiles.get(decodeURIComponent(pm[1]));
      if (p) {
        const cred = decodeURIComponent(pm[2]);
        if (!p.connected.includes(cred)) p.connected.push(cred);
        p.values[cred] = body.value;
      }
      return json(200, { ok: true });
    }
    if (path === "/environments") {
      if (opts.forbidProxy) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform environment.write." });
      if (method === "GET") return json(200, { environments: [...environments.values()] });
      if (method === "POST") {
        const e = { id: `env_${body.name}`, name: body.name, safeForThirdParties: body.safeForThirdParties ?? true, proxyAiCredentials: false, credentialProfileId: null, network: null };
        environments.set(e.id, e);
        return json(200, { environments: [...environments.values()] });
      }
    }
    const em = /^\/environments\/([^/]+)$/.exec(path);
    if (em && method === "PUT") {
      if (opts.forbidProxy) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform environment.write." });
      const e = environments.get(decodeURIComponent(em[1]));
      if (e) Object.assign(e, body);
      return json(200, { environment: e });
    }
    if (path === "/api-keys/scoped" && method === "POST") {
      if (opts.forbidScopedKeys) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform account.admin." });
      const id = `sak_${++keyN}`;
      const k = { id, name: body.name, actions: body.actions, ttl: body.ttl };
      keys.set(id, k);
      return json(201, { apiKey: k, secret: `boat_scoped_${keyN}` });
    }
    const km = /^\/api-keys\/([^/]+)$/.exec(path);
    if (km && method === "DELETE") {
      revoked.push(decodeURIComponent(km[1]));
      return json(200, { ok: true });
    }
    if (path === "/sandboxes" && method === "POST") {
      if (opts.failCreate) return json(503, { code: "no_ready_machine", message: "no machine free" });
      if (opts.forbidNetwork && body.network && body.network.mode !== "open") {
        return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform network.write." });
      }
      const id = `bx_${++boxN}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels, network: body.network });
      return json(202, { id });
    }
    if (path.startsWith("/sandboxes?") && method === "GET") {
      return json(200, { sandboxes: [...boxes.values()].filter((b) => b.labels?.flotilla === "1"), pageInfo: { hasMore: false } });
    }
    const sm = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?$/.exec(path);
    if (sm && !sm[2] && method === "GET") return json(200, boxes.get(sm[1]));
    if (sm && !sm[2] && method === "PATCH") return Object.assign(boxes.get(sm[1]), body), json(200, {});
    if (sm && !sm[2] && method === "DELETE") return boxes.delete(sm[1]), json(200, {});
    if (sm && sm[2] === "/network" && method === "PUT") {
      if (opts.forbidNetwork) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform network.write." });
      boxes.get(sm[1]).network = body;
      return json(200, { network: body });
    }
    if (sm && sm[2] === "/commands") return json(200, { exitCode: 0, stdout: "0\nok\n", stderr: "" });
    return json(404, { path });
  }) as typeof fetch;

  return { calls, boxes, profiles, environments, keys, revoked, fetchImpl, isProxyOn: () => aiProxyEnabled };
}

test("default launch routes model API keys through Boat AI proxy and leaves zero real secrets in env or files", async () => {
  const fake = fakeBoat();
  const config = defaultConfig("test-");
  const env = { ANTHROPIC_API_KEY: "sk-ant-real-secret", OPENAI_API_KEY: "sk-openai-real-secret" };
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }), env, async () => CATALOG);

  const info = await f.launch({ name: "clean", agent: "claude" });
  assert.equal(fake.isProxyOn(), true);
  assert.equal(fake.profiles.get("flotilla-anthropic").values["anthropic-api-key"], "sk-ant-real-secret");
  const boatEnv = fake.environments.get("env_flotilla-anthropic");
  assert.equal(boatEnv.safeForThirdParties, true);
  assert.equal(boatEnv.proxyAiCredentials, true);
  assert.equal(boatEnv.credentialProfileId, "flotilla-anthropic");

  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(create.environment, "flotilla-anthropic");
  assert.equal(create.noEnv, undefined);
  assert.equal(create.snapshots, false);
  // Zero real secrets in sandbox env or files.
  const serialized = JSON.stringify({ env: create.env, files: create.files, labels: create.labels });
  assert.equal(serialized.includes("sk-ant-real-secret"), false);
  assert.equal(serialized.includes("sk-openai-real-secret"), false);
  assert.equal(serialized.includes("boat_admin"), false);
  assert.deepEqual(create.env, { FLOTILLA_BOAT: "clean", FLOTILLA_DEPTH: "1" });
  assert.equal(info.network, "allow");
});

test("AI proxy fails closed when the Boat key lacks account.admin/environment.write, and aiProxy: false opts out explicitly", async () => {
  const config = defaultConfig("test-");
  const env = { ANTHROPIC_API_KEY: "sk-ant-real-secret" };

  const restricted = fakeBoat({ forbidProxy: true });
  const f1 = new Fleet(config, new BoatClient({ apiKey: "boat_ci", fetch: restricted.fetchImpl }), env, async () => CATALOG);
  await assert.rejects(f1.launch({ name: "blocked", agent: "claude" }), /AI credentials proxy could not be configured.*account\.admin/);
  assert.equal(restricted.calls.some((c) => c.path === "/sandboxes" && c.method === "POST"), false);

  // Explicit opt-out passes direct keys with noEnv: true.
  const directFake = fakeBoat();
  const directConfig: Config = { ...config, boat: { ...config.boat, aiProxy: false } };
  const f2 = new Fleet(directConfig, new BoatClient({ apiKey: "boat_admin", fetch: directFake.fetchImpl }), env, async () => CATALOG);
  await f2.launch({ name: "direct", agent: "claude" });
  const create = directFake.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(create.noEnv, true);
  assert.equal(create.environment, undefined);
  assert.equal(create.env.ANTHROPIC_API_KEY, "sk-ant-real-secret");
});

test("non-proxyable Gemini keys warn clearly, while boatProfile accounts proxy with zero local secret", async () => {
  const fake = fakeBoat();
  const config = defaultConfig("test-");
  config.accounts.profiled = { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: BOAT_PROXY_SENTINEL } }, boatProfile: "team-default" };
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }), { GEMINI_API_KEY: "gm-secret" }, async () => CATALOG);
  f.pollMs = 1;

  // boatProfile account is ready with no local secret and checkAccount reports proxied.
  assert.equal(f.accountProblem("profiled"), undefined);
  const check = await checkAccount("profiled", config.accounts.profiled, () => f.accountEnv(["profiled"]));
  assert.deepEqual([check.ok, check.detail], [true, "proxied through Boat (team-default)"]);

  await f.launch({ name: "prof-boat", harness: "claude", model: "opus-5-5", accounts: ["profiled"] });
  assert.equal(fake.calls.some((c) => c.path.includes("/credential-profiles/team-default/keys")), false);
  const envObj = fake.environments.get("env_flotilla-profiled");
  assert.equal(envObj.credentialProfileId, "team-default");

  // Gemini API key is not proxied by Boat yet, so it passes directly with a warning.
  const gem = await f.launch({ name: "gem-boat", agent: "neon" });
  assert.match(gem.warnings!.join("\n"), /does not support Google Gemini API keys/);
  const gemCreate = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "test-gem-boat")!.body;
  assert.equal(gemCreate.noEnv, true);
  assert.equal(gemCreate.env.GEMINI_API_KEY, "gm-secret");
});

test("a boat given an account gets the hosts its service needs on its allow-list, and an account can name its own", async () => {
  assert.equal(findKind("linear")?.id, "linear-api-key");
  const fake = fakeBoat();
  const config = defaultConfig("test-");
  config.boat.aiProxy = false;
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  config.accounts.tracker = { vendor: "other", env: { TRACKER_TOKEN: { fromEnv: "TRACKER_TOKEN" } }, hosts: ["https://tracker.example.com/api"] };
  const env = { ANTHROPIC_API_KEY: "sk-ant", LINEAR_API_KEY: "lin_api_test", TRACKER_TOKEN: "tt" };
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }), env, async () => CATALOG);
  const created = (name: string) => fake.calls.find((c) => c.path === "/sandboxes" && c.method === "POST" && c.body.name.endsWith(name))!.body;

  await f.launch({ name: "plain", agent: "claude", pack: "none" });
  assert.equal(created("plain").network.allow.includes("api.linear.app"), false);
  await f.launch({ name: "tickets", agent: "claude", pack: "none", accounts: ["anthropic", "linear"] });
  assert.ok(created("tickets").network.allow.includes("api.linear.app"));
  assert.equal(created("tickets").env.LINEAR_API_KEY, "lin_api_test");
  await f.launch({ name: "own", agent: "claude", pack: "none", accounts: ["anthropic", "tracker"] });
  assert.ok(created("own").network.allow.includes("tracker.example.com"));
  // An open boat needs no list.
  await f.launch({ name: "wide", agent: "claude", pack: "none", accounts: ["anthropic", "linear"], network: "open" });
  assert.deepEqual(created("wide").network, { mode: "open" });
});

test("network policy defaults to an allow-list including model APIs, registries, and GitHub (no Rystic hosts by default)", async () => {
  const config = defaultConfig("test-");
  const policy = resolveNetworkPolicy(config);
  assert.equal(policy.mode, "allow");
  assert.ok(policy.allow!.includes("api.anthropic.com"));
  assert.ok(policy.allow!.includes("api.openai.com"));
  assert.ok(policy.allow!.includes("github.com"));
  assert.ok(policy.allow!.includes("*.githubusercontent.com"));
  assert.ok(policy.allow!.includes("*.npmjs.org"));
  assert.ok(policy.allow!.includes("pypi.org"));
  assert.equal(policy.allow!.includes("lease.rystic.ai"), false);
  assert.equal(policy.allow!.includes("www.rystic.ai"), false);
  assert.equal(policy.allow!.includes("registry.rystic.ai"), false);
  assert.ok(policy.allow!.length <= MAX_NETWORK_ALLOW);

  // Custom extra hosts are normalized; boat.dev is stripped.
  assert.equal(normalizeAllowEntry("https://api.staging.example:443/v1"), "api.staging.example");
  assert.equal(normalizeAllowEntry("boat.dev"), undefined);
  assert.equal(normalizeAllowEntry("api.boat.dev"), undefined);
  const custom = resolveNetworkPolicy(
    { boat: { ...config.boat, network: { allow: ["example.org", "boat.dev"] } } },
    undefined,
    { networkAllow: ["extra.example"] },
    ["https://armadillo.agentrelay.com"],
  );
  assert.ok(custom.allow!.includes("example.org"));
  assert.ok(custom.allow!.includes("extra.example"));
  assert.ok(custom.allow!.includes("armadillo.agentrelay.com"));
  assert.equal(custom.allow!.some((h) => h.includes("boat.dev")), false);

  // Exceeding Boat's 100-entry limit or empty replaceDefault is rejected.
  const tooMany = Array.from({ length: 101 }, (_, i) => `h${i}.example.com`);
  assert.throws(() => resolveNetworkPolicy({ boat: { ...config.boat, network: { allow: tooMany, replaceDefault: true } } }), /exceeding Boat's limit of 100/);
  assert.throws(() => resolveNetworkPolicy({ boat: { ...config.boat, network: { allow: [], replaceDefault: true } } }), /cannot be empty/);
  assert.deepEqual(resolveNetworkPolicy(config, undefined, { network: "open" }), { mode: "open" });
  assert.deepEqual(resolveNetworkPolicy(config, undefined, { network: "deny" }), { mode: "deny" });
  assert.equal(defaultNetworkAllow().includes("lease.rystic.ai"), false);
  assert.equal(defaultNetworkAllow().includes("www.rystic.ai"), false);
  assert.equal(defaultNetworkAllow().includes("registry.rystic.ai"), false);
  assert.equal(boatResourceName(["b", "a"]), "flotilla-a-b");
  assert.ok(boatResourceName(["a".repeat(80)]).length <= 64);
});

test("network policy fails closed without network.write, and supports live switching via setNetwork and UI route", async () => {
  const noNet = fakeBoat({ forbidNetwork: true });
  const config = defaultConfig("test-");
  const f1 = new Fleet(config, new BoatClient({ apiKey: "boat_ci", fetch: noNet.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  await assert.rejects(f1.launch({ name: "nonet", agent: "claude", pack: "none" }), /network\.write.*--network open/);

  // With network.write, launching defaults to allow and can be toggled to open and back via PUT /sandboxes/{id}/network.
  const fake = fakeBoat();
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  await f.launch({ name: "alpha", agent: "claude" });
  assert.equal((await f.find("alpha")).network, "allow");

  const opened = await f.setNetwork("alpha", "open");
  assert.deepEqual(opened, { mode: "open" });
  assert.equal(fake.calls.some((c) => c.method === "PUT" && c.path === "/sandboxes/bx_1/network" && c.body.mode === "open"), true);
  assert.equal((await f.find("alpha")).network, "open");

  // UI route enforces x-flotilla header and switches network policy on click.
  const ui = await serveUi(f, { port: 0, saveConfig: () => {} });
  try {
    const blocked = await fetch(`${ui.url}/api/boats/alpha/network`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "allow" }) });
    assert.equal(blocked.status, 403);
    const ok = await fetch(`${ui.url}/api/boats/alpha/network`, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify({ mode: "allow" }) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).network.mode, "allow");
    assert.equal((await f.find("alpha")).network, "allow");
  } finally {
    await ui.close();
  }
});

test("extend sets a boat's new end from now, keeps to boat.maxLifetimeSeconds, and works through the UI route", async () => {
  const fake = fakeBoat();
  const config = defaultConfig("test-");
  config.boat.maxLifetimeSeconds = 4 * 3600;
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  await f.launch({ name: "alpha", agent: "claude" });
  const now = Date.parse("2026-12-11T12:00:00Z");
  const box = fake.boxes.get("bx_1");
  const patches = () => fake.calls.filter((c) => c.method === "PATCH" && c.path === "/sandboxes/bx_1").map((c) => c.body);

  // Started an hour ago: two hours more fits under the four-hour ceiling.
  box.createdAt = new Date(now - 3600_000).toISOString();
  assert.deepEqual(await f.extend("alpha", 2 * 3600, now), { boat: "alpha", expiresAt: "2026-12-11T14:00:00.000Z", ttlSeconds: 7200, capped: false });
  assert.deepEqual(patches().at(-1), { ttlSeconds: 7200 });

  // Five hours more would pass it: it gets the three left, and says so.
  const capped = await f.extend("alpha", 5 * 3600, now);
  assert.equal(capped.capped, true);
  assert.equal(capped.ttlSeconds, 3 * 3600);
  assert.equal(capped.expiresAt, "2026-12-11T15:00:00.000Z");
  assert.match(capped.note!, /capped at 4 h after it started \(boat\.maxLifetimeSeconds\)/);

  // At its ceiling: refused, and Boat is not asked.
  const before = patches().length;
  box.createdAt = new Date(now - 4 * 3600_000 + 30_000).toISOString();
  await assert.rejects(f.extend("alpha", 3600, now), /alpha is at its ceiling: boats run at most 4 h after they start/);
  assert.equal(patches().length, before);

  // No ceiling (0), or no known start: it gets what was asked.
  config.boat.maxLifetimeSeconds = 0;
  assert.equal((await f.extend("alpha", 3600, now)).capped, false);
  config.boat.maxLifetimeSeconds = 4 * 3600;
  delete box.createdAt;
  assert.equal((await f.extend("alpha", 10 * 3600, now)).ttlSeconds, 10 * 3600);
  await assert.rejects(f.extend("alpha", 0, now), /positive/);

  // The page's route runs fleet_extend: minutes from now, an hour when not given.
  const ui = await serveUi(f, { port: 0, saveConfig: () => {} });
  try {
    const post = (body: unknown) => fetch(`${ui.url}/api/boats/alpha/extend`, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) });
    const ok = await post({ minutes: 30 });
    assert.equal(ok.status, 200);
    const r = await ok.json();
    assert.equal(r.boat, "alpha");
    assert.ok(Math.abs(r.ttlSeconds - 1800) <= 2, String(r.ttlSeconds));
    assert.ok(Math.abs(Date.parse(r.expiresAt) - (Date.now() + 1800_000)) < 5000, r.expiresAt);
    assert.ok(Math.abs((await (await post({})).json()).ttlSeconds - 3600) <= 2);
    assert.ok(Math.abs(patches().at(-1).ttlSeconds - 3600) <= 2);
  } finally {
    await ui.close();
  }
});

test("canLaunch fails closed when scoped Boat keys cannot be created, and revokes the key if sandbox creation fails", async () => {
  const config = defaultConfig("test-");
  config.packs.launch = { canLaunch: true };
  config.boat.source = "https://example.test/flotilla.git";

  // No scoped key: the boat starts as a plain boat, and the full Boat key never enters it.
  const forbidden = fakeBoat({ forbidScopedKeys: true });
  const f1 = new Fleet(config, new BoatClient({ apiKey: "boat_full", fetch: forbidden.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  f1.boatKey = "boat_full";
  f1.pollMs = 1;
  const plain = await f1.launch({ name: "parent", agent: "claude", pack: "launch" });
  assert.ok(plain.warnings?.some((w) => /parent cannot launch boats/.test(w)), JSON.stringify(plain.warnings));
  const created = forbidden.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(JSON.stringify(created).includes("boat_full"), false);
  assert.equal(created.env.FLOTILLA_K_BOAT_API_KEY, undefined);
  assert.equal(created.files.some((x: any) => x.path === ".config/flotilla/config.json"), false);

  const failBox = fakeBoat({ failCreate: true });
  const f2 = new Fleet(config, new BoatClient({ apiKey: "boat_admin", fetch: failBox.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  await assert.rejects(f2.launch({ name: "parent", agent: "claude", pack: "launch" }), /no machine free/);
  assert.deepEqual(failBox.revoked, ["sak_1"]);
  assert.deepEqual(failBox.keys.get("sak_1").actions, [...LAUNCH_KEY_ACTIONS]);
});

test("pack envFiles stay off by default even when allowEnvFiles is passed only on one launch", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "flotilla-env-")), "env");
  writeFileSync(file, "CUSTOM_SECRET='super-secret'\n");
  const config = defaultConfig("test-");
  config.packs.work = { envFiles: [file] };
  const fake = fakeBoat();
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  f.pollMs = 1;

  const r1 = await f.launch({ name: "one", agent: "claude", pack: "work" });
  const c1 = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "test-one")!.body;
  assert.equal(JSON.stringify(c1).includes("super-secret"), false);
  assert.match(r1.warnings![0], /off by default/);

  const r2 = await f.launch({ name: "two", agent: "claude", pack: "work", allowEnvFiles: true });
  const c2 = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "test-two")!.body;
  assert.equal(c2.files.find((x: any) => x.path === BOAT_ENV_FILE).content, "export CUSTOM_SECRET='super-secret'\n");
  assert.match(r2.warnings![0], /1 secret from pack work's envFiles sent to two/);
});

test("coordinatorAuth prefers API key by default, sorts keys before logins, and attaches terms note to subscription logins", () => {
  const accounts: Config["accounts"] = {
    plan: { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: { fromEnv: "T" } }, claudeConfigDir: "~/.claude-plan" },
    both: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "K" } }, claudeConfigDir: "~/.claude-both" },
    proxied: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: BOAT_PROXY_SENTINEL } }, boatEnvironment: "flotilla-anthropic" },
    api: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "ANTHROPIC_API_KEY" } } },
  };
  // Default prefers API key over subscription login.
  assert.deepEqual(coordinatorAuth({ accounts }), { account: "api", apiKey: { fromEnv: "ANTHROPIC_API_KEY" } });
  // Account with both key and claudeConfigDir prefers API key.
  assert.deepEqual(coordinatorAuth({ accounts, coordinator: { account: "both" } }), { account: "both", apiKey: { fromEnv: "K" } });
  // Explicit subscription login works and carries the vendor terms note.
  assert.deepEqual(coordinatorAuth({ accounts, coordinator: { account: "plan" } }), { account: "plan", claudeConfigDir: "~/.claude-plan", note: COORDINATOR_LOGIN_TERMS_NOTE });
  // Choices list API keys first, logins second with terms note, and exclude Boat-proxied-only accounts.
  assert.deepEqual(coordinatorChoices({ accounts }), [
    { account: "both", kind: "key" },
    { account: "api", kind: "key" },
    { account: "plan", kind: "login", note: COORDINATOR_LOGIN_TERMS_NOTE },
  ]);
});

test("organization Boat keys work with AI proxy on when per-environment proxyAiCredentials succeeds, and fail closed otherwise", async () => {
  const config = defaultConfig("test-");
  const env = { ANTHROPIC_API_KEY: "sk-ant-real-secret" };

  // Case 1: GET /ai-proxy returns 403 api_key_org_forbidden, but credential profiles & environments
  // succeed and the environment has proxyAiCredentials: true -> launch succeeds with zero real keys on the boat.
  const base = fakeBoat();
  const orgFetch: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api/v1", "");
    if (path === "/ai-proxy") {
      base.calls.push({ method: init?.method ?? "GET", path });
      return new Response(JSON.stringify({ code: "api_key_org_forbidden", message: "An organization API key cannot read or change account settings." }), { status: 403 });
    }
    return base.fetchImpl(url, init);
  };
  const f1 = new Fleet(config, new BoatClient({ apiKey: "boat_org", fetch: orgFetch }), env, async () => CATALOG);
  const info = await f1.launch({ name: "org-ok", agent: "claude" });
  assert.equal(info.state, "ready");
  const create = base.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(create.environment, "flotilla-anthropic");
  assert.equal(JSON.stringify({ env: create.env, files: create.files }).includes("sk-ant-real-secret"), false);

  // Case 2: GET /ai-proxy returns api_key_org_forbidden AND updateEnvironment leaves proxyAiCredentials false ->
  // fail closed with one plain sentence, never passing real keys or creating a sandbox.
  const unconfirmed = fakeBoat();
  const unconfirmedFetch: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api/v1", "");
    if (path === "/ai-proxy") {
      return new Response(JSON.stringify({ code: "api_key_org_forbidden", message: "Org key forbidden." }), { status: 403 });
    }
    if (/^\/environments\/[^/]+$/.test(path) && (init?.method ?? "GET") === "PUT") {
      return new Response(JSON.stringify({ environment: { id: "env_flotilla-anthropic", name: "flotilla-anthropic", safeForThirdParties: true, proxyAiCredentials: false } }), { status: 200 });
    }
    return unconfirmed.fetchImpl(url, init);
  };
  const f2 = new Fleet(config, new BoatClient({ apiKey: "boat_org", fetch: unconfirmedFetch }), env, async () => CATALOG);
  await assert.rejects(f2.launch({ name: "org-unconfirmed", agent: "claude" }), /organization key could not confirm.*AI proxy.*Setup/i);
  assert.equal(unconfirmed.calls.some((c) => c.path === "/sandboxes" && c.method === "POST"), false);

  // Case 3: /ai-proxy and /credential-profiles both return api_key_org_forbidden ->
  // fail closed with one plain sentence, never passing real keys or creating a sandbox.
  const blocked = fakeBoat();
  const blockedFetch: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api/v1", "");
    if (path === "/ai-proxy" || path === "/credential-profiles") {
      return new Response(JSON.stringify({ code: "api_key_org_forbidden", message: "Org key forbidden." }), { status: 403 });
    }
    return blocked.fetchImpl(url, init);
  };
  const f3 = new Fleet(config, new BoatClient({ apiKey: "boat_org", fetch: blockedFetch }), env, async () => CATALOG);
  await assert.rejects(f3.launch({ name: "org-blocked", agent: "claude" }), /organization key cannot configure Boat's AI proxy.*Setup/i);
  assert.equal(blocked.calls.some((c) => c.path === "/sandboxes" && c.method === "POST"), false);
});

test("harness launches add required install and auth hosts to the default allow-list", async () => {
  const config = defaultConfig("test-");
  const fake = fakeBoat();
  const f = new Fleet(
    config,
    new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }),
    { ANTHROPIC_API_KEY: "sk-ant", OPENAI_API_KEY: "sk-oai", GEMINI_API_KEY: "gm-key" },
    async () => CATALOG,
  );
  await f.launch({ name: "agy-net", agent: "neon" });
  const agyAllow: string[] = fake.calls.find((c) => c.path === "/sandboxes" && c.body?.name === "test-agy-net")!.body.network.allow;
  assert.ok(agyAllow.includes("antigravity.google"));
  assert.ok(agyAllow.includes("antigravity-cli-auto-updater-974169037036.us-central1.run.app"));
  assert.ok(agyAllow.includes("storage.googleapis.com"));
  assert.ok(agyAllow.includes("*.googleapis.com"));

  await f.launch({ name: "claude-net", agent: "claude" });
  const claudeAllow: string[] = fake.calls.find((c) => c.path === "/sandboxes" && c.body?.name === "test-claude-net")!.body.network.allow;
  assert.ok(claudeAllow.includes("claude.ai"));
  assert.ok(claudeAllow.includes("storage.googleapis.com"));

  await f.launch({ name: "codex-net", agent: "codex" });
  const codexAllow: string[] = fake.calls.find((c) => c.path === "/sandboxes" && c.body?.name === "test-codex-net")!.body.network.allow;
  assert.ok(codexAllow.includes("auth.openai.com"));
});
