// The commands that set flotilla up and say whether it is ready: setup,
// accounts, doctor, models, install. None of them needs a Boat key to start.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  addAccount,
  addBoatProfileAccount,
  checkAccount,
  checkBoatKey,
  claudeConfigDirs,
  defaultStore,
  disableRystic,
  enableRystic,
  findKind,
  installLink,
  readHidden,
  removeAccount,
  setBoatKey,
  suggestAccountName,
  type AccountCheck,
  type BoatKeyCheck,
  type NewAccount,
  type SecretStore,
} from "./accounts.ts";
import type { CredentialProfile } from "./boat.ts";
import { CREDENTIALS, describeAccount, hostsOfAccounts, isPlan, isServiceAccount, kindsOf, launchChoices, loadCatalog, type Catalog, type CredentialKind } from "./catalog.ts";
import { CONFIG_PATH, defaultConfig, loadConfig, saveConfig, type Config } from "./config.ts";
import { DEFAULT_CHECK_IN_MINUTES, DEFAULT_WATCH_SECONDS } from "./checkin.ts";
import { coordinatorAuth } from "./coordinator.ts";
import { describeSlack } from "./slack-setup.ts";
import { commandsIn, expandHome, isTrustedCommand, loadEnv, resolveSecret, trustCommand, trustFilePath, untrustCommand, type SecretRef } from "./env.ts";
import { loadRelayState } from "./relay/relaycast.ts";
import { findRysticAccount, isRysticEnabled } from "./simulators.ts";

const out = (s = "") => void process.stdout.write(s + "\n");
const OK = "✓";
const BAD = "✗";
const WARN = "!";
const SKIP = "–";

const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name?: string };
/** The npm package name, read from package.json so a rename updates every hint in one place. */
export const PACKAGE_NAME = PKG.name || "flotilla";
export const NPX_COMMAND = `npx ${PACKAGE_NAME}`;
export const BOAT_DASHBOARD_URL = "https://boat.dev/dashboard";
export const DEFAULT_DAILY_BUDGET_USD = 10;

export interface StarterTask {
  id: string;
  title: string;
  summary: string;
  suggestedName: string;
  prompt: string;
}

/** First tasks that work out of the box for any newcomer, with no private repository needed. */
export const STARTER_TASKS: StarterTask[] = [
  {
    id: "fix-tests",
    title: "Make the tests pass in a sample project",
    summary: "Builds a small Node.js project with a failing test suite, fixes the bugs, and verifies every test passes.",
    suggestedName: "starter-tests",
    prompt:
      "Create a small Node.js project in ~/starter-tests (initialized as a git repo) with a shopping-cart pricing module (discounts, tax, promo codes) and a node:test suite containing 3 realistic bugs (floating-point rounding, stacked discount order, and expired promo code handling). Run `node --test` to confirm the tests fail, then fix all 3 bugs cleanly, re-run `node --test` until 100% pass, and report the summary and test output.",
  },
  {
    id: "stripe-checkout",
    title: "Build a Stripe checkout and test it against simulated Stripe",
    summary: "Creates a minimal checkout server and verifies the end-to-end payment and webhook flow against a local Stripe simulator.",
    suggestedName: "stripe-demo",
    prompt:
      "In ~/stripe-checkout-demo, build a minimal Node.js checkout service (create a checkout session, handle a `checkout.session.completed` webhook, and mark the order paid) together with a lightweight local simulated Stripe HTTP server. Write an automated end-to-end test using `node --test` that creates a session, completes payment via the simulated Stripe API, verifies the webhook updates order status to paid, and report the passing test output.",
  },
  {
    id: "compare-solutions",
    title: "Compare two implementations side by side",
    summary: "Writes and benchmarks two approaches to a fast CSV parser, proves both pass the same edge-case tests, and recommends a winner.",
    suggestedName: "csv-bench",
    prompt:
      "In ~/csv-bench, implement a RFC-4180 CSV parser in Node.js (handling quoted fields, escaped quotes, and multiline cells) using two distinct approaches: (1) a character-by-character state machine and (2) a chunked indexOf scanner. Write a shared `node --test` suite covering all edge cases, run a 50,000-row benchmark comparing both, and summarize the correctness and speed results.",
  },
];

/** The config, written with defaults the first time so no command needs `init` run before it. */
export function ensureConfig(path = CONFIG_PATH): Config {
  if (!existsSync(path)) {
    saveConfig(defaultConfig(), path);
    process.stderr.write(`flotilla: wrote a starting config to ${path}\n`);
  }
  return loadConfig(path);
}

export function accountEnv(config: Config, name: string, env: Record<string, string> = loadEnv(config.envFiles)): Record<string, string> {
  const account = config.accounts[name];
  if (!account) throw new Error(`no account named ${name}`);
  if (account.boatEnvironment || account.boatProfile) return {};
  return Object.fromEntries(Object.entries(account.env).map(([k, ref]) => [k, resolveSecret(ref, env)]));
}

