// `flotilla cloud up` carries every account the config and its packs use to the
// home boat: model accounts through Boat's AI proxy, and service accounts
// (billing "none", e.g. GitHub and Linear) with their secrets in the home
// boat's ~/.config/flotilla/secrets, so boats it launches get them too.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileStore } from "../src/accounts.ts";
import { openAuditLog } from "../src/audit.ts";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { cloudAccountSecretFile, cloudHomeConfig, cloudSecretAccounts, cloudUp } from "../src/cloud.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Fleet } from "../src/fleet.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));

const GH = "ghp_local_github_token_123";
const LINEAR = "lin_api_from_keychain_456";
const NPM = "npm_local_token_789";

/** A local config like an operator's: model accounts, service accounts, and a pack naming github and linear. */
function operatorConfig(): Config {
  const config = defaultConfig("test-");
  // A GitHub account sets both variables from one secret, as `flotilla account add --kind github` does.
  config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "LOCAL_GH" }, GITHUB_TOKEN: { fromEnv: "LOCAL_GH" } } };
  // A Linear key kept in the OS secret store (here a command, as a keychain reference is).
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromCommand: `printf '%s' ${LINEAR}` } } };
  // A service account whose secret this machine cannot read: left off with a warning.
  config.accounts.sentry = { vendor: "sentry", env: { SENTRY_AUTH_TOKEN: { fromEnv: "MISSING_SENTRY" } } };
  // An account of custom variables: not a model key, so it is carried too.
  config.accounts.npm = { vendor: "other", env: { NPM_TOKEN: { fromEnv: "LOCAL_NPM" } } };
  // Rystic is off, so its account stays here.
  config.accounts.rystic = { vendor: "rystic", env: { RYSTIC_TOKEN: { fromEnv: "LOCAL_RYSTIC" } } };
  config.packs.work = { repos: ["org/repo"], accounts: ["github", "linear", "sentry", "google"] };
  config.agents["claude-gh"] = { harness: "claude", model: "opus-5-5", accounts: ["anthropic", "github"] };
  return config;
}

const LOCAL_ENV = { BOAT_API_KEY: "boat_admin_key", ANTHROPIC_API_KEY: "sk-ant-real-key", LOCAL_GH: GH, LOCAL_NPM: NPM, LOCAL_RYSTIC: "rys_local" };

/**
 * A fake Boat API holding one home boat whose disk is `home`: the account
 * sync commands `cloud up` sends run for real against that directory (never
 * the service restart), everything else answers as Boat does.
 */
