import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkAccount, findKind } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { describeAccount, isPlan, launchChoices, parseCatalog } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOAT_ENV_FILE, BOAT_PROXY_SENTINEL, FORWARDED_ENV_DIR, Fleet, alwaysSent, GIT_SETUP, LAUNCH_KEY_ACTIONS, SOURCE_ENV, boatConfig, houseRules, installFlotilla, isSafeGitSource, kitVar, packEnvFile, repoPath, reposScript } from "../src/fleet.ts";
import { buildImage, buildScript, imageName, normalizeRepo, parsePackEnv, removePack, savePack, setDefaultPack } from "../src/packs.ts";
import { serveUi } from "../src/ui/server.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
type Call = { method: string; path: string; body?: any };

/** A Boat API with sandboxes, proxy profiles, environments, scoped keys and saved snapshots in memory. */
function fakeBoat() {
  const calls: Call[] = [];
  const boxes = new Map<string, any>();
  const snapshots = new Set<string>();
  const profiles = new Map<string, any>();
  const environments = new Map<string, any>();
  const revokedKeys: string[] = [];
  const state = { scriptExit: "0", n: 0, keyN: 0, aiProxyEnabled: false };
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/ai-proxy" && method === "GET") return json(200, { enabled: state.aiProxyEnabled });
    if (path === "/ai-proxy" && method === "PUT") return (state.aiProxyEnabled = Boolean(body.enabled)), json(200, { enabled: state.aiProxyEnabled });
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
    if (path === "/api-keys/scoped" && method === "POST") {
      const id = `sak_${++state.keyN}`;
      return json(201, { apiKey: { id, name: body.name }, secret: `boat_scoped_${state.keyN}` });
    }
    const km = /^\/api-keys\/([^/]+)$/.exec(path);
    if (km && method === "DELETE") return revokedKeys.push(decodeURIComponent(km[1])), json(200, { ok: true });
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (method === "POST" && path === "/saved-snapshots") return snapshots.add(body.name), json(202, { snapshot: { status: "saving" } });
    if (method === "GET" && path.startsWith("/saved-snapshots/")) return snapshots.has(path.slice(17)) ? json(200, { snapshot: { status: "ready" } }) : json(404, { code: "snapshot_not_found" });
    if (method === "POST" && path === "/sandboxes") {
      if (body.from && !snapshots.has(body.from)) return json(404, { code: "snapshot_not_found", message: "no saved snapshot of that name" });
      const id = `bx_${++state.n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels, network: body.network });
      return json(202, { id });
    }
    if (method === "GET" && path.startsWith("/sandboxes?")) return json(200, { sandboxes: [...boxes.values()].filter((b) => b.labels?.flotilla === "1"), pageInfo: { hasMore: false } });
    if (m && !m[2] && method === "GET") return json(200, boxes.get(m[1]));
    if (m && !m[2] && method === "PATCH") return Object.assign(boxes.get(m[1]), body), json(200, {});
    if (m && !m[2] && method === "DELETE") return boxes.delete(m[1]), json(200, {});
    if (m && m[2] === "/network" && method === "PUT") return (boxes.get(m[1]).network = body), json(200, { network: body });
    if (m && m[2] === "/commands") return json(200, { exitCode: 0, stdout: body.command.startsWith("cat ~/.flotilla/step.exit") ? `${state.scriptExit}\nfatal: could not read Username\n` : "", stderr: "" });
    if (m && m[2] === "/prompt") return json(202, { promptId: "p1", conversationId: "c1", status: "queued" });
    return json(404, { path });
  }) as typeof fetch;
  return { calls, boxes, snapshots, profiles, environments, revokedKeys, state, fetchImpl };
}

function workPack(image?: string): Config {
  const config = defaultConfig("me-");
  config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "MY_GH" }, GITHUB_TOKEN: { fromEnv: "MY_GH" } } };
  config.packs.work = { accounts: ["github"], repos: ["acme/app", "acme/site"], dir: "work", prepare: "cd ~/work/site && npm ci", setup: "echo hello", ...(image ? { image } : {}) };
  config.defaultPack = "work";
  return config;
}

function fleet(config: Config, fake = fakeBoat()) {
  const f = new Fleet(config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant", MY_GH: "gho_secret" }, async () => CATALOG);
  f.pollMs = 1;
  return { fake, fleet: f };
}

/** The scripts a launch ran on the boat, as the text written to step.sh. */
const scripts = (calls: Call[]) => calls.filter((c) => c.path.endsWith("/commands") && c.body.command.includes("FLOTILLA_STEP_EOF")).map((c) => /<<'(FLOTILLA_STEP_EOF_[0-9a-f]+)'\n([\s\S]*)\n\1$/m.exec(c.body.command)![2]);

test("a new boat is the large size unless told otherwise", async () => {
  const { fake, fleet: f } = fleet(defaultConfig("me-"));
  await f.launch({ name: "a", agent: "claude" });
  await f.launch({ name: "b", agent: "claude", type: "small" });
  assert.deepEqual(fake.calls.filter((c) => c.path === "/sandboxes").map((c) => c.body.type), ["large", "small"]);
});

test("the default pack signs the boat in to GitHub and gets its repositories before the first task", async () => {
  const { fake, fleet: f } = fleet(workPack());
  const info = await f.launch({ name: "alpha", agent: "claude", task: "fix the tests" });
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  // Model key goes through Boat's AI proxy environment; only the explicitly attached GitHub token enters env.
  assert.equal(create.environment, "flotilla-anthropic");
  assert.deepEqual(create.env, { GH_TOKEN: "gho_secret", GITHUB_TOKEN: "gho_secret", FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1" });
  assert.equal(create.from, undefined);
  assert.equal(create.setupScript, undefined);
  assert.equal(create.labels["flotilla.pack"], "work");
  assert.deepEqual(info.accounts, ["anthropic", "github"]);
  assert.equal(info.warnings, undefined);

  assert.deepEqual(scripts(fake.calls), [GIT_SETUP, reposScript(f.config.packs.work), "echo hello"]);
  // The task is sent only after every script has finished.
  const order = fake.calls.filter((c) => c.method === "POST").map((c) => c.path.replace(/^\/sandboxes\/[^/]+/, ""));
  assert.equal(order.at(-1), "/prompt");
  assert.equal(order.lastIndexOf("/commands"), order.length - 2);

  const rules = create.files.find((x: any) => x.path === "AGENTS.md").content;
  assert.match(rules, /signed in to GitHub as the person who launched you/);
  assert.match(rules, /`~\/work\/app` \(acme\/app\), `~\/work\/site` \(acme\/site\)/);
  assert.equal(JSON.stringify(create.files).includes("gho_secret"), false);
  assert.equal(JSON.stringify(fake.calls.filter((c) => c.path.endsWith("/commands"))).includes("gho_secret"), false);
});

test("the scripts clone what is missing, fast-forward what is there, and commit as the GitHub login", () => {
  const pack = { repos: ["acme/app", "o/site"], dir: "~/work/" };
  assert.equal(repoPath(pack, "acme/app"), "work/app");
  assert.equal(repoPath({}, "o/site"), "site");
  const script = reposScript(pack);
  assert.match(script, /^mkdir -p ~\/'work' && cd ~\/'work'\n/);
  assert.match(script, /git -C "\$name" pull --quiet --ff-only/);
  assert.match(script, /gh repo clone "\$1" "\$name"/);
  assert.match(script, /for r in 'acme\/app' 'o\/site'; do sync "\$r" &/);
  assert.match(GIT_SETUP, /^set -e\ngh auth setup-git\n/);
  assert.match(GIT_SETUP, /"\\\(\.id\)\+\\\(\.login\)@users\.noreply\.github\.com"/);
  assert.equal(houseRules("x", undefined, undefined, false).includes("GitHub"), false);
});

test("naming no pack, or another one, replaces the default", async () => {
  const config = workPack();
  config.packs.bare = { rules: "Be brief." };
  const { fake, fleet: f } = fleet(config);
  const none = await f.launch({ name: "a", agent: "claude", pack: "none" });
  assert.deepEqual([none.accounts, none.pack], [["anthropic"], undefined]);
  assert.deepEqual(scripts(fake.calls), []);
  assert.equal((await f.launch({ name: "b", agent: "claude", pack: "bare" })).pack, "bare");
  await assert.rejects(f.launch({ name: "c", agent: "claude", pack: "nope" }), /no pack named nope; known: work, bare/);
});

test("a step that fails on the boat is a warning, and the boat is still launched", async () => {
  const { fake, fleet: f } = fleet(workPack());
  fake.state.scriptExit = "128";
  const info = await f.launch({ name: "alpha", agent: "claude" });
  assert.equal(info.name, "alpha");
  assert.deepEqual(info.warnings!.map((w) => w.split(":")[0]), ["signing git in to GitHub did not finish on alpha", "getting the repositories did not finish on alpha", "pack work's setup did not finish on alpha"]);
  assert.match(info.warnings![1], /fatal: could not read Username/);
});

test("a boat starts from its pack's image, and without it when the image is gone", async () => {
  const { fake, fleet: f } = fleet(workPack("flotilla-work"));
  fake.snapshots.add("flotilla-work");
  const info = await f.launch({ name: "alpha", agent: "claude" });
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.deepEqual([create.from, create.environment, create.snapshots, info.warnings], ["flotilla-work", "flotilla-anthropic", false, undefined]);
  // The repositories are still brought up to date on a boat that starts with them.
  assert.equal(scripts(fake.calls)[1], reposScript(f.config.packs.work));

  fake.snapshots.clear();
  const bare = await f.launch({ name: "beta", agent: "claude" });
  assert.deepEqual(fake.calls.filter((c) => c.path === "/sandboxes").map((c) => c.body.from), ["flotilla-work", "flotilla-work", undefined]);
  assert.match(bare.warnings![0], /the image flotilla-work of pack work could not be used.*flotilla pack build work/);
});

test("an image is built on a boat that holds no key in its environment, then that boat is deleted", async () => {
  const { fake, fleet: f } = fleet(workPack());
  const saved: Config[] = [];
  const name = await buildImage(f, "work", (c) => saved.push(structuredClone(c)));
  assert.equal(name, imageName("work"));
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.deepEqual([create.name, create.noEnv, create.env, create.snapshots, create.labels], ["me-build-work", true, undefined, undefined, { "flotilla.build": "work" }]);
  assert.deepEqual(create.files, [{ path: "/tmp/flotilla-gh", content: "gho_secret" }]);
  assert.equal(JSON.stringify(fake.calls.filter((c) => c.path.endsWith("/commands"))).includes("gho_secret"), false);
  assert.deepEqual(scripts(fake.calls), [buildScript(f.config.packs.work, true)]);
  assert.deepEqual(fake.calls.find((c) => c.path === "/saved-snapshots")!.body, { sandboxId: "bx_1", name: "flotilla-work" });
  assert.equal(fake.boxes.size, 0);
  assert.equal(saved.at(-1)!.packs.work.image, "flotilla-work");
  // The builder is not one of the fleet's boats.
  assert.deepEqual(await f.list(), []);
});

test("the build script reads the token from a file it removes first, and refuses an image that kept a credential", () => {
  const script = buildScript({ repos: ["o/r"], prepare: "npm ci" }, true);
  assert.match(script, /^set -e\nexport GH_TOKEN="\$\(cat \/tmp\/flotilla-gh\)"\nrm -f \/tmp\/flotilla-gh\ngh auth setup-git\n\(\n/);
  assert.match(script, /\nset \+e\nnpm ci\nset -e\n/);
  assert.match(script, /a git remote holds a credential/);
  assert.match(script, /gh is signed in on the builder/);
  assert.equal(buildScript({ prepare: "true" }, false).includes("GH_TOKEN"), false);
});

test("a failed build deletes its boat and records no image", async () => {
  const { fake, fleet: f } = fleet(workPack());
  fake.state.scriptExit = "1";
  await assert.rejects(buildImage(f, "work", () => assert.fail("saved")), /the image build failed:\nfatal: could not read Username/);
  assert.equal(fake.boxes.size, 0);
  assert.equal(f.config.packs.work.image, undefined);
  await assert.rejects(buildImage(f, "nope", () => {}), /no pack named nope/);
  f.config.packs.empty = {};
  await assert.rejects(buildImage(f, "empty", () => {}), /nothing to put in an image/);
});

test("a GitHub token is an account, not a model account, and does not default to a local gh login", async () => {
  const config = workPack();
  assert.equal(findKind("github")!.id, "github-token");
  assert.equal(findKind("gh")!.source, undefined);
  assert.equal(describeAccount(config.accounts.github), "GitHub token");
  assert.equal(isPlan(config.accounts.github), false);
  const choices = launchChoices(config, CATALOG, () => undefined);
  assert.equal(choices.accounts.find((a) => a.name === "github")!.billing, "none");
  assert.equal(choices.harnesses.some((h) => h.models.some((m) => m.accounts.includes("github"))), false);

  const seen: any[] = [];
  const gh = (async (url: string, init: RequestInit) => (seen.push([url, (init.headers as any).authorization]), new Response(JSON.stringify({ login: "octo" })))) as unknown as typeof fetch;
  const check = await checkAccount("github", config.accounts.github, () => ({ GH_TOKEN: "t", GITHUB_TOKEN: "t" }), gh);
  assert.deepEqual([check.is, check.ok, check.detail], ["GitHub token", true, "signed in to GitHub as octo"]);
  assert.deepEqual(seen, [["https://api.github.com/user", "Bearer t"]]);
});

test("a pack's env files are off by default, and when opted in put variables in the boat's shells with a warning", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "flotilla-env-")), "env");
  writeFileSync(file, "STRIPE_TEST_KEY='sk_test_a'\nSTRIPE_TEST_KEY_E='sk_test_e'\nANTHROPIC_API_KEY='sk-file'\nGH_TOKEN='gho_file'\nODD='it'\\''s'\nFLOTILLA_BOAT='x'\n");
  const config = workPack();
  config.packs.work.envFiles = [file];
  const { fake, fleet: f } = fleet(config);

  // Off by default: envFiles are skipped with a clear warning and no env.sh is written.
  const skipped = await f.launch({ name: "safe", agent: "claude" });
  const safeCreate = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-safe")!.body;
  assert.equal(safeCreate.files.some((x: any) => x.path === BOAT_ENV_FILE), false);
  assert.equal("BASH_ENV" in safeCreate.env, false);
  assert.match(skipped.warnings![0], /envFiles were not sent.*allowEnvFiles/);

  // Explicit opt-in sends them with a warning, never overriding proxied or direct account variables.
  config.packs.work.allowEnvFiles = true;
  const info = await f.launch({ name: "alpha", agent: "claude" });
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-alpha")!.body;
  assert.deepEqual(create.env, { GH_TOKEN: "gho_secret", GITHUB_TOKEN: "gho_secret", FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1", BASH_ENV: `/home/user/${BOAT_ENV_FILE}` });
  const written = create.files.find((x: any) => x.path === BOAT_ENV_FILE).content;
  assert.equal(written, "export STRIPE_TEST_KEY='sk_test_a'\nexport STRIPE_TEST_KEY_E='sk_test_e'\nexport ODD='it'\\''s'\n");
  assert.equal(scripts(fake.calls).includes(SOURCE_ENV), true);
  assert.match(SOURCE_ENV, /chmod 600 ~\/\.flotilla\/env\.sh/);
  assert.match(create.files.find((x: any) => x.path === "AGENTS.md").content, /Your shell has 3 of your operator's credentials set/);
  assert.match(info.warnings![0], /3 secrets from pack work's envFiles sent to alpha \(allowEnvFiles is enabled\)/);
  assert.equal(JSON.stringify(fake.calls.filter((c) => c.path.endsWith("/commands"))).includes("sk_test"), false);
});

test("an API key from an env file is left off a boat launched on that vendor's subscription", () => {
  const key = { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "A" } } };
  const plan = { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: { fromEnv: "T" } } };
  const vars = { ANTHROPIC_API_KEY: "sk-file", OPENAI_API_KEY: "sk-oai", STRIPE_TEST_KEY: "sk_test_a" };
  assert.deepEqual(packEnvFile(vars, { CLAUDE_CODE_OAUTH_TOKEN: "tok" }, [plan]), { script: "export OPENAI_API_KEY='sk-oai'\nexport STRIPE_TEST_KEY='sk_test_a'\n", names: ["OPENAI_API_KEY", "STRIPE_TEST_KEY"], dropped: ["ANTHROPIC_API_KEY"] });
  // On a proxied key account (empty boatEnv), the account's variable is still protected from envFiles.
  assert.deepEqual(packEnvFile(vars, {}, [key]).names, ["OPENAI_API_KEY", "STRIPE_TEST_KEY"]);
  assert.deepEqual(packEnvFile(vars, {}, [key]).dropped, []);
  assert.deepEqual(packEnvFile(vars, {}, []).names, ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "STRIPE_TEST_KEY"]);
});

test("a boat of a pack that may launch boats gets flotilla, a launch-scoped Boat key, and no other secrets", async () => {
  const config = workPack();
  config.packs.work.canLaunch = true;
  config.boat.source = "https://example.test/flotilla.git";
  config.accounts.plan = { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: { fromEnv: "NOT_SET" } }, claudeConfigDir: "~/.claude-plan" };
  const { fake, fleet: f } = fleet(config);
  f.boatKey = "boat-admin-key";
  const info = await f.launch({ name: "alpha", agent: "claude" });
  assert.deepEqual([info.parent, info.depth], [undefined, 1]);
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.equal(create.labels["flotilla.depth"], "1");
  assert.equal(create.labels["flotilla.parent"], undefined);
  assert.equal(create.labels["flotilla.keyId"], "sak_1");

  // Scoped key was minted with launch-only actions (no account.admin, no network.write, delete-own only).
  const keyReq = fake.calls.find((c) => c.path === "/api-keys/scoped")!.body;
  assert.deepEqual(keyReq.actions, [...LAUNCH_KEY_ACTIONS]);
  assert.equal(create.env.FLOTILLA_K_BOAT_API_KEY, "boat_scoped_1");
  // Neither the operator's admin Boat key nor any model account secret enters the launching boat.
  assert.equal(JSON.stringify(create).includes("boat-admin-key"), false);
  assert.equal(JSON.stringify(create).includes("sk-ant"), false);
  assert.equal(create.files.some((x: any) => x.path === BOAT_ENV_FILE), false);

  const onBoat = JSON.parse(create.files.find((x: any) => x.path === ".config/flotilla/config.json").content);
  assert.equal(JSON.stringify(onBoat).includes("gho_secret"), false);
  assert.deepEqual(onBoat.boat.apiKey, { fromEnv: "FLOTILLA_K_BOAT_API_KEY" });
  assert.equal(onBoat.boat.aiProxy, true);
  assert.equal(onBoat.boat.namePrefix, "me-");
  // Only proxied accounts appear in the launching boat's config, pointing at Boat proxy environments.
  assert.deepEqual(Object.keys(onBoat.accounts), ["anthropic"]);
  assert.equal(onBoat.accounts.anthropic.boatEnvironment, "flotilla-anthropic");
  assert.deepEqual(onBoat.accounts.anthropic.env, { ANTHROPIC_API_KEY: { fromEnv: BOAT_PROXY_SENTINEL } });
  assert.deepEqual([onBoat.envFiles, onBoat.coordinator, onBoat.packs.work.image, onBoat.defaultPack], [[], undefined, undefined, "work"]);

  assert.equal(scripts(fake.calls).at(-1), installFlotilla("https://example.test/flotilla.git", scripts(fake.calls).at(-1)!.match(/checkout --quiet ([0-9a-f]+)/)?.[1]));
  assert.match(create.files.find((x: any) => x.path === "AGENTS.md").content, /You can launch boats of your own.*flotilla launch <name>/);

  // Stopping the launching boat revokes its launch-scoped key.
  await f.stop("alpha");
  assert.deepEqual(fake.revokedKeys, ["sak_1"]);
});

test("with Boat's AI proxy off, a boat of a pack that may launch boats starts as a plain boat, and no key is copied into it to pass on", async () => {
  const config = workPack();
  config.packs.work.canLaunch = true;
  config.boat.source = "https://example.test/flotilla.git";
  config.boat.aiProxy = false;
  const { fake, fleet: f } = fleet(config);
  f.boatKey = "boat-admin-key";
  const info = await f.launch({ name: "alpha", agent: "claude" });
  assert.equal(fake.calls.some((c) => c.path === "/ai-proxy" || c.path === "/api-keys/scoped"), false);
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.equal(create.files.some((x: any) => x.path === ".config/flotilla/config.json"), false);
  assert.equal(create.env.FLOTILLA_K_BOAT_API_KEY, undefined);
  assert.equal(create.labels["flotilla.keyId"], undefined);
  assert.doesNotMatch(create.files.find((x: any) => x.path === "AGENTS.md").content, /You can launch boats of your own/);
  // The person chose to give boats their keys, so the boat's own model key goes in directly.
  assert.equal(create.env.ANTHROPIC_API_KEY, "sk-ant");
  assert.ok(info.warnings?.some((w) => /alpha cannot launch boats.*AI proxy is off/.test(w)), JSON.stringify(info.warnings));
  // With no launch ability it keeps the allow-list instead of being opened for the Boat API.
  assert.equal(info.warnings?.some((w) => /open outbound networking/.test(w)), false);
});

test("a Boat key that cannot set up launching boats, such as an organization key, starts the boat as a plain boat with a warning", async () => {
  const config = workPack();
  config.packs.work.canLaunch = true;
  config.boat.source = "https://example.test/flotilla.git";
  const fake = fakeBoat();
  const inner = fake.fetchImpl;
  fake.fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname.replace("/api/v1", "");
    if (path === "/ai-proxy" || path === "/api-keys/scoped") {
      fake.calls.push({ method: init.method ?? "GET", path });
      return new Response(JSON.stringify({ ok: false, status: 403, code: "api_key_org_forbidden", message: "An organization API key cannot read or change account settings." }), { status: 403 });
    }
    return inner(url, init);
  }) as typeof fetch;
  const { fleet: f } = fleet(config, fake);
  f.boatKey = "boat-org-key";
  const info = await f.launch({ name: "alpha", agent: "neon-signin" });
  assert.equal(info.state, "ready");
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.equal(create.files.some((x: any) => x.path === ".config/flotilla/config.json"), false);
  assert.equal(create.env.FLOTILLA_K_BOAT_API_KEY, undefined);
  assert.ok(info.warnings?.some((w) => /alpha cannot launch boats.*organization API key/.test(w)), JSON.stringify(info.warnings));
});

test("in permissive launchMode, a boat that may launch boats gets copies of your keys when the strict way is out of reach", async () => {
  const config = workPack();
  config.packs.work.canLaunch = true;
  config.boat.source = "https://example.test/flotilla.git";
  config.boat.aiProxy = false;
  config.boat.launchMode = "permissive";
  const fake = fakeBoat();
  const inner = fake.fetchImpl;
  fake.fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname.replace("/api/v1", "");
    if (path === "/ai-proxy" || path === "/api-keys/scoped") {
      fake.calls.push({ method: init.method ?? "GET", path });
      return new Response(JSON.stringify({ ok: false, status: 403, code: "api_key_org_forbidden", message: "An organization API key cannot read or change account settings." }), { status: 403 });
    }
    return inner(url, init);
  }) as typeof fetch;
  const { fleet: f } = fleet(config, fake);
  f.boatKey = "boat-org-key";
  const info = await f.launch({ name: "alpha", agent: "claude" });
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  // Your own Boat key and every usable account's keys travel with the boat, so the boats it launches can use them.
  assert.equal(create.env.FLOTILLA_K_BOAT_API_KEY, "boat-org-key");
  assert.equal(create.env[kitVar("anthropic", "ANTHROPIC_API_KEY")], "sk-ant");
  assert.equal(create.env[kitVar("github", "GH_TOKEN")], "gho_secret");
  assert.equal(create.labels["flotilla.keyId"], undefined);
  const onBoat = JSON.parse(create.files.find((x: any) => x.path === ".config/flotilla/config.json").content);
  assert.equal(onBoat.boat.aiProxy, false);
  assert.equal(onBoat.boat.launchMode, "permissive");
  assert.deepEqual(onBoat.accounts.anthropic.env, { ANTHROPIC_API_KEY: { fromEnv: kitVar("anthropic", "ANTHROPIC_API_KEY") } });
  assert.deepEqual(Object.keys(onBoat.accounts).sort(), ["anthropic", "github"]);
  assert.match(create.files.find((x: any) => x.path === "AGENTS.md").content, /You can launch boats of your own/);
  assert.ok(info.warnings?.some((w) => /alpha holds a copy of your full Boat key.*permissive/.test(w)), JSON.stringify(info.warnings));
  assert.ok(info.warnings?.some((w) => /alpha holds copies of your keys for anthropic, github.*permissive/.test(w)), JSON.stringify(info.warnings));
  // Stopping it never revokes your own Boat key.
  await f.stop("alpha");
  assert.deepEqual(fake.revokedKeys, []);
});

test("a boat's config keeps only proxied accounts and strips envFiles", () => {
  const config = workPack("flotilla-work");
  config.packs.work.envFiles = ["~/.config/work/env"];
  config.packs.work.allowEnvFiles = true;
  config.accounts.plan = { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: { fromCommand: "security …" } }, claudeConfigDir: "~/.claude-plan", boatProfile: "my-plan" };
  config.agents.mine = { harness: "claude", accounts: ["plan", "gone"] };
  config.coordinator = { account: "plan" };
  const b = boatConfig(config, ["anthropic", "github", "plan"], {
    anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" },
    plan: { environment: "flotilla-plan", profile: "my-plan" },
  });
  assert.deepEqual(b.accounts.plan, {
    vendor: "anthropic",
    env: { CLAUDE_CODE_OAUTH_TOKEN: { fromEnv: BOAT_PROXY_SENTINEL } },
    boatEnvironment: "flotilla-plan",
    boatProfile: "my-plan",
    plan: true,
  });
  assert.equal("github" in b.accounts, false);
  assert.deepEqual(b.agents.mine.accounts, ["plan"]);
  assert.deepEqual([b.packs.work.envFiles, b.packs.work.allowEnvFiles, b.packs.work.image, b.packs.work.accounts], [undefined, undefined, "flotilla-work", []]);
  // forwardEnvFiles never reaches a boat: no boat passes env files on a second time.
  config.packs.work.forwardEnvFiles = true;
  const kept = boatConfig(config, ["anthropic"], {}, [], false, { work: { paths: ["~/x/0.env"], partial: false } }).packs.work;
  assert.deepEqual([kept.envFiles, kept.allowEnvFiles, kept.forwardEnvFiles], [["~/x/0.env"], true, undefined]);
  assert.equal(b.coordinator, undefined);
  assert.equal(kitVar("claude-plan", "X"), "FLOTILLA_K_CLAUDE_PLAN_X");
});

test("a coordinator's boat holds a pack's env files only when the pack sets forwardEnvFiles", async () => {
  const text = "# keys\nexport STORE_KEY='k1'\nSTORE_SECRET=\"s 1\"\nGH_TOKEN='gho_file'\n";
  const file = join(mkdtempSync(join(tmpdir(), "flotilla-fwd-")), "env");
  writeFileSync(file, text);
  const config = workPack();
  config.boat.source = "https://example.test/flotilla.git";
  config.packs.work.envFiles = [file];
  const coordinator = { agent: "claude", pack: "none", canLaunch: true, launchMode: "permissive" as const, role: "coordinator" as const, coordinatorIdentity: "ab12" };
  const dir = `${FORWARDED_ENV_DIR}/${Object.keys(config.packs).indexOf("work")}-work`;

  // Off by default: nothing of the env file reaches the coordinator's boat, and its config names none.
  const { fake, fleet: f } = fleet(config);
  const plain = await f.launch({ name: "coord-off", ...coordinator });
  const off = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-coord-off")!.body;
  assert.equal(JSON.stringify(off).includes("gho_file") || off.files.some((x: any) => x.path.startsWith(FORWARDED_ENV_DIR)), false);
  assert.equal(JSON.parse(off.files.find((x: any) => x.path === ".config/flotilla/config.json").content).packs.work.envFiles, undefined);
  assert.equal((plain.warnings ?? []).some((w) => /envFiles/.test(w)), false);

  // Opted in: the files travel as they are, the boat's config points at its copies, and a warning says so.
  config.packs.work.forwardEnvFiles = true;
  const info = await f.launch({ name: "coord-on", ...coordinator });
  const on = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-coord-on")!.body;
  assert.equal(on.files.find((x: any) => x.path === `${dir}/0.env`).content, text);
  const onBoat = JSON.parse(on.files.find((x: any) => x.path === ".config/flotilla/config.json").content);
  assert.deepEqual([onBoat.packs.work.envFiles, onBoat.packs.work.allowEnvFiles, onBoat.packs.work.forwardEnvFiles, onBoat.envFiles], [[`~/${dir}/0.env`], undefined, undefined, []]);
  assert.equal(info.warnings!.some((w) => /coord-on holds a copy of pack work's envFiles \(3 secrets\) so the boats it launches can be sent them \(forwardEnvFiles is enabled\)/.test(w)), true);
  // Its own shells get none of them, and the copies are closed to other users on the boat.
  assert.equal("BASH_ENV" in on.env || on.files.some((x: any) => x.path === BOAT_ENV_FILE), false);
  assert.equal(scripts(fake.calls).some((s) => s.includes(`chmod -R go-rwx ~/${FORWARDED_ENV_DIR}`)), true);

  // A pack that always sends its env files keeps doing so from the coordinator's boat.
  config.packs.work.allowEnvFiles = true;
  await f.launch({ name: "coord-all", ...coordinator });
  const all = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-coord-all")!.body;
  assert.equal(JSON.parse(all.files.find((x: any) => x.path === ".config/flotilla/config.json").content).packs.work.allowEnvFiles, true);

  // A boat that is not a coordinator never holds the copies, even when it may launch boats.
  config.packs.work.allowEnvFiles = false;
  config.packs.work.canLaunch = true;
  await f.launch({ name: "worker", agent: "claude" });
  const worker = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-worker")!.body;
  assert.equal(worker.files.some((x: any) => x.path.startsWith(FORWARDED_ENV_DIR)), false);
  assert.equal(JSON.parse(worker.files.find((x: any) => x.path === ".config/flotilla/config.json").content).packs.work.envFiles, undefined);

  // An env file that cannot be read costs the coordinator the pass-on, not its launch.
  config.packs.work.envFiles = [join(tmpdir(), "flotilla-no-such-env-file")];
  const unread = await f.launch({ name: "coord-unread", ...coordinator });
  assert.equal(unread.warnings!.some((w) => /pack work's envFiles could not be read, so coord-unread cannot pass them on/.test(w)), true);
});

test("a boat launched from a coordinator's boat gets the forwarded env files on the same terms as from the person's machine", async () => {
  const dirOnBoat = mkdtempSync(join(tmpdir(), "flotilla-onboat-"));
  const copy = join(dirOnBoat, "0.env");
  writeFileSync(copy, "STORE_KEY='k1'\nSTORE_SECRET=\"s 1\"\nGH_TOKEN='gho_file'\n");
  const config = workPack();
  config.packs.work.envFiles = ["/not/on/the/boat"];
  config.packs.work.forwardEnvFiles = true;
  const onBoatConfig = boatConfig(config, ["anthropic"], { anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" } }, [], false, { work: { paths: [copy], partial: false } });
  const fake = fakeBoat();
  const onBoat = new Fleet(onBoatConfig, new BoatClient({ apiKey: "boat_scoped_1", fetch: fake.fetchImpl }), { FLOTILLA_DEPTH: "0", FLOTILLA_COORDINATOR: "ab12" }, async () => CATALOG);
  onBoat.pollMs = 1;

  // Still off unless the launch (or the pack) opts in, and the warning names the option.
  const skipped = await onBoat.launch({ name: "plain", agent: "claude" });
  assert.equal(skipped.warnings!.some((w) => /envFiles were not sent to plain/.test(w)), true);
  const sent = await onBoat.launch({ name: "keyed", agent: "claude", allowEnvFiles: true });
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-keyed")!.body;
  assert.equal(create.files.find((x: any) => x.path === BOAT_ENV_FILE).content, "export STORE_KEY='k1'\nexport STORE_SECRET='s 1'\nexport GH_TOKEN='gho_file'\n");
  assert.equal(create.env.BASH_ENV, `/home/user/${BOAT_ENV_FILE}`);
  assert.equal(sent.warnings!.some((w) => /3 secrets from pack work's envFiles sent to keyed/.test(w)), true);
});

test("alwaysSend names the env-file variables every boat of a pack gets with no opt-in", async () => {
  assert.deepEqual(alwaysSent({ STORE_KEY: "a", STORE_SECRET: "b", STORE: "c", OTHER_STORE_KEY: "d", GH_ADMIN: "e" }, ["STORE_*", "GH_ADMIN", "NOPE", "ZED_*"]), {
    vars: { STORE_KEY: "a", STORE_SECRET: "b", GH_ADMIN: "e" },
    unmatched: ["NOPE", "ZED_*"],
  });

  const file = join(mkdtempSync(join(tmpdir(), "flotilla-always-")), "env");
  writeFileSync(file, "STORE_KEY='k1'\nSTORE_SECRET='it'\\''s'\nADMIN_PASSWORD='hunter2'\nSTRIPE_TEST_KEY='sk_test_a'\n");
  const config = workPack();
  config.packs.work.envFiles = [file];
  config.packs.work.alwaysSend = ["STORE_*", "MISSING_NAME"];
  const { fake, fleet: f } = fleet(config);

  // No opt-in: only the named variables travel, and the warning says the rest stayed behind.
  const info = await f.launch({ name: "alpha", agent: "claude" });
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-alpha")!.body;
  assert.equal(create.files.find((x: any) => x.path === BOAT_ENV_FILE).content, "export STORE_KEY='k1'\nexport STORE_SECRET='it'\\''s'\n");
  assert.equal(JSON.stringify(create).includes("hunter2") || JSON.stringify(create).includes("sk_test_a"), false);
  assert.equal(info.warnings!.some((w) => /2 secrets pack work always sends \(alwaysSend\) sent to alpha; the rest of its envFiles were not/.test(w)), true);
  assert.equal(info.warnings!.some((w) => /pack work's alwaysSend names MISSING_NAME, which its envFiles do not set/.test(w)), true);

  // The opt-in still sends the whole file.
  const all = await f.launch({ name: "beta", agent: "claude", allowEnvFiles: true });
  const full = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-beta")!.body;
  assert.match(full.files.find((x: any) => x.path === BOAT_ENV_FILE).content, /ADMIN_PASSWORD='hunter2'/);
  assert.equal(all.warnings!.some((w) => /4 secrets from pack work's envFiles sent to beta \(allowEnvFiles is enabled\)/.test(w)), true);
});

test("a coordinator's boat holds only the alwaysSend names unless the pack forwards its whole env files", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "flotilla-part-")), "env");
  writeFileSync(file, "STORE_KEY='k1'\nSTORE_SECRET='it'\\''s'\nADMIN_PASSWORD='hunter2'\n");
  const config = workPack();
  config.boat.source = "https://example.test/flotilla.git";
  config.packs.work.envFiles = [file];
  config.packs.work.alwaysSend = ["STORE_*"];
  const { fake, fleet: f } = fleet(config);
  const info = await f.launch({ name: "coord-part", agent: "claude", pack: "none", canLaunch: true, launchMode: "permissive", role: "coordinator", coordinatorIdentity: "ab12" });
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-coord-part")!.body;
  const dir = `${FORWARDED_ENV_DIR}/${Object.keys(config.packs).indexOf("work")}-work`;
  assert.equal(create.files.find((x: any) => x.path === `${dir}/0.env`).content, "STORE_KEY='k1'\nSTORE_SECRET='it'\\''s'\n");
  assert.equal(JSON.stringify(create).includes("hunter2"), false);
  const onBoat = JSON.parse(create.files.find((x: any) => x.path === ".config/flotilla/config.json").content).packs.work;
  assert.deepEqual([onBoat.envFiles, onBoat.alwaysSend, onBoat.partialEnvFiles, onBoat.allowEnvFiles], [[`~/${dir}/0.env`], ["STORE_*"], true, undefined]);
  assert.equal(info.warnings!.some((w) => /coord-part holds a copy of the 2 secrets pack work always sends \(alwaysSend\) so the boats it launches get them/.test(w)), true);

  // From that boat a launch sends the named variables, and asking for the whole file says why it cannot be had.
  const dirOnBoat = mkdtempSync(join(tmpdir(), "flotilla-partboat-"));
  writeFileSync(join(dirOnBoat, "0.env"), create.files.find((x: any) => x.path === `${dir}/0.env`).content);
  const onBoatConfig = boatConfig(config, ["anthropic"], { anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" } }, [], false, { work: { paths: [join(dirOnBoat, "0.env")], partial: true } });
  const boatFake = fakeBoat();
  const onBoatFleet = new Fleet(onBoatConfig, new BoatClient({ apiKey: "boat_scoped_1", fetch: boatFake.fetchImpl }), { FLOTILLA_DEPTH: "0", FLOTILLA_COORDINATOR: "ab12" }, async () => CATALOG);
  onBoatFleet.pollMs = 1;
  await onBoatFleet.launch({ name: "kid", agent: "claude" });
  assert.equal(boatFake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-kid")!.body.files.find((x: any) => x.path === BOAT_ENV_FILE).content, "export STORE_KEY='k1'\nexport STORE_SECRET='it'\\''s'\n");
  const asked = await onBoatFleet.launch({ name: "kid2", agent: "claude", allowEnvFiles: true });
  assert.equal(asked.warnings!.some((w) => /only the names pack work always sends are on this boat, so kid2 did not get the rest of the pack's envFiles/.test(w)), true);
});

test("asking for env files where the pack has none says so instead of sending nothing in silence", async () => {
  const { fleet: f } = fleet(workPack());
  const info = await f.launch({ name: "alpha", agent: "claude", allowEnvFiles: true });
  assert.equal(info.warnings!.some((w) => /no env file was sent to alpha: pack work has no envFiles here/.test(w)), true);
});

test("a boat a cloud coordinator launches names it as launcher, not parent, and counts depth from the person", async () => {
  const config = workPack();
  const fake = fakeBoat();
  const onCoord = new Fleet(boatConfig(config, ["anthropic"], { anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" } }), new BoatClient({ apiKey: "boat_scoped_1", fetch: fake.fetchImpl }), { FLOTILLA_DEPTH: "0", FLOTILLA_COORDINATOR: "c1", FLOTILLA_COORDINATOR_BOAT: "coord-c1" }, async () => CATALOG);
  onCoord.pollMs = 1;
  const w = await onCoord.launch({ name: "w", agent: "claude" });
  assert.deepEqual([w.parent, w.launcher, w.depth, w.coordinator], [undefined, "coord-c1", 1, "c1"]);
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.deepEqual([create.labels["flotilla.parent"], create.labels["flotilla.launcher"]], [undefined, "coord-c1"]);
});

test("a boat launched by a boat records who launched it, uses proxied environments with no secrets, and may not launch further", async () => {
  const config = workPack();
  config.packs.work.canLaunch = true;
  config.boat.source = "https://example.test/flotilla.git";
  const fake = fakeBoat();
  // The boat `alpha` has only its boatConfig (proxied account, no local secrets) and launch-scoped key.
  const alphaConfig = boatConfig(config, ["anthropic"], { anthropic: { environment: "flotilla-anthropic", profile: "flotilla-anthropic" } });
  const onBoat = new Fleet(alphaConfig, new BoatClient({ apiKey: "boat_scoped_1", fetch: fake.fetchImpl }), { FLOTILLA_BOAT: "alpha", FLOTILLA_DEPTH: "1" }, async () => CATALOG);
  onBoat.pollMs = 1;
  const child = await onBoat.launch({ name: "beta", agent: "claude" });
  assert.deepEqual([child.parent, child.depth], ["alpha", 2]);
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.deepEqual([create.name, create.environment, create.labels["flotilla.parent"], create.labels["flotilla.depth"], create.env.FLOTILLA_DEPTH], ["me-beta", "flotilla-anthropic", "alpha", "2", "2"]);
  // Child launch on depth 2 needs no account.admin / network.write calls at all.
  assert.equal(fake.calls.some((c) => c.path === "/ai-proxy" || c.path === "/api-keys/scoped"), false);
  assert.equal(create.network, undefined);
  // It is as deep as the fleet goes, so it gets neither flotilla nor any secrets.
  assert.equal(create.files.some((x: any) => x.path === ".config/flotilla/config.json" || x.path === BOAT_ENV_FILE), false);
  assert.equal(scripts(fake.calls).some((s) => s.includes("flotilla.mjs")), false);

  // The person's machine sees it, with its parent.
  const { fleet: laptop } = fleet(config, fake);
  assert.deepEqual((await laptop.list()).map((b) => [b.name, b.parent]), [["beta", "alpha"]]);

  const deeper = new Fleet(alphaConfig, new BoatClient({ apiKey: "boat_scoped_1", fetch: fake.fetchImpl }), { FLOTILLA_BOAT: "beta", FLOTILLA_DEPTH: "2" }, async () => CATALOG);
  await assert.rejects(deeper.launch({ name: "gamma", agent: "claude" }), /boats 2 launches from a person may not launch more \(boat.maxDepth is 2\)/);
  assert.equal(fake.calls.filter((c) => c.path === "/sandboxes").length, 1);
});

test("the fleet holds no more boats than its limit, and people sharing a Boat account see only their own", async () => {
  const config = workPack();
  config.boat.maxBoats = 2;
  const { fake, fleet: f } = fleet(config);
  await f.launch({ name: "a", agent: "claude", pack: "none" });
  await f.launch({ name: "b", agent: "claude", pack: "none" });
  await assert.rejects(f.launch({ name: "c", agent: "claude", pack: "none" }), /the fleet already holds 2 boats, the most it may \(boat.maxBoats is 2\); stop one first/);

  const theirs = workPack();
  theirs.boat.namePrefix = "peer-";
  const { fleet: other } = fleet(theirs, fake);
  assert.deepEqual(await other.list(), []);
  await other.launch({ name: "a", agent: "claude", pack: "none" });
  assert.deepEqual((await other.list()).map((b) => b.name), ["a"]);
  assert.deepEqual((await f.list()).map((b) => b.name), ["a", "b"]);
  // A teammate stopping "a" stops their own, not the other person's boat of that name.
  await other.stop("a");
  assert.deepEqual((await f.list()).map((b) => b.name), ["a", "b"]);
});

test("savePack, removePack, and setDefaultPack manage starter workspaces with validation and preserve advanced fields", () => {
  const config = defaultConfig();
  assert.deepEqual(config.packs, {});
  assert.equal(config.defaultPack, undefined);

  assert.equal(normalizeRepo("https://github.com/my-org/web-app.git"), "my-org/web-app");
  assert.equal(normalizeRepo("my-org/api/"), "my-org/api");
  assert.throws(() => normalizeRepo("not a repo"), /owner\/name/);

  assert.deepEqual(parsePackEnv("# comment\nNODE_ENV=development\nAPP_URL=http://localhost:3000\n"), {
    NODE_ENV: "development",
    APP_URL: "http://localhost:3000",
  });
  assert.throws(() => parsePackEnv("BAD_LINE"), /KEY=value/);
  assert.throws(() => parsePackEnv("1BAD=x"), /invalid env variable name/);

  const created = savePack(config, {
    name: "web",
    repos: ["https://github.com/acme/web.git", "acme/api"],
    dir: "~/code/",
    setup: "npm ci",
    env: ["NODE_ENV=development", "LOG_LEVEL=debug"],
    default: true,
  });
  assert.deepEqual(created, {
    repos: ["acme/web", "acme/api"],
    dir: "code",
    setup: "npm ci",
    env: { NODE_ENV: "development", LOG_LEVEL: "debug" },
  });
  assert.equal(config.defaultPack, "web");

  // Rejects reserved name, duplicate without replace, unknown account, and traversal dir.
  assert.throws(() => savePack(config, { name: "none" }), /reserved/);
  assert.throws(() => savePack(config, { name: "web" }), /already exists/);
  assert.throws(() => savePack(config, { name: "bad", accounts: ["missing"] }), /unknown account/);
  assert.throws(() => savePack(config, { name: "bad", dir: "../outside" }), /relative path/);

  // Updating with replace preserves advanced config-file fields (prepare, image, canLaunch).
  config.packs.web.prepare = "npm ci";
  config.packs.web.image = "flotilla-web";
  config.packs.web.canLaunch = true;
  savePack(config, { name: "web", setup: "npm test", replace: true });
  assert.equal(config.packs.web.prepare, "npm ci");
  assert.equal(config.packs.web.image, "flotilla-web");
  assert.equal(config.packs.web.canLaunch, true);
  assert.equal(config.packs.web.setup, "npm test");

  setDefaultPack(config, "none");
  assert.equal(config.defaultPack, undefined);
  setDefaultPack(config, "web");
  assert.equal(config.defaultPack, "web");

  removePack(config, "web");
  assert.deepEqual(config.packs, {});
  assert.equal(config.defaultPack, undefined);
  assert.throws(() => removePack(config, "web"), /no starter workspace/);
});

test("pack env vars are passed to new boats without overriding accounts, proxied keys, or per-launch env", async () => {
  const config = workPack();
  config.packs.work.env = {
    NODE_ENV: "development",
    APP_NAME: "acme",
    ANTHROPIC_API_KEY: "should-not-override-proxied",
    FLOTILLA_BOAT: "should-not-override-boat",
  };
  const { fake, fleet: f } = fleet(config);
  await f.launch({ name: "alpha", agent: "claude", env: { APP_NAME: "override" } });
  const create = fake.calls.find((c) => c.path === "/sandboxes")!.body;
  assert.equal(create.env.NODE_ENV, "development");
  assert.equal(create.env.APP_NAME, "override");
  assert.equal(create.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(create.env.FLOTILLA_BOAT, "alpha");
});

test("UI pack routes create, edit, set default, and remove starter workspaces cleanly from an empty config", async () => {
  const config = defaultConfig();
  let saved = 0;
  const ui = await serveUi(undefined, {
    config,
    port: 0,
    catalog: async () => CATALOG,
    saveConfig: () => {
      saved++;
    },
  });
  const post = (path: string, body: unknown) =>
    fetch(`${ui.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flotilla": ui.token, origin: ui.url },
      body: JSON.stringify(body),
    });
  try {
    const initial = await (await fetch(`${ui.url}/api/catalog`, { headers: { "x-flotilla": ui.token } })).json() as any;
    assert.deepEqual(initial.packs, []);
    assert.equal(initial.defaultPack, null);

    // Create a starter workspace.
    const createdRes = await post("/api/packs", {
      name: "backend",
      repos: "acme/api\nacme/worker",
      dir: "src",
      setup: "npm ci",
      env: "NODE_ENV=test\nPORT=4000",
      default: true,
    });
    assert.equal(createdRes.status, 200);
    const created = await createdRes.json() as any;
    assert.equal(created.defaultPack, "backend");
    assert.equal(created.packs.length, 1);
    assert.deepEqual(created.packs[0].repos, ["acme/api", "acme/worker"]);
    assert.deepEqual(created.packs[0].env, { NODE_ENV: "test", PORT: "4000" });
    assert.equal(created.packs[0].setup, "npm ci");
    assert.equal(created.packs[0].dir, "src");

    // Duplicate without replace returns 400.
    const dup = await post("/api/packs", { name: "backend" });
    assert.equal(dup.status, 400);

    // Edit with replace updates fields.
    const editedRes = await post("/api/packs", {
      name: "backend",
      repos: "acme/api",
      setup: "npm run build",
      env: "NODE_ENV=production",
      replace: true,
    });
    assert.equal(editedRes.status, 200);
    const edited = await editedRes.json() as any;
    assert.deepEqual(edited.packs[0].repos, ["acme/api"]);
    assert.deepEqual(edited.packs[0].env, { NODE_ENV: "production" });

    // Clear default.
    const clearDef = await (await post("/api/packs/default", { name: null })).json() as any;
    assert.equal(clearDef.defaultPack, null);

    // Remove workspace.
    const rmRes = await post("/api/packs/backend/remove", {});
    assert.equal(rmRes.status, 200);
    const afterRm = await rmRes.json() as any;
    assert.deepEqual(afterRm.packs, []);
    assert.equal(afterRm.defaultPack, null);
    assert.ok(saved >= 4);
  } finally {
    await ui.close();
  }
});

