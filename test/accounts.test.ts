import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addAccount, checkAccount, claudeConfigDirs, defaultStore, fileStore, findKind, installLink, linuxKeyring, macKeychain, removeAccount, windowsStore, type RunSync, type SecretStore } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, loadConfig, type Config } from "../src/config.ts";
import { expandHome, type SecretRef } from "../src/env.ts";
import { Fleet } from "../src/fleet.ts";
import { ensureConfig } from "../src/setup.ts";
import { serveUi } from "../src/ui/server.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));

/** A store that keeps secrets in memory and says where with a fromFile reference. */
function memoryStore() {
  const kept = new Map<string, string>();
  const store: SecretStore = {
    put: (account, variable, value) => (kept.set(`mem/${account}.${variable}`, value), { fromFile: `mem/${account}.${variable}` }),
    drop: (ref) => void ("fromFile" in ref && kept.delete(ref.fromFile)),
  };
  return { kept, store };
}

test("a kind of account is found by its id or a word in it", () => {
  assert.equal(findKind("openai")!.id, "openai-api-key");
  assert.equal(findKind("claude")!.id, "claude-subscription");
  assert.equal(findKind("anthropic")!.id, "anthropic-api-key");
  assert.equal(findKind("gemini")!.id, "gemini-api-key");
  assert.equal(findKind("google")!.id, "gemini-api-key");
  assert.equal(findKind("claude-subscription")!.id, "claude-subscription");
  assert.equal(findKind("nope"), undefined);
});

test("adding an account keeps the secret in the store and only its place in the config", () => {
  const config = defaultConfig();
  const { kept, store } = memoryStore();
  const account = addAccount(config, { name: "work-gemini", kind: findKind("gemini"), secret: "  g-secret\n" }, store);
  const ref = { fromFile: "mem/work-gemini.GEMINI_API_KEY" };
  assert.deepEqual(account, { vendor: "google", env: { GEMINI_API_KEY: ref, GOOGLE_GENERATIVE_AI_API_KEY: ref } });
  assert.equal(kept.get(ref.fromFile), "g-secret");
  assert.equal(JSON.stringify(config).includes("g-secret"), false);

  addAccount(config, { name: "gh", variables: ["GH_TOKEN"], ref: { fromEnv: "MY_GH" }, note: "bot" }, store);
  assert.deepEqual(config.accounts.gh, { vendor: "other", env: { GH_TOKEN: { fromEnv: "MY_GH" } }, note: "bot" });
  addAccount(config, { name: "max", kind: findKind("claude"), secret: "tok", claudeConfigDir: "~/.claude-max" }, store);
  assert.equal(config.accounts.max.claudeConfigDir, "~/.claude-max");
});

test("an account that cannot be added says why, and nothing is kept", () => {
  const config = defaultConfig();
  const { kept, store } = memoryStore();
  const add = (a: Parameters<typeof addAccount>[1]) => () => addAccount(config, a, store);
  assert.throws(add({ name: "Bad Name", kind: findKind("openai"), secret: "s" }), /lower-case letters, digits and dashes/);
  assert.throws(add({ name: "anthropic", kind: findKind("anthropic"), secret: "s" }), /an account named anthropic exists/);
  assert.throws(add({ name: "x", secret: "s" }), /needs a kind, or the name of the variable/);
  assert.throws(add({ name: "x", variables: ["NOT A VAR"], secret: "s" }), /is not a variable name/);
  assert.throws(add({ name: "x", kind: findKind("openai") }), /needs its secret, or where the secret is/);
  assert.throws(add({ name: "x", kind: findKind("openai"), secret: "s", ref: { fromEnv: "E" } }), /and not both/);
  assert.throws(add({ name: "x", kind: findKind("openai"), secret: "   " }), /the secret is empty/);
  assert.equal(kept.size, 0);
  assert.equal("x" in config.accounts, false);
});