function fakeHomeBoat(home: string) {
  const sandboxes = new Map<string, any>();
  const commands: string[] = [];
  const ran: string[] = [];
  let createdReq: any;
  let seq = 0;
  const profiles: any[] = [];
  const environments: any[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (u.pathname.endsWith("/ai-proxy")) return json({ enabled: true });
    if (u.pathname.endsWith("/credential-profiles") && method === "GET") return json({ profiles });
    if (u.pathname.endsWith("/credential-profiles") && method === "POST") {
      const p = { id: body.name, name: body.name };
      profiles.push(p);
      return json({ profile: p });
    }
    if (/\/credential-profiles\/.+\/keys\//.test(u.pathname)) return json({ ok: true });
    if (u.pathname.endsWith("/environments") && method === "GET") return json({ environments });
    if (u.pathname.endsWith("/environments") && method === "POST") {
      const e = { id: `env_${environments.length + 1}`, name: body.name, safeForThirdParties: true };
      environments.push(e);
      return json({ environment: e, environments });
    }
    if (/\/environments\/.+/.test(u.pathname) && method === "PUT") {
      const e = environments.find((x) => x.id === u.pathname.split("/").at(-1));
      Object.assign(e, body);
      return json({ environment: e });
    }
    if (u.pathname.endsWith("/api-keys/scoped")) {
      const id = `key_${++seq}`;
      return json({ apiKey: { id, name: body.name, expiresAt: "2027-01-01T00:00:00Z" }, secret: `boat_scoped_${id}` });
    }
    if (u.pathname.endsWith("/sandboxes") && method === "POST") {
      createdReq = body;
      const id = `bx_home_${++seq}`;
      const sb = { id, name: body.name, state: "running", type: body.type, labels: body.labels, archiveAfter: null };
      sandboxes.set(id, sb);
      return json({ sandbox: sb });
    }
    if (u.pathname.endsWith("/sandboxes") && method === "GET") return json({ sandboxes: [...sandboxes.values()] });
    if (/\/sandboxes\/[^/]+$/.test(u.pathname) && method === "GET") {
      const sb = sandboxes.get(u.pathname.split("/").at(-1)!);
      return sb ? json({ sandbox: sb }) : json({ error: "not found" }, 404);
    }
    if (/\/sandboxes\/[^/]+\/host$/.test(u.pathname)) {
      const id = u.pathname.split("/").at(-2)!;
      return json({ port: body.port, url: `https://${id}-${body.port}.on.boat.dev?_token=edge-secret`, isProtected: true, localhost: true });
    }
    if (/\/sandboxes\/[^/]+\/commands$/.test(u.pathname)) {
      const command = String(body.command);
      commands.push(command);
      if (command.includes("step.exit")) return json({ exitCode: 0, stdout: "0\nok\n", stderr: "" });
      const isSync = !command.includes("systemctl") && (command.startsWith("node -e ") || command.includes("| base64 -d > ~/.config/flotilla/secrets/"));
      if (!isSync) return json({ exitCode: 0, stdout: "ok\n", stderr: "" });
      ran.push(command);
      try {
        const stdout = execFileSync("bash", ["-c", command], { env: { ...process.env, HOME: home }, encoding: "utf8" });
        return json({ exitCode: 0, stdout, stderr: "" });
      } catch (e: any) {
        return json({ exitCode: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") });
      }
    }
    return json({ error: `unexpected ${method} ${u.pathname}` }, 500);
  };
  return { fetchImpl, commands, ran, sandboxes, created: () => createdReq };
}

/** The home boat's own page server, answering cloud up's health check. */
const remoteFetch: typeof fetch = async (input, init) => {
  const h = new Headers(init?.headers);
  if (!h.get("authorization")?.startsWith("Bearer ")) return new Response("{}", { status: 401 });
  return new URL(String(input)).pathname === "/api/setup" ? new Response(JSON.stringify({ ok: true }), { status: 200 }) : new Response("{}", { status: 404 });
};

/** A fake Boat API for the boats the home boat launches, recording each create request. */
function fakeWorkerBoat() {
  const created: any[] = [];
  const boxes = new Map<string, any>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const path = u.pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/sandboxes" && method === "POST") {
      created.push(body);
      const id = `bx_w${created.length}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels });
      return json(202, { id });
    }
    if (path === "/sandboxes" && method === "GET") return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    const sm = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?$/.exec(path);
    if (sm && !sm[2] && method === "GET") return json(200, boxes.get(sm[1]));
    if (sm && sm[2] === "/commands") return json(200, { exitCode: 0, stdout: "0\nok\n", stderr: "" });
    if (sm && sm[2] === "/prompt") return json(202, { promptId: "p1", conversationId: "c1", status: "queued" });
    if (sm && !sm[2] && method === "PATCH") return json(200, {});
    return json(404, { path });
  };
  return { fetchImpl, created };
}

/** Launches a boat from the home boat's config, its `~` being `home`, and returns what Boat was asked to create. */
async function launchFromHome(home: string, name: string): Promise<{ create: any; accounts: string[] }> {
  const homeConfig = JSON.parse(readFileSync(join(home, ".config/flotilla/config.json"), "utf8")) as Config;
  const worker = fakeWorkerBoat();
  const fleet = new Fleet(homeConfig, new BoatClient({ apiKey: "boat_scoped", fetch: worker.fetchImpl }), {}, async () => CATALOG);
  fleet.pollMs = 1;
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const boat = await fleet.launch({ name, agent: "claude", pack: "work" });
    return { create: worker.created.find((c) => c.name === `test-${name}`), accounts: boat.accounts };
  } finally {
    process.env.HOME = prevHome;
  }
}

test("cloudSecretAccounts carries every non-model account (service accounts with billing none, custom variables) and never a model key", () => {
  const config = operatorConfig();
  config.accounts["claude-plan"] = { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: { fromEnv: "T" } } };
  config.accounts["gemini-2nd-var"] = { vendor: "other", env: { GOOGLE_GENERATIVE_AI_API_KEY: { fromEnv: "G" } } };
  config.accounts["boat-gh"] = { vendor: "github", env: { GH_TOKEN: { fromEnv: "BOAT_AI_PROXY" } }, boatProfile: "p" };
  config.accounts["../escape"] = { vendor: "other", env: { X: { fromEnv: "X" } } };
  config.accounts.badvar = { vendor: "other", env: { "A;rm -rf": { fromEnv: "X" } } };
  assert.deepEqual(cloudSecretAccounts(config).sort(), ["github", "linear", "npm", "sentry"]);

  const home = cloudHomeConfig(config, {
    proxiedEnvs: { anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" } },
    coordinatorAccount: "anthropic",
    secretAccounts: ["github", "linear"],
  });
  assert.deepEqual(home.accounts.github, {
    vendor: "github",
    env: { GH_TOKEN: { fromFile: "~/.config/flotilla/secrets/github.GH_TOKEN" }, GITHUB_TOKEN: { fromFile: "~/.config/flotilla/secrets/github.GITHUB_TOKEN" } },
  });
  assert.deepEqual(home.accounts.linear.env, { LINEAR_API_KEY: { fromFile: cloudAccountSecretFile("linear", "LINEAR_API_KEY") } });
  assert.equal(home.accounts.google, undefined, "a model key Boat cannot proxy is still not copied");
  assert.equal(home.accounts.sentry, undefined, "an account not written to the home boat is not named there");
  assert.deepEqual(home.packs.work.accounts, ["github", "linear"]);
  assert.deepEqual(home.agents["claude-gh"].accounts, ["anthropic", "github"]);
});

test("cloud up writes service accounts' secrets into the home boat's secret files, and a boat it launches with a pack naming github and linear gets both", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-accounts-"));
  const home = join(dir, "home");
  try {
    const config = operatorConfig();
    const boat = fakeHomeBoat(home);
    const fleet = new Fleet(config, new BoatClient({ apiKey: "boat_admin_key", fetch: boat.fetchImpl }), LOCAL_ENV);
    fleet.pollMs = 5;

    const up = await cloudUp(fleet, {
      source: "https://github.com/Rystic-Inc/flotilla-public.git",
      secrets: fileStore(join(dir, "local-secrets")),
      saveConfig: () => {},
      relayState: null,
      fetch: remoteFetch,
      healthPollMs: 5,
    });
    assert.equal(up.action, "created");
    assert.ok(up.warnings.some((w) => /MISSING_SENTRY.*account sentry was not copied/.test(w)), up.warnings.join("\n"));

    const files = new Map<string, string>(boat.created().files.map((f: any) => [f.path, f.content]));
    assert.equal(files.get(".config/flotilla/secrets/github.GH_TOKEN"), `${GH}\n`);
    assert.equal(files.get(".config/flotilla/secrets/github.GITHUB_TOKEN"), `${GH}\n`);
    assert.equal(files.get(".config/flotilla/secrets/linear.LINEAR_API_KEY"), `${LINEAR}\n`);
    assert.equal(files.get(".config/flotilla/secrets/npm.NPM_TOKEN"), `${NPM}\n`);
    for (const p of files.keys()) assert.doesNotMatch(p, /sentry|google|GEMINI|rystic\.RYSTIC|ANTHROPIC/, p);
    assert.equal(JSON.stringify(boat.created().files).includes("sk-ant-real-key"), false, "raw model keys never enter the home boat");

    const homeConfig = JSON.parse(files.get(".config/flotilla/config.json")!) as Config;
    assert.deepEqual(homeConfig.accounts.github.env.GH_TOKEN, { fromFile: "~/.config/flotilla/secrets/github.GH_TOKEN" });
    assert.deepEqual(homeConfig.accounts.linear.env.LINEAR_API_KEY, { fromFile: "~/.config/flotilla/secrets/linear.LINEAR_API_KEY" });
    assert.deepEqual(homeConfig.packs.work.accounts, ["github", "linear"]);
    assert.equal(homeConfig.accounts.rystic, undefined);
    for (const secret of [GH, LINEAR, NPM]) assert.equal(files.get(".config/flotilla/config.json")!.includes(secret), false);

    // The home boat's disk, as Boat lays out the files it was created with.
    for (const [p, content] of files) {
      mkdirSync(dirname(join(home, p)), { recursive: true });
      writeFileSync(join(home, p), content);
    }
    const { create, accounts } = await launchFromHome(home, "worker");
    assert.deepEqual(accounts, ["anthropic", "github", "linear"]);
    assert.equal(create.env.GH_TOKEN, GH);
    assert.equal(create.env.GITHUB_TOKEN, GH);
    assert.equal(create.env.LINEAR_API_KEY, LINEAR);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cloud up on a running home boat brings its service accounts up to date (secret files 0600, config merged), keeps the rest, and keeps the secrets out of the audit log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-accounts-reuse-"));
  const home = join(dir, "home");
  try {
    const config = operatorConfig();
    const boat = fakeHomeBoat(home);
    const store = fileStore(join(dir, "local-secrets"));
    const opts = { secrets: store, saveConfig: () => {}, relayState: null, fetch: remoteFetch, healthPollMs: 5 };
    const fleet = new Fleet(config, new BoatClient({ apiKey: "boat_admin_key", fetch: boat.fetchImpl, audit: openAuditLog() }), LOCAL_ENV);
    fleet.pollMs = 5;
    const up1 = await cloudUp(fleet, { ...opts, source: "https://github.com/Rystic-Inc/flotilla-public.git" });

    // The home boat as an earlier `cloud up` left it: model accounts only, the pack's github and linear dropped, no service secrets.
    const before = cloudHomeConfig(config, { proxiedEnvs: { anthropic: { environment: "flotilla-anthropic" } }, coordinatorAccount: "anthropic" });
    before.packs["made-on-box"] = { rules: "kept as it is" };
    before.coordinator = { ...before.coordinator, checkInMinutes: 3 };
    assert.deepEqual(before.packs.work.accounts, []);
    mkdirSync(join(home, ".config/flotilla/secrets"), { recursive: true });
    writeFileSync(join(home, ".config/flotilla/config.json"), JSON.stringify(before, null, 2));
    writeFileSync(join(home, ".config/flotilla/secrets/cloud.auth"), "unchanged\n");

    const up2 = await cloudUp(fleet, opts);
    assert.equal(up2.action, "reused");
    assert.equal(up2.sandboxId, up1.sandboxId);

    const secrets = join(home, ".config/flotilla/secrets");
    assert.equal(readFileSync(join(secrets, "github.GH_TOKEN"), "utf8"), `${GH}\n`);
    assert.equal(readFileSync(join(secrets, "github.GITHUB_TOKEN"), "utf8"), `${GH}\n`);
    assert.equal(readFileSync(join(secrets, "linear.LINEAR_API_KEY"), "utf8"), `${LINEAR}\n`);
    assert.equal(readFileSync(join(secrets, "npm.NPM_TOKEN"), "utf8"), `${NPM}\n`);
    assert.equal(existsSync(join(secrets, "sentry.SENTRY_AUTH_TOKEN")), false);
    assert.equal(readFileSync(join(secrets, "cloud.auth"), "utf8"), "unchanged\n");
    for (const f of ["github.GH_TOKEN", "linear.LINEAR_API_KEY"]) assert.equal(statSync(join(secrets, f)).mode & 0o777, 0o600, f);
    assert.equal(statSync(secrets).mode & 0o777, 0o700);

    const after = JSON.parse(readFileSync(join(home, ".config/flotilla/config.json"), "utf8")) as Config;
    assert.deepEqual(after.accounts.github.env.GITHUB_TOKEN, { fromFile: "~/.config/flotilla/secrets/github.GITHUB_TOKEN" });
    assert.deepEqual(after.accounts.linear.env.LINEAR_API_KEY, { fromFile: "~/.config/flotilla/secrets/linear.LINEAR_API_KEY" });
    assert.deepEqual(after.accounts.anthropic, before.accounts.anthropic);
    assert.deepEqual(after.packs.work.accounts, ["github", "linear"]);
    assert.deepEqual(after.agents["claude-gh"].accounts, ["anthropic", "github"]);
    assert.deepEqual(after.packs["made-on-box"], { rules: "kept as it is" });
    assert.equal(after.coordinator?.checkInMinutes, 3);
    assert.equal(statSync(join(home, ".config/flotilla/config.json")).mode & 0o777, 0o600);

    // The secrets and the merge land before the restart that loads them.
    const restart = boat.commands.findLastIndex((c) => c.includes("systemctl restart"));
    const sync = boat.commands.findLastIndex((c) => c.startsWith("node -e "));
    assert.ok(sync >= 0 && sync < restart, "config merge runs before the service restart");

    const audit = readdirSync(process.env.FLOTILLA_AUDIT_DIR!).map((f) => readFileSync(join(process.env.FLOTILLA_AUDIT_DIR!, f), "utf8")).join("\n");
    assert.ok(audit.includes("node -e"), "the config merge is audited");
    for (const secret of [GH, LINEAR, NPM]) {
      assert.equal(audit.includes(secret), false);
      assert.equal(audit.includes(Buffer.from(`${secret}\n`).toString("base64")), false);
    }

    const { create } = await launchFromHome(home, "worker2");
    assert.equal(create.env.GH_TOKEN, GH);
    assert.equal(create.env.LINEAR_API_KEY, LINEAR);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
