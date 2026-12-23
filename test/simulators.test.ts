import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkAccount,
  disableRystic,
  enableRystic,
  fileStore,
  findKind,
  removeAccount,
  type SecretStore,
} from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { SYSTEM_PROMPT } from "../src/coordinator.ts";
import {
  BOAT_ENV_FILE,
  Fleet,
  SIM_LABEL,
  SOURCE_ENV,
  boatConfig,
  defaultNetworkAllow,
  resolveNetworkPolicy,
  toInfo,
} from "../src/fleet.ts";
import { buildImage, buildScript } from "../src/packs.ts";
import { rysticCommand } from "../src/setup.ts";
import {
  DEFAULT_INSTALL_URL,
  FLOTILLA_SIMS_LABEL,
  RYSTIC_STACK_FILE,
  dashboardUrl,
  findSimulator,
  installRysticScript,
  isRysticEnabled,
  boatDirectHosts,
  mcpConfigScript,
  modelVendorConflicts,
  NO_PROXY_WARNING_FILE,
  noProxyScript,
  simulatedBoatHosts,
  normalizeSims,
  parseRunningSimulators,
  simulatorCatalog,
  simulatorHosts,
  simulatorRules,
  stackFileYaml,
  startSimulatorsScript,
} from "../src/simulators.ts";
import { fleetTools, fleetToolsFor } from "../src/tools.ts";
import { serveUi } from "../src/ui/server.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
type Call = { method: string; path: string; body?: any };

function fakeBoat(opts: { simsJson?: string } = {}) {
  const calls: Call[] = [];
  const boxes = new Map<string, any>();
  const profiles = new Map<string, any>();
  const environments = new Map<string, any>();
  const snapshots = new Set<string>();
  let aiProxyEnabled = false;
  let n = 0;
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
    if (pm && method === "PUT") {
      const p = profiles.get(decodeURIComponent(pm[1]));
      if (p && !p.connected.includes(decodeURIComponent(pm[2]))) p.connected.push(decodeURIComponent(pm[2]));
      return json(200, { ok: true });
    }
    if (path === "/environments" && method === "GET") return json(200, { environments: [...environments.values()] });
    if (path === "/environments" && method === "POST") {
      const e = { id: `env_${body.name}`, name: body.name, safeForThirdParties: body.safeForThirdParties ?? true, proxyAiCredentials: false, credentialProfileId: null };
      environments.set(e.id, e);
      return json(200, { environments: [...environments.values()] });
    }
    const em = /^\/environments\/([^/]+)$/.exec(path);
    if (em && method === "PUT") {
      const e = environments.get(decodeURIComponent(em[1]));
      if (e) Object.assign(e, body);
      return json(200, { environment: e });
    }
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (method === "POST" && path === "/saved-snapshots") return snapshots.add(body.name), json(202, { snapshot: { status: "saving" } });
    if (method === "GET" && path.startsWith("/saved-snapshots/")) return snapshots.has(path.slice(17)) ? json(200, { snapshot: { status: "ready" } }) : json(404, { code: "snapshot_not_found" });
    if (method === "POST" && path === "/sandboxes") {
      const id = `bx_${++n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels });
      return json(202, { id });
    }
    if (method === "GET" && path.startsWith("/sandboxes?")) return json(200, { sandboxes: [...boxes.values()].filter((b) => b.labels?.flotilla === "1"), pageInfo: { hasMore: false } });
    if (m && !m[2] && method === "GET") return json(200, boxes.get(m[1]));
    if (m && !m[2] && method === "PATCH") return Object.assign(boxes.get(m[1]), body), json(200, {});
    if (m && !m[2] && method === "DELETE") return boxes.delete(m[1]), json(200, {});
    if (m && m[2] === "/network" && method === "PUT") return json(200, { network: body });
    if (m && m[2] === "/host" && method === "POST") {
      return json(200, {
        ok: true,
        port: body.port,
        url: `https://swift-otter-${body.port}.on.boat.dev?_token=tok_${body.port}`,
        isProtected: !body.public,
        access: body.public ? "public" : "private",
        localhost: Boolean(body.localhost),
      });
    }
    if (m && m[2] === "/commands") {
      const cmd = String(body.command ?? "");
      if (cmd.startsWith("cat ~/.flotilla/step.exit")) return json(200, { exitCode: 0, stdout: "0\nok\n", stderr: "" });
      if (cmd.includes("sims.json")) return json(200, { exitCode: 0, stdout: opts.simsJson ?? "", stderr: "" });
      return json(200, { exitCode: 0, stdout: "", stderr: "" });
    }
    if (m && m[2] === "/prompt") return json(202, { promptId: "p1", conversationId: "c1", status: "queued" });
    return json(404, { path });
  }) as typeof fetch;
  return { calls, boxes, snapshots, fetchImpl };
}

const scripts = (calls: Call[]) =>
  calls
    .filter((c) => c.path.endsWith("/commands") && c.body.command.includes("FLOTILLA_STEP_EOF"))
    .map((c) => /<<'(FLOTILLA_STEP_EOF_[0-9a-f]+)'\n([\s\S]*)\n\1$/m.exec(c.body.command)![2]);

function makeFleet(config: Config = defaultConfig("me-"), env: Record<string, string> = { ANTHROPIC_API_KEY: "sk-ant" }, fake = fakeBoat()) {
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_k", fetch: fake.fetchImpl }), env, async () => CATALOG);
  f.pollMs = 1;
  return { fake, fleet: f };
}

function configWithRystic(prefix = "me-"): Config {
  const config = defaultConfig(prefix);
  config.accounts.rystic = { vendor: "rystic", env: { RYSTIC_TOKEN: { fromEnv: "RYSTIC_TOKEN" } } };
  config.rystic = { enabled: true, account: "rystic" };
  return config;
}

function memoryStore(): { kept: Map<string, string>; store: SecretStore } {
  const kept = new Map<string, string>();
  const store: SecretStore = {
    label: "test store",
    put: (account, variable, value) => {
      const key = `mem/${account}.${variable}`;
      kept.set(key, value);
      return { fromFile: key };
    },
    drop: (ref) => {
      if ("fromFile" in ref) kept.delete(ref.fromFile);
    },
  };
  return { kept, store };
}