test("removing an account drops its secret and takes it out of presets and the coordinator", () => {
  const config: Config = { ...defaultConfig(), coordinator: { account: "second" } };
  const { kept, store } = memoryStore();
  addAccount(config, { name: "second", kind: findKind("anthropic"), secret: "s2" }, store);
  config.agents.both = { harness: "claude", accounts: ["anthropic", "second"] };
  config.packs.p = { accounts: ["second"] };
  assert.deepEqual(removeAccount(config, "second", store), ["both"]);
  assert.equal(kept.size, 0);
  assert.deepEqual(config.agents.both.accounts, ["anthropic"]);
  assert.deepEqual(config.packs.p.accounts, []);
  assert.equal(config.coordinator!.account, undefined);
  assert.throws(() => removeAccount(config, "second", store), /no account named second/);
});

test("the file store writes a file only its owner can read, and drops only its own", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-secrets-")), "secrets");
  const store = fileStore(dir);
  const ref = store.put("work", "OPENAI_API_KEY", "sk-test") as { fromFile: string };
  assert.equal(readFileSync(ref.fromFile, "utf8"), "sk-test\n");
  assert.equal(statSync(ref.fromFile).mode & 0o777, 0o600);
  const outside = join(dir, "..", "keep");
  store.put("x", "Y", "z");
  store.drop({ fromFile: outside });
  store.drop({ fromEnv: "E" });
  store.drop(ref);
  assert.equal(existsSync(ref.fromFile), false);
  assert.equal(existsSync(join(dir, "x.Y")), true);
});

test("checking an account reads its secret, and asks the vendor only where that is free", async () => {
  const config = defaultConfig();
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const answer = (status: number) => (async (url: string, init: RequestInit) => (seen.push({ url, headers: init.headers as Record<string, string> }), new Response("{}", { status }))) as unknown as typeof fetch;

  const ok = await checkAccount("anthropic", config.accounts.anthropic, () => ({ ANTHROPIC_API_KEY: "sk-a" }), answer(200));
  assert.deepEqual(ok, { name: "anthropic", is: "Anthropic API key", ok: true, detail: "key accepted" });
  assert.equal(seen[0].url, "https://api.anthropic.com/v1/models?limit=1");
  assert.equal(seen[0].headers["x-api-key"], "sk-a");

  const refused = await checkAccount("openai", config.accounts.openai, () => ({ OPENAI_API_KEY: "sk-o" }), answer(401));
  assert.deepEqual([refused.ok, refused.detail], [false, "api.openai.com answered 401: the key is not accepted"]);

  const missing = await checkAccount("google", config.accounts.google, () => {
    throw new Error("GEMINI_API_KEY is not set");
  }, answer(200));
  assert.deepEqual([missing.ok, missing.detail], [false, "GEMINI_API_KEY is not set"]);

  const down = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  assert.match((await checkAccount("openai", config.accounts.openai, () => ({ OPENAI_API_KEY: "k" }), down)).detail, /could not reach api.openai.com: offline/);

  // A subscription token and an unknown variable are found, and sent nowhere.
  const before = seen.length;
  const plan = await checkAccount("max", { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: { fromEnv: "T" } } }, () => ({ CLAUDE_CODE_OAUTH_TOKEN: "t" }), answer(500));
  assert.deepEqual([plan.ok, plan.detail], [true, "token found (not sent anywhere to check)"]);
  const other = await checkAccount("npm", { vendor: "other", env: { NPM_TOKEN: { fromEnv: "N" } } }, () => ({ NPM_TOKEN: "n" }), answer(500));
  assert.deepEqual([other.is, other.ok, other.detail], ["NPM_TOKEN", true, "secret found (no free check for this kind)"]);
  assert.equal(seen.length, before);
});

test("Claude Code config directories are the ones named .claude or .claude-something", () => {
  assert.deepEqual(claudeConfigDirs("/home/u", () => [".claude-work", ".claudeX", ".claude", ".config", ".claude-plan"]), ["~/.claude", "~/.claude-plan", "~/.claude-work"]);
});

