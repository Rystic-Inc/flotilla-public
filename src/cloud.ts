// Cloud mode: run the full Flotilla stack (page server, coordinators, mailbox
// bridge, usage tracking, and Slack check-ins) on a long-lived Boat "home"
// sandbox under a systemd supervisor, and drive it from your laptop.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { BoatError, type NetworkPolicy, type Sandbox, type ScopedApiKey } from "./boat.ts";
import { ACCOUNT_NAME_RE, defaultStore, type SecretStore } from "./accounts.ts";
import { quietly } from "./audit.ts";
import { CREDENTIALS } from "./catalog.ts";
import { cleanPerson, newHomeId, saveConfig, type Account, type CloudConfig, type Config, type Pack } from "./config.ts";
import { loadEnv, resolveSecret } from "./env.ts";
import {
  BOAT_PROXY_SENTINEL,
  FLOTILLA_BUNDLE_FILE,
  FORMER_BOAT_KEYS_DIR,
  LAUNCH_KEY_ACTIONS,
  bundleLocalFlotilla,
  installFlotilla,
  isSafeGitSource,
  ownSource,
  proxyableKinds,
  resolveNetworkPolicy,
  type Fleet,
} from "./fleet.ts";
import { loadRelayState, type RelayState } from "./relay/relaycast.ts";
import { RemoteClient, treeViewToken } from "./remote.ts";
import { findRysticAccount, isRysticEnabled } from "./simulators.ts";

export const CLOUD_LABEL = "flotilla.cloud";
export const CLOUD_ROLE_LABEL = "flotilla.role";
export const CLOUD_NAME_LABEL = "flotilla.name";
export const CLOUD_PORT_LABEL = "flotilla.port";
export const CLOUD_KEY_LABEL = "flotilla.keyId";

export const CLOUD_HOME_NAME = "flotilla-home";
export const CLOUD_DEFAULT_PORT = 4517;
export const CLOUD_DEFAULT_TYPE = "default";
export const CLOUD_KEY_TTL = "30d";
export const CLOUD_SERVICE_NAME = "flotilla-cloud.service";

export const CLOUD_BOAT_KEY_FILE = "~/.config/flotilla/secrets/boat.BOAT_API_KEY";
export const CLOUD_AUTH_TOKEN_FILE = "~/.config/flotilla/secrets/cloud.auth";
export const CLOUD_ENV_FILE = "~/.config/flotilla/cloud.env";
export const CLOUD_SLACK_BOT_FILE = "~/.config/flotilla/secrets/slack.SLACK_BOT_TOKEN";
export const CLOUD_SLACK_WEBHOOK_FILE = "~/.config/flotilla/secrets/slack.SLACK_WEBHOOK_URL";
export const CLOUD_RYSTIC_TOKEN_FILE = "~/.config/flotilla/secrets/rystic.RYSTIC_TOKEN";
export const CLOUD_SECRETS_DIR = "~/.config/flotilla/secrets";

/** States a boat answers commands in. */
export const LIVE_STATES = new Set(["ready", "idle", "running"]);
const ARCHIVED_STATES = new Set(["archived", "stopped"]);
const HOME_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CLOUD_TYPES: readonly string[] = ["small", "default", "large", "xlarge"];

/** The action that lets a key set a boat's network policy. */
export const NETWORK_WRITE = "network.write";

/**
 * Boat API scopes granted to the cloud home boat: launch and operate its own worker boats, and set each one's
 * network policy (network.write), so every boat it launches gets its own allow-list (pack hosts, account hosts)
 * as boats launched from your machine do. Never admin. The boats it lets launch boats get launch-scoped keys
 * without network.write.
 */
export function cloudKeyActions(config: Pick<Config, "rystic">): string[] {
  return [...LAUNCH_KEY_ACTIONS, NETWORK_WRITE, ...(isRysticEnabled(config) ? ["host"] : [])];
}

/**
 * Mints the home boat's scoped key. When Boat will not put network.write on a scoped key, one without it is
 * minted instead and the warning says what that means for the boats the home boat launches.
 */
export async function mintHomeKey(
  fleet: Fleet,
  req: { name: string; ttl: string; actions: string[] },
  warnings: string[],
): Promise<{ key: ScopedApiKey; actions: string[] }> {
  try {
    return { key: await fleet.boat.createScopedApiKey(req), actions: req.actions };
  } catch (e) {
    const refusedNetwork =
      e instanceof BoatError && [400, 403, 422].includes(e.status) && req.actions.includes(NETWORK_WRITE) && /network/i.test(e.body || e.message);
    if (!refusedNetwork) throw e;
    const actions = req.actions.filter((a) => a !== NETWORK_WRITE);
    const key = await fleet.boat.createScopedApiKey({ ...req, actions });
    warnings.push(
      `Boat would not give the home boat's key network.write (${(e as Error).message}), so the boats it launches run with what their Boat environment allows, not their own allow-list (pack hosts, account hosts); each launch says which hosts it could not add`,
    );
    return { key, actions };
  }
}

/** True when a key minted with `had` holds every action in `need`. */
export function keyHolds(had: string[] | undefined, need: string[]): boolean {
  return Boolean(had) && need.every((a) => had!.includes(a));
}

/**
 * The secret-store account a home box's tokens are kept under on this machine: one per box (`cloud-<name>`),
 * so bringing up a second box never overwrites the first one's tokens. A long name is cut and given a hash.
 */
export function cloudSecretOwner(name: string): string {
  const owner = `cloud-${name}`;
  return owner.length <= 40 ? owner : `cloud-${name.slice(0, 26).replace(/-+$/, "")}-${createHash("sha256").update(name).digest("hex").slice(0, 7)}`;
}

/** The name a cloud block is for: the one `cloud up` gave it, else the default. */
export function cloudBoxName(cloud: CloudConfig): string {
  return cloud.name ?? CLOUD_HOME_NAME;
}

/** What this machine has saved about the home box of this name: the current block when it is that box, else the one kept for it. */
export function savedCloud(config: Pick<Config, "cloud" | "cloudBoxes">, name: string): CloudConfig | undefined {
  if (config.cloud && (config.cloud.sandboxId || config.cloud.url) && cloudBoxName(config.cloud) === name) return config.cloud;
  return config.cloudBoxes?.[name];
}

/**
 * Points this machine at a home box: `next` becomes `cloud`, and the box `cloud` named before, when it is
 * another one, is kept in `cloudBoxes` (with its tokens) so `cloud use <name>` can point back at it.
 */
export function useCloud(config: Pick<Config, "cloud" | "cloudBoxes">, next: CloudConfig): void {
  const prev = config.cloud;
  const boxes: Record<string, CloudConfig> = { ...config.cloudBoxes };
  if (prev && (prev.sandboxId || prev.url) && cloudBoxName(prev) !== cloudBoxName(next)) {
    const { defaultRemote: _d, ...kept } = prev;
    boxes[cloudBoxName(prev)] = kept;
  }
  delete boxes[cloudBoxName(next)];
  config.cloud = next;
  if (Object.keys(boxes).length) config.cloudBoxes = boxes;
  else delete config.cloudBoxes;
}

/** Splits Boat's hosted port URL (`https://<sub-port>.on.boat.dev?_token=...`) into its base origin and edge token. */
export function splitHostedUrl(rawUrl: string): { origin: string; hostToken?: string } {
  const u = new URL(rawUrl);
  const hostToken = u.searchParams.get("_token") || undefined;
  return { origin: u.origin, ...(hostToken ? { hostToken } : {}) };
}

/**
 * Builds the browser URL for `flotilla cloud open`:
 * - Boat's `_token` (when present) stays in the query string so Boat's edge sets `_port_auth` and redirects.
 * - Flotilla's auth token travels in `#token=...` (URL fragment — never sent over HTTP or logged by proxies)
 *   and is exchanged immediately by the login page for an `HttpOnly; SameSite=Lax; Secure` session cookie.
 */
export function buildCloudOpenUrl(origin: string, authToken: string, hostToken?: string, path = "/"): string {
  const base = origin.replace(/\/+$/, "");
  const query = hostToken ? `?_token=${encodeURIComponent(hostToken)}` : "";
  return `${base}${path}${query}#token=${encodeURIComponent(authToken)}`;
}

export interface CloudHomeConfigInput {
  proxiedEnvs: Record<string, { environment: string; profile?: string }>;
  coordinatorAccount?: string;
  slack?: { user?: string; channel?: string; hasBotToken?: boolean; hasWebhook?: boolean };
  rysticEnabled?: boolean;
  /** Accounts whose secrets were written to the home boat's secret files (see `cloudSecretAccounts`). */
  secretAccounts?: string[];
  /** Who starts its boats: this machine's person, written out since the home boat has no git email of theirs. */
  person?: string;
  /** The home boat's own install id, so it lists only the boats it launched; it makes one itself when unset. */
  home?: string;
  /** Its scoped key may set a boat's network (network.write), so its boats get their own allow-list. */
  networkWrite?: boolean;
}

/** The home boat's 0600 file holding one variable of an account it carries. */
export function cloudAccountSecretFile(account: string, variable: string): string {
  return `${CLOUD_SECRETS_DIR}/${account}.${variable}`;
}