test("CLI `flotilla pack` manages starter workspaces without requiring a Boat key", () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-pack-cli-"));
  const cfgPath = join(dir, "config.json");
  const bin = join(process.cwd(), "bin/flotilla.mjs");
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [bin, ...args], {
      env: { ...process.env, FLOTILLA_CONFIG: cfgPath, HOME: dir },
      encoding: "utf8",
    });

  // Fresh install shows no starter workspaces.
  assert.match(run("pack", "ls"), /no starter workspaces yet/);

  // Create a starter workspace.
  const added = run("pack", "add", "my-app", "--repo", "acme/app", "--dir", "work", "--setup", "npm ci", "--env", "NODE_ENV=dev", "--default");
  assert.match(added, /saved starter workspace my-app/);

  // List shows it with repos, setup, env, and default marker.
  const listed = run("pack", "ls");
  assert.match(listed, /my-app  \(default for new boats\)/);
  assert.match(listed, /repos:\s+acme\/app \(in ~\/work\)/);
  assert.match(listed, /setup:\s+npm ci/);
  assert.match(listed, /env:\s+NODE_ENV/);

  // Clear default and remove.
  assert.match(run("pack", "default", "none"), /default starter workspace cleared/);
  assert.match(run("pack", "rm", "my-app"), /removed starter workspace my-app/);
  assert.match(run("pack", "ls"), /no starter workspaces yet/);
});

