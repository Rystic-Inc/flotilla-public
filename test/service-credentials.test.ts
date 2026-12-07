import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addAccount, checkAccount, findKind, type SecretStore } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { CREDENTIALS, describeAccount, hostsOfAccounts, isServiceAccount, launchChoices, parseCatalog, planLaunch } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { BOAT_ENV_FILE, Fleet, MAX_NETWORK_ALLOW, resolveNetworkPolicy } from "../src/fleet.ts";
import { savePack } from "../src/packs.ts";
import { checkSetup, serviceAccountScope } from "../src/setup.ts";
import { fleetToolsFor } from "../src/tools.ts";
import { serveUi } from "../src/ui/server.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
type Call = { method: string; path: string; body?: any };

function memoryStore() {
  const kept = new Map<string, string>();
  const store: SecretStore = {
    label: "memory store",
    put: (account, variable, value) => {
      const k = `mem/${account}.${variable}`;
      kept.set(k, value);
      return { fromFile: k };
    },
    drop: (ref) => {
      if ("fromFile" in ref) kept.delete(ref.fromFile);
    },
  };
  return { kept, store };
}

function fakeBoat() {
  const calls: Call[] = [];
  const boxes = new Map<string, any>();
  const profiles = new Map<string, any>();
  const environments = new Map<string, any>();
  let aiProxyEnabled = false;
  let n = 0;
  let keyN = 0;
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/ai-proxy" && method === "GET") return json(200, { enabled: aiProxyEnabled });
    if (path === "/ai-proxy" && method === "PUT") return (aiProxyEnabled = Boolean(body.enabled)), json(200, { enabled: aiProxyEnabled });
    if (path === "/credential-profiles" && method === "GET") return json(200, { profiles: [...profiles.values()] });
    if (path === "/credential-profiles" && method === "POST") {
      const p = { id: `prof_${body.name}`, name: body.name, connected: [] as string[] };
      profiles.set(body.name, p);
      return json(201, { profile: p });
    }
    const pm = /^\/credential-profiles\/([^/]+)\/keys\/([^/]+)$/.exec(path);
    if (pm && method === "PUT") return json(200, { ok: true });
    if (path === "/environments" && method === "GET") return json(200, { environments: [...environments.values()] });
    if (path === "/environments" && method === "POST") {
      const e = { id: `env_${body.name}`, name: body.name, safeForThirdParties: true, proxyAiCredentials: false, credentialProfileId: null };
      environments.set(e.id, e);
      return json(200, { environments: [...environments.values()] });
    }
    const em = /^\/environments\/([^/]+)$/.exec(path);
    if (em && method === "PUT") {
      const e = environments.get(decodeURIComponent(em[1]));
      if (e) Object.assign(e, body);
      return json(200, { environment: e });
    }
    if (path === "/api-keys/scoped" && method === "POST") {
      const id = `sak_${++keyN}`;
      return json(201, { apiKey: { id, name: body.name }, secret: `boat_scoped_${keyN}` });
    }
    if (/^\/api-keys\/([^/]+)$/.test(path) && method === "DELETE") return json(200, { ok: true });
    if (path === "/sandboxes" && method === "POST") {
      const id = `bx_${++n}`;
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
    if (sm && sm[2] === "/network" && method === "PUT") return (boxes.get(sm[1]).network = body), json(200, { network: body });
    if (sm && sm[2] === "/commands") return json(200, { exitCode: 0, stdout: "0\nok\n", stderr: "" });
    if (sm && sm[2] === "/prompt") return json(202, { promptId: "p1", conversationId: "c1", status: "queued" });
    return json(404, { path });
  }) as typeof fetch;
  return { calls, boxes, environments, fetchImpl };
}