export function problemOf(config: Config, name: string, env?: Record<string, string>): string | undefined {
  try {
    accountEnv(config, name, env);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

export interface ServiceAccountScope {
  packs: string[];
  hosts: string[];
  /** Short human summary of which boats receive this account. */
  summary: string;
}

/** Which packs attach a service account, which outbound hosts it unlocks, and which boats receive it. */
export function serviceAccountScope(
  config: Pick<Config, "accounts" | "packs" | "defaultPack">,
  name: string,
): ServiceAccountScope {
  const a = config.accounts[name];
  const packs = Object.entries(config.packs)
    .filter(([, p]) => p.accounts?.includes(name))
    .map(([packName]) => packName);
  const hosts = a ? hostsOfAccounts([name], config) : [];
  if (a?.vendor === "rystic") {
    return { packs, hosts, summary: "only boats launched with --sim" };
  }
  if (packs.length) {
    const labeled = packs.map((p) => (p === config.defaultPack ? `${p} (default)` : p));
    return { packs, hosts, summary: `packs: ${labeled.join(", ")}` };
  }
  return { packs, hosts, summary: "per-launch only (--account)" };
}

function listAccounts(config: Config): void {
  const names = Object.keys(config.accounts);
  if (!names.length) return out("no accounts. Add one with `flotilla account add`.");
  const width = Math.max(...names.map((n) => n.length), 7);
  for (const name of names) {
    const a = config.accounts[name];
    const why = problemOf(config, name);
    const service = isServiceAccount(a);
    const scope = service ? serviceAccountScope(config, name) : undefined;
    const extra = scope ? `  (${scope.summary}${scope.hosts.length ? `; allows ${scope.hosts.join(", ")}` : ""})` : "";
    out(`${why ? BAD : OK} ${name.padEnd(width)}  ${describeAccount(a).padEnd(26)} ${isPlan(a) ? "plan" : service ? "svc " : "key "}  ${why ?? "ready"}${extra}`);
  }
}

export interface AccountFlags {
  kind?: string;
  env?: string[];
  vendor?: string;
  "from-env"?: string;
  "from-file"?: string;
  "from-command"?: string;
  "config-dir"?: string;
  note?: string;
  json?: boolean;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function addCommand(config: Config, nameArg: string | undefined, flags: AccountFlags): Promise<void> {
  const tty = Boolean(process.stdin.isTTY);
  // One reader per question, so the hidden read below has the terminal to itself.
  const ask = async (q: string, fallback = ""): Promise<string> => {
    if (!tty) return fallback;
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await rl.question(q)).trim() || fallback;
    } finally {
      rl.close();
    }
  };
  {
    let kind: CredentialKind | undefined;
    let variables = flags.env;
    if (flags.kind) {
      kind = findKind(flags.kind);
      if (!kind) throw new Error(`no kind of account called ${flags.kind}; kinds: ${CREDENTIALS.map((k) => k.id).join(", ")}, or --env <VARIABLE> for anything else`);
    } else if (!variables) {
      if (!tty) throw new Error("say what kind of account with --kind, or --env <VARIABLE> for anything else");
      process.stderr.write("What kind of account?\n");
      CREDENTIALS.forEach((k, i) => process.stderr.write(`  ${String(i + 1).padStart(2)}. ${k.label}${k.tried ? "" : "  (not yet tried on a boat)"}\n`));
      process.stderr.write(`  ${String(CREDENTIALS.length + 1).padStart(2)}. Something else: a variable of your choice\n`);
      const pick = await ask("> ");
      kind = CREDENTIALS[Number(pick) - 1] ?? findKind(pick);
      if (!kind) {
        if (Number(pick) !== CREDENTIALS.length + 1) throw new Error(`${JSON.stringify(pick)} is not one of the choices`);
        const v = await ask("The variable a boat should get the secret in (e.g. GH_TOKEN): ");
        if (!v) throw new Error("no variable given");
        variables = [v];
      }
    }

    const suggestion = suggestAccountName(config, kind, variables);
    const name = nameArg ?? (await ask(`A name for it [${suggestion}]: `, suggestion));
    if (name in config.accounts) throw new Error(`an account named ${name} exists; pick another name, or remove it with \`flotilla account rm ${name}\``);

    const refs: SecretRef[] = [
      ...(flags["from-env"] ? [{ fromEnv: flags["from-env"] }] : []),
      ...(flags["from-file"] ? [{ fromFile: flags["from-file"] }] : []),
      ...(flags["from-command"] ? [{ fromCommand: flags["from-command"] }] : []),
    ];
    if (refs.length > 1) throw new Error("give one of --from-env, --from-file and --from-command");
    const account: NewAccount = { name, kind, variables, vendor: flags.vendor, note: flags.note };
    if (refs.length) account.ref = refs[0];
    else if (kind?.source) {
      // This machine already holds it: the account reads it afresh each time a boat needs it.
      process.stderr.write(`${kind.how}.\n`);
      account.ref = { fromCommand: kind.source };
      trustCommand(kind.source);
    } else if (tty) {
      if (kind) process.stderr.write(`${kind.how}.\n`);
      account.secret = await readHidden(`Paste the ${kind?.billing === "plan" ? "token" : "key"} (it is not shown): `);
    } else account.secret = await readStdin();

    if (kind?.id === "claude-subscription") {
      let dir = flags["config-dir"];
      if (dir === undefined && tty) {
        const dirs = claudeConfigDirs(homedir(), (d) => readdirSync(d));
        process.stderr.write(`To show this plan's limits, flotilla needs the Claude Code config directory on this machine that is signed in to it${dirs.length ? ` (found: ${dirs.join(", ")})` : ""}.\n`);
        dir = await ask("Config directory, or Enter to skip: ");
      }
      if (dir) {
        if (!existsSync(expandHome(dir))) throw new Error(`${dir} does not exist`);
        account.claudeConfigDir = dir;
      }
    }

    const store = defaultStore();
    addAccount(config, account, store);
    saveConfig(config);
    const check = await checkAccount(name, config.accounts[name], () => accountEnv(config, name));
    out(`${check.ok ? OK : BAD} added ${name}: ${check.is}, ${check.detail}`);
    if (!account.ref) out(`  The secret is in ${store.label ?? "the secret store"}; the config holds only where.`);
    const runs = launchChoices(config, await loadCatalog(), (n) => problemOf(config, n)).harnesses.filter((h) => h.models.some((m) => m.accounts.includes(name)));
    if (runs.length) {
      out(`  It can run: ${runs.map((h) => `${h.label} (${h.id})`).join(", ")}. Try: flotilla launch --agent ${runs[0].id} --account ${name} --task "…"`);
    } else if (isServiceAccount(config.accounts[name]) && config.accounts[name].vendor !== "rystic") {
      const scope = serviceAccountScope(config, name);
      const hostNote = scope.hosts.length ? ` (auto-allows ${scope.hosts.join(", ")})` : "";
      out(`  Not attached to any boat by default${hostNote}.`);
      out(`  For one boat:   flotilla launch --agent claude --account ${name} --task "…"`);
      if (config.defaultPack && config.packs[config.defaultPack]) {
        const nextAccts = [...new Set([...(config.packs[config.defaultPack].accounts ?? []), name])];
        out(`  For every boat: flotilla pack add ${config.defaultPack} ${nextAccts.map((a) => `--account ${a}`).join(" ")} --replace`);
      } else {
        out(`  For every boat: flotilla pack add default --account ${name} --default`);
      }
    }
    if (!check.ok) process.exitCode = 1;
  }
}

export async function accountCommand(args: string[], flags: AccountFlags): Promise<void> {
  const config = ensureConfig();
  const [verb = "ls", name] = args;
  if (verb === "ls" || verb === "list") {
    if (flags.json) {
      return out(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(config.accounts).map(([n, a]) => {
              const service = isServiceAccount(a);
              const scope = service ? serviceAccountScope(config, n) : undefined;
              return [
                n,
                {
                  is: describeAccount(a),
                  vendor: a.vendor,
                  plan: isPlan(a),
                  ...(service ? { service: true, packs: scope!.packs, hosts: scope!.hosts, scope: scope!.summary } : {}),
                  problem: problemOf(config, n) ?? null,
                },
              ];
            }),
          ),
          null,
          2,
        ),
      );
    }
    listAccounts(config);
    return out("\nAdd one: flotilla account add    Check them: flotilla account test    Remove one: flotilla account rm <name>");
  }
  if (verb === "add") return addCommand(config, name, flags);
  if (verb === "rm" || verb === "remove") {
    if (!name) throw new Error("account rm needs a name");
    const presets = removeAccount(config, name);
    saveConfig(config);
    out(`removed ${name}${presets.length ? `; it was also taken out of the preset${presets.length > 1 ? "s" : ""} ${presets.join(", ")}` : ""}`);
    return;
  }
  if (verb === "test" || verb === "check") {
    const names = name ? [name] : Object.keys(config.accounts);
    if (name && !config.accounts[name]) throw new Error(`no account named ${name}; known: ${Object.keys(config.accounts).join(", ")}`);
    const checks = await Promise.all(names.map((n) => checkAccount(n, config.accounts[n], () => accountEnv(config, n))));
    printChecks(checks);
    if (checks.some((c) => !c.ok)) process.exitCode = 1;
    return;
  }
  throw new Error(`account takes ls, add, test or rm, not ${verb}`);
}