test("pack directories and repositories are single-quoted in the repository script, and a repository that reads as an option is refused", () => {
  const script = reposScript({ dir: "a'b $(touch x)", repos: ["o/r"] });
  assert.match(script, /^mkdir -p ~\/'a'\\''b \$\(touch x\)' && cd ~\/'a'\\''b \$\(touch x\)'\n/);
  assert.match(script, /for r in 'o\/r'; do/);
  for (const bad of ["-o/x", "o/r';touch x;'", "o/r x", "o"]) assert.throws(() => reposScript({ repos: [bad] }), /must be owner\/name/, bad);
});

test("pack repositories given as GitHub addresses are cloned as owner/name", () => {
  const script = reposScript({ repos: ["https://github.com/org/api", "github.com/org/web.git", "http://github.com/org/cli/", "org/plain"] });
  assert.match(script, /for r in 'org\/api' 'org\/web' 'org\/cli' 'org\/plain'; do/);
  assert.equal(repoPath({ dir: "work" }, "https://github.com/org/web.git"), "work/web");
  for (const bad of ["https://github.com/-o/x", "https://gitlab.com/org/api", "github.com/org/api;id"]) assert.throws(() => reposScript({ repos: [bad] }), /must be owner\/name/, bad);
});

test("a launch refuses a pack whose repository would be read as an option, before any boat is made", async () => {
  const config = workPack();
  config.packs.work.repos = ["--upload-pack=x/y"];
  const { fake, fleet: f } = fleet(config);
  await assert.rejects(f.launch({ name: "alpha", agent: "claude" }), /must be owner\/name/);
  assert.equal(fake.calls.some((c) => c.path === "/sandboxes" && c.method === "POST"), false);
});