/** A fleet with a config and a catalog, for the page's account and catalog routes. */
function pageFleet() {
  const config = { ...defaultConfig(), accounts: { anthropic: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "A" } as SecretRef } } } };
  const launched: any[] = [];
  const fleet = {
    config,
    hooks: {},
    catalog: async () => CATALOG,
    accountEnv: (names: string[]) => Object.fromEntries(names.flatMap((n) => Object.keys(config.accounts[n as keyof typeof config.accounts].env).map((k) => [k, "secret"]))),
    accountProblem: () => undefined,
    list: async () => [],
    freeName: async (stem: string) => `${stem}-free`,
    // A launch is held until the test lets it finish or fail, the way a real one takes a minute.
    check: async (o: any) => {
      if (o.model === "nope") throw new Error("no harness has a model matching \"nope\"");
      return { plan: { harness: o.harness, model: o.model }, accounts: o.accounts ?? [] };
    },
    launch: async (o: any) => {
      launched.push(o);
      await new Promise<void>((resolve, reject) => (gate = { resolve, reject }));
      boats.push({ id: "bx", name: o.name, state: "idle", harness: o.harness, model: o.model, accounts: o.accounts ?? [] });
      return { name: o.name, id: "bx", state: "idle", harness: o.harness, model: o.model, accounts: o.accounts ?? [], warnings: ["its relay is off"] };
    },
  };
  let gate: { resolve(): void; reject(e: Error): void } | undefined;
  const boats: any[] = [];
  fleet.list = async () => boats as any;
  return { fleet: fleet as unknown as Fleet, config, launched, finish: () => gate!.resolve(), fail: (m: string) => gate!.reject(new Error(m)) };
}

test("the page's catalog, account and launch routes", async () => {
  const { fleet, config, launched, finish, fail } = pageFleet();
  const tick = () => new Promise((r) => setTimeout(r, 15));
  const boatList = async () => ((await (await fetch(`${ui.url}/api/boats`, { headers: { "x-flotilla": ui.token } })).json()) as any[]).map((b) => [b.name, b.state, b.error ?? b.warnings?.[0] ?? null]);
  const { kept, store } = memoryStore();
  const saved: Config[] = [];
  const ui = await serveUi(fleet, { port: 0, saveConfig: (c) => saved.push(structuredClone(c)), secrets: store });
  const post = async (path: string, body: unknown) => {
    const res = await fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": ui.token }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  try {
    const catalog = (await (await fetch(`${ui.url}/api/catalog`, { headers: { "x-flotilla": ui.token } })).json()) as any;
    assert.deepEqual(catalog.harnesses.filter((h: any) => h.default).map((h: any) => h.id), ["claude", "pi"]);
    assert.deepEqual(catalog.accounts, [{ name: "anthropic", label: "Anthropic API key", vendor: "anthropic", billing: "key", ready: true }]);
    assert.equal(catalog.kinds[1].id, "claude-subscription");
    assert.deepEqual(catalog.kinds.filter((k: any) => k.onThisMachine).map((k: any) => k.id), []);
    assert.deepEqual([catalog.packs, catalog.defaultPack, catalog.boat], [[], null, { type: "large", ttlMinutes: 120, network: "allow" }]);
    assert.equal("env" in catalog.kinds[0], false);

    assert.equal((await post("/api/accounts", { name: "grok", kind: "nope", secret: "s" })).status, 400);
    assert.match((await post("/api/accounts", { name: "anthropic", kind: "anthropic", secret: "s" })).body.error, /exists/);
    const added = await post("/api/accounts", { name: "team-mistral", kind: "mistral", secret: "m-secret" });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.check, { name: "team-mistral", is: "Mistral API key", ok: true, detail: "secret found (no free check for this kind)" });
    assert.deepEqual(added.body.harnesses.filter((h: any) => h.default).map((h: any) => h.id), ["claude", "mistral", "pi"]);
    assert.equal(kept.get("mem/team-mistral.MISTRAL_API_KEY"), "m-secret");
    assert.equal(JSON.stringify(saved.at(-1)).includes("m-secret"), false);
    assert.deepEqual(saved.at(-1)!.accounts["team-mistral"].env, { MISTRAL_API_KEY: { fromFile: "mem/team-mistral.MISTRAL_API_KEY" } });

    // A launch with no name is named after its model. The page is answered at once, and the list shows the boat coming up.
    const boat = await post("/api/boats", { harness: "mistral", model: "mistral-large-4", accounts: ["team-mistral"] });
    assert.deepEqual([boat.status, boat.body.boat, boat.body.launching, boat.body.accounts], [202, "mistral-large-4-free", true, ["team-mistral"]]);
    assert.equal(launched[0].name, "mistral-large-4-free");
    assert.deepEqual(await boatList(), [["mistral-large-4-free", "launching", null]]);
    assert.equal((await post("/api/boats", { name: "mistral-large-4-free", harness: "mistral", model: "mistral-large-4" })).status, 409);
    finish();
    await tick();
    assert.deepEqual(await boatList(), [["mistral-large-4-free", "idle", "its relay is off"]]);

    // What a launch would refuse is refused before anything starts; one that fails later stays in the list saying why.
    const refused = await post("/api/boats", { name: "x", harness: "mistral", model: "nope" });
    assert.deepEqual([refused.status, refused.body.error, launched.length], [400, 'no harness has a model matching "nope"', 1]);
    assert.equal((await post("/api/boats", { name: "doomed", harness: "mistral", model: "mistral-large-4" })).status, 202);
    fail("Boat has no machine free");
    await tick();
    assert.deepEqual((await boatList()).find((b) => b[0] === "doomed"), ["doomed", "failed", "Boat has no machine free"]);
    assert.deepEqual((await post("/api/boats/doomed/stop", {})).body, { stopped: "doomed" });
    assert.equal((await boatList()).some((b) => b[0] === "doomed"), false);

    const removed = await post("/api/accounts/team-mistral/remove", {});
    assert.deepEqual([removed.body.removed, removed.body.accounts.length, kept.size], ["team-mistral", 1, 0]);
    assert.equal("team-mistral" in config.accounts, false);
    assert.equal((await post("/api/accounts/team-mistral/remove", {})).status, 400);
  } finally {
    await ui.close();
  }
});

