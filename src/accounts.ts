// Adding, checking and removing accounts. A secret a person hands over goes to
// the OS secret store (macOS Keychain, Linux Secret Service via secret-tool, or
// Windows DPAPI), falling back to a 0600 file when no store is available; the
// config keeps only where it is.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CREDENTIALS, describeAccount, kindsOf, type CredentialKind } from "./catalog.ts";
import { BoatClient, BoatError, type CredentialProfile } from "./boat.ts";
import { CONFIG_PATH, type Account, type Config } from "./config.ts";
import type { SecretRef } from "./env.ts";
import { findRysticAccount } from "./simulators.ts";

export const BOAT_AI_PROXY_REF: SecretRef = { fromEnv: "BOAT_AI_PROXY" };

export const ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVICE_PREFIX = "flotilla:";
const serviceOf = (account: string, variable: string) => `${SERVICE_PREFIX}${account}:${variable}`;

function assertSafeKey(account: string, variable: string): void {
  if (!ACCOUNT_NAME_RE.test(account)) throw new Error(`an account name is lower-case letters, digits and dashes, at most 40: ${JSON.stringify(account)}`);
  if (!VAR_NAME_RE.test(variable)) throw new Error(`${JSON.stringify(variable)} is not a variable name`);
}

/** Finds a credential kind by its id, or by a word in it: "claude", "openai", "gemini". */
export function findKind(word: string): CredentialKind | undefined {
  const w = word.toLowerCase();
  const exact = CREDENTIALS.find((k) => k.id === w);
  if (exact) return exact;
  if (w === "claude" || w === "subscription" || w === "max" || w === "pro") return CREDENTIALS.find((k) => k.id === "claude-subscription");
  if (w === "google") return CREDENTIALS.find((k) => k.id === "gemini-api-key");
  if (w === "gh") return CREDENTIALS.find((k) => k.id === "github-token");
  if (w === "rystic-api-key" || w === "rystic-token") return CREDENTIALS.find((k) => k.id === "rystic");
  if (w === "linear-token") return CREDENTIALS.find((k) => k.id === "linear-api-key");
  if (w === "sentry-auth-token" || w === "sentry-token") return CREDENTIALS.find((k) => k.id === "sentry");
  if (w === "vercel-token") return CREDENTIALS.find((k) => k.id === "vercel");
  const hits = CREDENTIALS.filter((k) => k.id.split("-").includes(w) || k.vendor === w);
  return hits.length === 1 ? hits[0] : hits.find((k) => k.billing === "key" && k.vendor === w);
}

export interface SecretStore {
  /** Short description of where secrets are kept, shown after storing one. */
  readonly label?: string;
  /** Keeps a secret and returns where the config should say it is. */
  put(account: string, variable: string, value: string): SecretRef;
  /** Drops what `put` kept for this reference; other references are left alone. */
  drop(ref: SecretRef): void;
}

export type RunSync = (
  command: string,
  args: string[],
  opts?: { input?: string; encoding: "utf8"; timeout?: number },
) => { status: number | null; stdout: string; stderr: string; error?: Error };

const runSync: RunSync = (command, args, opts) => spawnSync(command, args, opts ?? { encoding: "utf8" });