function printChecks(checks: AccountCheck[], indent = ""): void {
  const width = Math.max(...checks.map((c) => c.name.length), 7);
  for (const c of checks) {
    out(`${indent}${c.ok ? (c.warning ? WARN : OK) : BAD} ${c.name.padEnd(width)}  ${c.is.padEnd(26)} ${c.detail}`);
    if (c.warning) out(`${indent}  ${" ".repeat(width)}  ${c.warning}`);
  }
}

export async function modelsCommand(harnessArg: string | undefined, flags: { json?: boolean; all?: boolean }): Promise<void> {
  const config = ensureConfig();
  const catalog = await loadCatalog();
  if (!catalog.length) throw new Error("Boat's model list could not be read, and no copy of it is saved on this machine");
  const choices = launchChoices(config, catalog, (n) => problemOf(config, n));
  const picked = harnessArg ? choices.harnesses.filter((h) => h.id === harnessArg || catalog.find((c) => c.id === h.id)?.aliases.includes(harnessArg)) : choices.harnesses;
  if (!picked.length) throw new Error(`no harness named ${harnessArg}; harnesses: ${choices.harnesses.map((h) => h.id).join(", ")}`);
  if (flags.json) return out(JSON.stringify(picked, null, 2));
  for (const h of picked) {
    const runnable = h.models.filter((m) => !m.needs);
    if (!runnable.length && !harnessArg && !flags.all) continue;
    out(`${h.id}  (${h.label})`);
    for (const m of runnable) out(`  ${m.id.padEnd(36)} ${m.label.padEnd(26)} ${m.accounts.join(", ")}${m.id === h.default ? `   (default${h.effort && m.efforts.includes(h.effort) ? `, effort ${h.effort}` : ""})` : ""}`);
    const rest = h.models.filter((m) => m.needs);
    if (flags.all || harnessArg) for (const m of rest) out(`  ${m.id.padEnd(36)} ${m.label.padEnd(26)} needs ${m.needs}`);
    else if (rest.length) out(`  … and ${rest.length} more that need another account (flotilla models ${h.id})`);
    out();
  }
  const idle = choices.harnesses.filter((h) => !h.models.some((m) => !m.needs)).map((h) => h.id);
  if (idle.length && !harnessArg && !flags.all) out(`No account here runs: ${idle.join(", ")}. See what they need with \`flotilla models <harness>\`.`);
}

/** The checkout's own launcher, whatever link the command was run through. */
const LAUNCHER = fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url));

export function installCommand(dirArg: string | undefined): void {
  const dir = expandHome(dirArg ?? "~/.local/bin");
  const { link, onPath } = installLink(LAUNCHER, dir);
  out(`${OK} ${link} -> ${LAUNCHER}`);
  if (!onPath) {
    if (process.platform === "win32") out(`  ${dir} is not on your PATH. Add it in System Properties or run: setx PATH "%PATH%;${dir}"`);
    else {
      const shell = basename(process.env.SHELL ?? "");
      const rc = shell === "zsh" ? "~/.zshrc" : shell === "bash" ? "~/.bashrc" : "~/.profile";
      out(`  ${dir} is not on your PATH. Add it, e.g.: echo 'export PATH="${dir}:$PATH"' >> ${rc}`);
    }
  } else out("  Run `flotilla` from anywhere. Start with `flotilla doctor`, then `flotilla up`.");
}

function commandOnPath(): string | undefined {
  const cmdName = process.platform === "win32" ? "flotilla.cmd" : "flotilla";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, cmdName);
    try {
      if (!existsSync(p)) continue;
      if (process.platform === "win32") {
        if (readFileSync(p, "utf8").includes(LAUNCHER)) return p;
      } else if (realpathSync(p) === realpathSync(LAUNCHER)) return p;
    } catch {
      // A dangling link is not this command.
    }
  }
  return undefined;
}

export type CheckStatus = "ok" | "fix" | "optional";