test("Rystic is off by default: no Rystic hosts, no UI, no tool params, and no boat setup", async () => {
  const config = defaultConfig("me-");
  assert.equal(isRysticEnabled(config), false);

  // Default network allow-list contains none of the Rystic hosts.
  const allow = defaultNetworkAllow();
  for (const host of ["lease.rystic.ai", "www.rystic.ai", "registry.rystic.ai"]) {
    assert.equal(allow.includes(host), false, `default allow-list must not include ${host}`);
  }
  const policy = resolveNetworkPolicy(config);
  for (const host of ["lease.rystic.ai", "www.rystic.ai", "registry.rystic.ai"]) {
    assert.equal(policy.allow?.includes(host), false, `default policy must not include ${host}`);
  }

  // Coordinator tools and system prompt omit Rystic completely when off.
  assert.equal(/rystic|sim/i.test(SYSTEM_PROMPT), false);
  const tools = fleetToolsFor(config);
  assert.equal(tools.some((t) => t.name === "fleet_simulators"), false);
  const launchTool = tools.find((t) => t.name === "fleet_launch")!;
  assert.equal("sims" in launchTool.shape, false);
  assert.equal(/rystic|sims/i.test(launchTool.description), false);
  assert.equal(fleetTools.some((t) => t.name === "fleet_simulators"), false);
  assert.equal("sims" in fleetTools.find((t) => t.name === "fleet_launch")!.shape, false);

  // Launching a normal boat includes no Rystic hosts, files, setup, or env even if RYSTIC_TOKEN is in process env.
  const { fake, fleet } = makeFleet(config, { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_host_env" });
  const optsOut = (await tools.find((t) => t.name === "fleet_options")!.run(fleet, {})) as any;
  assert.equal("simulators" in optsOut, false);
  assert.equal("simulator_billing" in optsOut, false);

  await fleet.launch({ name: "plain", agent: "claude" });
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-plain")!.body;
  assert.equal("RYSTIC_TOKEN" in create.env, false);
  assert.equal("rystic.sims" in create.labels, false);
  assert.equal(FLOTILLA_SIMS_LABEL in create.labels, false);
  assert.equal(create.files.some((f: any) => f.path === RYSTIC_STACK_FILE), false);
  assert.equal(scripts(fake.calls).length, 0);
  for (const host of ["lease.rystic.ai", "www.rystic.ai", "registry.rystic.ai"]) {
    assert.equal(create.network.allow.includes(host), false);
  }

  // Attempting to launch with simulators while Rystic is off fails closed.
  await assert.rejects(fleet.launch({ name: "blocked", agent: "claude", sims: ["stripe"] }), /Rystic simulators are off.*flotilla rystic on/);

  // UI catalog exposes no simulators when Rystic is off.
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {} });
  try {
    const cat = (await (await fetch(`${ui.url}/api/catalog`)).json()) as any;
    assert.equal(cat.rystic.enabled, false);
    assert.deepEqual(cat.simulators, []);
    assert.equal("simulatorBillingNote" in cat, false);
  } finally {
    await ui.close();
  }
});