test("macKeychain passes the secret on stdin and drops only its own references", () => {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  const run: RunSync = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    return { status: 0, stdout: "", stderr: "" };
  };
  const store = macKeychain(run);
  const ref = store.put("work", "OPENAI_API_KEY", "sk-secret");
  assert.deepEqual(ref, { fromCommand: "security find-generic-password -s flotilla:work:OPENAI_API_KEY -w" });
  assert.equal(calls[0].cmd, "security");
  assert.deepEqual(calls[0].args, ["-i"]);
  assert.match(calls[0].input!, /-s "flotilla:work:OPENAI_API_KEY" -w "sk-secret"/);
  assert.throws(() => store.put("work", "OPENAI_API_KEY", 'bad "quote"'), /space, a quote or a backslash/);

  store.drop({ fromCommand: "echo other" });
  assert.equal(calls.length, 1);
  store.drop(ref);
  assert.deepEqual(calls[1], { cmd: "security", args: ["delete-generic-password", "-s", "flotilla:work:OPENAI_API_KEY"], input: undefined });
});

test("linuxKeyring stores via secret-tool on stdin and clears only its own references", () => {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  const run: RunSync = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    return { status: 0, stdout: "", stderr: "" };
  };
  const store = linuxKeyring(run);
  const ref = store.put("work-oai", "OPENAI_API_KEY", "sk-with space & \"quote\"");
  assert.deepEqual(ref, { fromCommand: "secret-tool lookup service flotilla account work-oai variable OPENAI_API_KEY" });
  assert.deepEqual(calls[0], {
    cmd: "secret-tool",
    args: ["store", "--label", "flotilla work-oai OPENAI_API_KEY", "service", "flotilla", "account", "work-oai", "variable", "OPENAI_API_KEY"],
    input: 'sk-with space & "quote"',
  });
  store.drop({ fromCommand: "secret-tool lookup other foo" });
  assert.equal(calls.length, 1);
  store.drop(ref);
  assert.deepEqual(calls[1], {
    cmd: "secret-tool",
    args: ["clear", "service", "flotilla", "account", "work-oai", "variable", "OPENAI_API_KEY"],
    input: undefined,
  });
});

