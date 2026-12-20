import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { fileStore } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import {
  CLOUD_BOAT_KEY_FILE,
  CLOUD_LABEL,
  CLOUD_SLACK_BOT_FILE,
  buildCloudOpenUrl,
  bundleLocalFlotilla,
  cloudDown,
  cloudHomeConfig,
  cloudStatus,
  cloudSystemdUnit,
  cloudUp,
  resolveCloudOpen,
  splitHostedUrl,
} from "../src/cloud.ts";
import { defaultConfig, saveConfig, type Config } from "../src/config.ts";
import { Coordinator, coordinatorAuth, coordinatorChoices } from "../src/coordinator.ts";
import { Fleet, LAUNCH_KEY_ACTIONS } from "../src/fleet.ts";
import { RemoteClient, isRemoteSelected, resolveRemoteTarget } from "../src/remote.ts";
import { serveUi, isAllowedHost, isAllowedOrigin, sessionCookieValue } from "../src/ui/server.ts";
import { Ledger } from "../src/usage/ledger.ts";
import { UsageTracker } from "../src/usage/tracker.ts";

function rawHttp(
  url: string,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: u.hostname, port: Number(u.port), method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function stubFleet(configOverride?: Partial<Config>) {
  const config: Config = {
    ...defaultConfig(),
    coordinator: { apiKey: { fromCommand: "echo k" } },
    ...configOverride,
  };
  const boats = new Map<string, any>();
  const prompts: any[] = [];
  const told: any[] = [];
  const fleet = {
    config,
    hooks: {},
    list: async () => [...boats.values()],
    find: async (name: string) => {
      const b = boats.get(name);
      if (!b) throw new Error(`no boat named ${name}`);
      return b;
    },
    guard: async (name: string) => {
      const b = boats.get(name);
      if (!b) throw new Error(`no boat named ${name}`);
      return b;
    },
    catalog: async () => [],
    accountProblem: () => undefined,
    freeName: async (s: string) => s,
    check: async (o: any) => ({ plan: { harness: o.harness ?? "claude", model: o.model ?? "opus-5-5" }, accounts: o.accounts ?? ["anthropic"] }),
    launch: async (o: any) => {
      const b = { id: `bx_${o.name}`, name: o.name, state: "idle", harness: o.harness ?? "claude", model: o.model ?? "opus-5-5", accounts: o.accounts ?? ["anthropic"] };
      boats.set(o.name, b);
      return { ...b, turn: o.task ? { promptId: "p_1", conversationId: "c_1" } : undefined };
    },
    prompt: async (name: string, text: string, opts?: any) => {
      prompts.push({ name, text, opts });
      return { promptId: "p_2", conversationId: "c_1" };
    },
    tell: async (name: string, text: string) => {
      told.push({ name, text });
      return { how: "steered" as const };
    },
    history: async () => [{ kind: "response", id: "e1", at: 1, text: "hello from boat", tools: [] }],
    wait: async () => ({ status: "finished", text: "all done" }),
    interrupt: async () => {},
    exec: async (_name: string, command: string) => ({ exitCode: 0, stdout: `ran: ${command}\n`, stderr: "" }),
    stop: async (name: string) => {
      boats.delete(name);
    },
    setNetwork: async (_name: string, mode: string) => ({ mode }),
    extend: async (name: string, seconds: number) => ({ boat: name, expiresAt: new Date(Date.now() + seconds * 1000).toISOString(), ttlSeconds: seconds, capped: false }),
    simulatorUis: async () => [],
    release: async () => [],
  } as unknown as Fleet;
  return { fleet, boats, prompts, told };
}

test("remote auth rejects unauthenticated requests, accepts bearer & HttpOnly session cookie, and keeps #7 Origin/CSRF checks", async () => {
  const { fleet } = stubFleet();
  const token = "super-secret-cloud-token-1234567890";
  const publicOrigin = "https://home-4517.on.boat.dev";
  const notifierSent: string[] = [];
  const notifier = {
    footer: undefined as string | undefined,
    send: async (t: string) => (notifierSent.push(t), { sent: true as const }),
  };

  const ui = await serveUi(fleet, {
    port: 0,
    publicOrigin,
    authToken: token,
    notifier: notifier as any,
    saveConfig: () => {},
  });
  const port = new URL(ui.url).port;
  try {
    // Slack footer advertises the public origin without leaking the token.
    assert.equal(notifier.footer, `Work tree: ${publicOrigin}/tree · Board: ${publicOrigin}`);
    assert.equal(notifier.footer?.includes(token), false);

    // Host and Origin checks allow the configured publicOrigin while rejecting arbitrary hosts/origins.
    assert.equal(isAllowedHost("home-4517.on.boat.dev", "127.0.0.1", Number(port), ["home-4517.on.boat.dev"]), true);
    assert.equal(isAllowedHost("other-4517.on.boat.dev", "127.0.0.1", Number(port), ["home-4517.on.boat.dev"]), false);
    assert.equal(isAllowedOrigin(publicOrigin, "127.0.0.1", Number(port), [publicOrigin]), true);
    assert.equal(isAllowedOrigin("https://other-4517.on.boat.dev", "127.0.0.1", Number(port), [publicOrigin]), false);
    assert.equal(isAllowedOrigin("https://evil.example", "127.0.0.1", Number(port), [publicOrigin]), false);

    // Without token: `/` returns 401 login page (not fleet UI) and `/api/*` returns 401.
    const unauthPage = await rawHttp(ui.url, { path: "/", headers: { host: "home-4517.on.boat.dev" } });
    assert.equal(unauthPage.status, 401);
    assert.match(unauthPage.body, /Sign in/);
    assert.equal(unauthPage.body.includes("/api/boats"), false);
    assert.equal(unauthPage.headers["x-frame-options"], "DENY");
    assert.match(String(unauthPage.headers["content-security-policy"]), /frame-ancestors 'none'/);

    for (const path of ["/api/boats", "/api/setup", "/api/coordinators", "/api/usage"]) {
      const r = await rawHttp(ui.url, { path, headers: { host: "home-4517.on.boat.dev" } });
      assert.equal(r.status, 401, `expected 401 for unauthenticated GET ${path}`);
    }

    // Wrong bearer token is rejected.
    const badBearer = await rawHttp(ui.url, {
      path: "/api/boats",
      headers: { host: "home-4517.on.boat.dev", authorization: "Bearer wrong-token" },
    });
    assert.equal(badBearer.status, 401);

    // Valid bearer token is accepted on both `/` and `/api/*`.
    const okPage = await rawHttp(ui.url, {
      path: "/",
      headers: { host: "home-4517.on.boat.dev", authorization: `Bearer ${token}` },
    });
    assert.equal(okPage.status, 200);
    assert.match(okPage.body, /\/api\/boats/);

    const okApi = await rawHttp(ui.url, {
      path: "/api/boats",
      headers: { host: "home-4517.on.boat.dev", authorization: `Bearer ${token}` },
    });
    assert.equal(okApi.status, 200);

    // Login rejects wrong token and requires x-flotilla: 1 + allowed Origin.
    const badLoginNoHdr = await rawHttp(ui.url, {
      method: "POST",
      path: "/api/auth/login",
      headers: { host: "home-4517.on.boat.dev", origin: publicOrigin, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(badLoginNoHdr.status, 403);

    const badLoginOrigin = await rawHttp(ui.url, {
      method: "POST",
      path: "/api/auth/login",
      headers: { host: "home-4517.on.boat.dev", origin: "https://evil.example", "x-flotilla": "1", "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(badLoginOrigin.status, 403);

    const badLoginTok = await rawHttp(ui.url, {
      method: "POST",
      path: "/api/auth/login",
      headers: { host: "home-4517.on.boat.dev", origin: publicOrigin, "sec-fetch-site": "same-origin", "x-flotilla": "1", "content-type": "application/json" },
      body: JSON.stringify({ token: "nope" }),
    });
    assert.equal(badLoginTok.status, 401);

    // Valid login sets HttpOnly; SameSite=Lax; Secure session cookie (derived via HMAC, not raw bearer).
    const login = await rawHttp(ui.url, {
      method: "POST",
      path: "/api/auth/login",
      headers: { host: "home-4517.on.boat.dev", origin: publicOrigin, "sec-fetch-site": "same-origin", "x-flotilla": "1", "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 200);
    const setCookie = String(login.headers["set-cookie"]);
    assert.match(setCookie, /flotilla_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Secure/i);
    assert.equal(setCookie.includes(token), false, "cookie must not contain raw bearer token");
    const cookiePair = setCookie.split(";")[0];

    // Session cookie works alongside Boat's _port_auth cookie and enforces #7 CSRF checks.
    const withCookie = await rawHttp(ui.url, {
      path: "/api/boats",
      headers: { host: "home-4517.on.boat.dev", cookie: `_port_auth=boat-tok; ${cookiePair}`, "sec-fetch-site": "same-origin" },
    });
    assert.equal(withCookie.status, 200);

    // Even with a valid session cookie, cross-site / bad-Origin / missing x-flotilla POSTs are blocked.
    const csrfOrigin = await rawHttp(ui.url, {
      method: "POST",
      path: "/api/boats",
      headers: { host: "home-4517.on.boat.dev", origin: "https://evil.example", cookie: cookiePair, "x-flotilla": "1", "content-type": "application/json" },
      body: JSON.stringify({ name: "bad", harness: "claude" }),
    });
    assert.equal(csrfOrigin.status, 403);

    const csrfSite = await rawHttp(ui.url, {
      path: "/api/boats",
      headers: { host: "home-4517.on.boat.dev", cookie: cookiePair, "sec-fetch-site": "cross-site" },
    });
    assert.equal(csrfSite.status, 403);

    const preflight = await rawHttp(ui.url, {
      method: "OPTIONS",
      path: "/api/boats",
      headers: { host: "home-4517.on.boat.dev", origin: "https://evil.example" },
    });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers["access-control-allow-origin"], undefined);

    // Logout clears cookie.
    const logout = await rawHttp(ui.url, {
      method: "POST",
      path: "/api/auth/logout",
      headers: { host: "home-4517.on.boat.dev", origin: publicOrigin, cookie: cookiePair, "x-flotilla": "1" },
    });
    assert.equal(logout.status, 200);
    assert.match(String(logout.headers["set-cookie"]), /Max-Age=0/);
  } finally {
    await ui.close();
  }
});

test("state (coordinators, usage ledger, and session cookie) persists across a server restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-persist-"));
  const coordsDir = join(dir, "coordinators");
  const ledgerPath = join(dir, "usage.json");
  const token = "persistent-cloud-token-abcdef";
  const cookie = `flotilla_session=${sessionCookieValue(token)}`;
  const { fleet } = stubFleet();

  try {
    // First server instance: record coordinator conversation & ledger usage.
    const ledger1 = new Ledger(ledgerPath);
    ledger1.recordMachine({ id: "bx_1", name: "worker-1", accounts: ["anthropic"], harness: "claude" }, { "2026-11-30": { seconds: 120, dollars: 0.01 } });
    const usage1 = new UsageTracker(fleet, ledger1);
    const ui1 = await serveUi(fleet, {
      port: 0,
      authToken: token,
      coordinators: coordsDir,
      usage: usage1,
      saveConfig: () => {},
    });
    const host1 = new URL(ui1.url).host;
    let coordId = "";
    try {
      const created = await rawHttp(ui1.url, {
        method: "POST",
        path: "/api/coordinators",
        headers: { host: host1, cookie, "x-flotilla": "1", "content-type": "application/json" },
        body: JSON.stringify({ name: "Cloud Ops" }),
      });
      assert.equal(created.status, 200);
      coordId = JSON.parse(created.body).created.id;
    } finally {
      await ui1.close();
    }

    // Second server instance (simulating crash/systemd restart or Boat stop/resume) on the same state dir.
    const ledger2 = new Ledger(ledgerPath);
    const usage2 = new UsageTracker(fleet, ledger2);
    const ui2 = await serveUi(fleet, {
      port: 0,
      authToken: token,
      coordinators: coordsDir,
      usage: usage2,
      saveConfig: () => {},
    });
    const host2 = new URL(ui2.url).host;
    try {
      // Same session cookie remains valid across restarts!
      const coords = await rawHttp(ui2.url, { path: "/api/coordinators", headers: { host: host2, cookie } });
      assert.equal(coords.status, 200);
      const list = JSON.parse(coords.body).coordinators as { id: string; name: string }[];
      assert.ok(list.some((c) => c.id === coordId && c.name === "Cloud Ops"), "coordinator must survive restart");

      const usage = await rawHttp(ui2.url, { path: "/api/usage", headers: { host: host2, cookie } });
      assert.equal(usage.status, 200);
      const usageBody = JSON.parse(usage.body);
      assert.equal(usageBody.tracked, true);
      assert.equal(usageBody.machineSeconds, 120);
    } finally {
      await ui2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RemoteClient and remote CLI resolution drive a protected cloud instance end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-remote-cli-"));
  const store = fileStore(join(dir, "secrets"));
  const token = "remote-cli-token-xyz";
  const hostToken = "boat-edge-token-abc";
  const { fleet, prompts, told } = stubFleet();
  const ui = await serveUi(fleet, { port: 0, authToken: token, saveConfig: () => {} });

  try {
    const config = defaultConfig();
    const authRef = store.put("cloud", "FLOTILLA_CLOUD_TOKEN", token);
    const hostRef = store.put("cloud", "FLOTILLA_CLOUD_HOST_TOKEN", hostToken);
    config.cloud = { sandboxId: "bx_home", name: "flotilla-home", url: ui.url, port: Number(new URL(ui.url).port), authToken: authRef, hostToken: hostRef, defaultRemote: false };

    // Target resolution: defaultRemote=false -> local unless --remote or FLOTILLA_REMOTE=1.
    assert.equal(isRemoteSelected(config, {}), false);
    assert.equal(isRemoteSelected(config, { remote: true }), true);
    assert.equal(isRemoteSelected(config, { env: { FLOTILLA_REMOTE: "1" } }), true);
    config.cloud.defaultRemote = true;
    assert.equal(isRemoteSelected(config, {}), true);
    assert.equal(isRemoteSelected(config, { local: true }), false);

    const target = resolveRemoteTarget(config, { remote: true });
    assert.ok(target);
    assert.equal(target.url, ui.url);
    assert.equal(target.authToken, token);
    assert.equal(target.hostToken, hostToken);

    // Wrong token fails with 401 RemoteError.
    const badClient = new RemoteClient({ url: ui.url, authToken: "bad-token" });
    await assert.rejects(badClient.list(), /rejected the access token/);

    // Verify Cookie: _port_auth is sent when hostToken is set.
    let sawAuth = "";
    let sawCookie = "";
    const spyFetch: typeof fetch = (input, init) => {
      const h = new Headers(init?.headers);
      sawAuth = h.get("authorization") ?? "";
      sawCookie = h.get("cookie") ?? "";
      return fetch(input, init);
    };
    const client = new RemoteClient(target, spyFetch);

    // Launch (sync), list, prompt, tell, read, exec, wait, stop.
    const launched = await client.launch({ name: "api", harness: "claude", model: "opus-5-5", task: "run tests" });
    assert.equal(launched.boat, "api");
    assert.equal(launched.prompt_id, "p_1");
    assert.equal(sawAuth, `Bearer ${token}`);
    assert.equal(sawCookie, `_port_auth=${hostToken}`);

    const listed = await client.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "api");

    const p = await client.prompt("api", "check lint");
    assert.equal(p.prompt_id, "p_2");
    assert.equal(prompts[0].text, "check lint");

    const t = await client.tell("api", "focus on tests");
    assert.equal(t.delivered, "into the running turn");
    assert.equal(told[0].text, "focus on tests");

    const read = await client.read("api", 10);
    assert.match(read, /hello from boat/);

    const ex = await client.exec("api", "echo hi");
    assert.equal(ex.exit_code, 0);
    assert.match(ex.stdout, /ran: echo hi/);

    const waited = await client.wait("api", "p_1");
    assert.equal(waited.status, "finished");

    const extended = await client.extend("api", 90);
    assert.equal(extended.boat, "api");
    assert.equal(extended.ttlSeconds, 5400);
    assert.equal((await client.extend("api")).ttlSeconds, 3600, "an hour when not told");

    const stopped = await client.stop("api");
    assert.equal(stopped.stopped, "api");
    assert.equal((await client.list()).length, 0);
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cloudHomeConfig strips raw keys, macOS keychain commands, and envFiles while keeping proxy, optional Slack, and optional Rystic", () => {
  const base = defaultConfig("alice-");
  base.envFiles = ["~/.env"];
  base.slack = { botToken: { fromCommand: "security find-generic-password -s flotilla:slack:SLACK_BOT_TOKEN -w" }, user: "U123" };
  base.packs.work = { repos: ["org/repo"], accounts: ["anthropic"], envFiles: ["~/.secrets"], allowEnvFiles: true, forwardEnvFiles: true };
  base.coordinator = { account: "anthropic", claudeConfigDir: "~/.claude", checkInMinutes: 5, keepCloudAlive: false };

  const home = cloudHomeConfig(base, {
    proxiedEnvs: { anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" } },
    coordinatorAccount: "anthropic",
    slack: { user: "U123", hasBotToken: true },
    rysticEnabled: false,
  });

  assert.deepEqual(home.envFiles, []);
  assert.deepEqual(home.boat.apiKey, { fromFile: CLOUD_BOAT_KEY_FILE });
  assert.equal(home.boat.scopedKey, true);
  assert.equal(home.boat.aiProxy, true);
  assert.equal(home.accounts.anthropic.boatEnvironment, "flotilla-anthropic");
  assert.deepEqual(home.accounts.anthropic.env.ANTHROPIC_API_KEY, { fromEnv: "BOAT_AI_PROXY" });
  assert.equal(home.accounts.google, undefined, "unproxied accounts must not carry raw keys");
  assert.equal(home.packs.work.envFiles, undefined);
  assert.equal(home.packs.work.allowEnvFiles, undefined);
  assert.equal(home.packs.work.forwardEnvFiles, undefined);
  assert.equal(home.coordinator?.boatProxy, true);
  assert.equal(home.coordinator?.claudeConfigDir, undefined);
  assert.equal(home.coordinator?.checkInMinutes, 5);
  assert.equal(home.coordinator?.keepCloudAlive, false);
  assert.deepEqual(home.slack, { user: "U123", botToken: { fromFile: CLOUD_SLACK_BOT_FILE } });
  assert.equal(home.rystic, undefined);

  // Coordinator auth recognizes Boat-proxied cloud accounts without a local raw key.
  const auth = coordinatorAuth(home);
  assert.equal(auth.account, "anthropic");
  assert.equal(auth.boatProxy, true);
  assert.ok(coordinatorChoices(home).some((c) => c.account === "anthropic" && c.kind === "key"));
});

test("Coordinator on boatProxy passes through Boat AI proxy env untouched", async () => {
  const home = cloudHomeConfig(defaultConfig(), {
    proxiedEnvs: { anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" } },
    coordinatorAccount: "anthropic",
  });
  const { fleet } = stubFleet(home);
  let capturedEnv: Record<string, string | undefined> | undefined;
  const fakeQuery = ((arg: { options: { env: Record<string, string | undefined> } }) => {
    capturedEnv = arg.options.env;
    return (async function* () {
      yield { type: "result", subtype: "success", modelUsage: {} };
    })();
  }) as any;

  const prevKey = process.env.ANTHROPIC_API_KEY;
  const prevUrl = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_API_KEY = "boat-proxy-placeholder-key";
  process.env.ANTHROPIC_BASE_URL = "https://proxy.boat.dev/anthropic";
  try {
    const coord = new Coordinator(fleet, [], fakeQuery);
    for await (const _ of coord.send("hi")) void _;
    assert.equal(capturedEnv?.ANTHROPIC_API_KEY, "boat-proxy-placeholder-key");
    assert.equal(capturedEnv?.ANTHROPIC_BASE_URL, "https://proxy.boat.dev/anthropic");
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
    if (prevUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = prevUrl;
  }
});

test("cloudUp creates, reuses, resumes across cloudDown (snapshot), and cleans up on cloudDown --delete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-lifecycle-"));
  const store = fileStore(join(dir, "secrets"));

  // In-memory fake Boat API capturing all cloud lifecycle calls.
  const sandboxes = new Map<string, any>();
  const scopedKeys = new Map<string, any>();
  const revokedKeys: string[] = [];
  const savedSnapshots: { sandboxId: string; name: string }[] = [];
  const environments: any[] = [];
  const profiles: any[] = [];
  let createdReq: any;
  let seq = 0;
  const commands: string[] = [];

  const boatFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

    if (u.pathname.endsWith("/ai-proxy") && method === "GET") return json({ enabled: true });
    if (u.pathname.endsWith("/credential-profiles") && method === "GET") return json({ profiles });
    if (u.pathname.endsWith("/credential-profiles") && method === "POST") {
      const p = { id: body.name, name: body.name };
      profiles.push(p);
      return json({ profile: p });
    }
    if (/\/credential-profiles\/.+\/keys\//.test(u.pathname) && method === "PUT") return json({ ok: true });
    if (u.pathname.endsWith("/environments") && method === "GET") return json({ environments });
    if (u.pathname.endsWith("/environments") && method === "POST") {
      const e = { id: `env_${environments.length + 1}`, name: body.name, safeForThirdParties: true };
      environments.push(e);
      return json({ environment: e, environments });
    }
    if (/\/environments\/.+/.test(u.pathname) && method === "PUT") {
      const id = u.pathname.split("/").at(-1)!;
      const e = environments.find((x) => x.id === id);
      Object.assign(e, body);
      return json({ environment: e });
    }
    if (u.pathname.endsWith("/api-keys/scoped") && method === "POST") {
      const id = `key_${++seq}`;
      const secret = `boat_scoped_${id}`;
      scopedKeys.set(id, { ...body, id, secret });
      return json({ apiKey: { id, name: body.name, expiresAt: "2027-01-01T00:00:00Z" }, secret });
    }
    if (/\/api-keys\/.+/.test(u.pathname) && method === "DELETE") {
      revokedKeys.push(u.pathname.split("/").at(-1)!);
      return json({ ok: true });
    }
    if (u.pathname.endsWith("/sandboxes") && method === "POST") {
      createdReq = body;
      const id = `bx_home_${++seq}`;
      const sb = { id, name: body.name, state: "running", type: body.type, labels: body.labels, archiveAfter: null };
      sandboxes.set(id, sb);
      return json({ sandbox: sb });
    }
    if (u.pathname.endsWith("/sandboxes") && method === "GET") {
      const stateFilter = u.searchParams.get("state");
      const list = [...sandboxes.values()].filter((s) => !stateFilter || stateFilter.split(",").includes(s.state));
      return json({ sandboxes: list });
    }
    if (/\/sandboxes\/[^/]+$/.test(u.pathname) && method === "GET") {
      const id = u.pathname.split("/").at(-1)!;
      const sb = sandboxes.get(id);
      return sb ? json({ sandbox: sb }) : json({ error: "not found" }, 404);
    }
    if (/\/sandboxes\/[^/]+\/host$/.test(u.pathname) && method === "POST") {
      const id = u.pathname.split("/").at(-2)!;
      return json({ port: body.port, url: `https://${id}-${body.port}.on.boat.dev?_token=edge-secret`, isProtected: true, localhost: body.localhost });
    }
    if (/\/sandboxes\/[^/]+\/commands$/.test(u.pathname) && method === "POST") {
      commands.push(String(body.command));
      if (String(body.command).includes("step.exit")) return json({ exitCode: 0, stdout: "0\nok\n", stderr: "" });
      return json({ exitCode: 0, stdout: "ok\n", stderr: "" });
    }
    if (/\/sandboxes\/[^/]+\/stop$/.test(u.pathname) && method === "POST") {
      const id = u.pathname.split("/").at(-2)!;
      const sb = sandboxes.get(id);
      if (sb) sb.state = "archived";
      return json({ ok: true });
    }
    if (/\/sandboxes\/[^/]+\/resume$/.test(u.pathname) && method === "POST") {
      const id = u.pathname.split("/").at(-2)!;
      const sb = sandboxes.get(id);
      if (sb) sb.state = "running";
      return json({ sandbox: sb });
    }
    if (/\/sandboxes\/[^/]+$/.test(u.pathname) && method === "DELETE") {
      const id = u.pathname.split("/").at(-1)!;
      sandboxes.delete(id);
      return json({ ok: true });
    }
    if (u.pathname.endsWith("/saved-snapshots") && method === "POST") {
      savedSnapshots.push(body);
      return json({ ok: true });
    }
    return json({ error: `unexpected ${method} ${u.pathname}` }, 500);
  };

  // Fake remote Flotilla page server responding to authenticated health/status checks.
  const remoteFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const h = new Headers(init?.headers);
    if (!h.get("authorization")?.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    if (u.pathname === "/api/setup") return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (u.pathname === "/api/boats") return new Response(JSON.stringify([{ name: "worker-1", state: "idle" }]), { status: 200 });
    if (u.pathname === "/api/coordinators") return new Response(JSON.stringify({ coordinators: [{ id: "c1", name: "Main", busy: false, account: "anthropic" }], choices: [] }), { status: 200 });
    if (u.pathname === "/api/relay/status") return new Response(JSON.stringify({ up: true, mode: "mailbox" }), { status: 200 });
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  };

  try {
    const config = defaultConfig("test-");
    const boat = new BoatClient({ apiKey: "boat_admin_key", apiUrl: "https://boat.test/api/v1", fetch: boatFetch });
    const fleet = new Fleet(config, boat, { BOAT_API_KEY: "boat_admin_key", ANTHROPIC_API_KEY: "sk-ant-real-key" });
    fleet.pollMs = 5;

    // 1. Fresh cloudUp creates home boat with snapshots=true, scoped key, AI proxy env, systemd supervisor, and no `flotilla=1` worker label.
    const up1 = await cloudUp(fleet, {
      source: "https://github.com/Rystic-Inc/flotilla.git",
      secrets: store,
      saveConfig: () => {},
      relayState: null,
      fetch: remoteFetch,
      healthPollMs: 5,
    });
    assert.equal(up1.action, "created");
    assert.equal(createdReq.snapshots, true);
    assert.equal(createdReq.ttlSeconds, null);
    assert.equal(createdReq.labels[CLOUD_LABEL], "1");
    assert.equal(createdReq.labels.flotilla, undefined, "home boat must not have flotilla=1 worker label");
    assert.ok(createdReq.environment.startsWith("flotilla-cloud-home-"));
    assert.equal(JSON.stringify(createdReq.files).includes("sk-ant-real-key"), false, "raw Anthropic key must never enter home boat");
    assert.equal(JSON.stringify(createdReq.files).includes("boat_admin_key"), false, "admin Boat key must never enter home boat");
    // The home boat's key launches boats and sets each one's network (network.write), so its boats get their own allow-list.
    assert.deepEqual(scopedKeys.get(up1.sandboxId ? config.cloud!.keyId! : "")?.actions, [...LAUNCH_KEY_ACTIONS, "network.write"]);
    assert.deepEqual(config.cloud?.keyActions, [...LAUNCH_KEY_ACTIONS, "network.write"]);
    const homeCfg = JSON.parse(createdReq.files.find((f: any) => f.path === ".config/flotilla/config.json").content);
    assert.equal(homeCfg.boat.scopedKey, true);
    assert.equal(homeCfg.boat.networkWrite, true);
    assert.match(cloudSystemdUnit(), /Restart=always/);

    // Stored locally in SecretStore, never raw token in config.cloud.
    assert.ok(config.cloud?.authToken && "fromFile" in config.cloud.authToken);
    assert.ok(config.cloud?.hostToken && "fromFile" in config.cloud.hostToken);
    const open = resolveCloudOpen(config);
    assert.equal(open.url, up1.url);
    assert.match(open.openUrl, /\?_token=edge-secret#token=/);
    assert.deepEqual(splitHostedUrl("https://a-4517.on.boat.dev?_token=t1"), { origin: "https://a-4517.on.boat.dev", hostToken: "t1" });
    assert.equal(buildCloudOpenUrl("https://a-4517.on.boat.dev", "auth1", "t1"), "https://a-4517.on.boat.dev/?_token=t1#token=auth1");

    // 2. cloudStatus probes live remote server.
    const status = await cloudStatus(fleet, { fetch: remoteFetch });
    assert.equal(status.configured, true);
    assert.equal(status.healthy, true);
    assert.equal(status.boats, 1);
    assert.equal(status.coordinators, 1);
    assert.equal(status.relayMode, "mailbox");

    // Its cloud.env names it, so its pages' titles start with its name.
    const install = commands.find((c) => c.includes("cat > ~/.config/flotilla/cloud.env <<'FLOTILLA_CLOUD_ENV_EOF'"));
    assert.ok(install, "the install writes cloud.env");
    assert.match(install, /export FLOTILLA_CLOUD_HOME=1\nexport FLOTILLA_CLOUD_NAME=flotilla-home\nFLOTILLA_CLOUD_ENV_EOF/);

    // 3. Second cloudUp reuses running home boat without recreating it.
    commands.length = 0;
    const up2 = await cloudUp(fleet, { secrets: store, saveConfig: () => {}, fetch: remoteFetch, healthPollMs: 5 });
    assert.equal(up2.action, "reused");
    assert.equal(up2.sandboxId, up1.sandboxId);
    // ...and names it in a cloud.env from before boxes were named, leaving one that names it as it is.
    const sync = commands.find((c) => c.includes("grep -qsx 'export FLOTILLA_CLOUD_NAME=flotilla-home'"));
    assert.ok(sync, "the reuse checks that cloud.env names the box");
    const writeEnv = sync.split("\nchmod 600 ~/.config/flotilla/cloud.env")[0];
    const boxHome = join(dir, "box");
    const envFile = join(boxHome, ".config", "flotilla", "cloud.env");
    mkdirSync(join(boxHome, ".config", "flotilla"), { recursive: true });
    const origin = up1.url;
    writeFileSync(envFile, `export FLOTILLA_PORT=4517\nexport FLOTILLA_PUBLIC_URL='${origin}'\nexport FLOTILLA_CLOUD_HOME=1\n`);
    const runSync = () => execFileSync("bash", ["-c", writeEnv], { env: { ...process.env, HOME: boxHome } });
    runSync();
    const named = readFileSync(envFile, "utf8");
    assert.match(named, new RegExp(`^export FLOTILLA_PUBLIC_URL='${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'$`, "m"));
    assert.match(named, /\nexport FLOTILLA_CLOUD_HOME=1\nexport FLOTILLA_CLOUD_NAME=flotilla-home\n$/);
    const at = statSync(envFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    runSync();
    assert.equal(readFileSync(envFile, "utf8"), named);
    assert.equal(statSync(envFile).mtimeMs, at, "a cloud.env that names the box is not written again");

    // 4. cloudDown stops (not deletes) and optionally saves a permanent snapshot.
    const down1 = await cloudDown(fleet, { snapshot: "my-cloud-backup", secrets: store, saveConfig: () => {} });
    assert.equal(down1.action, "stopped");
    assert.equal(down1.snapshot, "my-cloud-backup");
    assert.equal(savedSnapshots.length, 1);
    assert.equal(sandboxes.get(up1.sandboxId)?.state, "archived");

    // 5. cloudUp resumes the stopped home boat from its Boat snapshot with the same ID & auth token.
    const up3 = await cloudUp(fleet, { secrets: store, saveConfig: () => {}, fetch: remoteFetch, healthPollMs: 5 });
    assert.equal(up3.action, "resumed");
    assert.equal(up3.sandboxId, up1.sandboxId);
    assert.equal(readFileSync((config.cloud!.authToken as { fromFile: string }).fromFile, "utf8").trim(), open.authToken);

    // 6. cloudDown --delete deletes the sandbox, revokes its scoped key, and clears local cloud config & secrets.
    const keyId = config.cloud!.keyId!;
    const down2 = await cloudDown(fleet, { delete: true, secrets: store, saveConfig: () => {} });
    assert.equal(down2.action, "deleted");
    assert.equal(sandboxes.size, 0);
    assert.ok(revokedKeys.includes(keyId));
    assert.equal(config.cloud, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cloudUp refuses when Boat key lacks account.admin or environment.write scopes (never copies raw keys)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-scopes-"));
  const store = fileStore(join(dir, "secrets"));
  try {
    // Case 1: 403 on /ai-proxy (missing account.admin / environment.write).
    const forbidProxy: typeof fetch = async (input) => {
      const u = new URL(String(input));
      return new Response(JSON.stringify({ code: "api_key_action_forbidden", message: "This API key cannot perform account.admin." }), {
        status: u.pathname.endsWith("/sandboxes") ? 200 : 403,
      });
    };
    const fleet1 = new Fleet(defaultConfig(), new BoatClient({ apiKey: "boat_scoped", apiUrl: "https://boat.test/api/v1", fetch: forbidProxy }), {
      BOAT_API_KEY: "boat_scoped",
      ANTHROPIC_API_KEY: "sk-ant-real",
    });
    await assert.rejects(cloudUp(fleet1, { secrets: store, saveConfig: () => {} }), /account\.admin and environment\.write/);

    // Case 2: pre-configured boatEnvironment exists, but POST /api-keys/scoped returns 403.
    const forbidScopedKey: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/sandboxes") && (init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ sandboxes: [] }), { status: 200 });
      if (u.pathname.endsWith("/ai-proxy")) return new Response(JSON.stringify({ enabled: true }), { status: 200 });
      if (u.pathname.endsWith("/credential-profiles")) return new Response(JSON.stringify({ profiles: [{ id: "p1", name: "p1" }] }), { status: 200 });
      if (u.pathname.endsWith("/environments") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ environments: [{ id: "e1", name: "flotilla-cloud-home-anthropic", safeForThirdParties: true, proxyAiCredentials: true, credentialProfileId: "p1" }] }), { status: 200 });
      }
      if (u.pathname.includes("/environments/")) return new Response(JSON.stringify({ environment: { id: "e1", name: "flotilla-cloud-home-anthropic" } }), { status: 200 });
      if (u.pathname.endsWith("/api-keys/scoped")) {
        return new Response(JSON.stringify({ code: "api_key_action_forbidden", message: "This API key cannot perform account.admin." }), { status: 403 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const cfg2 = defaultConfig();
    cfg2.accounts.anthropic = { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "BOAT_AI_PROXY" } }, boatEnvironment: "flotilla-anthropic", boatProfile: "p1" };
    const fleet2 = new Fleet(cfg2, new BoatClient({ apiKey: "boat_scoped", apiUrl: "https://boat.test/api/v1", fetch: forbidScopedKey }), {
      BOAT_API_KEY: "boat_scoped",
    });
    await assert.rejects(cloudUp(fleet2, { secrets: store, saveConfig: () => {} }), /account\.admin.*Full Boat keys are never copied/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundleLocalFlotilla packs the checkout into one gzipped base64 entry and CLI accepts leading --remote", async () => {
  const bundle = bundleLocalFlotilla();
  assert.ok(bundle);
  assert.equal(bundle.path, ".flotilla/bundle.gz.b64");
  const files = JSON.parse(gunzipSync(Buffer.from(bundle.content, "base64")).toString("utf8")) as Record<string, string>;
  assert.ok(files["package.json"]);
  assert.ok(files["bin/flotilla.mjs"]);
  assert.ok(files["src/cloud.ts"]);

  const dir = mkdtempSync(join(tmpdir(), "flotilla-cli-remote-"));
  const cfgPath = join(dir, "config.json");
  const store = fileStore(join(dir, "secrets"));
  const token = "cli-leading-remote-token";
  const { fleet } = stubFleet();
  await fleet.launch({ name: "alpha", harness: "claude", model: "opus-5-5" });
  const ui = await serveUi(fleet, { port: 0, authToken: token, saveConfig: () => {} });
  try {
    const cfg = defaultConfig();
    cfg.cloud = {
      sandboxId: "bx_home",
      name: "flotilla-home",
      url: ui.url,
      port: Number(new URL(ui.url).port),
      authToken: store.put("cloud", "FLOTILLA_CLOUD_TOKEN", token),
    };
    saveConfig(cfg, cfgPath);

    const execFileAsync = promisify(execFile);

    // Leading --remote flag before subcommand works cleanly.
    const { stdout: out1 } = await execFileAsync("node", ["bin/flotilla.mjs", "--remote", "ls", "--json"], {
      cwd: process.cwd(),
      env: { ...process.env, FLOTILLA_CONFIG: cfgPath },
      encoding: "utf8",
    });
    const list1 = JSON.parse(out1) as { name: string }[];
    assert.equal(list1.length, 1);
    assert.equal(list1[0].name, "alpha");

    // Trailing --remote flag after subcommand also works cleanly.
    const { stdout: out2 } = await execFileAsync("node", ["bin/flotilla.mjs", "ls", "--remote", "--json"], {
      cwd: process.cwd(),
      env: { ...process.env, FLOTILLA_CONFIG: cfgPath },
      encoding: "utf8",
    });
    assert.equal((JSON.parse(out2) as { name: string }[])[0].name, "alpha");
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
