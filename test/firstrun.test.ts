import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addBoatProfileAccount, checkBoatKey, setBoatKey, suggestAccountName, type SecretStore } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Fleet } from "../src/fleet.ts";
import { checkSetup, NPX_COMMAND, STARTER_TASKS } from "../src/setup.ts";
import { serveUi } from "../src/ui/server.ts";
import type { UsageTracker } from "../src/usage/tracker.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const LAUNCHER = fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url));

function memoryStore(label = "test keyring") {
  const kept = new Map<string, string>();
  const store: SecretStore = {
    label,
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

/** Tiny in-memory HTTP fake for Boat API + Anthropic key probe so first-run flows can be driven end-to-end. */
async function startFakeBoatServer(opts: { validKey?: string; profiles?: any[] } = {}) {
  const validKey = opts.validKey ?? "boat_valid_key";
  const profiles = opts.profiles ?? [
    {
      id: "prof-1",
      name: "default",
      isDefault: true,
      owner: { id: "u1", kind: "personal", name: "newcomer", aiProxyEnabled: true },
      canManage: true,
      connected: ["claude-subscription", "openai-api-key"],
      customApis: [],
    },
  ];
  const sandboxes: any[] = [];
  const prompts: any[] = [];
  const createBodies: any[] = [];
  const environments: any[] = [];
  let aiProxyEnabled = true;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (url.pathname.startsWith("/api/v1/")) {
      if (req.headers.authorization !== `Bearer ${validKey}`) {
        return send(401, { ok: false, message: "Unauthorized" });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/ai-proxy") {
        return send(200, { ok: true, enabled: aiProxyEnabled });
      }
      if (req.method === "PUT" && url.pathname === "/api/v1/ai-proxy") {
        aiProxyEnabled = Boolean(body.enabled);
        return send(200, { ok: true, enabled: aiProxyEnabled });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/sandboxes") {
        return send(200, { sandboxes });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/credential-profiles") {
        return send(200, { ok: true, profiles });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/credential-profiles") {
        const p = { id: `prof-${profiles.length + 1}`, name: body.name, isDefault: false, connected: [], customApis: [] };
        profiles.push(p);
        return send(200, { ok: true, profile: p });
      }
      const keyM = /^\/api\/v1\/credential-profiles\/([^/]+)\/keys\/([^/]+)$/.exec(url.pathname);
      if (keyM && req.method === "PUT") {
        const p = profiles.find((x) => x.name === decodeURIComponent(keyM[1]) || x.id === decodeURIComponent(keyM[1]));
        if (p && !p.connected.includes(decodeURIComponent(keyM[2]))) p.connected.push(decodeURIComponent(keyM[2]));
        return send(200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/environments") {
        return send(200, { ok: true, environments });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/environments") {
        const envObj = { id: `env_${environments.length + 1}`, name: body.name, safeForThirdParties: Boolean(body.safeForThirdParties) };
        environments.push(envObj);
        return send(200, { ok: true, environment: envObj, environments });
      }
      const envM = /^\/api\/v1\/environments\/([^/]+)$/.exec(url.pathname);
      if (envM && req.method === "PUT") {
        const envObj = environments.find((e) => e.id === envM[1]);
        if (!envObj) return send(404, { error: "not found" });
        Object.assign(envObj, body);
        return send(200, { ok: true, environment: envObj });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/sandboxes") {
        createBodies.push(body);
        const sb = {
          id: `bx_${sandboxes.length + 1}`,
          name: body.name,
          state: "ready",
          labels: body.labels ?? {},
          type: body.type ?? "large",
        };
        sandboxes.push(sb);
        return send(200, { sandbox: sb });
      }
      const getM = /^\/api\/v1\/sandboxes\/([^/]+)$/.exec(url.pathname);
      if (getM && req.method === "GET") {
        const sb = sandboxes.find((s) => s.id === getM[1]);
        return sb ? send(200, { sandbox: sb }) : send(404, { error: "not found" });
      }
      if (getM && req.method === "PATCH") {
        const sb = sandboxes.find((s) => s.id === getM[1]);
        if (!sb) return send(404, { error: "not found" });
        if (body.labels) sb.labels = body.labels;
        return send(200, { sandbox: sb });
      }
      const promptM = /^\/api\/v1\/sandboxes\/([^/]+)\/prompt$/.exec(url.pathname);
      if (promptM && req.method === "POST") {
        prompts.push({ sandboxId: promptM[1], ...body });
        return send(200, { promptId: "p_1", conversationId: "c_1", status: "queued", done: false });
      }
    }
    send(404, { error: `unhandled ${req.method} ${url.pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    apiUrl: `http://127.0.0.1:${port}/api/v1`,
    validKey,
    sandboxes,
    prompts,
    createBodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("setBoatKey stores the key in the secret store and checkBoatKey verifies it and lists profiles", async () => {
  const fake = await startFakeBoatServer();
  try {
    const config = defaultConfig();
    config.boat.apiUrl = fake.apiUrl;
    const { kept, store } = memoryStore("test OS keychain");

    const bad = await checkBoatKey("boat_wrong", fake.apiUrl);
    assert.equal(bad.ok, false);
    assert.match(bad.detail, /401/);

    const good = await checkBoatKey(fake.validKey, fake.apiUrl);
    assert.equal(good.ok, true);
    assert.equal(good.boats, 0);
    assert.equal(good.profiles.length, 1);
    assert.deepEqual(good.profiles[0].connected, ["claude-subscription", "openai-api-key"]);

    const saved = setBoatKey(config, { secret: fake.validKey }, store);
    assert.equal(saved.storedIn, "test OS keychain");
    assert.deepEqual(config.boat.apiKey, { fromFile: "mem/boat.BOAT_API_KEY" });
    assert.equal(kept.get("mem/boat.BOAT_API_KEY"), fake.validKey);
    assert.equal(JSON.stringify(config).includes(fake.validKey), false);
  } finally {
    await fake.close();
  }
});

test("addBoatProfileAccount creates a zero-local-secret account and Fleet launches via Boat proxy environment", async () => {
  const fake = await startFakeBoatServer();
  try {
    const config = defaultConfig();
    config.boat.apiUrl = fake.apiUrl;
    const added = addBoatProfileAccount(config, {
      id: "prof-1",
      name: "default",
      isDefault: true,
      connected: ["claude-subscription", "openai-api-key"],
    });
    assert.equal(added.name, "boat-profile");
    assert.equal(added.account.boatProfile, "default");
    assert.deepEqual(Object.keys(added.account.env).sort(), ["CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"]);
    assert.equal(suggestAccountName(config, undefined, undefined, "boat-profile"), "boat-profile-2");

    const fleet = new Fleet(config, new BoatClient({ apiKey: fake.validKey, apiUrl: fake.apiUrl }), {}, async () => CATALOG);
    assert.deepEqual(fleet.accountEnv(["boat-profile"]), {});
    assert.equal(fleet.accountProblem("boat-profile"), undefined);

    const launched = await fleet.launch({ name: "try-profile", harness: "codex", accounts: ["boat-profile"], task: "say hi" });
    assert.equal(launched.name, "try-profile");
    assert.ok(fake.createBodies[0].environment, "boat launches through a Boat proxy environment");
    assert.equal(fake.createBodies[0].env?.OPENAI_API_KEY, undefined);
    assert.match(fake.prompts[0].prompt, /^say hi\n\n\[flotilla\] .*yield_time_ms/);
  } finally {
    await fake.close();
  }
});

test("checkSetup reports plain-language setup status from unconfigured to ready", async () => {
  const config = defaultConfig();
  const empty = await checkSetup(config, {
    env: {},
    catalog: async () => CATALOG,
    storeLabel: "test store",
    probeAccounts: false,
    relayWorkspaceId: null,
  });
  assert.equal(empty.ready, false);
  assert.equal(empty.needsSetup, true);
  assert.equal(empty.boatConnected, false);
  assert.equal(empty.readyAccounts.length, 0);
  assert.equal(empty.checks.find((c) => c.id === "boat")!.status, "fix");
  assert.equal(empty.checks.find((c) => c.id === "accounts")!.status, "fix");
  assert.equal(empty.checks.find((c) => c.id === "relay")!.status, "ok");
  assert.match(empty.checks.find((c) => c.id === "relay")!.summary, /Built-in mailbox/);
  assert.equal(empty.checks.find((c) => c.id === "slack")!.status, "optional");
  assert.ok(empty.starterTasks.length >= 3);

  // Boat connected + OpenAI key only + daily budget -> ready, coordinator optional (not a hard error).
  config.budget = { dailyUsd: 10 };
  const openaiOnly = await checkSetup(config, {
    env: { BOAT_API_KEY: "boat_ok", OPENAI_API_KEY: "sk-openai" },
    catalog: async () => CATALOG,
    storeLabel: "test store",
    probeAccounts: false,
    boatCheck: async () => ({ ok: true, boats: 0, profiles: [], detail: "Connected to Boat (0 running boats)" }),
    relayWorkspaceId: null,
  });
  assert.equal(openaiOnly.ready, true);
  assert.equal(openaiOnly.needsSetup, false);
  assert.deepEqual(openaiOnly.readyAccounts, ["openai"]);
  assert.equal(openaiOnly.coordinatorReady, false);
  assert.equal(openaiOnly.checks.find((c) => c.id === "coordinator")!.status, "optional");
  assert.equal(openaiOnly.checks.find((c) => c.id === "budget")!.status, "ok");
});

test("page starts in setup mode without a Boat key and walks a newcomer through setup to launching a starter task", async (t) => {
  const fake = await startFakeBoatServer();
  const config = defaultConfig();
  config.boat.apiUrl = fake.apiUrl;
  // Isolate from any real env vars on the test runner machine.
  config.boat.apiKey = { fromEnv: "FLOTILLA_TEST_UNSET_BOAT_KEY" };
  config.accounts = {
    anthropic: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "FLOTILLA_TEST_UNSET_ANTHROPIC_KEY" } } },
    openai: { vendor: "openai", env: { OPENAI_API_KEY: { fromEnv: "FLOTILLA_TEST_UNSET_OPENAI_KEY" } } },
  };
  const { kept, store } = memoryStore("test keyring");
  const savedConfigs: Config[] = [];

  // Mock fetch that forwards Boat calls to our fake local server and accepts Anthropic key probes.
  const customFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.anthropic.com/")) {
      const key = (init?.headers as Record<string, string>)?.["x-api-key"];
      return new Response("{}", { status: key === "sk-ant-valid" ? 200 : 401 });
    }
    return fetch(input, init);
  }) as typeof fetch;

  let spentToday = 0;
  const fakeUsage = {
    age: 0,
    collect: async () => {},
    report: async () => ({ billedCost: spentToday, limits: [] }),
  } as unknown as UsageTracker;

  const openFleet = (c: Config) => {
    const ref = c.boat.apiKey;
    const key = "fromFile" in ref ? kept.get(ref.fromFile)! : "";
    const env = Object.fromEntries([...kept.entries()].map(([k, v]) => [k, v]));
    const f = new Fleet(c, new BoatClient({ apiKey: key, apiUrl: c.boat.apiUrl, fetch: customFetch }), env, async () => CATALOG);
    // Allow resolving in-memory store refs via accountEnv override.
    f.accountEnv = (names: string[]) => {
      const out: Record<string, string> = {};
      for (const n of names) {
        const a = c.accounts[n];
        if (!a) throw new Error(`no account named ${n}`);
        if (a.boatProfile) continue;
        for (const [k, r] of Object.entries(a.env)) {
          if ("fromFile" in r && kept.has(r.fromFile)) out[k] = kept.get(r.fromFile)!;
          else throw new Error(`${k} is not set`);
        }
      }
      return out;
    };
    return f;
  };

  const ui = await serveUi(undefined, {
    config,
    port: 0,
    secrets: store,
    saveConfig: (c) => savedConfigs.push(structuredClone(c)),
    fetch: customFetch,
    catalog: async () => CATALOG,
    openFleet,
    onConnect: () => ({ usage: fakeUsage }),
  });

  const post = async (path: string, body: unknown) => {
    const res = await fetch(ui.url + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  try {
    // 0. Fresh page loads cleanly before Boat is connected.
    const html = await (await fetch(ui.url + "/")).text();
    assert.match(html, /Welcome to Flotilla/);
    assert.deepEqual(await (await fetch(ui.url + "/api/boats")).json(), []);
    const initial = (await (await fetch(ui.url + "/api/setup")).json()) as any;
    assert.equal(initial.ready, false);
    assert.equal(initial.needsSetup, true);
    assert.equal(initial.boatConnected, false);

    // Launching before Boat is connected fails cleanly with 400.
    assert.equal((await post("/api/boats", { harness: "claude", model: "opus-5-5" })).status, 400);

    // 1. Connect Boat: invalid key is rejected and nothing is saved.
    const badBoat = await post("/api/setup/boat", { apiKey: "boat_nope" });
    assert.equal(badBoat.status, 400);
    assert.equal(savedConfigs.length, 0);

    // Valid Boat key connects live, returns Boat profiles, and stores key outside config.
    const goodBoat = await post("/api/setup/boat", { apiKey: fake.validKey });
    assert.equal(goodBoat.status, 200);
    assert.equal(goodBoat.body.ok, true);
    assert.equal(goodBoat.body.setup.boatConnected, true);
    assert.equal(goodBoat.body.profiles.length, 1);
    assert.equal(JSON.stringify(savedConfigs.at(-1)).includes(fake.validKey), false);

    // 2a. Add a model account via the setup flow (replaces unset default "anthropic" cleanly).
    const addedAcct = await post("/api/accounts", { kind: "anthropic", secret: "sk-ant-valid", replaceUnset: true });
    assert.equal(addedAcct.status, 200);
    assert.equal(addedAcct.body.check.name, "anthropic");
    assert.equal(addedAcct.body.check.ok, true);
    assert.equal(addedAcct.body.check.detail, "key accepted");
    assert.equal(JSON.stringify(savedConfigs.at(-1)).includes("sk-ant-valid"), false);

    // 2b. Also verify connecting a Boat credential profile works in 1 click.
    const profRes = await post("/api/setup/boat-profile", { profile: "default" });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.body.account, "boat-profile");

    // 3. Set daily spending limit.
    assert.equal((await post("/api/setup/budget", { dailyUsd: -5 })).status, 400);
    const budgetRes = await post("/api/setup/budget", { dailyUsd: 10 });
    assert.equal(budgetRes.status, 200);
    assert.equal(budgetRes.body.setup.ready, true);
    assert.equal(budgetRes.body.setup.needsSetup, false);
    assert.equal(budgetRes.body.setup.dailyBudgetUsd, 10);

    // The person turns Boat's AI proxy off from Setup, so boats get their real model keys, and back on.
    assert.equal(budgetRes.body.setup.aiProxy, true);
    assert.equal(budgetRes.body.setup.checks.find((c: any) => c.id === "aiProxy").status, "ok");
    assert.equal((await post("/api/setup/ai-proxy", { enabled: "off" })).status, 400);
    const proxyOff = await post("/api/setup/ai-proxy", { enabled: false });
    assert.equal(proxyOff.status, 200);
    assert.equal(proxyOff.body.setup.aiProxy, false);
    assert.equal(savedConfigs.at(-1)!.boat.aiProxy, false);
    assert.match(proxyOff.body.setup.checks.find((c: any) => c.id === "aiProxy").summary, /real model keys/i);
    const proxyOn = await post("/api/setup/ai-proxy", { enabled: true });
    assert.equal(proxyOn.status, 200);
    assert.equal(proxyOn.body.setup.aiProxy, true);
    assert.equal(savedConfigs.at(-1)!.boat.aiProxy, undefined, "on is the default, so it is not written");

    // Strict is the default; permissive, set only in the config, is shown as a choice the person made.
    assert.equal(proxyOn.body.setup.checks.some((c: any) => c.id === "launchMode"), false);
    config.boat.launchMode = "permissive";
    const permissive = (await (await fetch(ui.url + "/api/setup")).json()) as any;
    assert.match(permissive.checks.find((c: any) => c.id === "launchMode").summary, /copies of your Boat key and model keys/);
    delete config.boat.launchMode;

    // 4. Budget guard warns (402) when spend >= daily limit, and allows explicit override.
    spentToday = 12.5;
    const blocked = await post("/api/boats", { harness: "claude", model: "opus-5-5", accounts: ["anthropic"], task: STARTER_TASKS[0].prompt });
    assert.equal(blocked.status, 402);
    assert.equal(blocked.body.code, "budget_exceeded");

    spentToday = 0;
    const launch = t.mock.method(Fleet.prototype, "launch");
    const launched = await post("/api/boats", {
      name: STARTER_TASKS[0].suggestedName,
      harness: "claude",
      model: "opus-5-5",
      accounts: ["anthropic"],
      task: STARTER_TASKS[0].prompt,
    });
    assert.equal(launched.status, 202);
    assert.equal(launched.body.boat, STARTER_TASKS[0].suggestedName);

    // The page answers 202 before the launch finishes. Keep fake Boat up until it does.
    assert.equal(launch.mock.callCount(), 1);
    await launch.mock.calls[0].result;
    assert.equal(fake.sandboxes.length, 1);
    assert.equal(fake.prompts.length, 1);
    assert.ok(fake.prompts[0].prompt.startsWith(STARTER_TASKS[0].prompt + "\n\n[flotilla] "));
  } finally {
    await ui.close();
    await fake.close();
  }
});

test("scripted fresh-machine run: `node bin/flotilla.mjs --no-open` starts cleanly from an empty home with zero env vars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-fresh-cli-"));
  const configPath = join(dir, "config.json");
  const fake = await startFakeBoatServer();
  // Strip any existing Boat/model keys from the child environment to simulate a brand-new machine.
  const cleanEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    FLOTILLA_CONFIG: configPath,
  };
  const child = spawn(process.execPath, [LAUNCHER, "--port", "0", "--no-open"], {
    env: cleanEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for server URL; stderr:\n${stderr}`)), 10_000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const m = /flotilla ui: (http:\/\/127\.0\.0\.1:\d+)/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`flotilla exited early with code ${code}; stderr:\n${stderr}`));
    });
  });

  try {
    // Config was auto-created with no manual editing.
    assert.equal(existsSync(configPath), true);
    const setup0 = (await (await fetch(`${url}/api/setup`)).json()) as any;
    assert.equal(setup0.ready, false);
    assert.equal(setup0.needsSetup, true);
    assert.equal(setup0.boatConnected, false);
    assert.equal(setup0.npxCommand, NPX_COMMAND);

    // Connect Boat via the page API (using our local fake Boat server).
    const connect = await fetch(`${url}/api/setup/boat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify({ apiKey: fake.validKey, apiUrl: fake.apiUrl }),
    });
    assert.equal(connect.status, 200);
    const connectBody = (await connect.json()) as any;
    assert.equal(connectBody.ok, true);

    // Connect the Boat credential profile (no local model secret needed).
    const prof = await fetch(`${url}/api/setup/boat-profile`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify({ profile: "default" }),
    });
    assert.equal(prof.status, 200);

    // Set a $10/day spending limit.
    const budget = await fetch(`${url}/api/setup/budget`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": "1" },
      body: JSON.stringify({ dailyUsd: 10 }),
    });
    assert.equal(budget.status, 200);
    const budgetBody = (await budget.json()) as any;
    assert.equal(budgetBody.setup.ready, true);
    assert.equal(budgetBody.setup.needsSetup, false);

    // Verify no secret was written into config.json.
    const rawConfig = readFileSync(configPath, "utf8");
    assert.equal(rawConfig.includes(fake.validKey), false);
    assert.match(rawConfig, /"dailyUsd": 10/);
    assert.match(rawConfig, /"boatProfile": "default"/);
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the README's npx commands name the published package", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name: string };
  // An unscoped "flotilla" on npm belongs to an unrelated project.
  assert.match(pkg.name, /^@[a-z0-9-]+\/flotilla$/);
  const named = [...readme.matchAll(/npx ([^\s`)]+)/g)].map((m) => m[1]);
  assert.ok(named.length > 0, "the README shows an npx command");
  for (const name of named) assert.equal(`npx ${name}`, NPX_COMMAND);
});