test("windowsStore encrypts via PowerShell DPAPI on stdin and drops only files in its directory", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-win's-")), "secrets");
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  const run: RunSync = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    return { status: 0, stdout: "01000000d08c9ddf0115d1118c7a\n", stderr: "" };
  };
  const store = windowsStore(dir, run);
  const ref = store.put("work", "OPENAI_API_KEY", "sk-win-secret") as { fromCommand: string };
  assert.equal(calls[0].cmd, "powershell");
  assert.equal(calls[0].input, "sk-win-secret");
  const file = join(dir, "work.OPENAI_API_KEY.dpapi");
  assert.equal(readFileSync(file, "utf8"), "01000000d08c9ddf0115d1118c7a\n");
  assert.equal(ref.fromCommand.includes("sk-win-secret"), false);
  // Single quotes in paths are escaped for PowerShell single-quoted literals.
  assert.match(ref.fromCommand, /flotilla-win''s-/);

  // Drop refuses paths outside its directory and removes its own encrypted file.
  const outside = join(dir, "..", "other.dpapi");
  store.drop({ fromCommand: `powershell -NoProfile -NonInteractive -Command "[Net.NetworkCredential]::new('', (ConvertTo-SecureString (Get-Content -Raw -LiteralPath '${outside.replaceAll("'", "''")}').Trim())).Password"` });
  assert.equal(existsSync(file), true);
  store.drop(ref);
  assert.equal(existsSync(file), false);
});

test("defaultStore selects the OS secret store when reachable and falls back to fileStore", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-default-store-")), "secrets");
  const okRun: RunSync = () => ({ status: 0, stdout: "encrypted\n", stderr: "" });
  const failRun: RunSync = () => ({ status: 1, stdout: "", stderr: "unavailable" });

  // macOS: keychain when security works, fileStore otherwise.
  const macOk = defaultStore({ platform: "darwin", dir, run: okRun });
  assert.equal(macOk.label, "your macOS login keychain");
  assert.ok("fromCommand" in macOk.put("a", "K", "val"));
  const macFallback = defaultStore({ platform: "darwin", dir, run: failRun });
  assert.equal(macFallback.label, "a file only you can read");
  const fileRef = macFallback.put("a", "K", "val");
  assert.ok("fromFile" in fileRef);
  // Even when macKeychain is active, drop cleans up a file-backed secret too.
  macOk.drop(fileRef);
  assert.equal(existsSync((fileRef as { fromFile: string }).fromFile), false);

  // Linux: secret-tool when DBUS_SESSION_BUS_ADDRESS is set and probe succeeds, fileStore when headless.
  const linuxOk = defaultStore({ platform: "linux", dir, env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, run: okRun });
  assert.equal(linuxOk.label, "your system keyring");
  assert.ok("fromCommand" in linuxOk.put("a", "K", "val"));
  const linuxHeadless = defaultStore({ platform: "linux", dir, env: {}, run: okRun });
  assert.equal(linuxHeadless.label, "a file only you can read");
  const linuxNoTool = defaultStore({ platform: "linux", dir, env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" }, run: failRun });
  assert.equal(linuxNoTool.label, "a file only you can read");

  // Windows: DPAPI when powershell works, fileStore otherwise.
  const winOk = defaultStore({ platform: "win32", dir, run: okRun });
  assert.equal(winOk.label, "your Windows user credential store");
  const winRef = winOk.put("b", "K", "val");
  assert.ok("fromCommand" in winRef);
  winOk.drop(winRef);
  const winFallback = defaultStore({ platform: "win32", dir, run: failRun });
  assert.equal(winFallback.label, "a file only you can read");
});

test("installLink creates a symlink on POSIX and a .cmd shim on Windows", () => {
  const root = mkdtempSync(join(tmpdir(), "flotilla-install-"));
  const target = join(root, "bin", "flotilla.mjs");
  const posixDir = join(root, "posix-bin");
  const p = installLink(target, posixDir, { platform: "linux", pathEnv: `/usr/bin:${posixDir}` });
  assert.deepEqual(p, { link: join(posixDir, "flotilla"), onPath: true });
  assert.equal(lstatSync(p.link).isSymbolicLink(), true);
  assert.equal(readlinkSync(p.link), target);

  const winDir = join(root, "win-bin");
  const w = installLink(target, winDir, { platform: "win32", pathEnv: `C:\\Windows;${winDir.toUpperCase()}` });
  assert.deepEqual(w, { link: join(winDir, "flotilla.cmd"), onPath: true });
  assert.match(readFileSync(w.link, "utf8"), new RegExp(`node "${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" %\\*`));
});

test("ensureConfig writes clean defaults with no personal prefix, env files, packs, or coordinator", () => {
  const path = join(mkdtempSync(join(tmpdir(), "flotilla-fresh-")), "config.json");
  const cfg = ensureConfig(path);
  assert.equal(cfg.boat.namePrefix, "");
  assert.deepEqual(cfg.envFiles, []);
  assert.deepEqual(cfg.packs, {});
  assert.equal(cfg.defaultPack, undefined);
  assert.equal(cfg.coordinator, undefined);
  assert.deepEqual(Object.keys(cfg.accounts).sort(), ["anthropic", "google", "openai"]);
  assert.deepEqual(loadConfig(path), cfg);
  assert.equal(expandHome("~\\sub"), join(expandHome("~"), "sub"));
});

test("a fresh machine with only a Boat key and one model key runs the page and fleet cleanly", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "flotilla-one-key-")), "config.json");
  const cfg = ensureConfig(path);
  const fakeBoatFetch = (async () => new Response(JSON.stringify({ sandboxes: [], pageInfo: { hasMore: false } }), { status: 200 })) as unknown as typeof fetch;
  // Works even when the single model key is OpenAI (not Anthropic).
  const fleet = new Fleet(cfg, new BoatClient({ apiKey: "boat-k", fetch: fakeBoatFetch }), { OPENAI_API_KEY: "sk-oai" }, async () => CATALOG);
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {} });
  try {
    const boats = (await (await fetch(`${ui.url}/api/boats`, { headers: { "x-flotilla": ui.token } })).json()) as unknown[];
    assert.deepEqual(boats, []);
    const catalog = (await (await fetch(`${ui.url}/api/catalog`, { headers: { "x-flotilla": ui.token } })).json()) as any;
    assert.equal(catalog.accounts.find((a: any) => a.name === "openai").ready, true);
    assert.equal(catalog.accounts.find((a: any) => a.name === "anthropic").ready, false);
    assert.ok(catalog.harnesses.find((h: any) => h.id === "codex").default);
    const coords = (await (await fetch(`${ui.url}/api/coordinators`, { headers: { "x-flotilla": ui.token } })).json()) as any;
    assert.equal(coords.coordinators.length, 1);
  } finally {
    await ui.close();
  }
});