test("flotilla is cloned on a boat only from an https:// or git@ address, after --", () => {
  for (const ok of ["https://github.com/acme/flotilla.git", "https://git.example.test:8443/a/b", "git@github.com:acme/flotilla.git"]) assert.equal(isSafeGitSource(ok), true, ok);
  for (const bad of ["--upload-pack=touch /tmp/x", "-oProxyCommand=x", "ext::sh -c touch% /tmp/x", "file:///etc", "/home/me/flotilla", "http://github.com/a/b", "ssh://h/x", "https://h/a'b", "https://h/a b", "https://h/$(x)", "git@h:-x;y", ""]) {
    assert.equal(isSafeGitSource(bad), false, bad);
    assert.throws(() => installFlotilla(bad), /must be an https:\/\/ or git@host:path address/);
  }
  assert.match(installFlotilla("https://github.com/acme/flotilla.git", "abc123"), /git clone --quiet -- 'https:\/\/github\.com\/acme\/flotilla\.git' ~\/\.flotilla\/src/);
});

test("a launching boat whose flotilla address is not https or git@ is warned about and nothing is cloned", async () => {
  const config = workPack();
  config.packs.work.canLaunch = true;
  config.boat.source = "--upload-pack=touch /tmp/pwned";
  const { fake, fleet: f } = fleet(config);
  f.boatKey = "boat-admin-key";
  const info = await f.launch({ name: "alpha", agent: "claude" });
  assert.ok(info.warnings?.some((w) => /git address .* is not an https:\/\/ or git@host:path address/.test(w)), JSON.stringify(info.warnings));
  assert.equal(JSON.stringify(fake.calls.filter((c) => c.path.endsWith("/commands"))).includes("upload-pack"), false);
});