test("linear, sentry, and vercel credential kinds declare env vars, least-privilege how-to, and hosts", async () => {
  const linear = findKind("linear")!;
  assert.ok(linear);
  assert.equal(linear.id, "linear-api-key");
  assert.equal(findKind("linear-api-key")?.id, "linear-api-key");
  assert.equal(findKind("linear-token")?.id, "linear-api-key");
  assert.deepEqual(linear.env, ["LINEAR_API_KEY"]);
  assert.equal(linear.billing, "none");
  assert.deepEqual(linear.hosts, ["api.linear.app"]);
  assert.match(linear.how, /Settings → Security & access → Personal API keys/);
  assert.match(linear.how, /least-privilege/i);

  const sentry = findKind("sentry")!;
  assert.deepEqual(sentry.env, ["SENTRY_AUTH_TOKEN"]);
  assert.deepEqual(sentry.hosts, ["sentry.io", "*.sentry.io"]);
  assert.equal(sentry.billing, "none");

  const vercel = findKind("vercel")!;
  assert.deepEqual(vercel.env, ["VERCEL_TOKEN"]);
  assert.deepEqual(vercel.hosts, ["api.vercel.com"]);
  assert.equal(vercel.billing, "none");

  assert.ok(CREDENTIALS.some((k) => k.id === "linear-api-key"));

  const config = defaultConfig();
  const { kept, store } = memoryStore();
  addAccount(config, { name: "linear", kind: linear, secret: "lin_api_test_secret" }, store);
  assert.equal(JSON.stringify(config).includes("lin_api_test_secret"), false);
  assert.equal(kept.get("mem/linear.LINEAR_API_KEY"), "lin_api_test_secret");
  assert.equal(isServiceAccount(config.accounts.linear), true);
  assert.equal(isServiceAccount(config.accounts.anthropic), false);
  assert.equal(describeAccount(config.accounts.linear), "Linear API key");
  assert.deepEqual(hostsOfAccounts(["linear"], config), ["api.linear.app"]);
  config.accounts.custom = { vendor: "other", env: { CUSTOM_KEY: { fromEnv: "CUSTOM_KEY" } }, hosts: ["custom.example.com"] };
  assert.deepEqual(hostsOfAccounts(["linear", "custom"], config), ["api.linear.app", "custom.example.com"]);
  delete config.accounts.custom;

  const choices = launchChoices(config, CATALOG, () => undefined);
  const linearChoice = choices.accounts.find((a) => a.name === "linear")!;
  assert.deepEqual(linearChoice, {
    name: "linear",
    label: "Linear API key",
    vendor: "linear",
    billing: "none",
    ready: true,
    hosts: ["api.linear.app"],
  });
  assert.equal(choices.harnesses.some((h) => h.models.some((m) => m.accounts.includes("linear"))), false);

  // Linear key probe checks viewer via GraphQL using raw Authorization header and rejects GraphQL errors.
  const seen: { url: string; auth: string; body: string }[] = [];
  const okFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: (init.headers as Record<string, string>).authorization, body: String(init.body) });
    return new Response(JSON.stringify({ data: { viewer: { name: "Ada", email: "ada@example.test" } } }), { status: 200 });
  }) as unknown as typeof fetch;
  const okCheck = await checkAccount("linear", config.accounts.linear, () => ({ LINEAR_API_KEY: "lin_api_ok" }), okFetch);
  assert.deepEqual(okCheck, { name: "linear", is: "Linear API key", ok: true, detail: "signed in to Linear as Ada" });
  assert.equal(seen[0].url, "https://api.linear.app/graphql");
  assert.equal(seen[0].auth, "lin_api_ok");

  const gqlErrFetch = (async () =>
    new Response(JSON.stringify({ errors: [{ message: "Authentication required" }] }), { status: 200 })) as unknown as typeof fetch;
  const gqlErr = await checkAccount("linear", config.accounts.linear, () => ({ LINEAR_API_KEY: "lin_api_bad" }), gqlErrFetch);
  assert.deepEqual([gqlErr.ok, gqlErr.detail], [false, "Authentication required"]);

  const http401 = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
  const bad = await checkAccount("linear", config.accounts.linear, () => ({ LINEAR_API_KEY: "lin_api_bad" }), http401);
  assert.deepEqual([bad.ok, bad.detail], [false, "api.linear.app answered 401: the key is not accepted"]);
});

test("planLaunch lets a launch name only a service account while keeping the default model account", () => {
  const config: Config = defaultConfig();
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  const plan = (ask: Parameters<typeof planLaunch>[0]) => planLaunch(ask, config, CATALOG);

  assert.deepEqual(plan({ agent: "claude", accounts: ["linear"] }).accounts, ["anthropic", "linear"]);
  assert.deepEqual(plan({ model: "sonnet", accounts: ["linear"] }).accounts, ["anthropic", "linear"]);
  assert.deepEqual(plan({ model: "sonnet", accounts: ["anthropic", "linear"] }).accounts, ["anthropic", "linear"]);
  assert.deepEqual(plan({ agent: "neon-signin", accounts: ["linear"] }).accounts, ["linear"]);
  // An incompatible model account paired with a service account is still rejected.
  assert.throws(() => plan({ model: "neon", accounts: ["openai", "linear"] }), /gemini-4-neon needs Google Gemini API key, and openai is OpenAI API key/);
});

