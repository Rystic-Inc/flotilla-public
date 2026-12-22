import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { expandHome, type SecretRef } from "./env.ts";
import type { RysticConfig } from "./simulators.ts";
import type { RoutingConfig } from "./routing.ts";
import type { Price } from "./usage/prices.ts";

/** One login or key at a model vendor: the variables a boat gets when it uses it. */
export interface Account {
  vendor: string;
  env: Record<string, SecretRef>;
  note?: string;
  /**
   * For a Claude subscription: the Claude Code config directory on this
   * machine that is signed in to the same plan. Its limits are shown in the
   * usage view, and the coordinator can run on it.
   */
  claudeConfigDir?: string;
  /** A subscription with no local login: its tokens are shown, not priced as a bill. */
  plan?: boolean;
  /** A Boat credential profile that already holds this account's key (proxied by Boat; no local secret needed). */
  boatProfile?: string;
  /** A Boat safe-for-third-parties + proxyAiCredentials environment prepared for this account. */
  boatEnvironment?: string;
  /** Optional Boat credential ids covered by `boatProfile` (e.g. `anthropic-api-key`). */
  credentials?: string[];
  /** Outbound hosts its service answers on, added to the allow-list of a boat that gets it; the default is its kind's (e.g. api.linear.app). */
  hosts?: string[];
}

/** Outbound network policy for boats. Defaults to an allow-list; "open" is an explicit opt-in. */
export interface NetworkConfig {
  /** Default is "allow". Set "open" on purpose for unrestricted outbound access, or "deny" to block all outbound traffic. */
  mode?: "allow" | "open" | "deny";
  /** Extra domains, wildcards (`*.example.com`) or public CIDRs added to the default allow-list. */
  allow?: string[];
  /** When true, `allow` replaces the built-in allow-list instead of extending it. */
  replaceDefault?: boolean;
}

/** A ready-made choice of harness, model and account that `launch` takes by name. */
export interface AgentPreset {
  /** Boat harness: claude, codex, antigravity, pi, opencode, prime or kimi. */
  harness: string;
  model?: string;
  effort?: string;
  /** Account names from `accounts`; a multi-model harness can take several. */
  accounts: string[];
}

/** What every boat of a kind starts with: house rules, files and a setup script. */
export interface Pack {
  /** Markdown written to ~/AGENTS.md and ~/CLAUDE.md on the boat. */
  rules?: string;
  /** Boat path -> text content. */
  files?: Record<string, string>;
  /** Shell script run on every boat of the pack before its first task. */
  setup?: string;
  /** Non-secret environment variables set on every boat of this pack (never overrides accounts or per-launch env). */
  env?: Record<string, string>;
  /** Extra account names every boat of this pack receives (e.g. a GitHub token). */
  accounts?: string[];
  /**
   * Files of `NAME=value` lines on this machine. Ignored by default so whole
   * key files never leak into boats; set `allowEnvFiles: true` to opt in. What
   * the boat's own accounts set is never overridden.
   */
  envFiles?: string[];
  /**
   * Explicit, off-by-default opt-in required to send `envFiles` to boats of
   * this pack. Real secrets from those files enter the boat, with a warning.
   */
  allowEnvFiles?: boolean;
  /**
   * Explicit, off-by-default opt-in: a cloud coordinator's boat holds a copy
   * of `envFiles`, so the boats it launches can be sent them on the same terms
   * as from this machine (`allowEnvFiles`, or one launch's own opt-in). Real
   * secrets from those files rest on the coordinator's boat, with a warning.
   */
  forwardEnvFiles?: boolean;
  /**
   * Names in `envFiles` that every boat of this pack receives with no opt-in
   * (`PREFIX_*` matches by prefix). The rest of the files still needs
   * `allowEnvFiles` or a launch's own opt-in. A cloud coordinator's boat holds
   * a copy of these, so the boats it launches receive them too.
   */
  alwaysSend?: string[];
  /** Written by flotilla into a boat's own config: the env files on that boat hold only the `alwaysSend` names. */
  partialEnvFiles?: boolean;
  /** GitHub repositories as `owner/name`, cloned on the boat and brought up to date at launch. */
  repos?: string[];
  /** The directory under the boat's home the repositories go in; the home itself when unset. */
  dir?: string;
  /** Shell script run once when the pack's image is built, e.g. installing dependencies. */
  prepare?: string;
  /** Rystic simulators started on every boat of this pack (e.g. ["stripe", "slack"]) and pre-pulled by `flotilla pack build`. */
  sims?: string[];
  /** The saved Boat snapshot new boats start from, written by `flotilla pack build`. */
  image?: string;
  /**
   * Boats of this pack may launch boats of their own: each gets flotilla, its
   * config and a launch-scoped Boat key (no other secrets). Its children's
   * model keys also come through Boat's AI credentials proxy.
   */
  canLaunch?: boolean;
  /** Keep GH_TOKEN / GITHUB_TOKEN set while `prepare` runs in `flotilla pack build` (off by default). */
  prepareWithGitHubToken?: boolean;
  /** Outbound network policy override for boats of this pack. */
  network?: NetworkConfig;
  /** Extra allowed domains, wildcards, or public CIDRs added to the allow-list for boats of this pack. */
  networkAllow?: string[];
}