test("each script on a boat ends its heredoc with a random delimiter the script cannot close early", async () => {
  const { fake, fleet: f } = fleet(workPack());
  const evil = "echo one\nFLOTILLA_STEP_EOF\necho two";
  await f.runScript("bx_1", evil, 5);
  await f.runScript("bx_1", "true", 5);
  const starts = fake.calls.filter((c) => c.path.endsWith("/commands") && c.body.command.startsWith("mkdir -p ~/.flotilla"));
  const delims = starts.map((c) => /<<'(FLOTILLA_STEP_EOF_[0-9a-f]{24})'\n/.exec(c.body.command)![1]);
  assert.equal(delims.length, 2);
  assert.notEqual(delims[0], delims[1]);
  assert.equal(starts[0].body.command.includes(`\n${evil}\n${delims[0]}\n`), true);
});

test("a pack's prepare script runs without the GitHub token unless the pack opts in", () => {
  const off = buildScript({ repos: ["o/r"], prepare: "npm ci" }, true);
  assert.match(off, /\nunset GH_TOKEN GITHUB_TOKEN\nset \+e\nnpm ci\nset -e\n/);
  assert.ok(off.indexOf("unset GH_TOKEN") > off.indexOf("gh repo clone"));
  const on = buildScript({ repos: ["o/r"], prepare: "npm ci", prepareWithGitHubToken: true } as any, true);
  assert.equal(on.includes("unset GH_TOKEN"), false);
  assert.equal(buildScript({ prepare: "npm ci" }, false).includes("GH_TOKEN"), false);
});