test("service credential hosts are added only to boats holding that account, and setNetwork preserves them", async () => {
  const config = defaultConfig("svc-");
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  const fake = fakeBoat();
  const f = new Fleet(
    config,
    new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }),
    { ANTHROPIC_API_KEY: "sk-ant", LINEAR_API_KEY: "lin_api_real" },
    async () => CATALOG,
  );
  f.pollMs = 1;

  // Boat WITHOUT linear: receives neither LINEAR_API_KEY nor api.linear.app.
  const plain = await f.launch({ name: "plain", agent: "claude" });
  assert.deepEqual(plain.accounts, ["anthropic"]);
  const plainCreate = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "svc-plain")!.body;
  assert.equal("LINEAR_API_KEY" in plainCreate.env, false);
  assert.equal(plainCreate.network.allow.includes("api.linear.app"), false);
  assert.equal(JSON.stringify(plainCreate).includes("lin_api_real"), false);

  // Boat WITH linear: receives LINEAR_API_KEY and api.linear.app in its allow-list.
  const triage = await f.launch({ name: "triage", agent: "claude", accounts: ["linear"] });
  assert.deepEqual(triage.accounts, ["anthropic", "linear"]);
  const triageCreate = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "svc-triage")!.body;
  assert.equal(triageCreate.env.LINEAR_API_KEY, "lin_api_real");
  assert.equal(triageCreate.network.mode, "allow");
  assert.equal(triageCreate.network.allow.includes("api.linear.app"), true);
  const rules = triageCreate.files.find((x: any) => x.path === "AGENTS.md").content;
  assert.match(rules, /LINEAR_API_KEY/);
  assert.equal(rules.includes("lin_api_real"), false);

  // Subsequent boat WITHOUT linear still does NOT get api.linear.app.
  await f.launch({ name: "plain2", agent: "claude" });
  const plain2Create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "svc-plain2")!.body;
  assert.equal(plain2Create.network.allow.includes("api.linear.app"), false);
  assert.equal("LINEAR_API_KEY" in plain2Create.env, false);

  // Switching triage's network policy to open and back to allow preserves api.linear.app.
  await f.setNetwork("triage", "open");
  const restored = await f.setNetwork("triage", "allow");
  assert.equal(restored.allow!.includes("api.linear.app"), true);
});

test("config networkAllow (top-level, boat, pack) and per-launch networkAllow merge and enforce MAX_NETWORK_ALLOW", () => {
  const config: Config = {
    ...defaultConfig(),
    networkAllow: ["top.example.com", "https://Top.Example.com/v1"],
    boat: {
      ...defaultConfig().boat,
      networkAllow: ["boat-level.example.com"],
      network: { allow: ["boat-net.example.com"] },
    },
  };
  const pack = {
    networkAllow: ["pack-level.example.com"],
    network: { allow: ["pack-net.example.com"] },
  };
  const policy = resolveNetworkPolicy(config, pack, { networkAllow: ["launch.example.com"] }, ["api.linear.app"]);
  assert.equal(policy.mode, "allow");
  for (const host of [
    "top.example.com",
    "boat-level.example.com",
    "boat-net.example.com",
    "pack-level.example.com",
    "pack-net.example.com",
    "launch.example.com",
    "api.linear.app",
  ]) {
    assert.ok(policy.allow!.includes(host), `expected ${host} in allow-list`);
  }
  // Duplicates are collapsed.
  assert.equal(policy.allow!.filter((h) => h === "top.example.com").length, 1);

  // Exceeding MAX_NETWORK_ALLOW is rejected.
  const tooMany = Array.from({ length: MAX_NETWORK_ALLOW }, (_, i) => `extra-${i}.example.com`);
  assert.throws(
    () => resolveNetworkPolicy({ ...defaultConfig(), networkAllow: tooMany }),
    new RegExp(`exceeding Boat's limit of ${MAX_NETWORK_ALLOW}`),
  );
});