export interface RelayConfig {
  url: string;
  workspaceKey: SecretRef;
}

/** Where flotilla messages the person when the fleet needs them: a Slack app's bot, or an incoming webhook. */
export interface SlackConfig {
  /** A Slack app's bot token (xoxb-…), with chat:write. */
  botToken?: SecretRef;
  /** The member id (U…) the bot sends direct messages to. */
  user?: string;
  /** A channel id to post in instead of a direct message. */
  channel?: string;
  /** An incoming webhook URL, instead of a bot token. */
  webhookUrl?: SecretRef;
}

/** Cloud home boat settings stored locally (secrets stay in the SecretStore). */
export interface CloudConfig {
  /** Boat sandbox id of the long-lived home boat. */
  sandboxId?: string;
  /** Logical name of the home boat (default: "flotilla-home"). */
  name?: string;
  /** Public HTTPS origin of the home boat's hosted UI (never includes tokens). */
  url?: string;
  /** Port inside the home boat running `flotilla ui` (default: 4517). */
  port?: number;
  /** Scoped Boat API key id minted for the home boat, revoked on `cloud down --delete`. */
  keyId?: string;
  /** ISO expiry timestamp of the home boat's scoped Boat API key, when reported by Boat. */
  keyExpiresAt?: string;
  /** The actions the home boat's scoped Boat API key was minted with; `cloud up` mints a new key when one it needs is missing. */
  keyActions?: string[];
  /** Reference to the bearer/session auth token kept in the local SecretStore. */
  authToken?: SecretRef;
  /** Reference to Boat's hosted-port access token (`_token` / `_port_auth`), kept in the local SecretStore. */
  hostToken?: SecretRef;
  /** When true, CLI fleet commands target the cloud instance by default unless `--local` is passed. */
  defaultRemote?: boolean;
  /** Optional saved snapshot name created for long-term persistence beyond Boat's 14-day retention. */
  snapshot?: string;
  /** The home boat's `boat.maxBoats`, set by `cloud up --max-boats` and written to the home boat on each `cloud up`. */
  maxBoats?: number;
  /**
   * Ids of the home boat's scoped Boat keys that `cloud up` replaced. They stay on the home boat (so it can still
   * delete the boats they made: Boat lets only the key that made a boat delete it) and are revoked by `cloud down --delete`.
   */
  formerKeyIds?: string[];
}

export interface CompactionSettings {
  /** Codex post-turn target (default 315,000). 0 leaves the harness setting alone. */
  turnEndCompactTokens?: number;
  /** Codex mid-turn limit and Claude auto-compact window (default 400,000). 0 skips setup. */
  hardCompactTokens?: number;
}

