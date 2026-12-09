// Delegation in strict mode (RYS-10041, RYS-9836): the AI proxy is turned on for the account that owns the
// credential profiles, a boat that launches boats holds a GitHub token for them only when GitHub says it
// reaches nothing beyond the pack's repositories, a launch at a commit its git address lacks fails loudly,
// and every Boat refusal names the permission and the kind of key that has it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BOAT_ORG_HEADER, BoatClient, BoatError, boatPermission, refusedAction } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { COMMIT_MISSING_EXIT, Fleet, KIT_BOAT_KEY, commitOnRemote, installFlotilla, kitVar } from "../src/fleet.ts";
import { githubTokenReach, reachWithin, type GitHubReach } from "../src/github-reach.ts";

/** A string as a regular expression that matches exactly it. */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));

type Call = { method: string; path: string; body?: any; org?: string };
type Owner = { id: string; kind: string; name: string };

/**
 * A Boat whose AI proxy is set per account. The key acts for `keyAccount` at `/ai-proxy` unless the call names
 * another with the org header, and the profiles it makes belong to `profileOwner`: a personal key in an
 * organization, where the two differ.
 */
function fakeBoat(opts: { keyAccount: Owner; profileOwner: Owner; proxyOn?: string[]; refuseProxyFor?: string[]; execExit?: (command: string) => { exitCode: number; stdout: string } }) {
  const calls: Call[] = [];
  const proxy = new Map<string, boolean>((opts.proxyOn ?? []).map((id) => [id, true]));
  const profiles = new Map<string, any>();
  const environments = new Map<string, any>();
  const boxes = new Map<string, any>();
  const revoked: string[] = [];
  let n = 0;
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const org = (init.headers as Record<string, string> | undefined)?.[BOAT_ORG_HEADER];
    calls.push({ method, path, body, ...(org ? { org } : {}) });
    if (path === "/ai-proxy") {
      const who = org ?? opts.keyAccount.id;
      if (opts.refuseProxyFor?.includes(who)) return json(403, { code: "api_key_action_forbidden", message: "That action is not allowed here." });
      if (method === "PUT") proxy.set(who, Boolean(body.enabled));
      return json(200, { enabled: proxy.get(who) ?? false });
    }
    if (path === "/credential-profiles" && method === "GET") {
      return json(200, { profiles: [...profiles.values()].map((p) => ({ ...p, owner: { ...opts.profileOwner, aiProxyEnabled: proxy.get(opts.profileOwner.id) ?? false } })) });
    }
    if (path === "/credential-profiles" && method === "POST") {
      const p = { id: `prof_${body.name}`, name: body.name };
      profiles.set(body.name, p);
      return json(201, { profile: p });
    }
    if (/^\/credential-profiles\/[^/]+\/keys\//.test(path)) return json(200, { ok: true });
    if (path === "/environments" && method === "GET") return json(200, { environments: [...environments.values()] });
    if (path === "/environments" && method === "POST") {
      const e = { id: `env_${body.name}`, name: body.name, safeForThirdParties: true, proxyAiCredentials: false, credentialProfileId: null };
      environments.set(e.id, e);
      return json(200, { environments: [...environments.values()] });
    }
    const em = /^\/environments\/([^/]+)$/.exec(path);
    if (em && method === "PUT") return json(200, { environment: Object.assign(environments.get(decodeURIComponent(em[1])), body) });
    if (path === "/api-keys/scoped" && method === "POST") return json(201, { apiKey: { id: `sak_${++n}`, name: body.name }, secret: `boat_scoped_${n}` });
    const km = /^\/api-keys\/([^/]+)$/.exec(path);
    if (km && method === "DELETE") return revoked.push(km[1]), json(200, { ok: true });
    if (path === "/sandboxes" && method === "POST") {
      const id = `bx_${++n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels });
      return json(202, { id });
    }
    if (path.startsWith("/sandboxes?")) return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    const sm = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?$/.exec(path);
    if (sm && !sm[2] && method === "GET") return json(200, boxes.get(sm[1]));
    if (sm && !sm[2] && method === "DELETE") return boxes.delete(sm[1]), json(200, {});
    if (sm && sm[2] === "/commands") {
      const r = opts.execExit?.(body.command) ?? { exitCode: 0, stdout: "" };
      // runScript polls `cat step.exit`: answer with the script's exit code and its output.
      return json(200, { exitCode: 0, stdout: body.command.startsWith("cat ~/.flotilla/step.exit") ? `${r.exitCode}\n${r.stdout}` : "", stderr: "" });
    }
    return json(404, { path });
  }) as typeof fetch;
  return { calls, proxy, boxes, revoked, fetchImpl };
}

const PERSON: Owner = { id: "u_zach", kind: "user", name: "zach" };
const ORG: Owner = { id: "org_rystic", kind: "organization", name: "Rystic" };

function fleet(fake: ReturnType<typeof fakeBoat>, config = defaultConfig("test-"), env: Record<string, string> = { ANTHROPIC_API_KEY: "sk-ant-real" }) {
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_full_admin", fetch: fake.fetchImpl }), env, async () => CATALOG);
  f.boatKey = "boat_full_admin";
  f.pollMs = 1;
  return f;
}

// ---------- RYS-9836: the proxy of the account that owns the profiles ----------

test("a personal key in an organization turns the proxy on for the account that owns the credential profile, not the one /ai-proxy answers for", async () => {
  // The key acts for the organization at /ai-proxy (on already); the profile flotilla makes is the person's (off).
  const fake = fakeBoat({ keyAccount: ORG, profileOwner: PERSON, proxyOn: [ORG.id] });
  const info = await fleet(fake).launch({ name: "lead", agent: "claude" });
  assert.equal(info.state, "ready");
  assert.equal(fake.proxy.get(PERSON.id), true, "the profile owner's proxy is on");
  const puts = fake.calls.filter((c) => c.path === "/ai-proxy" && c.method === "PUT");
  assert.deepEqual(puts.map((c) => c.org), [PERSON.id], "turned on in the owner's scope, and only there");
});

test("an organization's profile has the proxy turned on in the organization's scope; one already on is left alone", async () => {
  const fake = fakeBoat({ keyAccount: PERSON, profileOwner: ORG });
  await fleet(fake).launch({ name: "lead", agent: "claude" });
  assert.equal(fake.proxy.get(ORG.id), true);
  assert.equal(fake.proxy.get(PERSON.id), undefined, "the key's own account is not touched");

  const on = fakeBoat({ keyAccount: PERSON, profileOwner: ORG, proxyOn: [ORG.id] });
  await fleet(on).launch({ name: "lead", agent: "claude" });
  assert.equal(on.calls.some((c) => c.path === "/ai-proxy"), false, "nothing to turn on");
});

test("when the owner's proxy cannot be turned on, the launch fails naming the account, the permission and the command, and makes no boat", async () => {
  const fake = fakeBoat({ keyAccount: PERSON, profileOwner: ORG, refuseProxyFor: [ORG.id] });
  await assert.rejects(fleet(fake).launch({ name: "lead", agent: "claude" }), (e: Error) => {
    assert.match(e.message, /Boat's AI proxy is off for organization Rystic, which owns credential profile flotilla-anthropic/);
    assert.match(e.message, /needs account\.admin in organization Rystic, which a personal Boat admin key/);
    assert.match(e.message, /boat ai proxy on --org org_rystic/);
    return true;
  });
  assert.equal(fake.calls.some((c) => c.path === "/sandboxes" && c.method === "POST"), false);
});

// ---------- RYS-10041: permissions named ----------

test("every Boat refusal names the permission and the kind of key that has it", async () => {
  const refuse = (body: object) => (async () => new Response(JSON.stringify(body), { status: 403 })) as unknown as typeof fetch;
  const vague = new BoatClient({ apiKey: "k", fetch: refuse({ code: "api_key_action_forbidden", message: "That action is not allowed here." }) });
  // The three refusals seen on 5–9 December, which did not say what was missing.
  await assert.rejects(vague.resume("bx_1"), /resume boat bx_1: HTTP 403 .*It needs the Boat permission sandbox\.update, which this key lacks; a Boat key made with the full-sandbox or admin preset/);
  await assert.rejects(vague.createScopedApiKey({ name: "x", actions: ["sandbox.read"] }), /It needs the Boat permission account\.admin, which this key lacks; a personal Boat admin key \(`boat api-key create --preset admin`/);
  assert.equal(boatPermission("POST", "/api-keys/ak_1/rotate").action, "account.admin");
  // An organization key is told it is the wrong kind of key.
  const org = new BoatClient({ apiKey: "k", fetch: refuse({ code: "api_key_org_forbidden", message: "An organization API key cannot read or change account settings." }) });
  await assert.rejects(org.createScopedApiKey({ name: "x", actions: [] }), /An organization Boat key cannot do this: it needs account\.admin, which only a personal Boat admin key/);
  // An action Boat names itself is the one reported.
  const named = new BoatClient({ apiKey: "k", fetch: refuse({ code: "api_key_action_forbidden", message: "This API key cannot perform snapshot.create." }) });
  await assert.rejects(named.saveSnapshot("bx_1", "img"), (e: BoatError) => e.permission?.action === "snapshot.create");
  assert.equal(refusedAction(JSON.stringify({ action: "network.write" })), "network.write");
  // Widening a boat's network is named as network.write, which only an admin key has.
  assert.deepEqual(boatPermission("POST", "/sandboxes", { network: { mode: "allow", allow: ["x"] } }).action, "sandbox.create and network.write");
  // Not a refusal: nothing is added.
  const missing = new BoatClient({ apiKey: "k", fetch: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch });
  await assert.rejects(missing.get("bx_1"), (e: BoatError) => e.permission === undefined && !/permission/.test(e.message));
});

test("a lead boat that cannot be given a launch key says which permission and which key", async () => {
  const config = defaultConfig("test-");
  config.packs.lead = { canLaunch: true };
  config.boat.source = "https://example.test/flotilla.git";
  const fake = fakeBoat({ keyAccount: PERSON, profileOwner: PERSON, proxyOn: [PERSON.id] });
  const refusing = (async (url: string | URL, init?: RequestInit) =>
    String(url).endsWith("/api-keys/scoped")
      ? new Response(JSON.stringify({ code: "api_key_org_forbidden", message: "An organization API key cannot read or change account settings." }), { status: 403 })
      : fake.fetchImpl(url, init)) as typeof fetch;
  const f = new Fleet(config, new BoatClient({ apiKey: "boat_org", fetch: refusing }), { ANTHROPIC_API_KEY: "sk-ant-real" }, async () => CATALOG);
  f.boatKey = "boat_org";
  f.pollMs = 1;
  const info = await f.launch({ name: "lead", agent: "claude", pack: "lead" });
  const w = info.warnings?.find((x) => /lead cannot launch boats/.test(x)) ?? "";
  assert.match(w, /An organization Boat key cannot do this: it needs account\.admin, which only a personal Boat admin key/);
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(JSON.stringify(create).includes("boat_org"), false, "the full key is never copied in strict mode");
});

// ---------- RYS-10041: a GitHub login for the boats a lead boat launches ----------

function leadConfig(): Config {
  const config = defaultConfig("test-");
  config.boat.source = "https://example.test/flotilla.git";
  config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "SAMPLE_GH_TOKEN" } } };
  config.packs.tree = { repos: ["acme/sample"], dir: "code", accounts: ["github"], canLaunch: true };
  return config;
}
const LEAD_ENV = { ANTHROPIC_API_KEY: "sk-ant-real", SAMPLE_GH_TOKEN: "github_pat_sample_only" };

test("strict mode: a lead boat holds the pack's GitHub token for its boats when GitHub says it reaches only the pack's repositories, and a child it launches signs in with it", async () => {
  const fake = fakeBoat({ keyAccount: PERSON, profileOwner: PERSON, proxyOn: [PERSON.id] });
  const f = fleet(fake, leadConfig(), LEAD_ENV);
  const asked: string[] = [];
  f.githubReach = async (token) => (asked.push(token), { repos: ["Acme/Sample"] });
  const info = await f.launch({ name: "lead", agent: "claude", pack: "tree" });
  assert.deepEqual(asked, ["github_pat_sample_only"]);
  assert.ok(info.warnings?.some((w) => /lead holds account github's GitHub token, which GitHub says reaches only acme\/sample/.test(w)), JSON.stringify(info.warnings));

  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(create.env[kitVar("github", "GH_TOKEN")], "github_pat_sample_only");
  assert.equal(create.env[KIT_BOAT_KEY], "boat_scoped_1", "a launch-scoped Boat key");
  const all = JSON.stringify({ env: create.env, files: create.files });
  assert.equal(all.includes("boat_full_admin"), false, "no full Boat key");
  assert.equal(all.includes("sk-ant-real"), false, "no model key");
  const kitConfig = JSON.parse(create.files.find((x: any) => x.path === ".config/flotilla/config.json").content) as Config;
  assert.equal(kitConfig.boat.aiProxy, true, "the GitHub token does not make the boat permissive");
  assert.deepEqual(kitConfig.accounts.github.env, { GH_TOKEN: { fromEnv: kitVar("github", "GH_TOKEN") } });
  assert.deepEqual(kitConfig.packs.tree.accounts, ["github"]);

  // On the lead boat: its flotilla launches a child with the kit, and the child gets the token and signs git in with it.
  const child = fakeBoat({ keyAccount: PERSON, profileOwner: PERSON });
  const onBoat = new Fleet(kitConfig, new BoatClient({ apiKey: "boat_scoped_1", fetch: child.fetchImpl }), { ...create.env }, async () => CATALOG);
  onBoat.pollMs = 1;
  await onBoat.launch({ name: "child", agent: "claude", pack: "tree" });
  const made = child.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(made.env.GH_TOKEN, "github_pat_sample_only");
  assert.equal(made.environment, "flotilla-anthropic", "its model key is Boat's proxy placeholder");
  assert.equal(JSON.stringify(made).includes("sk-ant-real"), false);
  assert.ok(child.calls.some((c) => c.path.endsWith("/commands") && /gh auth setup-git/.test(c.body.command)), "git is signed in to GitHub on the child");
});

test("strict mode: a GitHub token that reaches more than the pack's repositories stays off the lead boat, and the launch says why", async () => {
  const cases: [GitHubReach, RegExp][] = [
    [{ repos: ["acme/sample", "acme/payroll"] }, /reaches 1 other repository \(acme\/payroll\)/],
    [{ why: "is an OAuth login (such as `gh auth token`), which reaches every repository its user can" }, /is an OAuth login/],
  ];
  for (const [reach, why] of cases) {
    const fake = fakeBoat({ keyAccount: PERSON, profileOwner: PERSON, proxyOn: [PERSON.id] });
    const f = fleet(fake, leadConfig(), LEAD_ENV);
    f.githubReach = async () => reach;
    const info = await f.launch({ name: "lead", agent: "claude", pack: "tree" });
    const w = info.warnings?.find((x) => /the boats lead launches get no GitHub login/.test(x)) ?? "";
    assert.match(w, why);
    const create = fake.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
    assert.equal(create.env[kitVar("github", "GH_TOKEN")], undefined);
    const kitConfig = JSON.parse(create.files.find((x: any) => x.path === ".config/flotilla/config.json").content) as Config;
    assert.equal(kitConfig.accounts.github, undefined);
  }
});

test("permissive mode is unchanged: it copies the GitHub account without asking GitHub", async () => {
  const config = leadConfig();
  config.boat.launchMode = "permissive";
  const fake = fakeBoat({ keyAccount: PERSON, profileOwner: PERSON, proxyOn: [PERSON.id] });
  const f = fleet(fake, config, LEAD_ENV);
  f.githubReach = async () => assert.fail("not asked in permissive mode");
  await f.launch({ name: "lead", agent: "claude", pack: "tree" });
  const create = fake.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!.body;
  assert.equal(create.env[kitVar("github", "GH_TOKEN")], "github_pat_sample_only");
});

test("githubTokenReach asks GitHub which repositories a token reaches, and never counts a classic token or a login as limited", async () => {
  const seen: string[] = [];
  const gh = (rows: unknown, headers: Record<string, string> = {}) =>
    (async (url: string | URL) => (seen.push(String(url)), new Response(JSON.stringify(rows), { status: 200, headers }))) as unknown as typeof fetch;
  assert.deepEqual(await githubTokenReach("github_pat_x", gh([{ full_name: "acme/sample" }])), { repos: ["acme/sample"] });
  assert.match(seen.at(-1)!, /\/user\/repos\?per_page=100&page=1$/);
  assert.deepEqual(await githubTokenReach("ghs_x", gh({ repositories: [{ full_name: "acme/sample" }] })), { repos: ["acme/sample"] });
  assert.match(seen.at(-1)!, /\/installation\/repositories/);
  assert.match((await githubTokenReach("github_pat_x", gh([{ full_name: "acme/sample" }], { "x-oauth-scopes": "repo" })) as { why: string }).why, /classic token/);
  const before = seen.length;
  assert.match((await githubTokenReach("gho_x", gh([])) as { why: string }).why, /OAuth login/);
  assert.match((await githubTokenReach("ghp_x", gh([])) as { why: string }).why, /classic personal access token/);
  assert.equal(seen.length, before, "a token told by its prefix is not sent to GitHub");
  assert.deepEqual(reachWithin({ repos: ["ACME/sample"] }, ["acme/sample"]), { ok: true });
  assert.deepEqual(reachWithin({ repos: [] }, ["acme/sample"]), { ok: false, why: "reaches none of them" });
});

// ---------- RYS-10041: a launch at a commit its git address lacks fails loudly ----------

test("a lead boat at a commit its git address lacks is refused before any key or sandbox is made", async () => {
  const fake = fakeBoat({ keyAccount: PERSON, profileOwner: PERSON, proxyOn: [PERSON.id] });
  const f = fleet(fake, leadConfig(), LEAD_ENV);
  f.commitCheck = async () => "no";
  await assert.rejects(f.launch({ name: "lead", agent: "claude", pack: "tree" }), /lead was not launched: flotilla commit [0-9a-f]{12} is not on https:\/\/example\.test\/flotilla\.git, so a boat would install a different flotilla from there\. Push the commit/);
  assert.equal(fake.calls.some((c) => c.path === "/api-keys/scoped"), false);
  assert.equal(fake.calls.some((c) => c.path === "/sandboxes" && c.method === "POST"), false);
  // A boat that does not launch boats installs no flotilla, so nothing is asked.
  f.commitCheck = async () => assert.fail("not asked for a plain boat");
  await f.launch({ name: "plain", agent: "claude", pack: "none" });
});

test("when the boat finds the commit missing, the launch fails with its words, and the sandbox and launch key are removed", async () => {
  const said = "flotilla commit 0123456789ab is not on https://example.test/flotilla.git, so a boat would install a different flotilla from there. Push the commit (git push), or set boat.source to a git address that has it, then launch again";
  let installing = false;
  const fake = fakeBoat({
    keyAccount: PERSON,
    profileOwner: PERSON,
    proxyOn: [PERSON.id],
    execExit: (command) => {
      if (command.includes("cat > ~/.flotilla/step.sh")) installing = command.includes("git clone");
      return installing ? { exitCode: COMMIT_MISSING_EXIT, stdout: said } : { exitCode: 0, stdout: "" };
    },
  });
  const f = fleet(fake, leadConfig(), LEAD_ENV);
  f.githubReach = async () => ({ repos: ["acme/sample"] });
  await assert.rejects(f.launch({ name: "lead", agent: "claude", pack: "tree" }), new RegExp(`lead was not launched: ${escapeRegExp(said)}`));
  assert.equal(fake.boxes.size, 0, "the sandbox is deleted");
  assert.deepEqual(fake.revoked, ["sak_1"], "its launch key is revoked");
});

test("installFlotilla fails with its own exit code and leaves nothing installed when the commit is not at the address (real git and bash)", () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-install-"));
  try {
    const remote = join(dir, "remote.git");
    const work = join(dir, "work");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git(dir, "init", "-q", "--bare", remote);
    git(dir, "clone", "-q", remote, work);
    git(work, "commit", "-q", "--allow-empty", "-m", "pushed");
    git(work, "push", "-q", "origin", "HEAD:main");
    git(work, "commit", "-q", "--allow-empty", "-m", "not pushed");
    const unpushed = git(work, "rev-parse", "HEAD");
    const home = join(dir, "home");
    mkdirSync(home);
    const source = "https://example.test/acme/flotilla.git";
    // git reads the https address as the local bare repository; nothing leaves the machine.
    const env = { ...process.env, HOME: home, PATH: process.env.PATH, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`, GIT_CONFIG_VALUE_0: source };
    const script = installFlotilla(source, unpushed);
    assert.equal(script.includes("|| true"), false, "a missing commit is never let through");
    const r = spawnSync("bash", ["-c", script], { env, encoding: "utf8" });
    assert.equal(r.status, COMMIT_MISSING_EXIT, r.stderr);
    assert.match(r.stderr, new RegExp(`flotilla commit ${unpushed.slice(0, 12)} is not on ${escapeRegExp(source)}`));
    assert.equal(spawnSync("test", ["-e", join(home, ".flotilla/src")]).status, 1, "nothing half-installed is left");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("commitOnRemote tells a pushed commit from an unpushed one with git ls-remote (real git)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-remote-"));
  const saved = { count: process.env.GIT_CONFIG_COUNT, key: process.env.GIT_CONFIG_KEY_0, value: process.env.GIT_CONFIG_VALUE_0 };
  try {
    const remote = join(dir, "remote.git");
    const work = join(dir, "work");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git(dir, "init", "-q", "--bare", remote);
    git(dir, "clone", "-q", remote, work);
    git(work, "commit", "-q", "--allow-empty", "-m", "one");
    const first = git(work, "rev-parse", "HEAD");
    git(work, "commit", "-q", "--allow-empty", "-m", "two");
    const pushed = git(work, "rev-parse", "HEAD");
    git(work, "push", "-q", "origin", "HEAD:main");
    git(work, "tag", "-a", "v1", "-m", "v1");
    git(work, "push", "-q", "origin", "v1");
    git(work, "commit", "-q", "--allow-empty", "-m", "three");
    const unpushed = git(work, "rev-parse", "HEAD");
    const source = "https://example.test/acme/flotilla.git";
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`, GIT_CONFIG_VALUE_0: source });
    assert.equal(await commitOnRemote(source, pushed, work), "yes", "a branch head");
    assert.equal(await commitOnRemote(source, first, work), "yes", "in a branch's history");
    assert.equal(await commitOnRemote(source, unpushed, work), "no");
    // A branch pushed from elsewhere that this checkout has not fetched: it might hold the commit.
    const other = join(dir, "other");
    git(dir, "clone", "-q", remote, other);
    git(other, "commit", "-q", "--allow-empty", "-m", "elsewhere");
    git(other, "push", "-q", "origin", "HEAD:refs/heads/elsewhere");
    assert.equal(await commitOnRemote(source, unpushed, work), "unknown");
    assert.equal(await commitOnRemote("https://example.test/nothing-here.git", unpushed, work), "unknown", "an address that cannot be reached");
    assert.equal(await commitOnRemote("/tmp/not-a-safe-address", unpushed, work), "unknown");
  } finally {
    for (const [k, v] of [["GIT_CONFIG_COUNT", saved.count], ["GIT_CONFIG_KEY_0", saved.key], ["GIT_CONFIG_VALUE_0", saved.value]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the e2e key scan prints fingerprints of the boat's env and flotilla's files, never a secret (real node)", async () => {
  const { keyScan, fingerprint, scanSalt } = await import("../e2e/lib/checks.ts");
  const salt = scanSalt();
  const KEY_SCAN = keyScan(salt);
  const home = mkdtempSync(join(tmpdir(), "flotilla-scan-"));
  try {
    mkdirSync(join(home, ".config/flotilla"), { recursive: true });
    writeFileSync(join(home, ".config/flotilla/config.json"), JSON.stringify({ accounts: { a: { env: { K: { fromEnv: "boat_in_a_file_0123456789" } } } } }));
    const r = spawnSync("bash", ["-c", KEY_SCAN], { env: { PATH: process.env.PATH, HOME: home, SECRET_ONE: "sk-ant-secret-0123456789" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const prints = r.stdout.trim().split("\n");
    assert.ok(prints.includes(fingerprint("sk-ant-secret-0123456789", salt)), "an env value");
    assert.ok(prints.includes(fingerprint("boat_in_a_file_0123456789", salt)), "a word in flotilla's config");
    assert.equal(r.stdout.includes("sk-ant-secret"), false);
    assert.equal(KEY_SCAN.includes("sk-ant"), false);
    assert.throws(() => keyScan("x'; rm -rf ~; '"), /salt must be hex/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