test("turning Rystic on requires a key, stores it via SecretStore, probes /api/catalog, and toggles cleanly via CLI and UI", async () => {
  // Catalog defines the `rystic` credential kind using the real RYSTIC_TOKEN env var.
  const kind = findKind("rystic")!;
  assert.equal(kind.id, "rystic");
  assert.equal(kind.vendor, "rystic");
  assert.deepEqual(kind.env, ["RYSTIC_TOKEN"]);
  assert.equal(kind.billing, "none");

  // Enabling without a key is refused.
  const config = defaultConfig("me-");
  const { kept, store } = memoryStore();
  assert.throws(() => enableRystic(config, {}, store), /Rystic API key/);
  assert.equal(isRysticEnabled(config), false);

  // Enabling with a key stores the secret in SecretStore (never plaintext in config).
  const enabled = enableRystic(config, { secret: "rys_live_123456" }, store);
  assert.equal(enabled.account, "rystic");
  assert.equal(isRysticEnabled(config), true);
  assert.equal(kept.get("mem/rystic.RYSTIC_TOKEN"), "rys_live_123456");
  assert.equal(JSON.stringify(config).includes("rys_live_123456"), false);

  // checkAccount verifies the Rystic key against POST https://www.rystic.ai/api/catalog.
  let seenProbe: { url: string; method?: string; auth?: string } | undefined;
  const probeFetch = (async (url: string, init: RequestInit) => {
    seenProbe = { url, method: init.method, auth: (init.headers as Record<string, string>).authorization };
    return new Response(JSON.stringify({ ok: true, org: "acme", tier: "pro" }), { status: 200 });
  }) as unknown as typeof fetch;
  const chk = await checkAccount("rystic", config.accounts.rystic, () => ({ RYSTIC_TOKEN: "rys_live_123456" }), probeFetch);
  assert.equal(chk.ok, true);
  assert.equal(chk.detail, "key accepted (org acme)");
  assert.deepEqual(seenProbe, { url: "https://www.rystic.ai/api/catalog", method: "POST", auth: "Bearer rys_live_123456" });

  // Disabling turns Rystic off while keeping the stored key ready for one-step re-enable.
  assert.equal(disableRystic(config), true);
  assert.equal(isRysticEnabled(config), false);
  assert.equal(kept.has("mem/rystic.RYSTIC_TOKEN"), true);

  // Removing the Rystic account drops the secret and forces Rystic off.
  enableRystic(config, {}, store);
  assert.equal(isRysticEnabled(config), true);
  removeAccount(config, "rystic", store);
  assert.equal(kept.size, 0);
  assert.equal(isRysticEnabled(config), false);

  // CLI `flotilla rystic on / status / off` works end to end with a real fileStore.
  const dir = mkdtempSync(join(tmpdir(), "flotilla-rystic-cli-"));
  const cliConfig = defaultConfig("me-");
  const realStore = fileStore(join(dir, "secrets"));
  const lines: string[] = [];
  let savedCount = 0;
  await rysticCommand(["on"], {}, {
    config: cliConfig,
    save: () => { savedCount++; },
    store: realStore,
    fetch: probeFetch,
    readSecret: async () => "rys_cli_secret",
    write: (s) => lines.push(s),
  });
  assert.equal(isRysticEnabled(cliConfig), true);
  assert.equal(savedCount, 1);
  assert.match(lines.join("\n"), /Rystic simulators are on.*org acme/);
  assert.equal(JSON.stringify(cliConfig).includes("rys_cli_secret"), false);

  lines.length = 0;
  await rysticCommand(["status"], { json: true }, { config: cliConfig, write: (s) => lines.push(s) });
  assert.deepEqual(JSON.parse(lines[0]), { enabled: true, account: "rystic", ready: true });

  lines.length = 0;
  await rysticCommand(["off"], {}, { config: cliConfig, save: () => { savedCount++; }, write: (s) => lines.push(s) });
  assert.equal(isRysticEnabled(cliConfig), false);
  assert.equal(savedCount, 2);

  // UI POST /api/rystic refuses without key, enables with key, updates catalog & tools, and turns off cleanly.
  const uiCfg = defaultConfig("me-");
  const uiStore = fileStore(join(dir, "ui-secrets"));
  const { fleet } = makeFleet(uiCfg, { ANTHROPIC_API_KEY: "sk-ant" });
  const ui = await serveUi(fleet, { port: 0, secrets: uiStore, saveConfig: () => {}, fetch: probeFetch });
  try {
    const noKey = await fetch(`${ui.url}/api/rystic`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(noKey.status, 400);

    const onRes = await fetch(`${ui.url}/api/rystic`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify({ enabled: true, secret: "rys_ui_secret" }),
    });
    assert.equal(onRes.status, 200);
    const onBody = (await onRes.json()) as any;
    assert.equal(onBody.rystic.enabled, true);
    assert.equal(onBody.rystic.ready, true);
    assert.ok(onBody.simulators.some((s: any) => s.id === "stripe"));

    const offRes = await fetch(`${ui.url}/api/rystic`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(offRes.status, 200);
    const offBody = (await offRes.json()) as any;
    assert.equal(offBody.rystic.enabled, false);
    assert.deepEqual(offBody.simulators, []);
  } finally {
    await ui.close();
  }
});

test("RYSTIC_TOKEN never leaks to boats launched without simulators, even when Rystic is enabled", async () => {
  const config = configWithRystic("me-");
  // Even if a pack accidentally includes the rystic account, a non-sim boat must never receive RYSTIC_TOKEN.
  config.packs.work = { accounts: ["rystic"] };
  const { fake, fleet } = makeFleet(config, { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_byok_secret" });

  // Non-sim boat: zero RYSTIC_TOKEN, zero Rystic hosts, zero simulator labels/files.
  const plain = await fleet.launch({ name: "plain", agent: "claude", pack: "work" });
  const plainCreate = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-plain")!.body;
  assert.equal("RYSTIC_TOKEN" in plainCreate.env, false);
  assert.equal(JSON.stringify(plainCreate).includes("rys_byok_secret"), false);
  assert.equal(plain.sims, undefined);
  assert.equal("rystic.sims" in plainCreate.labels, false);
  assert.equal(FLOTILLA_SIMS_LABEL in plainCreate.labels, false);
  for (const host of ["lease.rystic.ai", "www.rystic.ai", "registry.rystic.ai"]) {
    assert.equal(plainCreate.network.allow.includes(host), false);
  }

  // Child boat config (`boatConfig`) strips rystic settings and never forwards the Rystic account.
  const childCfg = boatConfig(config, ["anthropic", "rystic"], { anthropic: { environment: "flotilla-anthropic" } });
  assert.equal(childCfg.rystic, undefined);
  assert.equal("rystic" in childCfg.accounts, false);
});

test("simulators normalize aliases, deduplicate, and refuse unknown names", () => {
  assert.deepEqual(normalizeSims(["Stripe", "stripe-twin", "github,slack"]), ["stripe", "github-pulls", "slack"]);
  assert.deepEqual(normalizeSims([]), []);
  assert.equal(findSimulator("github")?.product, "github-pulls-twin");
  assert.throws(() => normalizeSims(["stripe", "not-a-sim"]), /unknown simulator "not-a-sim"/);
});

test("catalog provides logos and outbound hosts reflect overrides", () => {
  const cat = simulatorCatalog();
  const stripe = cat.find((s) => s.id === "stripe")!;
  assert.equal(stripe.featured, true);
  assert.equal(stripe.uiLabel, "Stripe dashboard");
  assert.match(stripe.logo ?? "", /^data:image\/svg\+xml,/);
  assert.deepEqual(simulatorHosts(), ["lease.rystic.ai", "www.rystic.ai", "release-assets.githubusercontent.com"]);
  assert.ok(simulatorHosts({ runner: "docker" }).includes("registry.rystic.ai"));
});

test("install script passes RYSTIC_NO_LOGIN to sh and respects custom endpoints", () => {
  const script = installRysticScript();
  assert.match(script, new RegExp(`curl -fsSL '${DEFAULT_INSTALL_URL}' \\| RYSTIC_NO_LOGIN=1 RYSTIC_BIN="\\$HOME/\\.local/bin" sh`));
  const custom = installRysticScript({ installUrl: "https://mirror.example/install.sh", cliEndpoint: "https://mirror.example/cli" });
  assert.match(custom, /RYSTIC_CLI_ENDPOINT='https:\/\/mirror\.example\/cli'/);
});

test("stack file enables intercept for gateway-routed sims and omits it for direct sims", () => {
  const yaml = stackFileYaml(["stripe", "modal"]);
  assert.match(yaml, /^version: 1\nproject: flotilla\nservices:\n/);
  assert.match(yaml, /  stripe:\n    product: stripe-twin\n    runner: native\n    port: 0\n    intercept: true\n/);
  assert.match(yaml, /  modal:\n    product: modal-twin\n    runner: native\n    port: 0\n$/);
});

test("launching with simulators sets flotilla.sims (not rystic.sims), passes BYOK key with a warning, and configures env/MCP/rules", async () => {
  assert.equal(SIM_LABEL, FLOTILLA_SIMS_LABEL);
  const { fake, fleet } = makeFleet(configWithRystic("me-"), { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_byok_key" });

  // Boat with Stripe + Slack simulators.
  const simBoat = await fleet.launch({ name: "checkout", agent: "claude", sims: ["stripe", "slack"], task: "build checkout" });
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-checkout")!.body;
  assert.equal("rystic.sims" in create.labels, false);
  assert.equal(create.labels[FLOTILLA_SIMS_LABEL], "stripe,slack");
  assert.deepEqual(simBoat.sims, ["stripe", "slack"]);
  assert.equal(create.env.RYSTIC_TOKEN, "rys_byok_key");
  assert.equal(create.env.BASH_ENV, `/home/user/${BOAT_ENV_FILE}`);
  assert.ok(simBoat.warnings?.some((w) => w.includes("RYSTIC_TOKEN") && w.includes("boats launched without simulators do not receive it")));
  assert.ok(create.network.allow.includes("lease.rystic.ai"));
  assert.ok(create.network.allow.includes("www.rystic.ai"));
  assert.ok(create.network.allow.includes("release-assets.githubusercontent.com"));
  assert.equal(create.files.some((f: any) => f.path === RYSTIC_STACK_FILE && f.content.includes("product: stripe-twin")), true);
  assert.equal(create.files.some((f: any) => f.path === BOAT_ENV_FILE), true);

  // Model key still stays in Boat's AI proxy environment.
  assert.equal(create.environment, "flotilla-anthropic");
  assert.equal("ANTHROPIC_API_KEY" in create.env, false);

  // Rules tell the agent what is simulated and what is not.
  const rules = create.files.find((f: any) => f.path === "AGENTS.md").content;
  assert.match(rules, /Stripe \(api\.stripe\.com/);
  assert.match(rules, /Slack \(slack\.com/);
  assert.match(rules, /Services not listed above are NOT simulated/);
  assert.match(rules, /rystic mcp/);

  // Secrets never appear in command history.
  assert.equal(JSON.stringify(fake.calls.filter((c) => c.path.endsWith("/commands"))).includes("rys_byok_key"), false);

  // Startup script runs rystic up, rystic env -> env.sh, SOURCE_ENV, and Claude MCP install before the prompt.
  const ran = scripts(fake.calls);
  assert.equal(ran.length, 1);
  assert.match(ran[0], /rystic up -d -f "\$HOME\/\.flotilla\/rystic\.yaml" --json > "\$HOME\/\.flotilla\/sims\.json"/);
  assert.match(ran[0], /rystic env --project flotilla > "\$HOME\/\.flotilla\/sims-env\.sh"/);
  assert.ok(ran[0].includes(SOURCE_ENV));
  assert.match(ran[0], /mcp install --client claude-code --scope user --force/);

  // Relabeling and switching network policy preserve flotilla.sims and simulator hosts.
  await fleet.assign("checkout", "c1");
  const policy = await fleet.setNetwork("checkout", "allow", ["example.com"]);
  assert.ok(policy.allow?.includes("lease.rystic.ai"));
  assert.ok(policy.allow?.includes("example.com"));
  assert.equal(fake.boxes.get("bx_1").labels[FLOTILLA_SIMS_LABEL], "stripe,slack");
  assert.deepEqual(toInfo(fake.boxes.get("bx_1")).sims, ["stripe", "slack"]);
});

test("model-vendor simulator triggers a warning when matching the boat's model account", async () => {
  const { fleet } = makeFleet(configWithRystic("me-"), { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_byok_key" });
  const warnings = modelVendorConflicts(["anthropic", "stripe"], [fleet.config.accounts.anthropic]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Anthropic intercepts api\.anthropic\.com/);

  const info = await fleet.launch({ name: "anth-sim", agent: "claude", sims: ["anthropic"] });
  assert.ok(info.warnings?.some((w) => w.includes("api.anthropic.com")));
});

test("per-harness MCP config registers rystic without clobbering existing MCP servers", () => {
  const fakeBin = mkdtempSync(join(tmpdir(), "flotilla-fake-bin-"));
  const fakeRystic = join(fakeBin, "rystic");
  writeFileSync(fakeRystic, "#!/bin/sh\nexit 1\n");
  chmodSync(fakeRystic, 0o755);

  const runFor = (harness: string, seed: (home: string) => void) => {
    const home = mkdtempSync(join(tmpdir(), `flotilla-mcp-${harness}-`));
    seed(home);
    execFileSync("bash", ["-eu", "-c", mcpConfigScript(harness)], {
      env: { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH}` },
    });
    return home;
  };

  const claudeHome = runFor("claude", (h) => {
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ mcpServers: { computer: { type: "stdio", command: "py" } } }));
  });
  const claudeCfg = JSON.parse(readFileSync(join(claudeHome, ".claude.json"), "utf8"));
  assert.deepEqual(claudeCfg.mcpServers.computer, { type: "stdio", command: "py" });
  assert.deepEqual(claudeCfg.mcpServers.rystic, { type: "stdio", command: fakeRystic, args: ["mcp"] });
  const claudeProj = JSON.parse(readFileSync(join(claudeHome, ".mcp.json"), "utf8"));
  assert.deepEqual(claudeProj.mcpServers.rystic, { type: "stdio", command: fakeRystic, args: ["mcp"] });

  const codexHome = runFor("codex", (h) => {
    mkdirSync(join(h, ".codex"), { recursive: true });
    writeFileSync(join(h, ".codex", "config.toml"), '[mcp_servers.computer]\ncommand = "py"\n');
  });
  const codexToml = readFileSync(join(codexHome, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /\[mcp_servers\.computer\]/);
  assert.match(codexToml, /\[mcp_servers\.rystic\]\ncommand = ".*rystic"\nargs = \["mcp"\]/);

  const agyHome = runFor("antigravity", (h) => {
    mkdirSync(join(h, ".gemini", "config"), { recursive: true });
    writeFileSync(join(h, ".gemini", "config", "mcp_config.json"), "");
  });
  assert.deepEqual(JSON.parse(readFileSync(join(agyHome, ".gemini", "config", "mcp_config.json"), "utf8")), {
    mcpServers: { rystic: { command: fakeRystic, args: ["mcp"] } },
  });

  const piHome = runFor("pi", (h) => {
    mkdirSync(join(h, ".pi", "agent"), { recursive: true });
    writeFileSync(join(h, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { computer: { transport: "stdio", command: "py" } } }));
  });
  const piCfg = JSON.parse(readFileSync(join(piHome, ".pi", "agent", "mcp.json"), "utf8"));
  assert.equal(piCfg.mcpServers.computer.command, "py");
  assert.deepEqual(piCfg.mcpServers.rystic, { transport: "stdio", command: fakeRystic, args: ["mcp"], lifecycle: "eager" });

  const ocHome = runFor("opencode", (h) => {
    mkdirSync(join(h, ".config", "opencode"), { recursive: true });
    writeFileSync(join(h, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { computer: { type: "local", command: ["py"], enabled: true } } }));
  });
  const ocCfg = JSON.parse(readFileSync(join(ocHome, ".config", "opencode", "opencode.json"), "utf8"));
  assert.deepEqual(ocCfg.mcp.rystic, { type: "local", command: [fakeRystic, "mcp"], enabled: true });
  assert.equal(ocCfg.mcp.computer.enabled, true);

  const primeHome = runFor("prime", (h) => {
    mkdirSync(join(h, ".prime", "agent"), { recursive: true });
    writeFileSync(join(h, ".prime", "agent", "settings.json"), JSON.stringify({ mcpServers: { computer: { type: "stdio", command: "py" } } }));
  });
  assert.deepEqual(JSON.parse(readFileSync(join(primeHome, ".prime", "agent", "settings.json"), "utf8")).mcpServers.rystic, {
    type: "stdio",
    command: fakeRystic,
    args: ["mcp"],
  });

  const kimiHome = runFor("kimi", (h) => {
    mkdirSync(join(h, ".kimi-code"), { recursive: true });
    writeFileSync(join(h, ".kimi-code", "mcp.json"), JSON.stringify({ mcpServers: { computer: { command: "py" } } }));
  });
  assert.deepEqual(JSON.parse(readFileSync(join(kimiHome, ".kimi-code", "mcp.json"), "utf8")).mcpServers.rystic, {
    command: fakeRystic,
    args: ["mcp"],
  });
});

test("pack image build pulls simulators cleanly without leaving credentials behind", async () => {
  const config = configWithRystic("me-");
  config.packs.payments = { sims: ["stripe", "slack"] };
  const { fake, fleet } = makeFleet(config, { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_build_secret" });
  const saved: Config[] = [];
  const img = await buildImage(fleet, "payments", (c) => saved.push(structuredClone(c)));
  assert.equal(img, "flotilla-payments");

  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.deepEqual(create.files, [{ path: "/tmp/flotilla-rystic", content: "rys_build_secret" }]);
  assert.equal(JSON.stringify(fake.calls.filter((c) => c.path.endsWith("/commands"))).includes("rys_build_secret"), false);

  const script = buildScript(config.packs.payments, false, { withRysticToken: true });
  assert.match(script, /export RYSTIC_TOKEN="\$\(cat \/tmp\/flotilla-rystic\)"\nrm -f \/tmp\/flotilla-rystic/);
  assert.match(script, /rystic pull stripe-twin/);
  assert.match(script, /rystic pull slack-twin/);
  assert.match(script, /unset RYSTIC_TOKEN/);
  assert.match(script, /test ! -e ~\/\.rystic\/credentials\.json/);
  assert.equal(saved.at(-1)!.packs.payments.image, "flotilla-payments");

  // Pack with sims is refused when Rystic is off.
  const offConfig = defaultConfig("me-");
  offConfig.packs.payments = { sims: ["stripe"] };
  const { fleet: offFleet } = makeFleet(offConfig, { ANTHROPIC_API_KEY: "sk-ant" });
  await assert.rejects(buildImage(offFleet, "payments", () => {}), /Rystic simulators are off/);
});

test("simulatorUis hosts simulator ports via Boat and builds /_rystic/ui dashboard URLs", async () => {
  const simsJson = JSON.stringify({
    ok: true,
    command: "up",
    data: {
      project: "flotilla",
      gateway: { url: "http://127.0.0.1:41000" },
      instances: [
        { name: "stripe", product: "stripe-twin", port: 41001, url: "http://127.0.0.1:41001", status: "running" },
        { name: "slack", product: "slack-twin", port: 41002, url: "http://127.0.0.1:41002", status: "running" },
      ],
    },
  });
  assert.equal(parseRunningSimulators(simsJson).length, 2);
  assert.equal(
    dashboardUrl("https://swift-otter-41001.on.boat.dev?_token=abc123"),
    "https://swift-otter-41001.on.boat.dev/_rystic/ui?_token=abc123",
  );

  const fake = fakeBoat({ simsJson });
  const { fleet } = makeFleet(configWithRystic("me-"), { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_tok" }, fake);
  await fleet.launch({ name: "pay", agent: "claude", sims: ["stripe", "slack"] });

  const uis = await fleet.simulatorUis("pay");
  assert.deepEqual(uis, [
    { id: "stripe", label: "Stripe", uiLabel: "Stripe dashboard", port: 41001, url: "https://swift-otter-41001.on.boat.dev/_rystic/ui?_token=tok_41001" },
    { id: "slack", label: "Slack", uiLabel: "Slack workspace", port: 41002, url: "https://swift-otter-41002.on.boat.dev/_rystic/ui?_token=tok_41002" },
  ]);
  const hostCalls = fake.calls.filter((c) => c.path.endsWith("/host"));
  assert.deepEqual(hostCalls.map((c) => c.body), [
    { port: 41001, localhost: true, title: "Stripe dashboard" },
    { port: 41002, localhost: true, title: "Slack workspace" },
  ]);
});

test("when Rystic is on, coordinator tools and UI routes expose simulators, launch with sims, and serve cached dashboard links", async () => {
  const simsJson = JSON.stringify({
    data: { instances: [{ name: "stripe", product: "stripe-twin", port: 42001, url: "http://127.0.0.1:42001", status: "running" }] },
  });
  const fake = fakeBoat({ simsJson });
  const config = configWithRystic("me-");
  const { fleet } = makeFleet(config, { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_tok" }, fake);
  const tools = fleetToolsFor(config);

  const options = (await tools.find((t) => t.name === "fleet_options")!.run(fleet, {})) as any;
  assert.equal(options.simulators.stripe.label, "Stripe");
  assert.equal("simulator_billing" in options, false);

  const launched = (await tools.find((t) => t.name === "fleet_launch")!.run(fleet, { name: "pay", agent: "claude", sims: ["stripe"] })) as any;
  assert.deepEqual(launched.sims, ["stripe"]);

  const toolUis = (await tools.find((t) => t.name === "fleet_simulators")!.run(fleet, { name: "pay" })) as any[];
  assert.equal(toolUis[0].url, "https://swift-otter-42001.on.boat.dev/_rystic/ui?_token=tok_42001");

  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {} });
  try {
    const pageRes = await fetch(ui.url);
    assert.match(pageRes.headers.get("content-security-policy") ?? "", /img-src data:/);
    const html = await pageRes.text();
    assert.match(html, /id="simsBar"/);
    assert.match(html, /id="simLinks"/);
    assert.match(html, /id="rysticSettings"/);

    const cat = (await (await fetch(`${ui.url}/api/catalog`)).json()) as any;
    assert.equal(cat.rystic.enabled, true);
    assert.equal("simulatorBillingNote" in cat, false);
    assert.ok(cat.simulators.some((s: any) => s.id === "stripe" && s.logo.startsWith("data:image/svg+xml,")));

    const launchRes = await fetch(`${ui.url}/api/boats`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify({ name: "ui-pay", agent: "claude", sims: ["stripe", "slack"] }),
    });
    assert.equal(launchRes.status, 202);
    const launchBody = (await launchRes.json()) as any;
    assert.deepEqual(launchBody.sims, ["stripe", "slack"]);

    const beforeHost = fake.calls.filter((c) => c.path.endsWith("/host")).length;
    const first = (await (await fetch(`${ui.url}/api/boats/pay/simulators`)).json()) as any;
    const second = (await (await fetch(`${ui.url}/api/boats/pay/simulators`)).json()) as any;
    assert.equal(first.simulators[0].uiLabel, "Stripe dashboard");
    assert.deepEqual(second, first);
    assert.equal(fake.calls.filter((c) => c.path.endsWith("/host")).length, beforeHost + 1);
  } finally {
    await ui.close();
  }
});

test("simulatorRules returns empty string when no simulators are chosen", () => {
  assert.equal(simulatorRules([]), "");
});

const GH_HOSTS = { service_hosts: ["api.github.com", "avatars.githubusercontent.com", "github.com"], route_hosts: ["release-assets.githubusercontent.com"], shared_hosts: [] };
const S3_HOSTS = { service_hosts: ["s3.amazonaws.com", "s3.us-east-1.amazonaws.com"], route_hosts: [], shared_hosts: [], regional_hosts: { served_as: "s3.us-east-1.amazonaws.com", hosts: ["s3.us-west-2.amazonaws.com"] } };
const shipyardOut = (reports: object[]) => ({ json: { data: { shipyard: reports } } });
type CliCase = { json?: object; exit?: number };

/**
 * Runs a NO_PROXY snippet against a fresh sims-env.sh with a fake `rystic` that
 * answers only the exact command lines in `cli`, and returns the NO_PROXY the
 * shell then reads and the warning the snippet left.
 */
function noProxyAfter(snippet: string, cli: Record<string, CliCase> = {}): { noProxy: string; warning: string } {
  const home = mkdtempSync(join(tmpdir(), "flotilla-noproxy-"));
  mkdirSync(join(home, ".flotilla"));
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, ".flotilla", "sims-env.sh"), "export NO_PROXY=localhost,127.0.0.1,::1\nexport no_proxy=localhost,127.0.0.1,::1\n");
  const cases = Object.entries(cli)
    .map(([args, c]) => `  "${args}") ${c.json ? `printf '%s' '${JSON.stringify(c.json)}'; ` : ""}exit ${c.exit ?? 0} ;;`)
    .join("\n");
  writeFileSync(join(home, "bin", "rystic"), `#!/bin/sh\ncase "$*" in\n${cases}\n  *) echo "usage: rystic" >&2; exit 2 ;;\nesac\n`);
  chmodSync(join(home, "bin", "rystic"), 0o755);
  const out = execFileSync("bash", ["-c", `${snippet}\n. "$HOME/.flotilla/sims-env.sh"; echo "$NO_PROXY|$no_proxy"`], {
    env: { PATH: `${join(home, "bin")}:${process.env.PATH}`, HOME: home },
    encoding: "utf8",
  }).trim();
  const [upper, lower] = out.split("|");
  assert.equal(upper, lower, "NO_PROXY and no_proxy agree");
  const warnFile = join(home, NO_PROXY_WARNING_FILE);
  return { noProxy: upper, warning: existsSync(warnFile) ? readFileSync(warnFile, "utf8").trim() : "" };
}

const noProxyLine = (calls: Call[]) => scripts(calls).join("\n").split("\n").find((l) => l.startsWith("node -e") && l.includes("sims-env.sh"))!;

test("a boat's direct hosts drop what a chosen simulator claims and cover each host's subdomains", () => {
  const hosts = ["github.com", "api.github.com", "*.githubusercontent.com", "api.openai.com", "api.linear.app", "github.com", "10.0.0.0/8"];
  const clerk = boatDirectHosts(["clerk"], hosts);
  for (const h of ["github.com", ".github.com", "api.github.com", ".githubusercontent.com", "api.openai.com", ".api.openai.com", "api.linear.app"]) {
    assert.ok(clerk.includes(h), `${h} goes direct`);
  }
  assert.equal(new Set(clerk).size, clerk.length);
  assert.equal(clerk.some((h) => h.includes("/")), false);
  const gh = boatDirectHosts(["github-pulls", "linear"], hosts);
  for (const h of ["github.com", ".github.com", "api.github.com", "api.linear.app", ".api.linear.app"]) {
    assert.equal(gh.includes(h), false, `${h} stays on the gateway`);
  }
  assert.ok(new Set(gh).has("api.openai.com"));
  assert.deepEqual(boatDirectHosts([], hosts), []);
  assert.deepEqual(boatDirectHosts(["modal"], hosts), []);

  assert.deepEqual(simulatedBoatHosts(["clerk"], hosts), []);
  const warnings = simulatedBoatHosts(["github", "stripe"], hosts);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /GitHub intercepts github\.com, api\.github\.com/);
});

test("on the boat, every host a chosen simulator claims stays on the gateway, as the CLI's gateway catalog lists them", () => {
  const direct = ["api.openai.com", ".githubusercontent.com", "s3.us-west-2.amazonaws.com", ".s3.us-west-2.amazonaws.com", "registry.npmjs.org"];
  const snippet = noProxyScript(direct, ["github-pulls-twin", "s3-twin"]);
  const all = `localhost,127.0.0.1,::1,${direct.join(",")}`;

  // describe --shipyard names every claim, regional hosts included, without running a simulator.
  let r = noProxyAfter(snippet, {
    "describe --shipyard github-pulls-twin s3-twin --json": shipyardOut([{ product: "github-pulls-twin", ...GH_HOSTS }, { product: "s3-twin", ...S3_HOSTS }]),
  });
  assert.deepEqual(r, { noProxy: "localhost,127.0.0.1,::1,api.openai.com,registry.npmjs.org", warning: "" });

  // A shared host a simulator claims stays on the gateway too.
  r = noProxyAfter(noProxyScript(["registry.npmjs.org", "shared.example.com"], ["s3-twin"]), {
    "describe --shipyard s3-twin --json": shipyardOut([{ product: "s3-twin", ...S3_HOSTS, shared_hosts: ["shared.example.com"] }]),
  });
  assert.deepEqual(r, { noProxy: "localhost,127.0.0.1,::1,registry.npmjs.org", warning: "" });

  // One product the CLI does not know fails the whole call: each product is asked alone before plain describe.
  r = noProxyAfter(snippet, {
    "describe --shipyard github-pulls-twin s3-twin --json": { json: { data: null }, exit: 5 },
    "describe --shipyard s3-twin --json": shipyardOut([{ product: "s3-twin", ...S3_HOSTS }]),
    "describe s3-twin --json": { json: { data: { twins: [{ product: "s3-twin", ...S3_HOSTS, regional_hosts: undefined }] } } },
    "describe github-pulls-twin --json": { json: { data: { twins: [{ product: "github-pulls-twin", ...GH_HOSTS }] } }, exit: 7 },
  });
  assert.equal(r.noProxy, "localhost,127.0.0.1,::1,api.openai.com,registry.npmjs.org");
  assert.match(r.warning, /github-pulls-twin/);
  assert.equal(r.warning.includes("s3-twin"), false);

  // A CLI without --shipyard: plain describe per product, read even when it exits non-zero with its JSON; it may
  // leave out regional hosts, so the warning names each product read that way.
  r = noProxyAfter(snippet, {
    "describe github-pulls-twin --json": { json: { data: { twins: [{ product: "github-pulls-twin", ...GH_HOSTS }] } }, exit: 7 },
    "describe s3-twin --json": { json: { data: { twins: [{ product: "s3-twin", ...S3_HOSTS, regional_hosts: undefined }] } } },
  });
  assert.equal(r.noProxy, "localhost,127.0.0.1,::1,api.openai.com,s3.us-west-2.amazonaws.com,.s3.us-west-2.amazonaws.com,registry.npmjs.org");
  assert.match(r.warning, /github-pulls-twin, s3-twin/);
  assert.match(r.warning, /regional/);

  // A product whose claims cannot be read keeps flotilla's list, and the warning names it.
  r = noProxyAfter(snippet, { "describe github-pulls-twin --json": { json: { data: { twins: [] } }, exit: 0 }, "describe s3-twin --json": { exit: 1 } });
  assert.equal(r.noProxy, all);
  assert.match(r.warning, /could not read the hosts github-pulls-twin, s3-twin claim/);

  // Both kinds: the unread line comes last, so a launch warning that keeps the tail keeps its names.
  r = noProxyAfter(snippet, {
    "describe s3-twin --json": { json: { data: { twins: [{ product: "s3-twin", service_hosts: ["s3.amazonaws.com"], route_hosts: {} }] } } },
  });
  const warnLines = r.warning.split("\n");
  assert.equal(warnLines.length, 2);
  assert.match(warnLines[0], /^read the hosts s3-twin claim from plain rystic describe/);
  assert.match(warnLines[1], /^could not read the hosts github-pulls-twin claim/);

  // With nothing left, the file is unchanged.
  r = noProxyAfter(noProxyScript([".githubusercontent.com"], ["github-pulls-twin"]), {
    "describe --shipyard github-pulls-twin --json": shipyardOut([{ product: "github-pulls-twin", ...GH_HOSTS }]),
  });
  assert.deepEqual(r, { noProxy: "localhost,127.0.0.1,::1", warning: "" });
  assert.equal(noProxyScript([], ["github-pulls-twin"]), "");
});

test("the simulator start script extends NO_PROXY before the shells read it and reports unread claims last", () => {
  const script = startSimulatorsScript(["github-pulls"], "codex", BOAT_ENV_FILE, SOURCE_ENV, undefined, ["api.openai.com"]);
  const lines = script.split("\n");
  const envAt = lines.findIndex((l) => l.startsWith("rystic env --project flotilla"));
  const addAt = lines.findIndex((l) => l.startsWith("node -e") && l.includes("sims-env.sh"));
  assert.ok(envAt >= 0 && addAt > envAt, "NO_PROXY is extended after rystic env writes the file");
  assert.ok(lines[addAt].endsWith(" 'github-pulls-twin'"), "the boat asks the chosen simulator for its hosts");
  assert.ok(script.lastIndexOf(SOURCE_ENV) > script.indexOf(lines[addAt]), "the boat's shells read the extended file");
  assert.ok(lines[lines.length - 1].includes(NO_PROXY_WARNING_FILE), "an unread claim fails the step only after the shells and MCP are set up");
  assert.equal(startSimulatorsScript(["github-pulls"], "codex", BOAT_ENV_FILE, SOURCE_ENV).includes(NO_PROXY_WARNING_FILE), false);

  // Under set -e, the last line passes with no or an empty warning file and fails with its text otherwise.
  const home = mkdtempSync(join(tmpdir(), "flotilla-warn-"));
  mkdirSync(join(home, ".flotilla"));
  const last = `set -e\n${lines[lines.length - 1]}`;
  const runLast = () => spawnSync("bash", ["-c", last], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
  assert.equal(runLast().status, 0);
  writeFileSync(join(home, NO_PROXY_WARNING_FILE), "");
  assert.equal(runLast().status, 0);
  writeFileSync(join(home, NO_PROXY_WARNING_FILE), "could not read the hosts s3-twin claim\n");
  const failed = runLast();
  assert.equal(failed.status, 3);
  assert.match(failed.stderr, /s3-twin/);
});

test("a boat launched with simulators keeps GitHub, its accounts' and its allowed hosts off the gateway", async () => {
  const config = configWithRystic("me-");
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  const { fake, fleet } = makeFleet(config, { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_byok_key", LINEAR_API_KEY: "lin_k" });
  const stripe = { "describe --shipyard stripe-twin --json": shipyardOut([{ product: "stripe-twin", service_hosts: ["api.stripe.com"], route_hosts: ["files.stripe.com"], shared_hosts: [] }]) };
  const info = await fleet.launch({ name: "stripe-sim", agent: "claude", accounts: ["anthropic", "linear"], sims: ["stripe"], networkAllow: ["api.notion.com"] });
  const direct = noProxyAfter(noProxyLine(fake.calls), stripe).noProxy.split(",");
  for (const host of ["github.com", "api.github.com", ".githubusercontent.com", "api.anthropic.com", "api.linear.app", "api.notion.com", ".api.notion.com"]) {
    assert.ok(direct.includes(host), `${host} goes direct`);
  }
  assert.equal(info.warnings?.some((w) => w.includes(" intercepts ")), false);

  let before = fake.calls.length;
  const notion = await fleet.launch({ name: "notion-sim", agent: "claude", sims: ["notion"], networkAllow: ["api.notion.com"] });
  const notionDirect = noProxyAfter(noProxyLine(fake.calls.slice(before))).noProxy.split(",");
  assert.equal(new Set(notionDirect).has("api.notion.com"), false);
  assert.ok(new Set(notionDirect).has("github.com"));
  const notionWarning = notion.warnings?.find((w) => w.includes("Notion intercepts api.notion.com"));
  assert.ok(notionWarning, "an allowed host the simulator claims is named");
  assert.equal(/\bgit\b|\bgh\b/.test(notionWarning!), false, "only the GitHub simulator's warning names git and gh");

  // An open boat's list is not held to Boat's 100-host allow-list limit.
  fleet.config.networkAllow = Array.from({ length: 120 }, (_, i) => `h${i}.example.com`);
  before = fake.calls.length;
  await fleet.launch({ name: "open-sim", agent: "claude", sims: ["stripe"], network: "open", networkAllow: ["api.notion.com"] });
  const open = noProxyAfter(noProxyLine(fake.calls.slice(before)), stripe).noProxy.split(",");
  assert.ok(new Set(open).has("api.notion.com"));
  assert.ok(new Set(open).has("h119.example.com"));

  // An open boat whose pack replaces the built-in list still reaches GitHub and its model API past the gateway.
  fleet.config.networkAllow = [];
  fleet.config.boat.network = { replaceDefault: true, allow: ["api.example.com"] };
  before = fake.calls.length;
  await fleet.launch({ name: "open-replaced", agent: "claude", sims: ["stripe"], network: "open" });
  const replaced = noProxyAfter(noProxyLine(fake.calls.slice(before)), stripe).noProxy.split(",");
  for (const host of ["github.com", "api.anthropic.com", "api.example.com"]) assert.ok(replaced.includes(host), `${host} goes direct`);
});

test("a boat that simulates GitHub keeps every GitHub host the simulator claims on the gateway, and says so", async () => {
  const { fake, fleet } = makeFleet(configWithRystic("me-"), { ANTHROPIC_API_KEY: "sk-ant", RYSTIC_TOKEN: "rys_byok_key" });
  const info = await fleet.launch({ name: "gh-sim", agent: "claude", sims: ["github-pulls"] });
  const direct = noProxyAfter(noProxyLine(fake.calls), {
    "describe --shipyard github-pulls-twin --json": shipyardOut([{ product: "github-pulls-twin", ...GH_HOSTS }]),
  }).noProxy.split(",");
  for (const host of ["github.com", ".github.com", "api.github.com", ".githubusercontent.com"]) {
    assert.equal(direct.includes(host), false, `${host} stays on the gateway`);
  }
  assert.ok(new Set(direct).has("api.anthropic.com"));
  assert.ok(info.warnings?.some((w) => w.includes("GitHub intercepts github.com")));

  // An allow-mode boat whose pack replaces the built-in list cannot reach real GitHub, so nothing is said of it.
  fleet.config.boat.network = { replaceDefault: true, allow: ["api.example.com"] };
  const fenced = await fleet.launch({ name: "gh-fenced", agent: "claude", sims: ["github-pulls"], network: "allow" });
  assert.equal(fenced.warnings?.some((w) => w.includes("GitHub intercepts")), false);
});