export interface SetupCheckItem {
  id: "node" | "boat" | "accounts" | "serviceAccounts" | "budget" | "aiProxy" | "launchMode" | "coordinator" | "catalog" | "relay" | "slack";
  label: string;
  status: CheckStatus;
  summary: string;
  fix?: string;
  action?: "connect-boat" | "add-account" | "set-budget" | "set-ai-proxy";
}

export interface SetupReport {
  /** True when Boat is connected and at least one model account is ready to launch boats. */
  ready: boolean;
  /** True when the page should open on the guided first-run setup flow. */
  needsSetup: boolean;
  boatConnected: boolean;
  boatError?: string;
  boatDashboardUrl: string;
  boatProfiles: CredentialProfile[];
  readyAccounts: string[];
  accountChecks: AccountCheck[];
  runnableAgents: string[];
  coordinatorReady: boolean;
  coordinatorAccount?: string;
  dailyBudgetUsd: number | null;
  /** True when model keys go through Boat's AI credentials proxy, false when boats get the real keys. */
  aiProxy: boolean;
  storeLabel: string;
  npxCommand: string;
  checks: SetupCheckItem[];
  starterTasks: StarterTask[];
}

export interface CheckSetupOptions {
  fetch?: typeof fetch;
  catalog?: () => Promise<Catalog>;
  env?: Record<string, string>;
  storeLabel?: string;
  probeAccounts?: boolean;
  /** Optional override for verifying the Boat connection (used when a live Fleet is already open). */
  boatCheck?: () => Promise<BoatKeyCheck>;
  /** Optional override for resolving an account's env (used by the UI server's Fleet). */
  resolveAccount?: (name: string) => Record<string, string>;
  relayWorkspaceId?: string | null;
}

/** True when an account is an unset env-var placeholder (like the defaults in a fresh config). */
export function isUnsetPlaceholder(config: Config, name: string, env: Record<string, string> = loadEnv(config.envFiles)): boolean {
  const account = config.accounts[name];
  if (!account || account.boatProfile) return false;
  const refs = Object.values(account.env);
  if (!refs.length || !refs.every((r) => "fromEnv" in r)) return false;
  return problemOf(config, name, env) !== undefined;
}