test("a GitHub account on a classic token says its scopes, and warns when they reach the organization's admin or deletion", async () => {
  const github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "GH_TOKEN" } } };
  const classic = (scopes: string) =>
    (async () => new Response(JSON.stringify({ login: "octo" }), { status: 200, headers: { "x-oauth-scopes": scopes } })) as unknown as typeof fetch;

  const admin = await checkAccount("github", github, () => ({ GH_TOKEN: "t" }), classic("admin:org, delete_repo, repo, workflow"));
  assert.equal(admin.ok, true);
  assert.match(admin.detail, /^signed in to GitHub as octo \(classic token: admin:org, delete_repo, repo, workflow\)/);
  assert.match(admin.warning ?? "", /admin:org, delete_repo/);
  assert.match(admin.warning ?? "", /fine-grained/);

  const repoOnly = await checkAccount("github", github, () => ({ GH_TOKEN: "t" }), classic("repo"));
  assert.equal(repoOnly.detail, "signed in to GitHub as octo (classic token: repo)");
  assert.equal(repoOnly.warning, undefined);

  const fineGrained = (async () => new Response(JSON.stringify({ login: "octo" }), { status: 200 })) as unknown as typeof fetch;
  const fg = await checkAccount("github", github, () => ({ GH_TOKEN: "t" }), fineGrained);
  assert.equal(fg.detail, "signed in to GitHub as octo");
  assert.equal(fg.warning, undefined);
});