export interface Config extends RoutingConfig, CompactionSettings {
  /**
   * Who starts the boats and coordinators of this install (e.g. an email). Every boat carries it in its
   * `flotilla.by` label and every coordinator record in `person`. When unset, `git config user.email` is used.
   */
  person?: string;
  /**
   * This install's id: every boat it launches carries it in its `flotilla.home` label, and it lists only
   * boats with its id (or with none, from before the label). Written once, the first time the config is read.
   */
  home?: string;
  envFiles: string[];
  boat: {
    apiKey: SecretRef;
    apiUrl: string;
    /** Prefixed to every boat name, so shared accounts show whose it is. */
    namePrefix: string;
    type: "small" | "default" | "large" | "xlarge";
    ttlSeconds: number;
    /** The most boats the fleet may hold at once; a launch past it is refused. The default is 16. */
    maxBoats?: number;
    /**
     * The longest a boat is kept on while its work item is in progress: the page (on your machine or a home box)
     * extends the TTL of a boat whose item is being worked, up to this many seconds after the boat started. 0 turns
     * it off. The default is 12 hours.
     */
    maxLifetimeSeconds?: number;
    /** How many launches deep the fleet may go: 1 is boats you launch, 2 lets those launch boats. The default is 2. */
    maxDepth?: number;
    /** Where a boat that may launch boats gets flotilla from: a git address. The default is this checkout's origin. */
    source?: string;
    /** Route model API keys through Boat's AI credentials proxy so boats see placeholders instead of real keys. Default is true. */
    aiProxy?: boolean;
    /** True when this config runs with a launch-scoped Boat key (no account.admin / environment.write / network.write). */
    scopedKey?: boolean;
    /**
     * True when the launch-scoped key may also set a boat's network (`network.write`): the key `flotilla cloud up`
     * gives a home box. Its boats then get their own allow-list (defaults, pack hosts, account hosts) at launch, as
     * boats launched from your machine do. Without it, a home box's boats get what their Boat environment allows,
     * and each launch says which hosts it could not add.
     */
    networkWrite?: boolean;
    /**
     * How a boat that may launch boats gets the keys it needs. `strict` (the default): only a
     * launch-scoped Boat key and Boat-proxied model keys, else it starts as a plain boat.
     * `permissive`: when either is out of reach, copies of your Boat key and model keys go
     * into the boat instead. Not recommended; set it only in the config.
     */
    launchMode?: "strict" | "permissive";
    /**
     * Lets flotilla install the Antigravity CLI (agy) on a boat that lacks it, by running Google's install script
     * unpinned (no version or checksum). Off by default; FLOTILLA_ALLOW_AGY_INSTALL=1 does the same for one process.
     * Being in the config, it reaches a cloud home boat and a cloud coordinator's boat too.
     */
    allowAntigravityInstall?: boolean;
    /** Outbound network policy for new boats. Defaults to an allow-list (model APIs, package registries, and GitHub). */
    network?: NetworkConfig;
    /** Extra allowed domains, wildcards, or public CIDRs added to the allow-list for all new boats. */
    networkAllow?: string[];
  };
  /** Extra allowed domains, wildcards, or public CIDRs added to the allow-list for all new boats. */
  networkAllow?: string[];
  accounts: Record<string, Account>;
  agents: Record<string, AgentPreset>;
  packs: Record<string, Pack>;
  /** The pack a boat gets when none is named. */
  defaultPack?: string;
  /** By harness: the model a boat gets when none is named, and the effort when the model takes it. */
  defaults?: Record<string, { model?: string; effort?: string }>;
  /** Legacy fallback for both limits. 0 skips both and Claude’s 1-hour cache defaults. */
  autoCompactTokens?: number;
  /** Workers to wake with their own pull requests' CI results. Off unless named. */
  pushCi?: { coordinators?: string[]; boats?: string[] };
  relay?: RelayConfig;
  /** Dollars per million tokens by model id, over the built-in list prices. */
  prices?: Record<string, Price>;
  /** Set up by `flotilla slack setup`; the coordinator messages the person here when a boat needs them. */
  slack?: SlackConfig;
  /** Optional BYOK Rystic simulator settings (off by default; enable via `flotilla rystic on`). */
  rystic?: RysticConfig;
  /** Daily spending guard chosen during setup or edited in the page. */
  budget?: {
    dailyUsd?: number;
  };
  /** Records when the first-run setup flow was completed in the page. */
  setup?: {
    completedAt?: string;
  };
  /** Settings for running Flotilla in a long-lived cloud home boat (`flotilla cloud up`). */
  cloud?: CloudConfig;
  /**
   * The other home boats this machine has brought up, by name, kept when `cloud up <name>` points `cloud` at
   * another one: their tokens stay in the secret store under their own names, and `cloud use <name>` points back.
   */
  cloudBoxes?: Record<string, CloudConfig>;
  coordinator?: {
    model?: string;
    /** How often, in minutes, the coordinator looks over the fleet while boats are working; 0 turns it off. The default is 10. */
    checkInMinutes?: number;
    /** How often, in seconds, boats with a turn running are looked at between check-ins, so their coordinator hears within that time when one ends, fails, needs the person or goes quiet; 0 leaves it to check-ins. The default is 60. */
    watchSeconds?: number;
    /** Renew a cloud coordinator's sandbox while it has work (default true). */
    keepCloudAlive?: boolean;
    /** The account the coordinator runs on; takes the place of the two fields below. */
    account?: string;
    /** Anthropic API key for the coordinator; the default is ANTHROPIC_API_KEY. */
    apiKey?: SecretRef;
    /** Run the coordinator on the Claude Code login in this config directory instead of an API key. */
    claudeConfigDir?: string;
    /** True on a cloud home boat whose Anthropic credentials come from Boat's AI proxy environment. */
    boatProxy?: boolean;
  };
}

export const CONFIG_PATH = expandHome(process.env.FLOTILLA_CONFIG ?? "~/.config/flotilla/config.json");