/** Evaluates everything Flotilla needs in plain language, shared by `flotilla doctor` and the page's Setup check. */
export async function checkSetup(config: Config, opts: CheckSetupOptions = {}): Promise<SetupReport> {
  const fetchImpl = opts.fetch ?? fetch;
  const env = opts.env ?? loadEnv(config.envFiles);
  const storeLabel = opts.storeLabel ?? defaultStore().label ?? "a file only you can read";
  const checks: SetupCheckItem[] = [];

  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 18);
  checks.push({
    id: "node",
    label: "Node.js",
    status: nodeOk ? "ok" : "fix",
    summary: `Node.js ${process.versions.node}`,
    ...(nodeOk ? {} : { fix: "Flotilla needs Node.js 22.18 or newer (update at https://nodejs.org)" }),
  });

  // Boat connection + Boat credential profiles
  let boatConnected = false;
  let boatError: string | undefined;
  let boatProfiles: CredentialProfile[] = [];
  if (opts.boatCheck) {
    const check = await opts.boatCheck();
    boatConnected = check.ok;
    boatProfiles = check.profiles;
    if (check.ok) {
      checks.push({ id: "boat", label: "Boat", status: "ok", summary: check.detail });
    } else {
      boatError = check.detail;
      checks.push({
        id: "boat",
        label: "Boat",
        status: "fix",
        summary: check.detail,
        fix: `Check your Boat API key at ${BOAT_DASHBOARD_URL} and reconnect in Setup`,
        action: "connect-boat",
      });
    }
  } else {
    let resolvedBoatKey: string | undefined;
    try {
      resolvedBoatKey = resolveSecret(config.boat.apiKey, env);
    } catch {
      resolvedBoatKey = undefined;
    }
    if (!resolvedBoatKey) {
      boatError = "Not connected to Boat yet.";
      checks.push({
        id: "boat",
        label: "Boat",
        status: "fix",
        summary: "Not connected to Boat yet",
        fix: `Create an API key at ${BOAT_DASHBOARD_URL} (or run \`boat api-key create\`) and paste it in Setup`,
        action: "connect-boat",
      });
    } else {
      const check = await checkBoatKey(resolvedBoatKey, config.boat.apiUrl, fetchImpl);
      boatConnected = check.ok;
      boatProfiles = check.profiles;
      if (check.ok) {
        checks.push({ id: "boat", label: "Boat", status: "ok", summary: check.detail });
      } else {
        boatError = check.detail;
        checks.push({
          id: "boat",
          label: "Boat",
          status: "fix",
          summary: check.detail,
          fix: `Check your Boat API key at ${BOAT_DASHBOARD_URL} and reconnect in Setup`,
          action: "connect-boat",
        });
      }
    }
  }

  // Boat's public model list
  const catalog = await (opts.catalog ? opts.catalog() : loadCatalog(fetchImpl));
  checks.push({
    id: "catalog",
    label: "Model list",
    status: catalog.length > 0 ? "ok" : "optional",
    summary: catalog.length ? `${catalog.length} coding agents available from Boat` : "Boat's model list could not be reached",
    ...(catalog.length ? {} : { fix: "Check your internet connection; launching from presets still works" }),
  });

  // Model accounts
  const names = Object.keys(config.accounts);
  const probe = opts.probeAccounts ?? true;
  const resolveAccount = opts.resolveAccount ?? ((n: string) => accountEnv(config, n, env));
  const accountChecks: AccountCheck[] = await Promise.all(
    names.map(async (n) => {
      const a = config.accounts[n];
      if (!probe) {
        let why: string | undefined;
        try {
          resolveAccount(n);
        } catch (e) {
          why = (e as Error).message;
        }
        return {
          name: n,
          is: describeAccount(a),
          ok: !why,
          detail: why ?? (a.boatProfile ? `uses Boat credential profile "${a.boatProfile}"` : "ready"),
        };
      }
      return checkAccount(n, a, () => resolveAccount(n), fetchImpl);
    }),
  );
  const readySet = new Set(accountChecks.filter((c) => c.ok).map((c) => c.name));
  const choices = catalog.length ? launchChoices(config, catalog, (n) => (readySet.has(n) ? undefined : accountChecks.find((c) => c.name === n)?.detail ?? "not ready")) : undefined;
  const runnableAgents = choices ? choices.harnesses.filter((h) => h.models.some((m) => !m.needs)).map((h) => h.label) : [];
  const readyModelAccounts = accountChecks
    .filter((c) => {
      if (!c.ok) return false;
      const a = config.accounts[c.name];
      if (!a || a.vendor === "github" || a.vendor === "rystic") return false;
      const ks = kindsOf(a);
      return !ks.length || ks.some((k) => k.billing !== "none");
    })
    .map((c) => c.name);
  const usableBoatProfiles = boatProfiles.filter((p) => (p.connected ?? []).some((id) => CREDENTIALS.some((k) => k.id === id && k.billing !== "none")));

  if (readyModelAccounts.length > 0) {
    checks.push({
      id: "accounts",
      label: "AI models",
      status: "ok",
      summary: `${readyModelAccounts.length} account${readyModelAccounts.length === 1 ? "" : "s"} ready (${readyModelAccounts.join(", ")})${runnableAgents.length ? ` — runs ${runnableAgents.join(", ")}` : ""}`,
      action: "add-account",
    });
  } else {
    checks.push({
      id: "accounts",
      label: "AI models",
      status: "fix",
      summary: "No AI model account connected yet",
      fix: usableBoatProfiles.length
        ? `Use your Boat credential profile (${usableBoatProfiles[0].name}) or add an Anthropic, OpenAI, or Gemini key`
        : "Add one API key (Anthropic, OpenAI, or Google Gemini) or a Claude subscription",
      action: "add-account",
    });
  }

  // Service credentials: show which boats/packs receive each non-model service account.
  const serviceNames = names.filter((n) => isServiceAccount(config.accounts[n]));
  if (serviceNames.length) {
    const details = serviceNames.map((n) => {
      const scope = serviceAccountScope(config, n);
      return `${n} (${scope.summary}${scope.hosts.length ? `; allows ${scope.hosts.join(", ")}` : ""})`;
    });
    checks.push({
      id: "serviceAccounts",
      label: "Service credentials",
      status: "ok",
      summary: details.join("; "),
    });
  }

  // Daily spending limit
  const dailyBudgetUsd = typeof config.budget?.dailyUsd === "number" && config.budget.dailyUsd > 0 ? config.budget.dailyUsd : null;
  checks.push({
    id: "budget",
    label: "Spending limit",
    status: dailyBudgetUsd !== null ? "ok" : "optional",
    summary: dailyBudgetUsd !== null ? `$${dailyBudgetUsd}/day warning limit set` : "No daily spending limit set",
    ...(dailyBudgetUsd !== null ? {} : { fix: "Pick a daily limit so Flotilla warns you before launching past it" }),
    action: "set-budget",
  });

  // Where boats' model keys come from: Boat's proxy keeps them out of boats, off hands boats the real keys.
  const aiProxy = config.boat.aiProxy !== false;
  checks.push({
    id: "aiProxy",
    label: "Model keys",
    status: "ok",
    summary: aiProxy
      ? "Kept out of boats: Boat's AI proxy swaps in the real key per request ($1/day + $1 per 1,000 requests; needs a Boat admin key)"
      : "Boats get your real model keys (Boat's AI proxy is off)",
    action: "set-ai-proxy",
  });

  // Permissive launching is the person's choice in the config; strict, the default, needs no row.
  if (config.boat.launchMode === "permissive") {
    checks.push({
      id: "launchMode",
      label: "Boats launching boats",
      status: "optional",
      summary: "Permissive: a boat that launches boats may hold copies of your Boat key and model keys",
      fix: 'Remove "launchMode": "permissive" under "boat" in the config to go back to strict',
    });
  }

  // Coordinator readiness (runs locally on Anthropic API key or Claude Code login)
  let coordinatorReady = false;
  let coordinatorAccount: string | undefined;
  try {
    const auth = coordinatorAuth(config);
    coordinatorAccount = auth.account;
    let problem: string | undefined;
    if (auth.claudeConfigDir) {
      problem = existsSync(expandHome(auth.claudeConfigDir)) ? undefined : `${auth.claudeConfigDir} does not exist`;
    } else if (config.accounts[auth.account]?.boatProfile) {
      problem = "the coordinator runs on your machine and needs a local Anthropic API key or Claude login";
    } else {
      try {
        resolveSecret(auth.apiKey ?? { fromEnv: "ANTHROPIC_API_KEY" }, env);
      } catch (e) {
        problem = (e as Error).message;
      }
    }
    coordinatorReady = !problem;
    const explicitCoord = Boolean(config.coordinator?.account || config.coordinator?.apiKey || config.coordinator?.claudeConfigDir);
    if (!problem) {
      const how = auth.claudeConfigDir ? `Claude Code login (${auth.claudeConfigDir}; vendor terms apply)` : "Anthropic API key";
      checks.push({ id: "coordinator", label: "Coordinator", status: "ok", summary: `Ready on ${auth.account} (${how})` });
    } else if (!explicitCoord) {
      checks.push({
        id: "coordinator",
        label: "Coordinator",
        status: "optional",
        summary: "Coordinator chat needs an Anthropic API key or Claude login (boats still run on OpenAI, Gemini, or Boat profiles)",
        fix: "Optional: add an Anthropic API key to chat with the coordinator",
        action: "add-account",
      });
    } else {
      checks.push({
        id: "coordinator",
        label: "Coordinator",
        status: "fix",
        summary: `Coordinator account ${auth.account} is not ready: ${problem}`,
        fix: "Pick a ready Anthropic account in the page or add an Anthropic API key",
        action: "add-account",
      });
    }
  } catch (e) {
    checks.push({
      id: "coordinator",
      label: "Coordinator",
      status: "fix",
      summary: `Coordinator: ${(e as Error).message}`,
      fix: "Pick an Anthropic account in the page",
      action: "add-account",
    });
  }
  // Messaging: built-in mailbox works out of the box; Agent Relay is optional.
  const relayWorkspaceId = opts.relayWorkspaceId !== undefined ? opts.relayWorkspaceId : loadRelayState()?.workspaceId ?? null;
  checks.push({
    id: "relay",
    label: "Messaging",
    status: "ok",
    summary: relayWorkspaceId
      ? `Agent Relay connected (workspace ${relayWorkspaceId})`
      : "Built-in mailbox is on — boats can message each other and the coordinator without Agent Relay",
    ...(relayWorkspaceId ? {} : { fix: "Optional: run `flotilla relay up` to connect Agent Relay" }),
  });

  const slack = describeSlack(config.slack);
  checks.push({
    id: "slack",
    label: "Slack alerts",
    status: slack ? "ok" : "optional",
    summary: slack ? `Notifications via ${slack}` : "Off (optional — notifications appear in the page)",
    ...(slack ? {} : { fix: "Optional: run `flotilla slack setup`" }),
  });

  const ready = nodeOk && boatConnected && readyModelAccounts.length > 0;
  const needsSetup = !ready || (dailyBudgetUsd === null && !config.setup?.completedAt);

  return {
    ready,
    needsSetup,
    boatConnected,
    ...(boatError ? { boatError } : {}),
    boatDashboardUrl: BOAT_DASHBOARD_URL,
    boatProfiles,
    readyAccounts: readyModelAccounts,
    accountChecks,
    runnableAgents,
    coordinatorReady,
    ...(coordinatorAccount ? { coordinatorAccount } : {}),
    dailyBudgetUsd,
    aiProxy,
    storeLabel,
    npxCommand: NPX_COMMAND,
    checks,
    starterTasks: STARTER_TASKS,
  };
}