test("defaults stay secure: strict canLaunch never copies Linear, default pack opts in all pack boats, envFiles stay off", async () => {
  const config = defaultConfig("sec-");
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  config.packs.work = { accounts: ["linear"], canLaunch: true, envFiles: ["/nonexistent/should-not-read"] };
  config.defaultPack = "work";
  config.boat.source = "https://example.test/flotilla.git";

  const fake = fakeBoat();
  const f = new Fleet(
    config,
    new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }),
    { ANTHROPIC_API_KEY: "sk-ant", LINEAR_API_KEY: "lin_api_secret" },
    async () => CATALOG,
  );
  f.boatKey = "boat_admin";
  f.pollMs = 1;

  // Boat of default pack `work` receives Linear + api.linear.app, skips envFiles by default,
  // and in strict launchMode does NOT copy Linear into the on-boat launch config.
  const workBoat = await f.launch({ name: "worker", agent: "claude" });
  assert.deepEqual(workBoat.accounts, ["anthropic", "linear"]);
  assert.ok(workBoat.warnings?.some((w) => /envFiles were not sent/.test(w)));
  const workCreate = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "sec-worker")!.body;
  assert.equal(workCreate.env.LINEAR_API_KEY, "lin_api_secret");
  assert.equal(workCreate.files.some((x: any) => x.path === BOAT_ENV_FILE), false);
  const onBoatCfg = JSON.parse(workCreate.files.find((x: any) => x.path === ".config/flotilla/config.json").content);
  assert.equal("linear" in onBoatCfg.accounts, false);
  assert.deepEqual(onBoatCfg.packs.work.accounts, []);
  assert.equal(JSON.stringify(onBoatCfg).includes("lin_api_secret"), false);

  // Launching with pack: "none" bypasses the default pack and gets neither Linear nor api.linear.app.
  const blank = await f.launch({ name: "blank", agent: "claude", pack: "none" });
  assert.deepEqual(blank.accounts, ["anthropic"]);
  const blankCreate = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "sec-blank")!.body;
  assert.equal("LINEAR_API_KEY" in blankCreate.env, false);
  assert.equal(blankCreate.network.allow.includes("api.linear.app"), false);
});

test("MCP fleet_launch and fleet_options expose per-launch accounts, network_allow, and service account metadata", async () => {
  const config = defaultConfig("mcp-");
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  const fake = fakeBoat();
  const f = new Fleet(
    config,
    new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }),
    { ANTHROPIC_API_KEY: "sk-ant", LINEAR_API_KEY: "lin_api_mcp" },
    async () => CATALOG,
  );
  f.pollMs = 1;

  const tools = fleetToolsFor(config);
  const optionsTool = tools.find((t) => t.name === "fleet_options")!;
  const launchTool = tools.find((t) => t.name === "fleet_launch")!;
  assert.ok("accounts" in launchTool.shape);
  assert.ok("network_allow" in launchTool.shape);

  const opts = (await optionsTool.run(f, {})) as any;
  assert.deepEqual(opts.accounts.linear, {
    is: "Linear API key",
    vendor: "linear",
    billing: "none",
    available: true,
    hosts: ["api.linear.app"],
    packs: [],
  });

  const launched = (await launchTool.run(f, {
    name: "triage",
    agent: "claude",
    accounts: ["linear"],
    network_allow: ["hooks.example.com"],
  })) as any;
  assert.deepEqual(launched.accounts, ["anthropic", "linear"]);
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "mcp-triage")!.body;
  assert.equal(create.env.LINEAR_API_KEY, "lin_api_mcp");
  assert.equal(create.network.allow.includes("api.linear.app"), true);
  assert.equal(create.network.allow.includes("hooks.example.com"), true);
});