/** The macOS login keychain. The secret travels on stdin, never in a command line. */
export function macKeychain(run: RunSync = runSync): SecretStore {
  return {
    label: "your macOS login keychain",
    put(account, variable, value) {
      assertSafeKey(account, variable);
      if (!/^[\x21-\x7e]+$/.test(value) || /["\\]/.test(value)) throw new Error("the secret has a space, a quote or a backslash in it; keep it somewhere yourself and name it with --from-env, --from-file or --from-command");
      const service = serviceOf(account, variable);
      const user = userInfo().username.replace(/["\\\r\n]/g, "");
      const r = run("security", ["-i"], { input: `add-generic-password -U -a "${user}" -s "${service}" -w "${value}"\n`, encoding: "utf8" });
      if (r.error || r.status !== 0) throw new Error(`the keychain refused the secret: ${(r.stderr || r.stdout || r.error?.message || "unknown error").trim()}`);
      return { fromCommand: `security find-generic-password -s ${service} -w` };
    },
    drop(ref) {
      const m = "fromCommand" in ref ? /^security find-generic-password -s (flotilla:[a-z0-9-]+:[A-Za-z0-9_]+) -w$/.exec(ref.fromCommand) : null;
      if (m) run("security", ["delete-generic-password", "-s", m[1]], { encoding: "utf8" });
    },
  };
}

export const keychain: SecretStore = macKeychain();

/** Linux Secret Service (GNOME Keyring / KWallet) via `secret-tool`. The secret travels on stdin. */
export function linuxKeyring(run: RunSync = runSync): SecretStore {
  return {
    label: "your system keyring",
    put(account, variable, value) {
      assertSafeKey(account, variable);
      const r = run("secret-tool", ["store", "--label", `flotilla ${account} ${variable}`, "service", "flotilla", "account", account, "variable", variable], { input: value, encoding: "utf8" });
      if (r.error || r.status !== 0) throw new Error(`the system keyring refused the secret: ${(r.stderr || r.stdout || r.error?.message || "unknown error").trim()}`);
      return { fromCommand: `secret-tool lookup service flotilla account ${account} variable ${variable}` };
    },
    drop(ref) {
      const m = "fromCommand" in ref ? /^secret-tool lookup service flotilla account ([a-z0-9-]+) variable ([A-Za-z0-9_]+)$/.exec(ref.fromCommand) : null;
      if (m) run("secret-tool", ["clear", "service", "flotilla", "account", m[1], "variable", m[2]], { encoding: "utf8" });
    },
  };
}

const WIN_DPAPI_RE = /^powershell -NoProfile -NonInteractive -Command "\[Net\.NetworkCredential\]::new\('', \(ConvertTo-SecureString \(Get-Content -Raw -LiteralPath '((?:[^']|'')+)'\)\.Trim\(\)\)\)\.Password"$/;

/** Windows per-user DPAPI encryption via PowerShell; only the current Windows user can decrypt. */
export function windowsStore(dir = join(dirname(CONFIG_PATH), "secrets"), run: RunSync = runSync): SecretStore {
  return {
    label: "your Windows user credential store",
    put(account, variable, value) {
      assertSafeKey(account, variable);
      const path = join(dir, `${account}.${variable}.dpapi`);
      if (/["%\r\n]/.test(path)) throw new Error("the secrets path has a character cmd.exe cannot quote; pass --from-env or --from-file");
      const r = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$s = [Console]::In.ReadToEnd(); ConvertTo-SecureString $s -AsPlainText -Force | ConvertFrom-SecureString"], { input: value, encoding: "utf8" });
      const encrypted = r.stdout?.trim();
      if (r.error || r.status !== 0 || !encrypted) throw new Error(`the Windows credential store refused the secret: ${(r.stderr || r.stdout || r.error?.message || "unknown error").trim()}`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, encrypted + "\n", { mode: 0o600 });
      const psPath = path.replaceAll("'", "''");
      return { fromCommand: `powershell -NoProfile -NonInteractive -Command "[Net.NetworkCredential]::new('', (ConvertTo-SecureString (Get-Content -Raw -LiteralPath '${psPath}').Trim())).Password"` };
    },
    drop(ref) {
      const m = "fromCommand" in ref ? WIN_DPAPI_RE.exec(ref.fromCommand) : null;
      if (!m) return;
      const filePath = m[1].replaceAll("''", "'");
      if (resolve(dirname(filePath)) === resolve(dir)) rmSync(filePath, { force: true });
    },
  };
}

/** Files only their owner can read, for machines with no OS secret store. */
export function fileStore(dir = join(dirname(CONFIG_PATH), "secrets")): SecretStore {
  return {
    label: "a file only you can read",
    put(account, variable, value) {
      assertSafeKey(account, variable);
      const path = join(dir, `${account}.${variable}`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, value + "\n", { mode: 0o600 });
      chmodSync(path, 0o600);
      return { fromFile: path };
    },
    drop(ref) {
      if ("fromFile" in ref && resolve(dirname(ref.fromFile)) === resolve(dir)) rmSync(ref.fromFile, { force: true });
    },
  };
}

export interface StoreOptions {
  platform?: NodeJS.Platform;
  dir?: string;
  env?: Record<string, string | undefined>;
  run?: RunSync;
}

/** Picks the best secret store on this machine: OS keyring when reachable, else a 0600 file. */
export function defaultStore(opts: StoreOptions = {}): SecretStore {
  const platform = opts.platform ?? process.platform;
  const dir = opts.dir ?? join(dirname(CONFIG_PATH), "secrets");
  const env = opts.env ?? process.env;
  const run = opts.run ?? runSync;
  const files = fileStore(dir);
  let primary: SecretStore = files;
  let native: SecretStore | undefined;

  if (platform === "darwin") {
    native = macKeychain(run);
    const probe = run("security", ["default-keychain"], { encoding: "utf8", timeout: 2000 });
    if (!probe.error && probe.status === 0) primary = native;
  } else if (platform === "linux") {
    native = linuxKeyring(run);
    if (env.DBUS_SESSION_BUS_ADDRESS) {
      const probe = run("secret-tool", ["search", "service", "flotilla-probe"], { encoding: "utf8", timeout: 2000 });
      if (!probe.error && probe.status === 0) primary = native;
    }
  } else if (platform === "win32") {
    native = windowsStore(dir, run);
    const probe = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", "1"], { encoding: "utf8", timeout: 3000 });
    if (!probe.error && probe.status === 0) primary = native;
  }

  // Drop checks both the OS store and the file store, so an account stored when a
  // keyring was (or was not) reachable still cleans up cleanly.
  const cleaners = native ? [native, files] : [files];
  return {
    label: primary.label,
    put: (account, variable, value) => primary.put(account, variable, value),
    drop: (ref) => {
      for (const s of cleaners) s.drop(ref);
    },
  };
}

export interface NewAccount {
  name: string;
  /** A known kind of credential, or the variables to set on a boat for anything else. */
  kind?: CredentialKind;
  variables?: string[];
  vendor?: string;
  /** The secret itself, to be kept by the store… */
  secret?: string;
  /** …or where it already is. */
  ref?: SecretRef;
  /** Or a Boat credential profile that holds the credential on Boat's side. */
  boatProfile?: string;
  /** When true, replaces an existing account of the same name (dropping any prior stored secret). */
  replace?: boolean;
  claudeConfigDir?: string;
  note?: string;
}

/** Suggests an unused account name from a kind or variable name (e.g. "anthropic", "openai-2"). */
export function suggestAccountName(
  config: Pick<Config, "accounts">,
  kind?: CredentialKind,
  variables?: string[],
  fallback = "account",
): string {
  const taken = (n: string) => n in config.accounts;
  const rawStem =
    kind?.id === "claude-subscription"
      ? "claude-plan"
      : (kind?.vendor ?? variables?.[0]?.toLowerCase().replace(/_?(api_?)?(key|token)$/, "").replaceAll("_", "-")) || fallback;
  const stem = rawStem.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 34) || fallback;
  let suggestion = stem;
  for (let n = 2; taken(suggestion); n++) suggestion = `${stem}-${n}`;
  return suggestion;
}

/** Adds an account to the config, keeping its secret in the store when one is handed over. */
export function addAccount(config: Config, a: NewAccount, store: SecretStore = defaultStore()): Account {
  if (!ACCOUNT_NAME_RE.test(a.name)) throw new Error(`an account name is lower-case letters, digits and dashes, at most 40: ${JSON.stringify(a.name)}`);
  const existing = config.accounts[a.name];
  if (existing && !a.replace) throw new Error(`an account named ${a.name} exists; remove it first with \`flotilla account rm ${a.name}\``);
  const variables = a.kind?.env ?? a.variables ?? [];
  if (!variables.length) throw new Error("an account needs a kind, or the name of the variable its secret goes in");
  for (const v of variables) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) throw new Error(`${JSON.stringify(v)} is not a variable name`);
  let ref: SecretRef;
  if (a.boatProfile) {
    if (a.secret !== undefined || a.ref !== undefined) throw new Error("an account backed by a Boat profile does not take a local secret");
    ref = BOAT_AI_PROXY_REF;
  } else {
    if ((a.secret === undefined) === (a.ref === undefined)) throw new Error("an account needs its secret, or where the secret is, and not both");
    const secret = a.secret?.trim();
    if (secret !== undefined && !secret) throw new Error("the secret is empty");
    ref = a.ref ?? store.put(a.name, variables[0], secret!);
  }
  if (existing && a.replace) {
    for (const prevRef of Object.values(existing.env)) {
      if (JSON.stringify(prevRef) !== JSON.stringify(ref)) store.drop(prevRef);
    }
  }
  const account: Account = {
    vendor: a.vendor ?? a.kind?.vendor ?? "other",
    env: Object.fromEntries(variables.map((v) => [v, ref])),
    ...(a.boatProfile ? { boatProfile: a.boatProfile } : {}),
    ...(a.note ? { note: a.note } : {}),
    ...(a.claudeConfigDir ? { claudeConfigDir: a.claudeConfigDir } : {}),
  };
  config.accounts[a.name] = account;
  return account;
}

/** Adds an account backed by credentials already stored in a Boat credential profile (no local secret). */
export function addBoatProfileAccount(config: Config, profile: CredentialProfile, nameArg?: string): { name: string; account: Account; kinds: CredentialKind[] } {
  const connected = profile.connected ?? [];
  const matched = CREDENTIALS.filter((k) => k.billing !== "none" && connected.includes(k.id));
  if (!matched.length) {
    throw new Error(`Boat profile "${profile.name}" has no supported model credentials connected yet`);
  }
  const baseName = profile.name === "default" ? "boat-profile" : `boat-${profile.name}`;
  const name = nameArg?.trim() || suggestAccountName(config, undefined, undefined, baseName);
  if (!ACCOUNT_NAME_RE.test(name)) throw new Error(`an account name is lower-case letters, digits and dashes, at most 40: ${JSON.stringify(name)}`);
  if (config.accounts[name]) throw new Error(`an account named ${name} exists; remove it first with \`flotilla account rm ${name}\``);
  const env: Record<string, SecretRef> = {};
  for (const k of matched) for (const v of k.env) env[v] = BOAT_AI_PROXY_REF;
  const vendors = [...new Set(matched.map((k) => k.vendor))];
  const account: Account = {
    vendor: vendors.length === 1 ? vendors[0] : "boat",
    env,
    boatProfile: profile.name,
    note: `Boat credential profile "${profile.name}"`,
  };
  config.accounts[name] = account;
  return { name, account, kinds: matched };
}

/** Stores a Boat API key in the secret store and points config.boat.apiKey at it. */
export function setBoatKey(
  config: Config,
  input: { secret?: string; ref?: SecretRef },
  store: SecretStore = defaultStore(),
): { ref: SecretRef; storedIn?: string } {
  if ((input.secret === undefined) === (input.ref === undefined)) {
    throw new Error("give either a Boat API key or where it is stored, not both");
  }
  const prev = config.boat.apiKey;
  let ref: SecretRef;
  if (input.ref) {
    ref = input.ref;
  } else {
    const secret = input.secret!.trim();
    if (!secret) throw new Error("the Boat API key is empty");
    ref = store.put("boat", "BOAT_API_KEY", secret);
  }
  if (prev && JSON.stringify(prev) !== JSON.stringify(ref)) {
    store.drop(prev);
  }
  config.boat.apiKey = ref;
  return { ref, storedIn: input.ref ? undefined : store.label };
}

export interface BoatKeyCheck {
  ok: boolean;
  boats?: number;
  profiles: CredentialProfile[];
  detail: string;
}

/** Checks that a Boat API key is accepted and reads any Boat credential profiles it can see. */
export async function checkBoatKey(
  apiKey: string,
  apiUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BoatKeyCheck> {
  const client = new BoatClient({ apiKey: apiKey.trim(), apiUrl, fetch: fetchImpl });
  let boats: number;
  try {
    const list = await client.list("flotilla=1");
    boats = list.length;
  } catch (e) {
    if (e instanceof BoatError && e.permission) {
      return { ok: false, profiles: [], detail: `Boat refused to list boats with this key: it needs the Boat permission ${e.permission.action}, which ${e.permission.key} has.` };
    }
    if (e instanceof BoatError && (e.status === 401 || e.status === 403)) {
      return { ok: false, profiles: [], detail: `Boat rejected this key (HTTP ${e.status}). Check that you copied the full boat_… API key.` };
    }
    return { ok: false, profiles: [], detail: `Could not connect to Boat: ${(e as Error).message}` };
  }
  let profiles: CredentialProfile[] = [];
  try {
    profiles = await client.listCredentialProfiles();
  } catch {
    // Scoped keys without account.admin cannot list credential profiles; connecting still succeeds.
  }
  return {
    ok: true,
    boats,
    profiles,
    detail: `Connected to Boat (${boats} running boat${boats === 1 ? "" : "s"})`,
  };
}

/** Removes an account and what the store kept for it. Returns the presets that named it, now without it. */
export function removeAccount(config: Config, name: string, store: SecretStore = defaultStore()): string[] {
  const account = config.accounts[name];
  if (!account) throw new Error(`no account named ${name}; known: ${Object.keys(config.accounts).join(", ")}`);
  for (const ref of Object.values(account.env)) store.drop(ref);
  delete config.accounts[name];
  const presets: string[] = [];
  for (const [preset, p] of Object.entries(config.agents)) {
    if (!p.accounts.includes(name)) continue;
    p.accounts = p.accounts.filter((a) => a !== name);
    presets.push(preset);
  }
  for (const pack of Object.values(config.packs)) if (pack.accounts) pack.accounts = pack.accounts.filter((a) => a !== name);
  if (config.coordinator?.account === name) delete config.coordinator.account;
  if (config.rystic?.account === name) delete config.rystic.account;
  if (config.rystic?.enabled && !findRysticAccount(config)) {
    config.rystic.enabled = false;
  }
  return presets;
}

/**
 * Turns Rystic simulators on in one step, storing a new Rystic API key via SecretStore
 * (or reusing an existing ready `rystic` account). Requires a key; refuses without one.
 */
export function enableRystic(
  config: Config,
  input: { secret?: string; ref?: SecretRef; account?: string } = {},
  store: SecretStore = defaultStore(),
): { account: string; storedIn?: string } {
  const kind = CREDENTIALS.find((k) => k.id === "rystic")!;
  const hasNewKey = input.secret !== undefined || input.ref !== undefined;
  let accountName: string;
  let storedIn: string | undefined;

  if (hasNewKey) {
    const existing = input.account?.trim() || findRysticAccount(config) || "rystic";
    const replace = Boolean(config.accounts[existing] && (config.accounts[existing].vendor === "rystic" || "RYSTIC_TOKEN" in config.accounts[existing].env));
    accountName = existing;
    addAccount(
      config,
      {
        name: accountName,
        kind,
        ...(input.secret !== undefined ? { secret: input.secret } : { ref: input.ref }),
        replace,
      },
      store,
    );
    if (input.secret !== undefined) storedIn = store.label;
  } else {
    const existing = input.account?.trim() || findRysticAccount(config);
    if (!existing || !config.accounts[existing] || !("RYSTIC_TOKEN" in config.accounts[existing].env)) {
      throw new Error("Rystic simulators require your own Rystic API key (rys_… from https://www.rystic.ai/account/api-keys). Add one with `flotilla rystic on` or in Accounts.");
    }
    accountName = existing;
  }

  config.rystic = { ...config.rystic, enabled: true, account: accountName };
  return { account: accountName, storedIn };
}

/** Turns Rystic simulators off (keeps any saved account in place so re-enabling is one click). */
export function disableRystic(config: Config): boolean {
  if (!config.rystic?.enabled) return false;
  const { enabled: _e, ...rest } = config.rystic;
  if (Object.keys(rest).length) config.rystic = { ...rest, enabled: false };
  else delete config.rystic;
  return true;
}

export interface AccountCheck {
  name: string;
  is: string;
  ok: boolean;
  /** What was found: "key accepted", or why not. */
  detail: string;
  /** A key that works but can do more than boats should be trusted with. */
  warning?: string;
}

/** Classic GitHub token scopes that reach an organization's settings, members, hooks or keys, or delete repositories. */
const GITHUB_RISKY_SCOPE = /^(admin:|delete_repo$|site_admin$|delete:packages$)/;

/** A classic GitHub token's scopes, from the `x-oauth-scopes` header a fine-grained token's answer does not carry. */
function githubTokenNote(headers: Headers): { note: string; warning?: string } | undefined {
  const header = headers.get("x-oauth-scopes");
  if (header === null) return undefined;
  const scopes = header.split(",").map((s) => s.trim()).filter(Boolean);
  const risky = scopes.filter((s) => GITHUB_RISKY_SCOPE.test(s));
  return {
    note: ` (classic token: ${scopes.join(", ") || "no scopes"})`,
    ...(risky.length
      ? { warning: `every boat given this account can use ${risky.join(", ")}; give boats a fine-grained token scoped to the repositories they work on instead` }
      : {}),
  };
}

type ProbeSpec = [url: string, headers: Record<string, string>, accepted?: (body: any) => string, init?: { method?: string; body?: string }];

const PROBES: Record<string, (secret: string) => ProbeSpec> = {
  "github-token": (s) => ["https://api.github.com/user", { authorization: `Bearer ${s}`, "user-agent": "flotilla" }, (b) => `signed in to GitHub as ${b.login}`],
  "anthropic-api-key": (s) => ["https://api.anthropic.com/v1/models?limit=1", { "x-api-key": s, "anthropic-version": "2023-06-01" }],
  "openai-api-key": (s) => ["https://api.openai.com/v1/models", { authorization: `Bearer ${s}` }],
  "gemini-api-key": (s) => ["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { "x-goog-api-key": s }],
  "openrouter-api-key": (s) => ["https://openrouter.ai/api/v1/key", { authorization: `Bearer ${s}` }],
  rystic: (s) => [
    "https://www.rystic.ai/api/catalog",
    { authorization: `Bearer ${s}`, "content-type": "application/json" },
    (b) => (b?.org ? `key accepted (org ${b.org})` : "key accepted"),
    { method: "POST", body: "{}" },
  ],
  "linear-api-key": (s) => [
    "https://api.linear.app/graphql",
    { authorization: s, "content-type": "application/json" },
    (b) => (b?.data?.viewer?.name ? `signed in to Linear as ${b.data.viewer.name}` : b?.data?.viewer?.email ? `signed in to Linear as ${b.data.viewer.email}` : "key accepted"),
    { method: "POST", body: JSON.stringify({ query: "{ viewer { name email } }" }) },
  ],
};

/**
 * Checks an account: that its secrets can be read, and for a key whose vendor
 * has a free listing call, that the vendor accepts it. Nothing here spends tokens.
 */
export async function checkAccount(name: string, account: Account, resolve: () => Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<AccountCheck> {
  const is = describeAccount(account);
  if (account.boatEnvironment || account.boatProfile) {
    return { name, is, ok: true, detail: `proxied through Boat (${account.boatProfile ?? account.boatEnvironment})` };
  }
  let env: Record<string, string>;
  try {
    env = resolve();
  } catch (e) {
    return { name, is, ok: false, detail: (e as Error).message };
  }
  const kind = kindsOf(account).find((k) => PROBES[k.id]);
  if (!kind) return { name, is, ok: true, detail: kindsOf(account).some((k) => k.billing === "plan") ? "token found (not sent anywhere to check)" : "secret found (no free check for this kind)" };
  const [url, headers, accepted, init] = PROBES[kind.id](env[kind.env[0]]);
  try {
    const res = await fetchImpl(url, { ...(init ?? {}), headers, signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      if (accepted) {
        const body = await res.json();
        if (body && (body.ok === false || (Array.isArray(body.errors) && body.errors.length))) {
          return { name, is, ok: false, detail: String(body.detail || body.error || body.errors?.[0]?.message || "the key is not accepted") };
        }
        const gh = kind.id === "github-token" ? githubTokenNote(res.headers) : undefined;
        return { name, is, ok: true, detail: accepted(body) + (gh?.note ?? ""), ...(gh?.warning ? { warning: gh.warning } : {}) };
      }
      return { name, is, ok: true, detail: "key accepted" };
    }
    return { name, is, ok: false, detail: `${new URL(url).host} answered ${res.status}${res.status === 401 || res.status === 403 || res.status === 400 ? ": the key is not accepted" : ""}` };
  } catch (e) {
    return { name, is, ok: false, detail: `could not reach ${new URL(url).host}: ${(e as Error).message}` };
  }
}

/** Reads one line from the terminal without showing it. */
export function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const done = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(() => resolve(value));
        if (ch === "\u0003") return done(() => reject(new Error("cancelled")));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** Claude Code config directories on this machine, for telling a plan's limits. */
export function claudeConfigDirs(home: string, list: (dir: string) => string[]): string[] {
  return list(home)
    .filter((n) => n === ".claude" || n.startsWith(".claude-"))
    .sort()
    .map((n) => `~/${n}`);
}

/** Puts a `flotilla` command on the PATH as a link to this checkout (or a .cmd shim on Windows). */
export function installLink(target: string, dir: string, opts: { platform?: NodeJS.Platform; pathEnv?: string } = {}): { link: string; onPath: boolean } {
  const platform = opts.platform ?? process.platform;
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? "";
  mkdirSync(dir, { recursive: true });
  const link = join(dir, platform === "win32" ? "flotilla.cmd" : "flotilla");
  rmSync(link, { force: true });
  if (platform === "win32") {
    writeFileSync(link, `@echo off\r\nnode "${target}" %*\r\n`, "utf8");
  } else {
    symlinkSync(target, link);
  }
  const sep = platform === "win32" ? ";" : ":";
  const norm = (p: string) => (platform === "win32" ? p.replace(/[\\/]+$/, "").toLowerCase() : p.replace(/\/+$/, ""));
  return { link, onPath: pathEnv.split(sep).filter(Boolean).some((d) => norm(d) === norm(dir)) };
}