/**
 * `flotilla trust-command [<command>] [--delete]`: approve (or forget) a `fromCommand`
 * this machine may run. With no command it walks the config's commands and asks.
 */
export async function trustCommandCommand(
  positionals: string[],
  flags: { delete?: boolean },
  io: { config?: () => unknown; tty?: boolean; ask?: (q: string) => Promise<string>; write?: (s: string) => void } = {},
): Promise<void> {
  const write = io.write ?? ((s: string) => void process.stdout.write(s + "\n"));
  const command = positionals.join(" ");
  if (flags.delete) {
    if (!command) throw new Error("say which command to forget: flotilla trust-command --delete '<command>'");
    write(untrustCommand(command) ? `forgot ${JSON.stringify(command)}` : `${JSON.stringify(command)} was not approved`);
    return;
  }
  if (command) {
    trustCommand(command);
    write(`approved ${JSON.stringify(command)} in ${trustFilePath()}`);
    return;
  }
  const config = io.config ? io.config() : JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  const pending = commandsIn(config).filter((c) => !isTrustedCommand(c));
  if (!pending.length) return write("every command in the config is approved");
  const tty = io.tty ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
  if (!tty) {
    write(`not yet approved (each runs on this machine when a secret is needed):\n${pending.map((c, i) => `  ${i + 1}. ${c}`).join("\n")}`);
    throw new Error("approve each with `flotilla trust-command '<command>'`, or run `flotilla trust-command` in a terminal");
  }
  const ask =
    io.ask ??
    (async (q: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return (await rl.question(q)).trim();
      } finally {
        rl.close();
      }
    });
  write("config.json is code: approve a command only if you would run it yourself.");
  for (const c of pending) {
    const answer = await ask(`Run this on your machine when flotilla needs the secret?\n  ${c}\n[y/N] `);
    if (/^y(es)?$/i.test(answer)) {
      trustCommand(c);
      write("approved");
    } else write("not approved");
  }
}

export async function doctorCommand(): Promise<void> {
  const fresh = !existsSync(CONFIG_PATH);
  const config = ensureConfig();
  const report = await checkSetup(config, { probeAccounts: true });
  let bad = 0;
  const line = (ok: boolean | null, text: string, fix?: string) => {
    if (ok === false) bad++;
    out(`${ok === null ? SKIP : ok ? OK : BAD} ${text}${fix && ok !== true ? `\n    ${fix}` : ""}`);
  };
  const byId = (id: SetupCheckItem["id"]) => report.checks.find((c) => c.id === id);
  const nodeCheck = byId("node")!;
  line(nodeCheck.status === "ok", nodeCheck.summary, nodeCheck.fix);
  line(true, `config ${CONFIG_PATH}${fresh ? " (just written)" : ""}`);
  const cmd = commandOnPath();
  line(cmd ? true : null, cmd ? `flotilla command: ${cmd}` : "flotilla is not on your PATH", `Run \`${NPX_COMMAND}\` directly, or \`node bin/flotilla.mjs install\` to link it into ~/.local/bin`);

  const boatCheck = byId("boat")!;
  line(boatCheck.status === "ok", boatCheck.summary, boatCheck.fix);
  const catCheck = byId("catalog")!;
  line(catCheck.status === "ok" ? true : false, catCheck.summary, catCheck.fix);

  out("\nAccounts");
  if (report.accountChecks.length) {
    const annotated = report.accountChecks.map((c) => {
      if (!isServiceAccount(config.accounts[c.name])) return c;
      const scope = serviceAccountScope(config, c.name);
      const extra = `${scope.summary}${scope.hosts.length ? `; allows ${scope.hosts.join(", ")}` : ""}`;
      return { ...c, detail: `${c.detail} (${extra})` };
    });
    printChecks(annotated, "  ");
  }
  const acctCheck = byId("accounts")!;
  if (acctCheck.status === "fix") {
    bad++;
    out(`  ${BAD} ${acctCheck.summary}. ${acctCheck.fix ?? "Add one with `flotilla account add`."}`);
  } else {
    const notReady = report.accountChecks.filter((c) => !c.ok).length;
    if (notReady > 0) out(`  ${SKIP} ${notReady} other account${notReady === 1 ? "" : "s"} not configured; boats will use ${report.readyAccounts.join(", ")}.`);
  }
  if (report.runnableAgents.length) out(`  Agents ready to run: ${report.runnableAgents.join(", ")}`);

  out();
  for (const id of ["serviceAccounts", "budget", "coordinator", "relay", "slack"] as const) {
    const c = byId(id);
    if (!c) continue;
    line(c.status === "ok" ? true : c.status === "fix" ? false : null, c.summary, c.fix);
  }
  const minutes = config.coordinator?.checkInMinutes ?? DEFAULT_CHECK_IN_MINUTES;
  const watch = config.coordinator?.watchSeconds ?? DEFAULT_WATCH_SECONDS;
  line(
    null,
    minutes > 0
      ? `while boats work, each coordinator looks its own over every ${minutes} minutes${watch > 0 ? `, and hears within ${watch} seconds when one ends, fails or needs you` : ""}`
      : "check-ins are off (coordinator.checkInMinutes is 0)",
  );

  out(bad ? `\n${bad} thing${bad === 1 ? "" : "s"} to fix above. Run \`${NPX_COMMAND}\` to finish setup in the browser.` : `\nReady. Run \`${NPX_COMMAND}\` (or \`flotilla up\`) to open the page.`);
  if (bad) process.exitCode = 1;
}