test("diagnostics and UI routes show which boats/packs receive each service account and support pack networkAllow", async () => {
  const config = defaultConfig();
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "GH_TOKEN" } } };

  // Before attaching to a pack: per-launch only.
  assert.deepEqual(serviceAccountScope(config, "linear"), {
    packs: [],
    hosts: ["api.linear.app"],
    summary: "per-launch only (--account)",
  });
  const report1 = await checkSetup(config, {
    env: { BOAT_API_KEY: "boat_ok", ANTHROPIC_API_KEY: "sk-ant", LINEAR_API_KEY: "lin_ok", GH_TOKEN: "gh_ok" },
    catalog: async () => CATALOG,
    probeAccounts: false,
    boatCheck: async () => ({ ok: true, boats: 0, profiles: [], detail: "Connected to Boat (0 running boats)" }),
    relayWorkspaceId: null,
  });
  assert.deepEqual(report1.readyAccounts, ["anthropic"]);
  const svc1 = report1.checks.find((c) => c.id === "serviceAccounts")!;
  assert.equal(svc1.status, "ok");
  assert.match(svc1.summary, /linear \(per-launch only \(--account\); allows api\.linear\.app\)/);

  // After attaching to the default pack: shows pack name and (default).
  savePack(config, { name: "work", accounts: ["linear"], networkAllow: ["internal.example.com"], default: true });
  assert.deepEqual(serviceAccountScope(config, "linear"), {
    packs: ["work"],
    hosts: ["api.linear.app"],
    summary: "packs: work (default)",
  });
  const report2 = await checkSetup(config, {
    env: { BOAT_API_KEY: "boat_ok", ANTHROPIC_API_KEY: "sk-ant", LINEAR_API_KEY: "lin_ok", GH_TOKEN: "gh_ok" },
    catalog: async () => CATALOG,
    probeAccounts: false,
    boatCheck: async () => ({ ok: true, boats: 0, profiles: [], detail: "Connected to Boat (0 running boats)" }),
    relayWorkspaceId: null,
  });
  assert.match(report2.checks.find((c) => c.id === "serviceAccounts")!.summary, /linear \(packs: work \(default\); allows api\.linear\.app\)/);

  // UI routes expose linear kind with hosts, pack networkAllow, and per-launch network_allow.
  const fake = fakeBoat();
  const f = new Fleet(
    config,
    new BoatClient({ apiKey: "boat_admin", fetch: fake.fetchImpl }),
    { ANTHROPIC_API_KEY: "sk-ant", LINEAR_API_KEY: "lin_ok", GH_TOKEN: "gh_ok" },
    async () => CATALOG,
  );
  f.pollMs = 1;
  const ui = await serveUi(f, { port: 0, saveConfig: () => {} });
  const post = async (path: string, body: unknown) => {
    const res = await fetch(ui.url + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": ui.token },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  try {
    const cat = (await (await fetch(ui.url + "/api/catalog", { headers: { "x-flotilla": ui.token } })).json()) as any;
    const linearKind = cat.kinds.find((k: any) => k.id === "linear-api-key");
    assert.deepEqual(linearKind.hosts, ["api.linear.app"]);
    assert.deepEqual(cat.packs[0].networkAllow, ["internal.example.com"]);

    const badAllow = await post("/api/boats", { name: "bad", agent: "claude", network_allow: "not-an-array" });
    assert.equal(badAllow.status, 400);

    const okLaunch = await post("/api/boats", {
      name: "ui-one",
      agent: "claude",
      pack: "none",
      accounts: ["linear"],
      network_allow: ["custom.example.com"],
      sync: true,
    });
    assert.equal(okLaunch.status, 200);
    const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "ui-one")!.body;
    assert.equal(create.network.allow.includes("api.linear.app"), true);
    assert.equal(create.network.allow.includes("custom.example.com"), true);
  } finally {
    await ui.close();
  }
});

test("CLI `flotilla account` and `flotilla pack` show service account scope and declared hosts", () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-svc-cli-"));
  const cfgPath = join(dir, "config.json");
  const bin = join(process.cwd(), "bin/flotilla.mjs");
  const run = (args: string[], extraEnv: Record<string, string> = {}) =>
    execFileSync(process.execPath, [bin, ...args], {
      env: { ...process.env, FLOTILLA_CONFIG: cfgPath, HOME: dir, ...extraEnv },
      encoding: "utf8",
    });

  try {
    // Add Linear pointing at an env var so no external network probe is needed when listing.
    const cfg = defaultConfig();
    cfg.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "TEST_LINEAR_KEY" } } };
    execFileSync(process.execPath, ["-e", `require('fs').writeFileSync(${JSON.stringify(cfgPath)}, ${JSON.stringify(JSON.stringify(cfg, null, 2))})`]);

    const lsPerLaunch = run(["account", "ls"], { TEST_LINEAR_KEY: "lin_test" });
    assert.match(lsPerLaunch, /linear\s+Linear API key\s+svc\s+ready\s+\(per-launch only \(--account\); allows api\.linear\.app\)/);

    const lsJson = JSON.parse(run(["account", "ls", "--json"], { TEST_LINEAR_KEY: "lin_test" }));
    assert.deepEqual(lsJson.linear, {
      is: "Linear API key",
      vendor: "linear",
      plan: false,
      service: true,
      packs: [],
      hosts: ["api.linear.app"],
      scope: "per-launch only (--account)",
      problem: null,
    });

    const packAdded = run(["pack", "add", "default", "--account", "linear", "--allow-host", "hooks.example.com", "--default"]);
    assert.match(packAdded, /accounts: linear/);
    assert.match(packAdded, /hosts: hooks\.example\.com/);

    const lsInPack = run(["account", "ls"], { TEST_LINEAR_KEY: "lin_test" });
    assert.match(lsInPack, /linear\s+Linear API key\s+svc\s+ready\s+\(packs: default \(default\); allows api\.linear\.app\)/);

    const packLs = run(["pack", "ls"]);
    assert.match(packLs, /hosts:\s+hooks\.example\.com/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