test("concurrent launches are admitted one at a time, so they cannot pass boat.maxBoats together", async () => {
  const config = workPack();
  config.boat.maxBoats = 2;
  const { fake, fleet: f } = fleet(config);
  const results = await Promise.allSettled(["a", "b", "c", "d"].map((name) => f.launch({ name, agent: "claude", pack: "none" })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
  for (const r of results.filter((r) => r.status === "rejected")) assert.match(String((r as PromiseRejectedResult).reason), /boat.maxBoats is 2/);
  assert.equal(fake.calls.filter((c) => c.path === "/sandboxes" && c.method === "POST").length, 2);
  // The same name twice at once is refused too.
  const twice = await Promise.allSettled([f.launch({ name: "x", agent: "claude", pack: "none" }), f.launch({ name: "x", agent: "claude", pack: "none" })]);
  assert.equal(twice.every((r) => r.status === "rejected"), true);
});

test("a worker boat that may launch boats is given only its own accounts and its own pack; a coordinator's boat all of them", async () => {
  const config = workPack();
  config.packs.work.canLaunch = true;
  config.packs.other = { repos: ["acme/other"] };
  config.boat.source = "https://example.test/flotilla.git";
  config.accounts.openai = { vendor: "openai", env: { OPENAI_API_KEY: { fromEnv: "OAI" } } };
  const fake = fakeBoat();
  const f = new Fleet(config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant", MY_GH: "gho_secret", OAI: "sk-oai" }, async () => CATALOG);
  f.pollMs = 1;
  f.boatKey = "boat-admin-key";
  await f.launch({ name: "alpha", agent: "claude" });
  const worker = JSON.parse(fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-alpha")!.body.files.find((x: any) => x.path === ".config/flotilla/config.json").content);
  assert.deepEqual(Object.keys(worker.accounts), ["anthropic"]);
  assert.deepEqual(Object.keys(worker.packs), ["work"]);
  // No proxy environment was made for an account the worker does not get.
  assert.equal(fake.calls.some((c) => c.path === "/credential-profiles" && c.method === "POST" && /openai/.test(c.body.name)), false);

  await f.launch({ name: "coord", agent: "claude", pack: "none", canLaunch: true, role: "coordinator", coordinatorIdentity: "ab12" });
  const coord = JSON.parse(fake.calls.find((c) => c.path === "/sandboxes" && c.body.name === "me-coord")!.body.files.find((x: any) => x.path === ".config/flotilla/config.json").content);
  assert.deepEqual(Object.keys(coord.accounts).sort(), ["anthropic", "openai"]);
  assert.deepEqual(Object.keys(coord.packs).sort(), ["other", "work"]);
});

test("a boat that unsets FLOTILLA_DEPTH still counts its depth from its own Boat label", async () => {
  const config = workPack();
  const fake = fakeBoat();
  fake.boxes.set("bx_p", { id: "bx_p", name: "me-alpha", state: "ready", labels: { flotilla: "1", "flotilla.name": "alpha", "flotilla.depth": "2" } });
  const onBoat = new Fleet(boatConfig(config, ["anthropic"], { anthropic: { environment: "flotilla-anthropic" } }), new BoatClient({ apiKey: "boat_scoped_1", fetch: fake.fetchImpl }), { FLOTILLA_BOAT: "alpha" }, async () => CATALOG);
  await assert.rejects(onBoat.launch({ name: "beta", agent: "claude", pack: "none" }), /boat.maxDepth is 2/);
});

test("the person's machine stops boats launched past the limits and revokes the launch key of a boat that went too deep", async () => {
  const config = workPack();
  config.boat.maxBoats = 3;
  const fake = fakeBoat();
  const box = (id: string, name: string, extra: Record<string, string>, createdAt: string) =>
    fake.boxes.set(id, { id, name: `me-${name}`, state: "ready", createdAt, labels: { flotilla: "1", "flotilla.name": name, ...extra } });
  box("b1", "root", { "flotilla.depth": "1", "flotilla.keyId": "sak_root" }, "2026-01-01T00:00:00Z");
  box("b2", "kid", { "flotilla.depth": "2", "flotilla.parent": "root", "flotilla.keyId": "sak_kid" }, "2026-01-01T00:01:00Z");
  box("b3", "deep", { "flotilla.depth": "3", "flotilla.parent": "kid" }, "2026-01-01T00:02:00Z");
  box("b4", "kid2", { "flotilla.depth": "2", "flotilla.parent": "root" }, "2026-01-01T00:03:00Z");
  box("b5", "kid3", { "flotilla.depth": "2", "flotilla.parent": "root" }, "2026-01-01T00:04:00Z");
  box("b6", "mine", { "flotilla.depth": "1" }, "2026-01-01T00:05:00Z");
  // On a boat the check does nothing.
  const onBoat = new Fleet(config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { FLOTILLA_BOAT: "root" }, async () => CATALOG);
  assert.deepEqual(await onBoat.enforceLimits(), []);
  const { fleet: f } = fleet(config, fake);
  const notices: string[] = [];
  f.hooks = { onNotice: (name, text) => notices.push(`${name}: ${text}`) };
  const done = await f.enforceLimits();
  assert.deepEqual((await f.list()).map((b) => b.name), ["kid", "mine", "root"]);
  assert.ok(done.some((d) => /stopped deep: it is 3 launches deep/.test(d)), JSON.stringify(done));
  assert.ok(done.some((d) => /stopped kid3: the fleet held more than boat.maxBoats \(3\)/.test(d)));
  assert.ok(done.some((d) => /stopped kid2:/.test(d)));
  // The launcher of the boat that went too deep loses its launch key.
  assert.deepEqual(fake.revokedKeys, ["sak_kid"]);
  assert.ok(done.some((d) => /revoked kid's launch key: it launched past boat.maxDepth \(2\)/.test(d)));
  assert.ok(notices.some((n) => n.startsWith("kid: [flotilla] Stopped deep")));
});