export interface SetupFlags {
  "boat-key"?: string;
  kind?: string;
  "model-key"?: string;
  "boat-profile"?: string;
  "daily-limit"?: string;
  "no-limit"?: boolean;
  "no-open"?: boolean;
}

/** Guided terminal setup (for headless/scripted use); interactive when run in a TTY, flag-driven otherwise. */
export async function setupCommand(flags: SetupFlags = {}): Promise<void> {
  const config = ensureConfig();
  const store = defaultStore();
  const tty = Boolean(process.stdin.isTTY);
  const ask = async (q: string, fallback = ""): Promise<string> => {
    if (!tty) return fallback;
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await rl.question(q)).trim() || fallback;
    } finally {
      rl.close();
    }
  };

  out(`Flotilla setup (secrets are stored in ${store.label ?? "the secret store"}, never in ${CONFIG_PATH})\n`);

  // Step 1: Boat API key
  let report = await checkSetup(config, { probeAccounts: false, storeLabel: store.label });
  let boatProfiles: CredentialProfile[] = report.boatProfiles;
  if (flags["boat-key"] || !report.boatConnected) {
    let key = flags["boat-key"]?.trim();
    if (!key) {
      if (!tty) throw new Error(`no Boat API key; pass --boat-key or open the page with \`${NPX_COMMAND}\``);
      process.stderr.write(`1. Connect Boat — create an API key at ${BOAT_DASHBOARD_URL} (or run \`boat api-key create\`)\n`);
      key = (await readHidden("Paste your Boat API key (hidden): ")).trim();
    }
    const check = await checkBoatKey(key, config.boat.apiUrl);
    if (!check.ok) throw new Error(check.detail);
    const saved = setBoatKey(config, { secret: key }, store);
    saveConfig(config);
    boatProfiles = check.profiles;
    out(`${OK} ${check.detail} (key saved in ${saved.storedIn ?? "secret store"})`);
  } else {
    out(`${OK} Boat already connected`);
  }

  // Step 2: Model account or Boat credential profile
  report = await checkSetup(config, { probeAccounts: false, storeLabel: store.label });
  const usableProfiles = boatProfiles.filter((p) => (p.connected ?? []).some((id) => CREDENTIALS.some((k) => k.id === id && k.billing !== "none")));
  if (flags["boat-profile"]) {
    const profile = usableProfiles.find((p) => p.name === flags["boat-profile"]);
    if (!profile) throw new Error(`Boat credential profile ${JSON.stringify(flags["boat-profile"])} not found or has no model credentials`);
    const added = addBoatProfileAccount(config, profile);
    saveConfig(config);
    out(`${OK} added ${added.name} from Boat profile "${profile.name}" (${added.kinds.map((k) => k.label).join(", ")})`);
  } else if (flags.kind || flags["model-key"] || !report.readyAccounts.length) {
    if (!flags.kind && !flags["model-key"] && usableProfiles.length && tty) {
      const p = usableProfiles.find((x) => x.isDefault) ?? usableProfiles[0];
      const use = await ask(`2. Found Boat credential profile "${p.name}" (${(p.connected ?? []).join(", ")}). Use it? [Y/n]: `, "y");
      if (/^y/i.test(use)) {
        const added = addBoatProfileAccount(config, p);
        saveConfig(config);
        out(`${OK} added ${added.name} from Boat profile "${p.name}"`);
      }
    }
    report = await checkSetup(config, { probeAccounts: false, storeLabel: store.label });
    if (flags.kind || flags["model-key"] || !report.readyAccounts.length) {
      let kind = flags.kind ? findKind(flags.kind) : undefined;
      if (flags.kind && !kind) throw new Error(`unknown model provider ${JSON.stringify(flags.kind)}; try anthropic, openai, gemini, or claude`);
      if (!kind) {
        if (!tty) throw new Error("pass --kind <anthropic|openai|gemini|claude> and --model-key <key>");
        const popular = CREDENTIALS.filter((k) => k.tried && k.billing !== "none");
        process.stderr.write("\n2. Connect one AI model:\n");
        popular.forEach((k, i) => process.stderr.write(`  ${i + 1}. ${k.label}\n`));
        const pick = await ask("> ", "1");
        kind = popular[Number(pick) - 1] ?? findKind(pick);
        if (!kind) throw new Error(`unknown choice ${JSON.stringify(pick)}`);
      }
      let secret = flags["model-key"]?.trim();
      if (!secret) {
        if (!tty) throw new Error("pass --model-key <key>");
        process.stderr.write(`${kind.how}.\n`);
        secret = (await readHidden(`Paste your ${kind.label} (hidden): `)).trim();
      }
      const env = loadEnv(config.envFiles);
      const preferred = kind.id === "claude-subscription" ? "claude-plan" : kind.vendor;
      const replace = isUnsetPlaceholder(config, preferred, env);
      const name = replace ? preferred : suggestAccountName(config, kind);
      addAccount(config, { name, kind, secret, replace }, store);
      saveConfig(config);
      const acctCheck = await checkAccount(name, config.accounts[name], () => accountEnv(config, name));
      out(`${acctCheck.ok ? OK : BAD} added ${name}: ${acctCheck.is}, ${acctCheck.detail}`);
      if (!acctCheck.ok) process.exitCode = 1;
    }
  } else {
    out(`${OK} AI model ready (${report.readyAccounts.join(", ")})`);
  }

  // Step 3: Daily spending limit
  if (flags["no-limit"]) {
    delete config.budget;
    config.setup = { completedAt: new Date().toISOString() };
    saveConfig(config);
    out(`${OK} daily spending limit: none`);
  } else if (flags["daily-limit"] !== undefined) {
    const usd = Number(flags["daily-limit"]);
    if (!Number.isFinite(usd) || usd <= 0) throw new Error("--daily-limit must be a positive dollar amount, e.g. 10");
    config.budget = { dailyUsd: usd };
    config.setup = { completedAt: new Date().toISOString() };
    saveConfig(config);
    out(`${OK} daily spending limit: $${usd}/day`);
  } else if (config.budget?.dailyUsd === undefined && tty) {
    const answer = await ask(`\n3. Daily spending limit in USD (type "none" for no limit) [${DEFAULT_DAILY_BUDGET_USD}]: `, String(DEFAULT_DAILY_BUDGET_USD));
    if (/^none$/i.test(answer)) delete config.budget;
    else {
      const usd = Number(answer.replace(/^\$/, ""));
      if (!Number.isFinite(usd) || usd <= 0) throw new Error(`not a valid dollar amount: ${answer}`);
      config.budget = { dailyUsd: usd };
    }
    config.setup = { completedAt: new Date().toISOString() };
    saveConfig(config);
    out(`${OK} daily spending limit: ${config.budget?.dailyUsd ? `$${config.budget.dailyUsd}/day` : "none"}`);
  } else {
    config.setup = { completedAt: new Date().toISOString() };
    saveConfig(config);
    out(`${OK} daily spending limit: ${config.budget?.dailyUsd ? `$${config.budget.dailyUsd}/day` : "none"}`);
  }

  out(`\nAll set! Run \`${NPX_COMMAND}\` (or \`flotilla up\`) to open the page and launch your first task.`);
}