const MODEL_VARS = new Set(CREDENTIALS.filter((k) => k.billing !== "none").flatMap((k) => k.env));
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The accounts the home boat holds as real secrets in its secret files: every
 * account in the config (the ones its packs and presets name come from here)
 * that is not a model account. That is service accounts with billing "none"
 * (GitHub, Linear, Sentry, …) and accounts of custom variables. Model keys are
 * never copied (they go through Boat's AI proxy), and Rystic has its own file.
 */
export function cloudSecretAccounts(config: Pick<Config, "accounts">): string[] {
  return Object.entries(config.accounts)
    .filter(([name, a]) => {
      const vars = Object.keys(a.env);
      return (
        ACCOUNT_NAME_RE.test(name) &&
        !a.boatEnvironment &&
        !a.boatProfile &&
        a.vendor !== "rystic" &&
        vars.length > 0 &&
        vars.every((v) => VAR_NAME_RE.test(v) && v !== "RYSTIC_TOKEN" && !MODEL_VARS.has(v))
      );
    })
    .map(([name]) => name);
}

/** A carried account as the home boat's config names it: each variable read from its secret file there. */
function cloudSecretAccount(name: string, account: Account): Account {
  const { claudeConfigDir: _c, ...rest } = account;
  return { ...rest, env: Object.fromEntries(Object.keys(account.env).map((v) => [v, { fromFile: cloudAccountSecretFile(name, v) }])) };
}

/** Reads here the secrets of the accounts the home boat carries; one that cannot be read is left off, with a warning. */
function cloudSecretFiles(fleet: Fleet, warnings: string[]): { accounts: string[]; files: { path: string; content: string }[] } {
  const accounts: string[] = [];
  const files: { path: string; content: string }[] = [];
  for (const name of cloudSecretAccounts(fleet.config)) {
    let env: Record<string, string>;
    try {
      env = fleet.accountEnv([name]);
    } catch (e) {
      warnings.push(`${(e as Error).message}, so account ${name} was not copied to the cloud home boat`);
      continue;
    }
    accounts.push(name);
    for (const [v, value] of Object.entries(env)) {
      files.push({ path: cloudAccountSecretFile(name, v).replace(/^~\//, ""), content: value.trim() + "\n" });
    }
  }
  return { accounts, files };
}

/** A pack as a home boat holds it: no env files (they stay on this machine), its accounts kept to `kept` when given. */
function cloudPack(pack: Pack, kept?: Set<string>): Pack {
  const { envFiles: _ef, allowEnvFiles: _aef, forwardEnvFiles: _ff, partialEnvFiles: _pf, ...rest } = pack;
  return { ...rest, ...(pack.accounts && kept ? { accounts: pack.accounts.filter((a) => kept.has(a)) } : {}) };
}

/** What a running home boat's config takes in when `cloud up` reuses it (see `cloudAccountsPatch`). */
export interface CloudConfigPatch {
  /** The carried accounts, each variable read from its secret file there. */
  accounts: Record<string, Account>;
  /** For each pack of the same name there, the carried accounts it names here. */
  packs: Record<string, string[]>;
  /** For each preset of the same name there, the carried accounts it names here. */
  agents: Record<string, string[]>;
  /** Packs it does not have yet, as `cloudHomeConfig` writes them; there, they keep only the accounts it holds. */
  newPacks: Record<string, Pack>;
  /** For each pack of the same name there, the extra network hosts it names here. */
  packHosts: Record<string, string[]>;
  /** Extra network hosts for every boat (top-level `networkAllow`). */
  networkAllow: string[];
  /** The pack a boat gets when none is named; taken only when it has none. */
  defaultPack?: string;
  /** Who starts its boats and coordinators: the person this machine's config names, written over what it says. */
  person?: string;
  /** Who starts them when this machine's config names no one (its git email): taken only when it records no one. */
  personIfNone?: string;
  /** Whether its scoped key may set a boat's network; unset leaves what it says. */
  networkWrite?: boolean;
}

/**
 * What a running home boat's config takes in when `cloud up` reuses it: the
 * carried accounts, and for each pack and preset of the same name there, the
 * carried accounts it names here; the packs it lacks, each pack's extra network
 * hosts, the default pack when it has none, and the person.
 */
export function cloudAccountsPatch(config: Config, names: string[], extra: { person?: string; networkWrite?: boolean } = {}): CloudConfigPatch {
  const carried = new Set(names);
  const named = (o: Record<string, { accounts?: string[] }>) =>
    Object.fromEntries(
      Object.entries(o)
        .map(([n, p]) => [n, (p.accounts ?? []).filter((a) => carried.has(a))] as const)
        .filter(([, list]) => list.length > 0),
    );
  const hostsOf = (p: Pack) => [...new Set([...(p.networkAllow ?? []), ...(p.network?.allow ?? [])].map((h) => h.trim()).filter(Boolean))];
  const person = cleanPerson(config.person);
  const personIfNone = person ? undefined : cleanPerson(extra.person);
  return {
    accounts: Object.fromEntries(names.filter((n) => config.accounts[n]).map((n) => [n, cloudSecretAccount(n, config.accounts[n])])),
    packs: named(config.packs),
    agents: named(config.agents),
    newPacks: Object.fromEntries(Object.entries(config.packs).map(([n, p]) => [n, cloudPack(p)])),
    packHosts: Object.fromEntries(
      Object.entries(config.packs)
        .map(([n, p]) => [n, hostsOf(p)] as const)
        .filter(([, list]) => list.length > 0),
    ),
    networkAllow: [...new Set(config.networkAllow ?? [])],
    ...(config.defaultPack ? { defaultPack: config.defaultPack } : {}),
    ...(person ? { person } : {}),
    ...(personIfNone ? { personIfNone } : {}),
    ...(extra.networkWrite !== undefined ? { networkWrite: extra.networkWrite } : {}),
  };
}

/** Shell commands that write the carried accounts' secret files on the home boat (0600, in its 0700 secrets directory). */
export function cloudSecretFilesScript(files: { path: string; content: string }[]): string {
  return [
    "set -e",
    "mkdir -p ~/.config/flotilla/secrets && chmod 700 ~/.config/flotilla/secrets",
    ...files.map((f) => `printf '%s' '${Buffer.from(f.content, "utf8").toString("base64")}' | base64 -d > ~/${f.path} && chmod 600 ~/${f.path}`),
  ].join("\n");
}

/**
 * A command that merges `cloudAccountsPatch` into the home boat's config, keeping everything else in it as it
 * is: a pack it has keeps its own settings and takes the carried accounts and the extra hosts; a pack it lacks
 * is added, naming only accounts it holds; the default pack is taken only when it has none.
 */
export function cloudMergeAccountsScript(patch: Partial<CloudConfigPatch> & Pick<CloudConfigPatch, "accounts" | "packs" | "agents">): string {
  const b64 = Buffer.from(JSON.stringify(patch), "utf8").toString("base64");
  const js = [
    'const fs=require("fs"),f=process.env.HOME+"/.config/flotilla/config.json";',
    "const c=JSON.parse(fs.readFileSync(f,\"utf8\")),p=JSON.parse(Buffer.from(process.argv[1],\"base64\").toString(\"utf8\"));",
    "const u=(a,b)=>[...new Set([...(a||[]),...b])];",
    "c.accounts={...c.accounts,...p.accounts};c.packs=c.packs||{};",
    "for(const[n,k]of Object.entries(p.newPacks||{}))if(!c.packs[n]){const x={...k};if(x.accounts){x.accounts=x.accounts.filter((a)=>c.accounts[a]);if(!x.accounts.length)delete x.accounts;}c.packs[n]=x;}",
    'for(const k of ["packs","agents"])for(const[n,l]of Object.entries(p[k]||{})){const x=c[k]&&c[k][n];if(x)x.accounts=u(x.accounts,l);}',
    "for(const[n,l]of Object.entries(p.packHosts||{})){const x=c.packs[n];if(x)x.networkAllow=u(x.networkAllow,l);}",
    "if(p.networkAllow&&p.networkAllow.length)c.networkAllow=u(c.networkAllow,p.networkAllow);",
    "if(p.defaultPack&&!c.defaultPack&&c.packs[p.defaultPack])c.defaultPack=p.defaultPack;",
    "if(p.person)c.person=p.person;else if(p.personIfNone&&!c.person)c.person=p.personIfNone;",
    'if(typeof p.networkWrite==="boolean"){c.boat=c.boat||{};if(p.networkWrite)c.boat.networkWrite=true;else delete c.boat.networkWrite;}',
    'fs.writeFileSync(f+".tmp",JSON.stringify(c,null,2)+"\\n",{mode:0o600});fs.renameSync(f+".tmp",f);',
  ].join("");
  return `node -e '${js}' '${b64}'`;
}

/**
 * Brings a reused home boat up to date: its carried accounts' secret files, then its config (accounts, packs and
 * their accounts and hosts, the default pack, the person, whether its key sets networks). The service restart
 * after this picks them up.
 */
export async function syncCloudAccounts(fleet: Fleet, sandboxId: string, warnings: string[], extra: { networkWrite?: boolean } = {}): Promise<void> {
  const carried = cloudSecretFiles(fleet, warnings);
  try {
    if (carried.files.length) {
      // The command holds the secrets, so it is left out of the audit log.
      const wrote = await quietly(() => fleet.boat.exec(sandboxId, cloudSecretFilesScript(carried.files), 60));
      if (wrote.exitCode !== 0) throw new Error(`writing the secret files failed: ${(wrote.stderr || wrote.stdout).trim().slice(-300)}`);
    }
    const patch = cloudAccountsPatch(fleet.config, carried.accounts, { person: fleet.person, ...extra });
    const merged = await fleet.boat.exec(sandboxId, cloudMergeAccountsScript(patch), 60);
    if (merged.exitCode !== 0) throw new Error(`updating its config failed: ${(merged.stderr || merged.stdout).trim().slice(-300)}`);
  } catch (e) {
    const what = carried.accounts.length ? `accounts ${carried.accounts.join(", ")}, packs and person` : "packs and person";
    warnings.push(`${what} were not brought up to date on the cloud home boat: ${(e as Error).message}`);
  }
}

/**
 * Builds the sanitized config placed on the cloud home boat:
 * - uses the home boat's launch-scoped Boat API key (in a 0600 file, never the user's admin key)
 * - keeps Boat AI-proxied model accounts (no raw model keys, no envFiles, no local claudeConfigDir)
 * - keeps `secretAccounts` (service accounts such as GitHub and Linear), each variable read from a 0600 file on the home boat
 * - runs the coordinator through Boat's AI credentials proxy (`coordinator.boatProxy = true`)
 * - carries optional Slack (via a 0600 file, never macOS keychain commands) and optional Rystic only when configured
 * - records the person who starts its boats, and its own install id (not this machine's: it lists only its own boats)
 */
export function cloudHomeConfig(config: Config, input: CloudHomeConfigInput): Config {
  const keptAccounts = Object.keys(config.accounts).filter((name) => {
    const a = config.accounts[name];
    return Boolean(a && (input.proxiedEnvs[name] || a.boatEnvironment || a.boatProfile));
  });
  const accounts: Config["accounts"] = Object.fromEntries(
    keptAccounts.map((name) => {
      const { claudeConfigDir, ...rest } = config.accounts[name];
      const envInfo = input.proxiedEnvs[name];
      return [
        name,
        {
          ...rest,
          env: Object.fromEntries(Object.keys(rest.env).map((v) => [v, { fromEnv: BOAT_PROXY_SENTINEL }])),
          ...(envInfo?.environment ? { boatEnvironment: envInfo.environment } : {}),
          ...(envInfo?.profile ? { boatProfile: envInfo.profile } : {}),
          ...(claudeConfigDir ? { plan: true } : {}),
        },
      ];
    }),
  );
  for (const name of input.secretAccounts ?? []) {
    if (config.accounts[name] && !accounts[name]) accounts[name] = cloudSecretAccount(name, config.accounts[name]);
  }

  let rystic: Config["rystic"];
  if (input.rysticEnabled && isRysticEnabled(config)) {
    const rysticAccount = findRysticAccount(config) ?? "rystic";
    accounts[rysticAccount] = {
      vendor: "rystic",
      env: { RYSTIC_TOKEN: { fromFile: CLOUD_RYSTIC_TOKEN_FILE } },
    };
    rystic = { ...config.rystic, enabled: true, account: rysticAccount };
  }

  const keptSet = new Set(Object.keys(accounts));
  const slack =
    input.slack && (input.slack.hasBotToken || input.slack.hasWebhook)
      ? {
          ...(input.slack.user ? { user: input.slack.user } : {}),
          ...(input.slack.channel ? { channel: input.slack.channel } : {}),
          ...(input.slack.hasBotToken
            ? { botToken: { fromFile: CLOUD_SLACK_BOT_FILE } }
            : { webhookUrl: { fromFile: CLOUD_SLACK_WEBHOOK_FILE } }),
        }
      : undefined;

  const person = cleanPerson(input.person) ?? cleanPerson(config.person);
  const { networkWrite: _nw, ...localBoat } = config.boat;
  return {
    ...(person ? { person } : {}),
    ...(input.home ? { home: input.home } : {}),
    envFiles: [],
    boat: {
      ...localBoat,
      apiKey: { fromFile: CLOUD_BOAT_KEY_FILE },
      aiProxy: true,
      scopedKey: true,
      ...(input.networkWrite ? { networkWrite: true } : {}),
    },
    ...(config.networkAllow?.length ? { networkAllow: [...config.networkAllow] } : {}),
    accounts,
    agents: Object.fromEntries(
      Object.entries(config.agents).map(([n, p]) => [n, { ...p, accounts: p.accounts.filter((a) => keptSet.has(a)) }]),
    ),
    packs: Object.fromEntries(Object.entries(config.packs).map(([n, p]) => [n, cloudPack(p, keptSet)])),
    ...(config.defaultPack ? { defaultPack: config.defaultPack } : {}),
    ...(config.defaults ? { defaults: config.defaults } : {}),
    ...(config.pushCi ? { pushCi: config.pushCi } : {}),
    ...(config.boatTypes ? { boatTypes: config.boatTypes } : {}),
    ...(config.routing ? { routing: config.routing } : {}),
    ...(config.postTurnCompactTokens !== undefined ? { postTurnCompactTokens: config.postTurnCompactTokens } : {}),
    ...(config.hardCompactTokens !== undefined ? { hardCompactTokens: config.hardCompactTokens } : {}),
    ...(config.autoCompactTokens !== undefined ? { autoCompactTokens: config.autoCompactTokens } : {}),
    ...(config.prices ? { prices: config.prices } : {}),
    ...(config.budget ? { budget: config.budget } : {}),
    setup: { completedAt: config.setup?.completedAt ?? new Date().toISOString() },
    ...(slack ? { slack } : {}),
    ...(rystic ? { rystic } : {}),
    coordinator: {
      ...(config.coordinator?.model ? { model: config.coordinator.model } : {}),
      ...(config.coordinator?.checkInMinutes !== undefined ? { checkInMinutes: config.coordinator.checkInMinutes } : {}),
      ...(config.coordinator?.watchSeconds !== undefined ? { watchSeconds: config.coordinator.watchSeconds } : {}),
      ...(config.coordinator?.keepCloudAlive !== undefined ? { keepCloudAlive: config.coordinator.keepCloudAlive } : {}),
      ...(input.coordinatorAccount ? { account: input.coordinatorAccount } : {}),
      boatProxy: true,
    },
  };
}

/** Wrapper executed by the supervisor on the home boat; loads Boat's AI proxy env and starts `flotilla ui`. */
export function cloudRunScript(): string {
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'export HOME="${HOME:-/home/user}"',
    'export PATH="/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$PATH"',
    "unset FLOTILLA_BOAT FLOTILLA_DEPTH",
    "if [ -r /run/ascii-secrets/env.sh ]; then",
    "  . /run/ascii-secrets/env.sh",
    "fi",
    'if [ -r "$HOME/.config/flotilla/cloud.env" ]; then',
    '  . "$HOME/.config/flotilla/cloud.env"',
    "fi",
    'exec flotilla ui --port "${FLOTILLA_PORT:-4517}" --no-open',
    "",
  ].join("\n");
}

/** Systemd unit installed on the home boat so Flotilla restarts automatically on crash or Boat stop/resume. */
export function cloudSystemdUnit(): string {
  return [
    "[Unit]",
    "Description=Flotilla cloud coordinator, page server, and mailbox bridge",
    "After=network-online.target ascii-agent.service",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "User=user",
    "WorkingDirectory=/home/user",
    "ExecStart=/bin/bash /home/user/.flotilla/cloud-run.sh",
    "Restart=always",
    "RestartSec=2",
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/** Where a home boat has no systemd, its supervisor: a shell loop that starts `flotilla ui` again whenever it ends. */
export const CLOUD_SUPERVISOR_LOOP =
  "nohup bash -c 'exec -a cloud-supervisor bash -c \"while true; do bash ~/.flotilla/cloud-run.sh >> ~/.flotilla/cloud.log 2>&1; sleep 2; done\"' >/dev/null 2>&1 &";

export const CLOUD_BUNDLE_FILE = FLOTILLA_BUNDLE_FILE;
export { bundleLocalFlotilla };

/** The variable in a home box's cloud.env that names the box: the name `cloud up` gave it, as its `flotilla.name` label has it. */
export const CLOUD_NAME_ENV = "FLOTILLA_CLOUD_NAME";

/** The line of a home box's cloud.env that names it (`export FLOTILLA_CLOUD_NAME=zach-home`), for a name `cloud up` takes; else undefined. */
export function cloudNameLine(name: string | undefined): string | undefined {
  return name && HOME_NAME_RE.test(name) ? `export ${CLOUD_NAME_ENV}=${name}` : undefined;
}

/** What a home box's cloud.env holds: its port, public URL, access token file, that it is a home box, and its name. */
export function cloudEnvContent(opts: { port: number; publicOrigin: string; name?: string }): string {
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const named = cloudNameLine(opts.name);
  return [
    `export FLOTILLA_PORT=${opts.port}`,
    `export FLOTILLA_PUBLIC_URL=${quote(opts.publicOrigin)}`,
    'export FLOTILLA_AUTH_TOKEN_FILE="$HOME/.config/flotilla/secrets/cloud.auth"',
    "export FLOTILLA_CLOUD_HOME=1",
    ...(named ? [named] : []),
  ].join("\n");
}

/**
 * The name of the cloud home box this runs on (`zach-home`), which its pages are titled with; undefined anywhere
 * else, so a page run locally keeps its own titles. A home box runs with FLOTILLA_CLOUD_HOME=1, and its name is
 * FLOTILLA_CLOUD_NAME, which `cloud up` and `cloud update` put in its cloud.env. A box whose cloud.env does not
 * name it yet (one set up, or updated, by an older flotilla) asks Boat for the `flotilla.name` label of the
 * sandbox it is (BOAT_ID, which Boat sets on every boat); one Boat does not answer about stays unnamed.
 */
export async function homeBoxName(env: NodeJS.ProcessEnv, boat?: { get(id: string): Promise<Sandbox> }): Promise<string | undefined> {
  if (env.FLOTILLA_CLOUD_HOME !== "1") return undefined;
  const named = env[CLOUD_NAME_ENV]?.trim();
  if (named && HOME_NAME_RE.test(named)) return named;
  const id = (env.BOAT_ID || env.BOX_ID || "").trim();
  if (!boat || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return undefined;
  try {
    const labels = (await boat.get(id)).labels ?? {};
    const name = labels[CLOUD_NAME_LABEL];
    return labels[CLOUD_LABEL] === "1" && name && HOME_NAME_RE.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Shell script that hardens permissions, writes `cloud.env`, installs flotilla, and enables the supervisor.
 * With `bundleBytes` (the size of the bundle uploaded to the boat) it waits for the bundle to be there
 * at that size and stops with an error when it is not, instead of starting a service with no flotilla.
 */
export function cloudInstallSupervisorScript(opts: {
  port: number;
  publicOrigin: string;
  /** The home box's name, which its pages are titled with. */
  name?: string;
  source?: string;
  commit?: string;
  bundleBytes?: number;
}): string {
  const envContent = cloudEnvContent(opts);
  const bytes = opts.bundleBytes !== undefined ? Math.floor(opts.bundleBytes) : undefined;
  const awaitBundle =
    bytes === undefined
      ? []
      : [
          `bundle_size() { if [ -f ~/${CLOUD_BUNDLE_FILE} ]; then echo $(( $(wc -c < ~/${CLOUD_BUNDLE_FILE}) )); else echo none; fi; }`,
          `for _ in $(seq 1 60); do [ "$(bundle_size)" = ${bytes} ] && break; sleep 1; done`,
          `got=$(bundle_size)`,
          `if [ "$got" != ${bytes} ]; then echo "the flotilla bundle uploaded to ~/${CLOUD_BUNDLE_FILE} did not arrive whole: expected ${bytes} bytes, found $got" >&2; exit 1; fi`,
          `[ -r ~/${CLOUD_BUNDLE_FILE} ] || sudo chown "$(id -u):$(id -g)" ~/${CLOUD_BUNDLE_FILE}`,
        ];
  const unpackBundle = [
    ...awaitBundle,
    `if [ -f ~/${CLOUD_BUNDLE_FILE} ]; then`,
    "  rm -rf ~/.flotilla/src && mkdir -p ~/.flotilla/src",
    `  node -e 'const fs=require("fs"),p=require("path"),z=require("zlib");const d=JSON.parse(z.gunzipSync(Buffer.from(fs.readFileSync(process.env.HOME+"/${CLOUD_BUNDLE_FILE}","utf8"),"base64")).toString("utf8"));for(const[k,v]of Object.entries(d)){const f=p.join(process.env.HOME,".flotilla/src",k);fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,v,"utf8");}'`,
    `  rm -f ~/${CLOUD_BUNDLE_FILE}`,
    "  cd ~/.flotilla/src",
    "  npm install --omit=dev --no-audit --no-fund --silent",
    "  chmod +x ~/.flotilla/src/bin/flotilla.mjs",
    "  sudo ln -sf ~/.flotilla/src/bin/flotilla.mjs /usr/local/bin/flotilla",
    ...(opts.source ? ["else", installFlotilla(opts.source, opts.commit).replace(/^/gm, "  ")] : []),
    "fi",
  ].join("\n");
  return [
    "set -euo pipefail",
    "mkdir -p ~/.config/flotilla ~/.config/flotilla/secrets ~/.flotilla",
    "chmod 700 ~/.config/flotilla ~/.config/flotilla/secrets",
    "chmod 600 ~/.config/flotilla/config.json 2>/dev/null || true",
    "chmod 600 ~/.config/flotilla/secrets/* 2>/dev/null || true",
    "chmod 600 ~/.config/flotilla/relay.json 2>/dev/null || true",
    "chmod 700 ~/.flotilla/cloud-run.sh",
    `cat > ~/.config/flotilla/cloud.env <<'FLOTILLA_CLOUD_ENV_EOF'\n${envContent}\nFLOTILLA_CLOUD_ENV_EOF`,
    "chmod 600 ~/.config/flotilla/cloud.env",
    unpackBundle,
    "if command -v systemctl >/dev/null && systemctl list-units >/dev/null 2>&1; then",
    `  sudo tee /etc/systemd/system/${CLOUD_SERVICE_NAME} >/dev/null <<'FLOTILLA_UNIT_EOF'\n${cloudSystemdUnit()}FLOTILLA_UNIT_EOF`,
    "  sudo systemctl daemon-reload",
    `  sudo systemctl enable ${CLOUD_SERVICE_NAME}`,
    `  sudo systemctl restart ${CLOUD_SERVICE_NAME}`,
    "else",
    "  pkill -f 'cloud-supervisor' 2>/dev/null || true",
    `  ${CLOUD_SUPERVISOR_LOOP}`,
    "fi",
  ].join("\n");
}

function pickCoordinatorAccount(config: Config, proxiedAccounts: string[]): string | undefined {
  const preferred = config.coordinator?.account;
  const isAnthropic = (name: string) => {
    const a = config.accounts[name];
    return Boolean(a && (a.vendor === "anthropic" || "ANTHROPIC_API_KEY" in a.env || "CLAUDE_CODE_OAUTH_TOKEN" in a.env));
  };
  if (preferred && proxiedAccounts.includes(preferred) && isAnthropic(preferred)) return preferred;
  return proxiedAccounts.find(isAnthropic);
}

function isKeyExpiringSoon(expiresAt?: string, withinMs = 24 * 3600_000): boolean {
  if (!expiresAt) return false;
  const t = Date.parse(expiresAt);
  return Number.isFinite(t) && t - Date.now() < withinMs;
}

/**
 * The home box of this name: the one this machine saved for that name, else the one Boat lists with that
 * name. The box saved for another name is never taken for this one, so `cloud up <new name>` makes a new box.
 */
async function findExistingHomeBoat(fleet: Fleet, name: string): Promise<Sandbox | undefined> {
  const savedId = savedCloud(fleet.config, name)?.sandboxId;
  if (savedId) {
    try {
      const sb = await fleet.boat.get(savedId);
      const labelled = sb.labels?.[CLOUD_NAME_LABEL];
      if (sb.state !== "deleted" && (!labelled || labelled === name)) return sb;
    } catch (e) {
      if (!(e instanceof BoatError && e.status === 404)) throw e;
    }
  }
  const fullName = fleet.config.boat.namePrefix + name;
  const candidates = [
    ...(await fleet.boat.list(`${CLOUD_LABEL}=1`).catch(() => [])),
    ...(await fleet.boat.list(`${CLOUD_LABEL}=1`, { state: "archived" }).catch(() => [])),
  ];
  const seen = new Set<string>();
  for (const sb of candidates) {
    if (seen.has(sb.id) || sb.state === "deleted") continue;
    seen.add(sb.id);
    if (sb.name === fullName || sb.labels?.[CLOUD_NAME_LABEL] === name) return sb;
  }
  return undefined;
}

/** Waits until the home boat's page answers with its auth token, or throws when it has not within the timeout. */
export async function waitForRemoteHealth(
  origin: string,
  authToken: string,
  hostToken: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs = 90_000,
  pollMs = 1500,
): Promise<void> {
  const client = new RemoteClient({ url: origin, authToken, hostToken }, fetchImpl);
  const deadline = Date.now() + timeoutMs;
  let lastError = "service did not respond";
  while (Date.now() < deadline) {
    try {
      await client.setup();
      return;
    } catch (e) {
      lastError = (e as Error).message;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`cloud Flotilla at ${origin} did not become ready within ${Math.round(timeoutMs / 1000)}s (${lastError})`);
}

/** Polls until a boat asked to stop is stopped, which is when Boat has snapshotted its disk and it can be resumed. */
async function waitStopped(fleet: Fleet, id: string, timeoutMs = 600_000): Promise<Sandbox> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sb = await fleet.boat.get(id);
    if (ARCHIVED_STATES.has(sb.state)) return sb;
    if (["error", "failed", "deleted"].includes(sb.state)) throw new Error(`home boat ${id} is ${sb.state} after it was asked to stop${sb.error ? `: ${sb.error}` : ""}`);
    if (Date.now() > deadline) {
      throw new Error(`home boat ${id} was still ${sb.state} ${Math.round(timeoutMs / 1000)}s after it was asked to stop; once it is stopped, run \`flotilla cloud up\` again to resume it`);
    }
    await new Promise((r) => setTimeout(r, fleet.pollMs));
  }
}

/**
 * Moves the home boat to another machine size and keeps its disk. A running boat
 * is stopped, so Boat snapshots its disk, then it is resumed from that snapshot on
 * the new size. If Boat refuses the new size (the plan does not allow it, or the
 * data does not fit a smaller one), the boat is resumed on its old size so it is
 * not left stopped, and a warning says so.
 */
async function resizeHomeBoat(
  fleet: Fleet,
  sb: Sandbox,
  size: { from: string; to: string },
  ttl: { ttlSeconds?: number | null },
  log: (line: string) => void,
  warnings: string[],
): Promise<{ sandbox: Sandbox; resized: boolean }> {
  if (LIVE_STATES.has(sb.state)) {
    log(`Stopping cloud home boat ${sb.name} (${sb.id}) to resize it from ${size.from} to ${size.to}; Boat snapshots its disk...`);
    await fleet.boat.stop(sb.id);
    await waitStopped(fleet, sb.id);
  }
  log(`Resuming cloud home boat ${sb.name} (${sb.id}) on ${size.to} from its disk snapshot...`);
  try {
    await fleet.boat.resume(sb.id, { ...ttl, type: size.to });
  } catch (e) {
    const refused = (e as Error).message;
    log(`Boat would not resume it on ${size.to}; resuming it on ${size.from}...`);
    try {
      await fleet.boat.resume(sb.id, ttl);
    } catch (e2) {
      throw new Error(`home boat ${sb.id} is stopped: Boat would not resume it on ${size.to} (${refused}) nor on ${size.from} (${(e2 as Error).message}); its disk is kept in its snapshot`);
    }
    warnings.push(`home boat was not resized: Boat would not resume it on ${size.to} (${refused}), so it was resumed on ${size.from} with its disk`);
    return { sandbox: await fleet.boat.waitReady(sb.id), resized: false };
  }
  return { sandbox: await fleet.boat.waitReady(sb.id), resized: true };
}

/**
 * A command that puts a new scoped Boat key on the home boat and keeps the one it replaces in
 * FORMER_BOAT_KEYS_DIR (named by its id), where the home boat's fleet finds it to delete the boats it made.
 */
export function cloudReplaceKeyScript(b64Key: string, formerKeyId?: string): string {
  const keep = (formerKeyId ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "former";
  const dir = FORMER_BOAT_KEYS_DIR;
  return [
    "set -e",
    `mkdir -p ${dir} && chmod 700 ~/.config/flotilla/secrets ${dir}`,
    `if [ -s ${CLOUD_BOAT_KEY_FILE} ]; then cp ${CLOUD_BOAT_KEY_FILE} ${dir}/${keep}.$(date +%s) && chmod 600 ${dir}/${keep}.*; fi`,
    `printf '%s' '${b64Key}' | base64 -d > ${CLOUD_BOAT_KEY_FILE}.new && chmod 600 ${CLOUD_BOAT_KEY_FILE}.new && mv ${CLOUD_BOAT_KEY_FILE}.new ${CLOUD_BOAT_KEY_FILE}`,
  ].join("\n");
}

/** A command that sets `boat.maxBoats` in the home boat's config, leaving the rest of the config as it is. */
export function cloudMaxBoatsScript(maxBoats: number): string {
  if (!Number.isInteger(maxBoats) || maxBoats < 1) throw new Error(`maxBoats must be a whole number, 1 or more (got ${maxBoats})`);
  const js = [
    'const fs=require("fs"),f=process.env.HOME+"/.config/flotilla/config.json";',
    'const c=JSON.parse(fs.readFileSync(f,"utf8"));',
    `c.boat={...c.boat,maxBoats:${maxBoats}};`,
    'fs.writeFileSync(f+".tmp",JSON.stringify(c,null,2)+"\\n",{mode:0o600});fs.renameSync(f+".tmp",f);',
  ].join("");
  return `node -e '${js}'`;
}

export interface CloudUpOptions {
  name?: string;
  /**
   * Machine size. A new home boat defaults to the config's boat.type. An existing home boat of another
   * size is resized to it, keeping its disk; without it, an existing home boat keeps its size.
   */
  type?: "small" | "default" | "large" | "xlarge";
  /** The home boat's `boat.maxBoats`: the most boats its fleet holds at once. Saved as `cloud.maxBoats` and set on each `cloud up`. */
  maxBoats?: number;
  port?: number;
  /** Lifetime in seconds; omit (undefined) for no auto-stop on paid Boat plans. */
  ttlSeconds?: number | null;
  /** Save `cloud.defaultRemote = true` so CLI commands target the cloud home boat by default. */
  defaultRemote?: boolean;
  /** Override git URL used to install flotilla on the home boat. */
  source?: string;
  /** Override git commit checked out on the home boat. */
  commit?: string;
  secrets?: SecretStore;
  saveConfig?: (config: Config) => void;
  relayState?: RelayState | null;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  healthTimeoutMs?: number;
  healthPollMs?: number;
}

export interface CloudUpResult {
  action: "created" | "reused" | "resumed" | "resized";
  sandboxId: string;
  name: string;
  state: string;
  url: string;
  openUrl: string;
  port: number;
  warnings: string[];
  /** What `type` did to an existing home boat: its size before and after (the same when it was already that size). */
  resize?: { from: string; to: string };
  /** The `boat.maxBoats` set on the home boat by this run. */
  maxBoats?: number;
}

/** The lines `flotilla cloud up` prints about what it did. */
export function cloudUpReport(r: CloudUpResult): string[] {
  return [
    `cloud home boat ${r.name} (${r.sandboxId}) ${r.action}`,
    ...(r.resize ? [`  type:    ${r.resize.from === r.resize.to ? `already ${r.resize.to}` : `${r.resize.from} -> ${r.resize.to} (disk kept)`}`] : []),
    ...(r.maxBoats !== undefined ? [`  boats:   at most ${r.maxBoats} at once (boat.maxBoats on the home boat)`] : []),
    `  url:     ${r.url}`,
    `  open:    flotilla cloud open`,
    `  cli:     flotilla --remote ls   (or \`flotilla cloud use remote\`)`,
    `  state:   persisted on the home boat via Boat disk snapshots`,
  ];
}

/** Launches (or reuses / resumes) the long-lived cloud home boat running the full Flotilla stack. */
export async function cloudUp(fleet: Fleet, opts: CloudUpOptions = {}): Promise<CloudUpResult> {
  const config = fleet.config;
  const name = opts.name ?? config.cloud?.name ?? CLOUD_HOME_NAME;
  if (!HOME_NAME_RE.test(name)) {
    throw new Error(`cloud home boat name ${JSON.stringify(name)} must be lower-case letters, digits and dashes, at most 40`);
  }
  const port = opts.port ?? config.cloud?.port ?? CLOUD_DEFAULT_PORT;
  if (opts.type !== undefined && !CLOUD_TYPES.includes(opts.type)) {
    throw new Error(`--type must be one of ${CLOUD_TYPES.join(", ")} (got ${JSON.stringify(opts.type)})`);
  }
  // The home boat's size: --type, else the config's boat.type, else Boat's default. A new home boat is made
  // at it; an existing one of another size is resized only when --type asks, so a plain `cloud up` never stops it.
  const type = opts.type ?? config.boat.type ?? CLOUD_DEFAULT_TYPE;
  const maxBoats = opts.maxBoats ?? config.cloud?.maxBoats;
  if (maxBoats !== undefined && (!Number.isInteger(maxBoats) || maxBoats < 1)) {
    throw new Error(`--max-boats must be a whole number, 1 or more (got ${maxBoats})`);
  }
  const store = opts.secrets ?? defaultStore();
  const save = opts.saveConfig ?? saveConfig;
  const fetchImpl = opts.fetch ?? fetch;
  const log = opts.log ?? (() => {});
  const env = loadEnv(config.envFiles);
  const warnings: string[] = [];

  const existing = await findExistingHomeBoat(fleet, name);
  // What this machine saved about this box (its tokens and key); another box's is never used, nor dropped.
  const saved = savedCloud(config, name);
  const owner = cloudSecretOwner(name);
  const sameRef = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  // Reuse or resume an existing home boat while keeping all disk state intact.
  if (existing && (LIVE_STATES.has(existing.state) || ARCHIVED_STATES.has(existing.state))) {
    let action: CloudUpResult["action"] = "reused";
    let sandbox = existing;
    let resize: CloudUpResult["resize"];
    const ttl = opts.ttlSeconds !== undefined ? { ttlSeconds: opts.ttlSeconds } : {};
    const from = opts.type ? existing.type ?? (await fleet.boat.get(existing.id)).type : existing.type;
    if (opts.type && !from) warnings.push(`Boat did not say what size the home boat is, so it was not resized to ${opts.type}`);
    if (!opts.type && from && config.boat.type && from !== config.boat.type) {
      warnings.push(
        `the home boat is ${from} but boat.type in the config is ${config.boat.type}; it was not resized. Pass --type ${config.boat.type} to resize it (it is stopped and resumed on that size, keeping its disk)`,
      );
    }
    if (opts.type && from && from !== opts.type) {
      const r = await resizeHomeBoat(fleet, existing, { from, to: opts.type }, ttl, log, warnings);
      sandbox = r.sandbox;
      action = r.resized ? "resized" : "resumed";
      if (r.resized) {
        resize = { from, to: sandbox.type ?? opts.type };
        if (resize.to !== opts.type) warnings.push(`Boat reports the home boat as ${resize.to} after resizing it to ${opts.type}`);
      }
    } else {
      if (opts.type && from) resize = { from, to: from };
      if (ARCHIVED_STATES.has(existing.state)) {
        log(`Resuming cloud home boat ${existing.name} (${existing.id}) from its Boat disk snapshot...`);
        await fleet.boat.resume(existing.id, ttl);
        sandbox = await fleet.boat.waitReady(existing.id);
        action = "resumed";
      } else {
        log(`Reusing running cloud home boat ${existing.name} (${existing.id})...`);
      }
    }

    // Set the home boat's boat.maxBoats; the service restart below makes its fleet take it.
    let appliedMaxBoats: number | undefined;
    if (maxBoats !== undefined) {
      const set = await fleet.boat
        .exec(sandbox.id, cloudMaxBoatsScript(maxBoats), 30)
        .catch((e) => ({ exitCode: -1, stdout: "", stderr: (e as Error).message }));
      if (set.exitCode === 0) appliedMaxBoats = maxBoats;
      else warnings.push(`could not set boat.maxBoats to ${maxBoats} on the cloud home boat: ${(set.stderr || set.stdout).trim().slice(-300)}`);
    }

    const hosted = await fleet.boat.hostPort(sandbox.id, { port, localhost: true, title: "Flotilla" });
    const { origin, hostToken } = splitHostedUrl(hosted.url);

    // Reuse the stored auth token if available; otherwise rotate it cleanly on both sides.
    let authToken = "";
    let rotatedAuth = false;
    if (saved?.authToken) {
      try {
        authToken = resolveSecret(saved.authToken, env).trim();
      } catch {
        // Stored token missing locally; mint a fresh one below.
      }
    }
    if (!authToken) {
      authToken = randomBytes(32).toString("base64url");
      rotatedAuth = true;
    }

    // Refresh the home boat's scoped Boat API key if expired or expiring soon, or when it may lack an action the
    // home boat needs now: a key minted before this machine recorded its actions (so before network.write), or one
    // without an action it cannot do without. A recorded key that Boat gave no network.write is not asked again.
    // The key it replaces stays on the home boat (Boat lets only the key that made a boat delete it, so its boats
    // are deleted with it) until it expires or `cloud down --delete` revokes it.
    let keyId = saved?.keyId ?? sandbox.labels?.[CLOUD_KEY_LABEL];
    let keyExpiresAt = saved?.keyExpiresAt;
    let keyActions = saved?.keyActions;
    let formerKeyIds = saved?.formerKeyIds ?? [];
    const needActions = cloudKeyActions(config);
    const expiring = isKeyExpiringSoon(keyExpiresAt);
    if (expiring || !keyHolds(keyActions, needActions.filter((a) => a !== NETWORK_WRITE))) {
      try {
        const minted = await mintHomeKey(fleet, { name: `flotilla-cloud-${name}`, ttl: CLOUD_KEY_TTL, actions: needActions }, warnings);
        const scoped = minted.key;
        const b64Key = Buffer.from(scoped.secret + "\n", "utf8").toString("base64");
        // The command holds the new key, so it is left out of the audit log.
        const wrote = await quietly(() => fleet.boat.exec(sandbox.id, cloudReplaceKeyScript(b64Key, keyId), 30));
        if (wrote.exitCode !== 0) {
          await fleet.boat.revokeApiKey(scoped.id).catch(() => {});
          throw new Error(`writing it on the home boat failed: ${(wrote.stderr || wrote.stdout).trim().slice(-300)}`);
        }
        if (keyId && keyId !== scoped.id) formerKeyIds = [...new Set([...formerKeyIds, keyId])];
        keyId = scoped.id;
        keyExpiresAt = scoped.expiresAt ?? undefined;
        keyActions = minted.actions;
      } catch (e) {
        warnings.push(
          expiring
            ? `could not rotate expiring scoped Boat key: ${(e as Error).message}`
            : `could not give the home boat a new scoped Boat key (one that can also set its boats' networks): ${(e as Error).message}`,
        );
      }
    }

    if (rotatedAuth) {
      const b64Tok = Buffer.from(authToken + "\n", "utf8").toString("base64");
      await fleet.boat.exec(
        sandbox.id,
        `mkdir -p ~/.config/flotilla/secrets && chmod 700 ~/.config/flotilla/secrets && printf '%s' '${b64Tok}' | base64 -d > ${CLOUD_AUTH_TOKEN_FILE} && chmod 600 ${CLOUD_AUTH_TOKEN_FILE}`,
        30,
      );
    }

    // Whether its key sets boats' networks is known only for a key this machine minted and recorded.
    await syncCloudAccounts(fleet, sandbox.id, warnings, keyActions ? { networkWrite: keyActions.includes(NETWORK_WRITE) } : {});

    // Keep public URL and the box's name synced and make sure the supervisor service is active.
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const syncCmd = [
      `{ grep -qsF ${quote(origin)} ~/.config/flotilla/cloud.env && grep -qsx ${quote(cloudNameLine(name)!)} ~/.config/flotilla/cloud.env; } || cat > ~/.config/flotilla/cloud.env <<'FLOTILLA_CLOUD_ENV_EOF'\n${cloudEnvContent({ port, publicOrigin: origin, name })}\nFLOTILLA_CLOUD_ENV_EOF`,
      "chmod 600 ~/.config/flotilla/cloud.env",
      `if command -v systemctl >/dev/null && systemctl list-units >/dev/null 2>&1; then sudo systemctl restart ${CLOUD_SERVICE_NAME}; fi`,
    ].join("\n");
    await fleet.boat.exec(sandbox.id, syncCmd, 60);

    await waitForRemoteHealth(origin, authToken, hostToken, fetchImpl, opts.healthTimeoutMs, opts.healthPollMs);

    // This box's tokens go under its own name in the secret store; only this box's older entries are dropped.
    const prevAuth = saved?.authToken;
    const prevHost = saved?.hostToken;
    const authRef = rotatedAuth || !prevAuth ? store.put(owner, "FLOTILLA_CLOUD_TOKEN", authToken) : prevAuth;
    const hostRef = hostToken ? store.put(owner, "FLOTILLA_CLOUD_HOST_TOKEN", hostToken) : prevHost;
    if (prevAuth && !sameRef(prevAuth, authRef)) store.drop(prevAuth);
    if (prevHost && hostRef && !sameRef(prevHost, hostRef)) store.drop(prevHost);

    const defaultRemote = opts.defaultRemote ?? config.cloud?.defaultRemote;
    useCloud(config, {
      ...saved,
      sandboxId: sandbox.id,
      name,
      url: origin,
      port,
      ...(keyId ? { keyId } : {}),
      ...(keyExpiresAt ? { keyExpiresAt } : {}),
      ...(formerKeyIds.length ? { formerKeyIds } : {}),
      ...(keyActions ? { keyActions } : {}),
      authToken: authRef,
      ...(hostRef ? { hostToken: hostRef } : {}),
      ...(defaultRemote !== undefined ? { defaultRemote } : {}),
      ...(maxBoats !== undefined ? { maxBoats } : {}),
    });
    save(config);

    return {
      action,
      sandboxId: sandbox.id,
      name,
      state: sandbox.state,
      url: origin,
      openUrl: buildCloudOpenUrl(origin, authToken, hostToken),
      port,
      warnings,
      ...(resize ? { resize } : {}),
      ...(appliedMaxBoats !== undefined ? { maxBoats: appliedMaxBoats } : {}),
    };
  }

  // Flotilla comes from a git address (--source, else the config's boat.source) when one is given;
  // otherwise this checkout is bundled and uploaded. A bad address is refused before anything is made.
  const gitSource = opts.source ?? config.boat.source;
  if (gitSource && !isSafeGitSource(gitSource)) {
    throw new Error(`flotilla's git address ${JSON.stringify(gitSource)} (${opts.source ? "--source" : "boat.source in the config"}) must be an https:// or git@host:path address`);
  }

  // Fresh home boat creation: prepare Boat AI proxy environments and mint a launch-scoped Boat key.
  const workerNetwork = resolveNetworkPolicy(config, undefined, undefined, []);
  const workerEnvNetwork: NetworkPolicy | undefined = workerNetwork.mode !== "open" ? workerNetwork : undefined;

  const proxiedEnvs: Record<string, { environment: string; profile?: string }> = {};
  for (const [acctName, account] of Object.entries(config.accounts)) {
    if (account.boatEnvironment) {
      proxiedEnvs[acctName] = { environment: account.boatEnvironment, profile: account.boatProfile };
      continue;
    }
    if (!account.boatProfile && proxyableKinds(account).length === 0) continue;
    if (fleet.accountProblem(acctName) !== undefined) continue;
    log(`Preparing Boat AI proxy environment for account ${acctName}...`);
    proxiedEnvs[acctName] = await fleet.prepareProxyEnvironment([acctName], workerEnvNetwork);
  }

  const coordinatorAccount = pickCoordinatorAccount(config, Object.keys(proxiedEnvs));
  if (!coordinatorAccount) {
    throw new Error(
      "cloud mode requires an Anthropic model account that can run through Boat's AI credentials proxy (e.g. an Anthropic API key or Boat credential profile); add one with `flotilla account add` first",
    );
  }

  // Home boat gets its own Boat AI proxy environment with open outbound networking so its
  // launch-scoped key can call Boat's API (and Slack) without triggering `403 sandbox_bound`,
  // while worker boats still inherit the outbound allow-list from their own environments.
  log(`Preparing Boat AI proxy environment for cloud coordinator (${coordinatorAccount})...`);
  const homeProxyEnv = await fleet.prepareProxyEnvironment(
    [coordinatorAccount],
    { mode: "open" },
    `flotilla-cloud-home-${coordinatorAccount}`.slice(0, 64),
  );

  // Mint a launch-scoped Boat API key for the home boat (never copy the operator's full Boat key).
  const keyTtl =
    opts.ttlSeconds && opts.ttlSeconds > 0
      ? `${Math.max(1, Math.ceil((opts.ttlSeconds + 300) / 3600))}h`
      : CLOUD_KEY_TTL;
  let scoped: ScopedApiKey;
  let keyActions: string[];
  try {
    const minted = await mintHomeKey(fleet, { name: `flotilla-cloud-${name}`, ttl: keyTtl, actions: cloudKeyActions(config) }, warnings);
    scoped = minted.key;
    keyActions = minted.actions;
  } catch (e) {
    if (e instanceof BoatError && (e.status === 403 || e.status === 503)) {
      throw new Error(
        `cannot launch cloud home boat: creating a launch-scoped Boat API key failed (${e.message}). Requires a Boat API key with account.admin scope; full Boat keys are never copied into boats.`,
      );
    }
    throw e;
  }

  // Resolve optional Slack & optional Rystic credentials (keeping both optional).
  const extraFiles: { path: string; content: string }[] = [];
  let slackMeta: CloudHomeConfigInput["slack"];
  if (config.slack && (config.slack.botToken || config.slack.webhookUrl)) {
    try {
      if (config.slack.botToken) {
        const token = resolveSecret(config.slack.botToken, env).trim();
        extraFiles.push({ path: ".config/flotilla/secrets/slack.SLACK_BOT_TOKEN", content: token + "\n" });
        slackMeta = { user: config.slack.user, channel: config.slack.channel, hasBotToken: true };
      } else if (config.slack.webhookUrl) {
        const webhook = resolveSecret(config.slack.webhookUrl, env).trim();
        extraFiles.push({ path: ".config/flotilla/secrets/slack.SLACK_WEBHOOK_URL", content: webhook + "\n" });
        slackMeta = { hasWebhook: true };
      }
    } catch (e) {
      warnings.push(`Slack was not copied to the cloud home boat: ${(e as Error).message}`);
    }
  }

  let rysticEnabled = false;
  if (isRysticEnabled(config)) {
    const token = fleet.rysticToken();
    if (token) {
      extraFiles.push({ path: ".config/flotilla/secrets/rystic.RYSTIC_TOKEN", content: token + "\n" });
      rysticEnabled = true;
    }
  }

  // Service accounts (GitHub, Linear, …) go in the home boat's secret files, so the boats it launches get them as boats launched here do.
  const carried = cloudSecretFiles(fleet, warnings);
  extraFiles.push(...carried.files);

  const relayState = opts.relayState !== undefined ? opts.relayState : loadRelayState() ?? null;
  if (relayState) {
    extraFiles.push({ path: ".config/flotilla/relay.json", content: JSON.stringify(relayState, null, 2) + "\n" });
  }

  const authToken = randomBytes(32).toString("base64url");
  const homeConfig = cloudHomeConfig(config, {
    proxiedEnvs,
    coordinatorAccount,
    slack: slackMeta,
    rysticEnabled,
    secretAccounts: carried.accounts,
    person: fleet.person,
    home: newHomeId(),
    networkWrite: keyActions.includes(NETWORK_WRITE),
  });
  if (maxBoats !== undefined) homeConfig.boat.maxBoats = maxBoats;

  // The bundle is bigger than the 256 KB Boat takes inline with a create, so it is uploaded once the boat is up.
  const bundle = gitSource ? undefined : bundleLocalFlotilla();
  const files = [
    { path: ".config/flotilla/config.json", content: JSON.stringify(homeConfig, null, 2) + "\n" },
    { path: ".config/flotilla/secrets/boat.BOAT_API_KEY", content: scoped.secret + "\n" },
    { path: ".config/flotilla/secrets/cloud.auth", content: authToken + "\n" },
    { path: ".flotilla/cloud-run.sh", content: cloudRunScript() },
    ...extraFiles,
  ];

  const labels: Record<string, string> = {
    [CLOUD_LABEL]: "1",
    [CLOUD_ROLE_LABEL]: "cloud-home",
    [CLOUD_NAME_LABEL]: name,
    [CLOUD_PORT_LABEL]: String(port),
    ...(scoped.id ? { [CLOUD_KEY_LABEL]: scoped.id } : {}),
  };

  const requestedTtl = opts.ttlSeconds !== undefined ? opts.ttlSeconds : null;
  const createReq = {
    name: config.boat.namePrefix + name,
    type,
    ttlSeconds: requestedTtl,
    environment: homeProxyEnv.environment,
    // Keep Boat disk snapshots on so config, usage ledger, and coordinator conversations survive stops & resumes.
    snapshots: true,
    network: { mode: "open" as const },
    labels,
    files,
  };

  log(`Creating cloud home boat ${createReq.name} (${type})...`);
  let created: Sandbox;
  try {
    try {
      created = await fleet.boat.create(createReq);
    } catch (e) {
      if (requestedTtl === null && e instanceof BoatError && /trial_auto_stop_required|auto.?stop/i.test(e.body || e.message)) {
        warnings.push("Boat free trial requires an auto-stop TTL; created the home boat with a 2-hour TTL (disk state is snapshotted on stop)");
        created = await fleet.boat.create({ ...createReq, ttlSeconds: 7200 });
      } else {
        throw e;
      }
    }
  } catch (e) {
    if (scoped.id) await fleet.boat.revokeApiKey(scoped.id).catch(() => {});
    throw e;
  }

  let ready: Sandbox;
  try {
    ready = await fleet.boat.waitReady(created.id);
    log(`Exposing port ${port} via Boat HTTPS hosting...`);
    const hosted = await fleet.boat.hostPort(created.id, { port, localhost: true, title: "Flotilla" });
    const { origin, hostToken } = splitHostedUrl(hosted.url);

    const detected = ownSource();
    const source = bundle ? undefined : gitSource ?? detected.source;
    const commit = opts.commit ?? detected.commit;
    if (!bundle && !source) {
      throw new Error("cannot install flotilla on the cloud home boat: no bundled source or git source URL found (set boat.source in your config or pass --source)");
    }

    if (bundle) {
      log(`Uploading Flotilla from this checkout (${Math.ceil(bundle.content.length / 1024)} KB) to the home boat...`);
      try {
        await fleet.boat.uploadFile(created.id, `/home/user/${bundle.path}`, bundle.content);
      } catch (e) {
        throw new Error(`could not upload Flotilla to the cloud home boat ${name}: ${(e as Error).message}. Pass --source <git url> (or set boat.source in the config) to clone it instead`);
      }
    }

    log("Installing Flotilla and enabling systemd supervisor on the home boat...");
    const install = await fleet.runScript(
      created.id,
      cloudInstallSupervisorScript({ port, publicOrigin: origin, name, source, commit, ...(bundle ? { bundleBytes: bundle.content.length } : {}) }),
      600,
    );
    if (install.exitCode !== 0) {
      throw new Error(`failed to install Flotilla supervisor on ${name}: ${install.tail.trim().split("\n").slice(-5).join(" | ")}`);
    }

    log(`Waiting for cloud Flotilla at ${origin}...`);
    await waitForRemoteHealth(origin, authToken, hostToken, fetchImpl, opts.healthTimeoutMs, opts.healthPollMs);

    // A new box's tokens go under its own name; what was saved for a gone box of this name is dropped, another box's is kept.
    const prevAuth = saved?.authToken;
    const prevHost = saved?.hostToken;
    const authRef = store.put(owner, "FLOTILLA_CLOUD_TOKEN", authToken);
    const hostRef = hostToken ? store.put(owner, "FLOTILLA_CLOUD_HOST_TOKEN", hostToken) : undefined;
    if (prevAuth && !sameRef(prevAuth, authRef)) store.drop(prevAuth);
    if (prevHost && (!hostRef || !sameRef(prevHost, hostRef))) store.drop(prevHost);

    const defaultRemote = opts.defaultRemote ?? config.cloud?.defaultRemote;
    const cloud: CloudConfig = {
      sandboxId: ready.id,
      name,
      url: origin,
      port,
      ...(scoped.id ? { keyId: scoped.id } : {}),
      ...(scoped.expiresAt ? { keyExpiresAt: scoped.expiresAt } : {}),
      keyActions,
      authToken: authRef,
      ...(hostRef ? { hostToken: hostRef } : {}),
      ...(defaultRemote !== undefined ? { defaultRemote } : {}),
      ...(maxBoats !== undefined ? { maxBoats } : {}),
    };
    useCloud(config, cloud);
    save(config);

    return {
      action: "created",
      sandboxId: ready.id,
      name,
      state: ready.state,
      url: origin,
      openUrl: buildCloudOpenUrl(origin, authToken, hostToken),
      port,
      warnings,
      ...(maxBoats !== undefined ? { maxBoats } : {}),
    };
  } catch (e) {
    // Clean up partially created home boat + scoped key on setup failure so nothing leaks.
    await fleet.boat.delete(created.id).catch(() => {});
    if (scoped.id) await fleet.boat.revokeApiKey(scoped.id).catch(() => {});
    throw e;
  }
}

export interface CloudStatusResult {
  configured: boolean;
  sandboxId?: string;
  name?: string;
  state: string;
  type?: string;
  url?: string;
  port?: number;
  expiresAt?: string | null;
  healthy?: boolean;
  healthError?: string;
  boats?: number;
  coordinators?: number;
  relayMode?: string;
  defaultRemote: boolean;
  snapshot?: string;
}

/** Reports status of the cloud home boat, its supervisor health, and state persistence. */
export async function cloudStatus(fleet: Fleet, opts: { fetch?: typeof fetch } = {}): Promise<CloudStatusResult> {
  const config = fleet.config;
  const cloud = config.cloud;
  const name = cloud?.name ?? CLOUD_HOME_NAME;
  const sb = await findExistingHomeBoat(fleet, name);
  if (!sb && !cloud?.sandboxId) {
    return { configured: false, state: "none", defaultRemote: Boolean(cloud?.defaultRemote) };
  }
  if (!sb) {
    return {
      configured: true,
      sandboxId: cloud?.sandboxId,
      name,
      state: "missing",
      url: cloud?.url,
      port: cloud?.port,
      defaultRemote: Boolean(cloud?.defaultRemote),
      ...(cloud?.snapshot ? { snapshot: cloud.snapshot } : {}),
    };
  }
  const base: CloudStatusResult = {
    configured: true,
    sandboxId: sb.id,
    name: sb.labels?.[CLOUD_NAME_LABEL] ?? name,
    state: sb.state,
    type: sb.type,
    url: cloud?.url,
    port: cloud?.port ?? (sb.labels?.[CLOUD_PORT_LABEL] ? Number(sb.labels[CLOUD_PORT_LABEL]) : CLOUD_DEFAULT_PORT),
    expiresAt: sb.archiveAfter ?? null,
    defaultRemote: Boolean(cloud?.defaultRemote),
    ...(cloud?.snapshot ? { snapshot: cloud.snapshot } : {}),
  };

  if (LIVE_STATES.has(sb.state) && cloud?.url && cloud.authToken) {
    try {
      const env = loadEnv(config.envFiles);
      const authToken = resolveSecret(cloud.authToken, env).trim();
      const hostToken = cloud.hostToken ? resolveSecret(cloud.hostToken, env).trim() : undefined;
      const client = new RemoteClient({ url: cloud.url, authToken, hostToken }, opts.fetch ?? fetch);
      const [boats, coords, relay] = await Promise.all([
        client.list(),
        client.coordinators(),
        client.relayStatus().catch(() => ({ up: false, mode: "mailbox" })),
      ]);
      base.healthy = true;
      base.boats = boats.length;
      base.coordinators = coords.coordinators.length;
      base.relayMode = relay.mode ?? (relay.up ? "relay" : "mailbox");
    } catch (e) {
      base.healthy = false;
      base.healthError = (e as Error).message;
    }
  }
  return base;
}

export interface CloudDownOptions {
  /** Permanently delete the home boat, revoke its scoped key, and drop local tokens (default: stop & keep Boat snapshot). */
  delete?: boolean;
  /** Also save a permanent Boat saved snapshot before stopping (keeps state beyond 14 days). */
  snapshot?: string | boolean;
  secrets?: SecretStore;
  saveConfig?: (config: Config) => void;
}

export interface CloudDownResult {
  action: "stopped" | "deleted" | "none";
  sandboxId?: string;
  name?: string;
  snapshot?: string;
  /** After a delete, the home box this machine points at again: the one it pointed at before `cloud up` named the deleted one. */
  restored?: string;
}

/** Forgets the current home box after it is deleted, pointing this machine back at the box it pointed at before, if one is kept. */
function forgetCloud(config: Config): string | undefined {
  const defaultRemote = config.cloud?.defaultRemote;
  const back = Object.keys(config.cloudBoxes ?? {}).at(-1);
  if (!back) {
    delete config.cloud;
    return undefined;
  }
  const kept = config.cloudBoxes![back];
  delete config.cloudBoxes![back];
  if (!Object.keys(config.cloudBoxes!).length) delete config.cloudBoxes;
  config.cloud = { ...kept, ...(defaultRemote !== undefined ? { defaultRemote } : {}) };
  return back;
}

/** Revokes the home boat's scoped key and the keys it replaced (they stayed on the home boat to delete the boats they made). */
async function revokeCloudKeys(fleet: Fleet, keyIds: (string | undefined)[]): Promise<void> {
  for (const id of new Set(keyIds.filter((k): k is string => Boolean(k)))) await fleet.boat.revokeApiKey(id).catch(() => {});
}

/** Stops the cloud home boat (preserving its Boat disk snapshot) or deletes it with `--delete`. */
export async function cloudDown(fleet: Fleet, opts: CloudDownOptions = {}): Promise<CloudDownResult> {
  const config = fleet.config;
  const cloud = config.cloud;
  const name = cloud?.name ?? CLOUD_HOME_NAME;
  const store = opts.secrets ?? defaultStore();
  const save = opts.saveConfig ?? saveConfig;
  const sb = await findExistingHomeBoat(fleet, name);

  if (!sb) {
    if (opts.delete && cloud) {
      await revokeCloudKeys(fleet, [cloud.keyId, ...(cloud.formerKeyIds ?? [])]);
      if (cloud.authToken) store.drop(cloud.authToken);
      if (cloud.hostToken) store.drop(cloud.hostToken);
      const restored = forgetCloud(config);
      save(config);
      return { action: "none", ...(restored ? { restored } : {}) };
    }
    return { action: "none" };
  }

  let snapshotName: string | undefined;
  if (opts.snapshot && !opts.delete) {
    snapshotName = typeof opts.snapshot === "string" && opts.snapshot.trim() ? opts.snapshot.trim() : `${config.boat.namePrefix}${name}-state`;
    await fleet.boat.saveSnapshot(sb.id, snapshotName);
    if (config.cloud) {
      config.cloud.snapshot = snapshotName;
      save(config);
    }
  }

  if (opts.delete) {
    const keyId = cloud?.keyId ?? sb.labels?.[CLOUD_KEY_LABEL];
    await fleet.boat.delete(sb.id);
    await revokeCloudKeys(fleet, [keyId, ...(cloud?.formerKeyIds ?? [])]);
    if (cloud?.authToken) store.drop(cloud.authToken);
    if (cloud?.hostToken) store.drop(cloud.hostToken);
    const restored = forgetCloud(config);
    save(config);
    return { action: "deleted", sandboxId: sb.id, name, ...(restored ? { restored } : {}) };
  }

  if (!ARCHIVED_STATES.has(sb.state)) {
    await fleet.boat.stop(sb.id);
  }
  return { action: "stopped", sandboxId: sb.id, name, ...(snapshotName ? { snapshot: snapshotName } : {}) };
}

/**
 * Resolves the browser open URL for the configured cloud home boat. `readOnly` makes a link to the work tree
 * that signs a browser in to view the tree and nothing else (see `treeViewToken`), so it can be shared.
 */
export function resolveCloudOpen(config: Pick<Config, "cloud" | "envFiles">, path = "/", opts: { readOnly?: boolean } = {}): {
  url: string;
  openUrl: string;
  sandboxId?: string;
  port: number;
  authToken: string;
  /** The token the link carries: the access token, or the read-only tree token. */
  linkToken: string;
  path: string;
} {
  const cloud = config.cloud;
  if (!cloud?.url || !cloud.authToken) {
    throw new Error("no cloud Flotilla instance is configured; run `flotilla cloud up` first");
  }
  const env = loadEnv(config.envFiles);
  const authToken = resolveSecret(cloud.authToken, env).trim();
  const hostToken = cloud.hostToken ? resolveSecret(cloud.hostToken, env).trim() : undefined;
  const page = opts.readOnly ? "/tree" : path;
  const linkToken = opts.readOnly ? treeViewToken(authToken) : authToken;
  return {
    url: cloud.url,
    openUrl: buildCloudOpenUrl(cloud.url, linkToken, hostToken, page),
    sandboxId: cloud.sandboxId,
    port: cloud.port ?? CLOUD_DEFAULT_PORT,
    authToken,
    linkToken,
    path: page,
  };
}

/** What `flotilla cloud open` says beside the link it prints. */
export function cloudOpenNote(readOnly: boolean): string {
  return readOnly
    ? "This link can only view the work tree: it signs a browser in to /tree and nothing else, so it can be shared (it changes when the access token does)."
    : "Treat this URL like a password; the token in the #fragment signs your browser in and is cleared from the address bar. For a link to share, use `flotilla cloud open --read-only`.";
}

/** The lines `flotilla cloud status` prints. */
export function cloudStatusLines(s: CloudStatusResult): string[] {
  if (!s.configured) return ["no cloud Flotilla instance configured. Start one with `flotilla cloud up`."];
  return [
    `home boat:    ${s.name} (${s.sandboxId ?? "unknown"})`,
    `state:        ${s.state}${s.type ? ` (${s.type})` : ""}`,
    ...(s.url ? [`url:          ${s.url}`] : []),
    ...(s.expiresAt !== undefined ? [`auto-stop:    ${s.expiresAt ?? "off (runs until stopped)"}`] : []),
    ...(s.healthy !== undefined
      ? [
          `service:      ${s.healthy ? `healthy (${s.coordinators ?? 0} coordinator${s.coordinators === 1 ? "" : "s"}, ${s.boats ?? 0} boat${s.boats === 1 ? "" : "s"}, ${s.relayMode ?? "mailbox"})` : `unreachable (${s.healthError})`}`,
        ]
      : []),
    `cli default:  ${s.defaultRemote ? "remote" : "local"}`,
    `persistence:  Boat disk snapshot${s.snapshot ? ` + saved snapshot ${s.snapshot}` : " (14+ days after stop)"}`,
  ];
}

/** CLI handler for `flotilla cloud <up|status|down|open|use|move|update>`. */
export async function cloudCommand(
  fleet: Fleet,
  args: string[],
  values: Record<string, any>,
  openBrowser: (url: string) => void,
): Promise<void> {
  const [verb, ...rest] = args;
  const out = (s: string) => void process.stdout.write(s + "\n");
  const err = (s: string) => void process.stderr.write(s + "\n");

  switch (verb) {
    case "up": {
      const ttlSeconds = values.ttl !== undefined ? Math.round(Number(values.ttl) * 60) : undefined;
      if (ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)) {
        throw new Error("--ttl must be a positive number of minutes");
      }
      const r = await cloudUp(fleet, {
        name: rest[0],
        type: values.type,
        maxBoats: values["max-boats"] !== undefined ? Number(values["max-boats"]) : undefined,
        port: values.port !== undefined ? Number(values.port) : undefined,
        ttlSeconds,
        defaultRemote: values.default ? true : undefined,
        source: values.source,
        log: err,
      });
      for (const w of r.warnings) err(`warning: ${w}`);
      if (values.json) return out(JSON.stringify({ ...r, openUrl: undefined }, null, 2));
      for (const line of cloudUpReport(r)) out(line);
      if (values.open) openBrowser(r.openUrl);
      return;
    }
    case "status":
    case undefined: {
      const s = await cloudStatus(fleet);
      if (values.json) return out(JSON.stringify(s, null, 2));
      for (const line of cloudStatusLines(s)) out(line);
      return;
    }
    case "down": {
      const r = await cloudDown(fleet, {
        delete: Boolean(values.delete),
        snapshot: values.snapshot,
      });
      if (values.json) return out(JSON.stringify(r, null, 2));
      const back = r.restored ? ` This machine points at home boat ${r.restored} again.` : "";
      if (r.action === "none") return out(`no cloud home boat found.${back}`);
      if (r.action === "deleted") {
        return out(`deleted cloud home boat ${r.name} (${r.sandboxId}), revoked its scoped Boat key, and cleared its local tokens.${back}`);
      }
      out(`stopped cloud home boat ${r.name} (${r.sandboxId}). State is kept in Boat's disk snapshot${r.snapshot ? ` and saved snapshot ${r.snapshot}` : ""}; run \`flotilla cloud up\` to resume.`);
      return;
    }
    case "open": {
      const readOnly = Boolean(values["read-only"]);
      const resolved = resolveCloudOpen(fleet.config, values.tree ? "/tree" : "/", { readOnly });
      const page = resolved.path;
      if (values.forward) {
        if (!resolved.sandboxId) throw new Error("cloud sandboxId is missing; run `flotilla cloud up`");
        const localPort = values.port !== undefined ? Number(values.port) : resolved.port;
        const localUrl = `http://127.0.0.1:${localPort}${page}#token=${encodeURIComponent(resolved.linkToken)}`;
        out(`forwarding 127.0.0.1:${localPort} -> ${resolved.sandboxId}:${resolved.port} via boat ssh...`);
        out(localUrl);
        if (!values["no-open"]) openBrowser(localUrl);
        await new Promise<void>((resolve, reject) => {
          const child = spawn("boat", ["ssh", "-N", "-L", `${localPort}:127.0.0.1:${resolved.port}`, resolved.sandboxId!], {
            stdio: "inherit",
          });
          child.on("error", (e) => reject(new Error(`could not run \`boat ssh\` for port forwarding (${e.message}); run \`flotilla cloud open\` without --forward to use the HTTPS URL`)));
          child.on("exit", (code) => (code === 0 || code === null ? resolve() : reject(new Error(`boat ssh exited with code ${code}`))));
        });
        return;
      }
      out(resolved.openUrl);
      err(cloudOpenNote(readOnly));
      if (!values["no-open"]) openBrowser(resolved.openUrl);
      return;
    }
    case "move": {
      const { cloudMove, cloudMoveReport } = await import("./cloud-move.ts");
      const r = await cloudMove(fleet, rest[0], rest[1], { dryRun: Boolean(values["dry-run"]), log: err });
      for (const w of r.warnings) err(`warning: ${w}`);
      if (values.json) out(JSON.stringify(r, null, 2));
      else for (const line of cloudMoveReport(r)) out(line);
      if (r.started === false) throw new Error(`flotilla did not start again on ${r.to.name}; its coordinators and work items are there, and ${r.from.name}'s flotilla stays stopped`);
      return;
    }
    case "update": {
      const { cloudUpdate, cloudUpdateReport } = await import("./cloud-update.ts");
      const r = await cloudUpdate(fleet, rest[0], {
        ...(values.ref !== undefined ? { ref: String(values.ref) } : {}),
        ...(values.source !== undefined ? { source: String(values.source) } : {}),
        dryRun: Boolean(values["dry-run"]),
        force: Boolean(values.force),
        log: err,
      });
      for (const w of r.warnings) err(`warning: ${w}`);
      if (values.json) return out(JSON.stringify(r, null, 2));
      for (const line of cloudUpdateReport(r)) out(line);
      return;
    }
    case "use": {
      out(cloudUse(fleet.config, rest[0]));
      saveConfig(fleet.config);
      return;
    }
    default:
      throw new Error("usage: flotilla cloud <up|status|down|open|use|move|update>");
  }
}

/**
 * `flotilla cloud use <remote|local|name>`: whether CLI commands target the home box by default, or which
 * home box this machine points at (one `cloud up` brought up before, kept with its tokens). Changes only
 * this machine's config; returns what it says. The caller saves the config.
 */
export function cloudUse(config: Pick<Config, "cloud" | "cloudBoxes">, raw: string | undefined): string {
  const target = raw?.trim();
  if (target === "remote" || target === "local") {
    if (target === "remote" && !config.cloud?.url) throw new Error("no cloud Flotilla instance is configured; run `flotilla cloud up` first");
    config.cloud = { ...config.cloud, defaultRemote: target === "remote" };
    return `CLI commands now target ${target} Flotilla by default${target === "remote" ? " (override with --local)" : " (override with --remote)"}.`;
  }
  const kept = Object.keys(config.cloudBoxes ?? {});
  const current = config.cloud && (config.cloud.sandboxId || config.cloud.url) ? cloudBoxName(config.cloud) : undefined;
  if (!target) throw new Error(`usage: flotilla cloud use <remote|local|home box name>${kept.length ? `; home boxes kept here: ${kept.join(", ")}` : ""}`);
  if (target === current) return `This machine already points at home boat ${target}.`;
  const box = config.cloudBoxes?.[target];
  if (!box) {
    throw new Error(`no home boat ${target} is kept on this machine${[current, ...kept].filter(Boolean).length ? ` (known: ${[current, ...kept].filter(Boolean).join(", ")})` : ""}; \`flotilla cloud up ${target}\` brings one up`);
  }
  const defaultRemote = config.cloud?.defaultRemote;
  useCloud(config, { ...box, ...(defaultRemote !== undefined ? { defaultRemote } : {}) });
  return `This machine now points at home boat ${target} (${box.url ?? box.sandboxId}); nothing on either box changed.`;
}