export function defaultConfig(namePrefix = ""): Config {
  return {
    envFiles: [],
    boat: {
      apiKey: { fromEnv: "BOAT_API_KEY" },
      apiUrl: "https://boat.dev/api/v1",
      namePrefix,
      // 8 vCPU and 16 GB: room for a real build and a few containers.
      type: "large",
      ttlSeconds: 7200,
    },
    accounts: {
      anthropic: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "ANTHROPIC_API_KEY" } } },
      openai: { vendor: "openai", env: { OPENAI_API_KEY: { fromEnv: "OPENAI_API_KEY" } } },
      google: { vendor: "google", env: { GEMINI_API_KEY: { fromEnv: "GEMINI_API_KEY" } } },
    },
    agents: {
      claude: { harness: "claude", model: "opus-5-5", effort: "xhigh", accounts: ["anthropic"] },
      codex: { harness: "codex", model: "gpt-6.3-astra", effort: "xhigh", accounts: ["openai"] },
      neon: { harness: "antigravity", model: "gemini-4-neon", accounts: ["google"] },
      // No key: sign in to Google on the boat first (`flotilla signin <name>`).
      "neon-signin": { harness: "antigravity", model: "gemini-4-neon", accounts: [] },
    },
    packs: {},
    defaults: {
      claude: { model: "opus-5-5", effort: "xhigh" },
      codex: { model: "gpt-6.3-astra", effort: "xhigh" },
    },
  };
}

/** Use the same exact selectors at launch and in the page's work tracker. */
export function pushCiFor(config: Pick<Config, "pushCi">, boat: { name: string; coordinator?: string; role?: string }): boolean {
  const ci = config.pushCi;
  return boat.role !== "coordinator" && (
    (Array.isArray(ci?.boats) && ci.boats.includes(boat.name)) ||
    (Array.isArray(ci?.coordinators) && !!boat.coordinator && ci.coordinators.includes(boat.coordinator))
  );
}

export function loadConfig(path = CONFIG_PATH): Config {
  if (!existsSync(path)) throw new Error(`no config at ${path}: run \`flotilla init\``);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
  const base = defaultConfig();
  return {
    ...base,
    ...parsed,
    boat: { ...base.boat, ...parsed.boat },
    accounts: parsed.accounts ?? base.accounts,
    agents: parsed.agents ?? base.agents,
    packs: parsed.packs ?? {},
    defaults: parsed.defaults ?? base.defaults,
  };
}

/**
 * Gives the config file an install id (`home`) when it has none, the first time it is read, and returns
 * the id the file holds. Only that field is added; the rest of the file is written back as it was.
 */
export function ensureHome(path = CONFIG_PATH): string | undefined {
  const read = (): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8"));
  let raw: Record<string, unknown>;
  try {
    raw = read();
  } catch {
    // A config that cannot be read is reported by whatever loads it next.
    return undefined;
  }
  if (typeof raw.home === "string" && raw.home.trim()) return raw.home;
  try {
    writeFileSync(path, JSON.stringify({ home: newHomeId(), ...raw }, null, 2) + "\n", { mode: 0o600 });
    // Two processes that start at once may each write one; both go on with the one the file kept.
    const kept = read().home;
    return typeof kept === "string" ? kept : undefined;
  } catch (e) {
    process.stderr.write(`flotilla: could not write an install id to ${path} (${(e as Error).message}); this install lists every boat until it can\n`);
    return undefined;
  }
}

export function saveConfig(config: Config, path = CONFIG_PATH): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
}

/** A fresh install id for `Config.home`: `h` and twelve hex digits. */
export function newHomeId(): string {
  return `h${randomBytes(6).toString("hex")}`;
}

/** The longest `person` written to a boat's label; a longer one is cut. */
export const PERSON_MAX = 100;

/** A person as it goes in a label and a record: one line, no control characters, at most PERSON_MAX characters. */
export function cleanPerson(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, PERSON_MAX).trim();
  return s || undefined;
}

/** `git config user.email` as the person who runs flotilla here, read from the home directory so no repository's own setting stands in. */
export function gitEmail(): string | undefined {
  try {
    return execFileSync("git", ["config", "--get", "user.email"], { cwd: homedir(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Who starts this install's boats and coordinators: the config's `person`, else `git config user.email`, else no one known. */
export function personOf(config: Pick<Config, "person">, fallback: () => string | undefined = gitEmail): string | undefined {
  return cleanPerson(config.person) ?? cleanPerson(fallback());
}

/** What is shown for a boat or coordinator that records no person (one from before the label). */
export const UNKNOWN_PERSON = "unknown";