export interface RysticFlags {
  "from-env"?: string;
  "from-file"?: string;
  "from-command"?: string;
  account?: string[];
  json?: boolean;
}

/** `flotilla rystic <on|status|off>`: optional BYOK Rystic simulators (off by default). */
export async function rysticCommand(
  args: string[],
  flags: RysticFlags = {},
  deps: {
    config?: Config;
    save?: (config: Config) => void;
    store?: SecretStore;
    fetch?: typeof fetch;
    readSecret?: () => Promise<string>;
    write?: (s: string) => void;
  } = {},
): Promise<void> {
  const write = deps.write ?? out;
  const config = deps.config ?? ensureConfig();
  const save = deps.save ?? saveConfig;
  const store = deps.store ?? defaultStore();
  const [rawVerb = "status"] = args;
  const verb = rawVerb === "up" ? "on" : rawVerb === "down" ? "off" : rawVerb;

  if (verb === "status") {
    const enabled = isRysticEnabled(config);
    const account = findRysticAccount(config);
    const why = account ? problemOf(config, account) : undefined;
    const status = { enabled, account: account ?? null, ready: Boolean(account && !why), ...(why ? { problem: why } : {}) };
    if (flags.json) return write(JSON.stringify(status, null, 2));
    if (!enabled) {
      return write(`Rystic simulators are off${account ? ` (saved key in account ${account})` : ""}. Turn on with \`flotilla rystic on\`.`);
    }
    return write(`Rystic simulators are on (account ${account ?? "missing"}${why ? `: ${why}` : ", ready"}).`);
  }

  if (verb === "off") {
    const changed = disableRystic(config);
    if (!changed) return write("Rystic simulators are already off.");
    save(config);
    return write("Rystic simulators are off; new boats get no Rystic hosts, UI, or setup.");
  }

  if (verb === "on") {
    const refs: SecretRef[] = [
      ...(flags["from-env"] ? [{ fromEnv: flags["from-env"] }] : []),
      ...(flags["from-file"] ? [{ fromFile: flags["from-file"] }] : []),
      ...(flags["from-command"] ? [{ fromCommand: flags["from-command"] }] : []),
    ];
    if (refs.length > 1) throw new Error("give one of --from-env, --from-file and --from-command");
    const accountArg = flags.account?.[0];
    const existing = accountArg || findRysticAccount(config);
    const existingReady = Boolean(existing && config.accounts[existing] && "RYSTIC_TOKEN" in config.accounts[existing].env && !problemOf(config, existing));

    let secret: string | undefined;
    let ref: SecretRef | undefined = refs[0];
    if (!ref && !existingReady) {
      if (deps.readSecret) {
        secret = (await deps.readSecret()).trim();
      } else if (process.stdin.isTTY) {
        process.stderr.write("Create an API key (rys_…) at https://www.rystic.ai/account/api-keys.\n");
        secret = (await readHidden("Paste your Rystic API key (hidden): ")).trim();
      } else {
        secret = await readStdin();
      }
      if (!secret) {
        throw new Error("Rystic simulators require your own Rystic API key (rys_… from https://www.rystic.ai/account/api-keys). Pipe it on stdin or pass --from-env/--from-file/--from-command.");
      }
    }

    const res = enableRystic(config, { ...(secret !== undefined ? { secret } : {}), ...(ref ? { ref } : {}), ...(accountArg ? { account: accountArg } : {}) }, store);
    const problem = problemOf(config, res.account);
    if (problem) {
      disableRystic(config);
      throw new Error(`could not read Rystic API key from account ${res.account}: ${problem}`);
    }
    save(config);
    const check = await checkAccount(res.account, config.accounts[res.account], () => accountEnv(config, res.account), deps.fetch);
    write(`${check.ok ? OK : BAD} Rystic simulators are on (account ${res.account}: ${check.detail})`);
    if (res.storedIn) write(`  The key is stored in ${res.storedIn}; the config holds only where.`);
    write("  Your Rystic API key is sent only to boats launched with --sim (usage is billed by Rystic).");
    if (!check.ok) process.exitCode = 1;
    return;
  }

  throw new Error("usage: flotilla rystic on|status|off");
}
