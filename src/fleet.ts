// The fleet: boats that flotilla launched, found again by their Boat labels,
// so no local state file has to stay in step with the account.
import { BoatClient, BoatError, STUCK_ABORT_RE, dropSteerEchoes, isLiveSandbox, isTransient, waitingNote, waitingRule, type AgentEvent, type CreateSandbox, type CredentialProfile, type NetworkPolicy, type Sandbox } from "./boat.ts";
import { createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { CREDENTIALS, hostsOfAccounts, isServiceAccount, kindsOf, loadCatalog, type Catalog, type CredentialKind } from "./catalog.ts";
import { parseRoutingSettings, readRoutingLabel, resolveLaunch, routingLabel, routingSettings, type RoutingAsk, type RoutingDecision } from "./routing.ts";
import { delegationRules, delegationScript } from "./delegation.ts";
import { cleanPerson, gitEmail, personOf, pushCiFor, type Account, type Config, type Pack } from "./config.ts";
import { compactConfigScript, compactLimits, compactEdit, compactUpdateScript, promptAdmission, restartCodex, type CompactOverrides } from "./compaction.ts";
import { expandHome, loadEnv, parseEnvFile, resolveSecret } from "./env.ts";
import { normalizeRepo } from "./packs.ts";
import { githubTokenReach, reachWithin, type GitHubReach } from "./github-reach.ts";
import { launchedSandboxIds, openAuditLog, quietly } from "./audit.ts";
import { WorkStore, isItemId } from "./work.ts";
import { OpenStore } from "./open.ts";
import { SenderLog } from "./senders.ts";
import { DEFAULT_MAX_LIFETIME_SECONDS, lifetimeCap } from "./work-tracker.ts";
import { rememberEnvSecrets, rememberSecret } from "./redact.ts";
import {
  FLOTILLA_SIMS_LABEL,
  RYSTIC_STACK_FILE,
  dashboardUrl,
  findRysticAccount,
  isRysticEnabled,
  modelVendorConflicts,
  normalizeSims,
  parseRunningSimulators,
  simulatorHosts,
  simulatorRules,
  stackFileYaml,
  startSimulatorsScript,
  type SimulatorUi,
} from "./simulators.ts";

/** Plain Boat sandbox display label recording which simulators a boat runs. */
export const SIM_LABEL = FLOTILLA_SIMS_LABEL;

const L = {
  mark: "flotilla",
  name: "flotilla.name",
  agent: "flotilla.agent",
  harness: "flotilla.harness",
  model: "flotilla.model",
  effort: "flotilla.effort",
  accounts: "flotilla.accounts",
  pack: "flotilla.pack",
  convo: "flotilla.convo",
  parent: "flotilla.parent",
  depth: "flotilla.depth",
  coordinator: "flotilla.coordinator",
  coordinatorIdentity: "flotilla.coordinatorIdentity",
  role: "flotilla.role",
  pushCi: "flotilla.pushCi",
  routing: "flotilla.routing",
  item: "flotilla.item",
  network: "flotilla.network",
  keyId: "flotilla.keyId",
  sims: SIM_LABEL,
  by: "flotilla.by",
  home: "flotilla.home",
  relay: "flotilla.relay",
} as const;

/** The Boat labels flotilla keeps on a boat, by what each says. */
export const BOAT_LABELS = L;

export const MAX_BOATS = 16;

const execFileAsync = promisify(execFile);

let gitEmailRead: { value: string | undefined } | undefined;
/** `git config user.email`, read once per process. */
function onceGitEmail(): string | undefined {
  return (gitEmailRead ??= { value: gitEmail() }).value;
}
export const MAX_DEPTH = 2;

/** Credential kinds Boat's AI credentials proxy can store and swap via `/credential-profiles`. */
export const PROXYABLE_CREDENTIALS = new Set([
  "anthropic-api-key",
  "openai-api-key",
  "openrouter-api-key",
  "llmgateway-api-key",
  "deepseek-api-key",
  "moonshot-api-key",
  "mistral-api-key",
  "xai-api-key",
  "opencode-api-key",
]);

/** Sentinel env var name kept in proxied account entries so `kindsOf()` still knows the credential without holding a secret. */
export const BOAT_PROXY_SENTINEL = "BOAT_AI_PROXY";

/** Boat API actions granted to a boat that may launch child boats: no admin, no network widening, delete own only. */
export const LAUNCH_KEY_ACTIONS = [
  "sandbox.create",
  "sandbox.read",
  "sandbox.update",
  "sandbox.delete-own",
  "agent.prompt",
  "exec",
  "snapshot.read",
] as const;

/** Built-in outbound allow-list: model APIs, GitHub, and package registries. */
export const DEFAULT_NETWORK_ALLOW: readonly string[] = [
  // Model APIs (proxied keys route via Boat automatically; non-proxied keys such as Gemini reach these directly)
  "api.anthropic.com",
  "api.openai.com",
  "chatgpt.com",
  "generativelanguage.googleapis.com",
  "antigravity.google",
  "openrouter.ai",
  "api.x.ai",
  "api.mistral.ai",
  "api.deepseek.com",
  // GitHub
  "github.com",
  "api.github.com",
  "*.githubusercontent.com",
  // Package registries and Ubuntu/Debian mirrors
  "*.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "proxy.golang.org",
  "sum.golang.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudfront.docker.com",
  "ghcr.io",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "deb.debian.org",
];

/** Maximum allow-list entries Boat accepts on a network policy. */
export const MAX_NETWORK_ALLOW = 100;

/** Extra outbound hosts needed to install or run a specific harness. */
export const HARNESS_NETWORK_ALLOW: Record<string, readonly string[]> = {
  antigravity: [
    "antigravity.google",
    "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
    "storage.googleapis.com",
    "dl.google.com",
    "edgedl.me.gvt1.com",
    "*.googleapis.com",
    "accounts.google.com",
  ],
  claude: [
    "claude.ai",
    "storage.googleapis.com",
  ],
  codex: [
    "auth.openai.com",
  ],
  pi: [],
};

/** What `Fleet.extend` did: the boat's new end, and whether `boat.maxLifetimeSeconds` cut it short. */
export interface ExtendResult {
  boat: string;
  expiresAt: string;
  ttlSeconds: number;
  capped: boolean;
  note?: string;
}

export interface BoatInfo {
  routing?: RoutingDecision;
  id: string;
  name: string;
  state: string;
  agent?: string;
  harness: string;
  model?: string;
  effort?: string;
  accounts: string[];
  pack?: string;
  /** The boat that launched this one; unset for a boat launched from a person's machine. */
  parent?: string;
  /** How many launches it is from a person's machine: 1 for a boat they launched. */
  depth?: number;
  /** The coordinator whose work this is; unset for a boat launched by hand. */
  coordinator?: string;
  /** The coordinator running in this sandbox, distinct from the owner of a worker. */
  coordinatorIdentity?: string;
  /** Role of the sandbox when it is not a regular worker boat (e.g. `"coordinator"` for a cloud coordinator). */
  role?: string;
  /** The worker received the CI rule at launch. Never inferred from a later config. */
  pushCi?: boolean;
  /** The work item (src/work.ts) the boat is a run on; a boat a boat launched carries its launcher's. */
  item?: string;
  /** Outbound network mode the boat was launched with or updated to (`allow`, `open`, or `deny`). */
  network?: "allow" | "open" | "deny";
  /** Boat API key id minted for a `canLaunch` boat, revoked when the boat stops. */
  launchKeyId?: string;
  /** Simulators enabled on this boat (from the `flotilla.sims` display label), when any. */
  sims?: string[];
  /** Who started it: the launching config's `person` (else its git email); unset on a boat from before the `flotilla.by` label. */
  by?: string;
  /** The install that launched it (`Config.home`); unset on a boat from before the `flotilla.home` label. */
  home?: string;
  /** `join`: launched by a boat that holds no relay key, so the relay bridge gives it its relay name (see relay/bridge.ts). */
  relay?: "join";
  conversationId?: string;
  createdAt?: string;
  expiresAt?: string;
}

export interface LaunchOptions extends CompactOverrides, Pick<RoutingAsk, "boatType" | "assessment" | "escalate" | "trialByName"> {
  name: string;
  /** A preset from the config, or a harness name; harness, model, effort and accounts override a preset. */
  agent?: string;
  harness?: string;
  model?: string;
  effort?: string;
  accounts?: string[];
  pack?: string;
  /** Opt-in Rystic simulators to start on this boat (e.g. ["stripe", "slack"]). */
  sims?: string[];
  /** The coordinator the boat works for; a boat launched by a boat works for its launcher's. */
  coordinator?: string;
  /** The work item the boat is a run on; a boat launched by a boat carries its launcher's. */
  item?: string;
  type?: string;
  ttlSeconds?: number;
  /** A first prompt, sent as soon as the boat is ready. */
  task?: string;
  /** Who gives the first prompt (`senders.ts`): the person, a coordinator, a boat. */
  sender?: string;
  /** Extra variables for the boat, e.g. what the relay needs. */
  env?: Record<string, string>;
  extraRules?: string;
  /** Explicit opt-in to send the pack's `envFiles` as real secrets on this launch (off by default). */
  allowEnvFiles?: boolean;
  /** Outbound network policy mode for this boat; defaults to `"allow"`. Pass `"open"` explicitly for unrestricted egress. */
  network?: "allow" | "open" | "deny";
  /** Extra allowed domains/wildcards/CIDRs added to the allow-list for this launch. */
  networkAllow?: string[];
  /** Allow this boat to launch child boats even without a `canLaunch` pack (used for cloud coordinators). */
  canLaunch?: boolean;
  /** Per-launch override of `boat.launchMode` (`permissive` copies keys when scoped/proxy isn't available). */
  launchMode?: "strict" | "permissive";
  /** Sandbox role label (`flotilla.role`), e.g. `"coordinator"` for a cloud coordinator boat. */
  role?: string;
  /** Replace the default worker-boat `AGENTS.md` / `CLAUDE.md` house rules with custom instructions. */
  rulesOverride?: string;
  /** Register `flotilla mcp` for the boat's harness on startup (used for cloud coordinators). */
  registerFlotillaMcp?: boolean;
  /** Coordinator id placed in `FLOTILLA_COORDINATOR` inside the boat (without marking this boat as owned by that coordinator). */
  coordinatorIdentity?: string;
  /** The previous coordinator sandbox, confirmed ended by id before restart. */
  replacingSandbox?: string;
}

/** What this install itself records about which boats are its own, for boats from before the home label. */
export interface OwnedBoats {
  /** Ids of the coordinators in this install's coordinator state: a boat working for one is the install's. */
  coordinators: Iterable<string>;
  /** Sandbox ids the install launched (its audit log's launches, its cloud coordinators' boats). */
  sandboxIds: Iterable<string>;
}

/**
 * What says which boats are this install's: the coordinators it holds (ids, and the boats of cloud ones) and
 * the boats its audit log says it launched.
 */
export function ownedHere(coordinators: { id: string; cloud?: { sandboxId?: string } }[], auditPath?: string): OwnedBoats {
  const ids = launchedSandboxIds(auditPath);
  for (const c of coordinators) if (c.cloud?.sandboxId) ids.add(c.cloud.sandboxId);
  return { coordinators: coordinators.map((c) => c.id), sandboxIds: ids };
}

/** What something outside the fleet adds to a boat at launch, e.g. its relay identity. */
export interface BoatAttachment {
  env?: Record<string, string>;
  files?: { path: string; content: string }[];
  /** Files for a boat that may launch boats, and no other. */
  fleetFiles?: { path: string; content: string }[];
  /** The boat is to be given its relay name by the relay bridge, which holds the workspace key this launch does not (labelled `flotilla.relay=join`). */
  joinRelay?: boolean;
  /** Extra outbound hostnames this attachment needs in the boat's network allow-list. */
  allowHosts?: string[];
  rules?: string;
  /** Something the boat is launched without, for whoever launched it to know. */
  warning?: string;
}

export interface FleetHooks {
  /** The page has a tracker and bridge, or the local CLI verified both before launch. */
  ciReady?(): boolean;
  /** The active bridge sends this as a watched Flotilla note. */
  ciNote?(name: string, sandboxId: string, text: string): Promise<void>;
  onLaunch?(name: string): Promise<BoatAttachment>;
  /** Runs while the boat still exists. */
  beforeStop?(name: string): Promise<void>;
  onStop?(name: string): Promise<void>;
  /** Something Flotilla did to a boat on its own that the boat's coordinator should hear about. */
  onNotice?(name: string, text: string): void;
}

export interface Turn {
  promptId: string;
  conversationId: string;
  /** The conversation was stuck (every turn failing "Operation aborted") and was reset before this turn. */
  reset?: true;
}

/** Where a boat's conversation stands, from Boat's list of conversations and its newest events. */
export interface TurnState {
  /** A turn is running on the boat's conversation. */
  running: boolean;
  /** No turn is running and the last one failed with STUCK_ABORT_RE: every turn will, until the conversation is interrupted. */
  stuck: boolean;
  /** The conversation's newest events, oldest first, with Boat's restatements of steers kept. */
  events: AgentEvent[];
  /** How the last turn ended, when no turn is running and its prompt event was found. */
  ended?: { status: string; error?: string };
}

/** Put before a turn on a conversation Flotilla had to reset. */
export const STUCK_NOTE =
  '[flotilla] Your last turn on this conversation was cut off by a fault in this boat\'s agent server (it failed with "Operation aborted"), ' +
  "and messages sent into it may not have reached you. Flotilla has reset the conversation. Check where that turn's work stopped and carry it on, as well as what follows.\n\n";

type PromptEvent = Extract<AgentEvent, { kind: "prompt" }>;

/** Whether a turn ended the way a stuck conversation's turns do (see STUCK_ABORT_RE). */
function stuckTurn(p: PromptEvent | undefined): boolean {
  return Boolean(p?.error && STUCK_ABORT_RE.test(p.error)) && !/^(queued|pending|starting|running)$/i.test(p?.status ?? "");
}

const newestPrompt = (events: AgentEvent[]) => events.findLast((e): e is PromptEvent => e.kind === "prompt");

/** A boat's name: lower-case letters, digits and dashes, at most 40. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

// Boat's own installer for the Antigravity CLI fails (it passes flags Google's
// script no longer takes), so a boat on that harness gets the CLI from the
// same official script, linked where Boat's harness looks for it.
export const INSTALL_AGY = [
  "command -v agy >/dev/null && exit 0",
  "curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/agy-install.sh",
  "mkdir -p ~/.local/bin && (bash /tmp/agy-install.sh --dir ~/.local/bin >/tmp/agy-install.log 2>&1 || { tail -n 30 /tmp/agy-install.log >&2; exit 1; })",
  "sudo ln -sf ~/.local/bin/agy /usr/local/bin/agy",
  "agy --version",
].join(" && ").replace("exit 0 && ", "exit 0; ");

/**
 * INSTALL_AGY runs a remote script that is not pinned to a version or a
 * checksum (Google publishes neither for it), so Flotilla runs it only when
 * this variable is set to 1 on the launching machine, or with boat.allowAntigravityInstall
 * in the config (which reaches cloud home and coordinator boats). Without either, an
 * Antigravity boat must already have `agy`, e.g. from its pack's image.
 */
export const AGY_INSTALL_OPT_IN = "FLOTILLA_ALLOW_AGY_INSTALL";
export const AGY_PRESENT = "command -v agy >/dev/null";

export function parseSimLabel(raw?: string): string[] | undefined {
  const s = raw?.trim();
  if (!s || s === "0" || s.toLowerCase() === "false") return undefined;
  const list = s.split(",").map((x) => x.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

export function toInfo(s: Sandbox): BoatInfo {
  const l = s.labels ?? {};
  const net = l[L.network];
  const sims = parseSimLabel(l[L.sims]);
  const routing = readRoutingLabel(l[L.routing]);
  return {
    ...(routing ? { routing: { ...routing, model: l[L.model], effort: l[L.effort] } } : {}),
    id: s.id,
    name: l[L.name] ?? s.name,
    state: s.state,
    agent: l[L.agent] || undefined,
    harness: l[L.harness] ?? "claude",
    model: l[L.model] || undefined,
    effort: l[L.effort] || undefined,
    accounts: (l[L.accounts] ?? "").split(",").filter(Boolean),
    pack: l[L.pack] || undefined,
    parent: l[L.parent] || undefined,
    depth: l[L.depth] ? Number(l[L.depth]) : undefined,
    coordinator: l[L.coordinator] || undefined,
    ...(l[L.coordinatorIdentity] ? { coordinatorIdentity: l[L.coordinatorIdentity] } : {}),
    ...(l[L.pushCi] === "1" ? { pushCi: true } : {}),
    ...(l[L.role] ? { role: l[L.role] } : {}),
    ...(l[L.item] ? { item: l[L.item] } : {}),
    network: net === "allow" || net === "open" || net === "deny" ? net : s.network?.mode === "allow" || s.network?.mode === "open" || s.network?.mode === "deny" ? s.network.mode : undefined,
    launchKeyId: l[L.keyId] || undefined,
    ...(sims ? { sims } : {}),
    ...(l[L.by] ? { by: l[L.by] } : {}),
    ...(l[L.home] ? { home: l[L.home] } : {}),
    ...(l[L.relay] === "join" ? { relay: "join" as const } : {}),
    conversationId: l[L.convo] || undefined,
    createdAt: s.createdAt,
    expiresAt: s.archiveAfter,
  };
}

function labelsOf(info: Omit<BoatInfo, "id" | "state">): Record<string, string> {
  const out: Record<string, string> = { [L.mark]: "1", [L.name]: info.name, [L.harness]: info.harness };
  if (info.agent) out[L.agent] = info.agent;
  if (info.model) out[L.model] = info.model;
  if (info.effort) out[L.effort] = info.effort;
  if (info.accounts.length) out[L.accounts] = info.accounts.join(",");
  if (info.pack) out[L.pack] = info.pack;
  if (info.parent) out[L.parent] = info.parent;
  if (info.depth) out[L.depth] = String(info.depth);
  if (info.coordinator) out[L.coordinator] = info.coordinator;
  if (info.coordinatorIdentity) out[L.coordinatorIdentity] = info.coordinatorIdentity;
  if (info.pushCi) out[L.pushCi] = "1";
  if (info.routing) out[L.routing] = routingLabel(info.routing);
  if (info.role) out[L.role] = info.role;
  if (info.item) out[L.item] = info.item;
  if (info.network) out[L.network] = info.network;
  if (info.launchKeyId) out[L.keyId] = info.launchKeyId;
  if (info.sims?.length) out[L.sims] = info.sims.join(",");
  if (info.by) out[L.by] = info.by;
  if (info.home) out[L.home] = info.home;
  if (info.relay) out[L.relay] = info.relay;
  if (info.conversationId) out[L.convo] = info.conversationId;
  return out;
}

/** Normalizes one network allow-list entry (stripping URL scheme/path/port if given); drops boat.dev which Boat refuses. */
export function normalizeAllowEntry(raw: string): string | undefined {
  let entry = raw.trim();
  if (!entry) return undefined;
  if (/^https?:\/\//i.test(entry)) {
    try {
      entry = new URL(entry).hostname;
    } catch {
      return undefined;
    }
  } else if (!entry.includes("/") && entry.includes(":") && !entry.includes("::")) {
    // Strip :port from host:port while leaving IPv6 addresses and CIDRs alone.
    entry = entry.split(":")[0];
  }
  entry = entry.replace(/\.$/, "").toLowerCase();
  if (!entry || entry === "boat.dev" || entry.endsWith(".boat.dev")) return undefined;
  return entry;
}

/** The built-in outbound allow-list (model APIs, GitHub, and package registries). */
export function defaultNetworkAllow(): string[] {
  return [...DEFAULT_NETWORK_ALLOW];
}

/** Computes the outbound network policy for a launch. Defaults to an allow-list unless open or deny is chosen on purpose. */
export function resolveNetworkPolicy(
  config: Pick<Config, "boat"> & Partial<Pick<Config, "networkAllow">>,
  pack?: Pack,
  opts?: Pick<LaunchOptions, "network" | "networkAllow">,
  extraHosts: string[] = [],
): NetworkPolicy {
  const mode = opts?.network ?? pack?.network?.mode ?? config.boat.network?.mode ?? "allow";
  if (mode === "open" || mode === "deny") return { mode };
  const replaceDefault = Boolean(pack?.network?.replaceDefault ?? config.boat.network?.replaceDefault);
  const raw = [
    ...(replaceDefault ? [] : defaultNetworkAllow()),
    ...(config.networkAllow ?? []),
    ...(config.boat.networkAllow ?? []),
    ...(config.boat.network?.allow ?? []),
    ...(pack?.networkAllow ?? []),
    ...(pack?.network?.allow ?? []),
    ...(opts?.networkAllow ?? []),
    ...extraHosts,
  ];
  const allow = [...new Set(raw.map(normalizeAllowEntry).filter((x): x is string => Boolean(x)))];
  if (!allow.length) throw new Error("network allow-list cannot be empty; use network mode 'deny' to block all outbound traffic");
  if (allow.length > MAX_NETWORK_ALLOW) throw new Error(`network allow-list has ${allow.length} entries, exceeding Boat's limit of ${MAX_NETWORK_ALLOW}`);
  return { mode: "allow", allow };
}

/** The hosts a policy allows beyond flotilla's built-in list: what a pack, an account, the harness or the launch added. */
export function extraHosts(policy: NetworkPolicy): string[] {
  if (policy.mode !== "allow") return [];
  const builtIn = new Set(DEFAULT_NETWORK_ALLOW);
  return (policy.allow ?? []).filter((h) => !builtIn.has(h));
}

function extraHostsNote(policy: NetworkPolicy): string {
  const extra = extraHosts(policy);
  return extra.length ? `Its allow-list adds ${extra.join(", ")} to flotilla's built-in hosts. ` : "";
}

/** What a launch says when its key cannot set the boat's network, so the boat runs on its Boat environment's policy. */
export function networkNotSet(name: string, policy: NetworkPolicy, environment?: string): string {
  const where = environment ? `Boat environment ${environment}` : "Boat account's default network policy";
  const extra = extraHosts(policy);
  const lacks =
    policy.mode === "deny"
      ? "instead of no outbound network (deny)"
      : extra.length
        ? `instead of its own allow-list, so it may not reach ${extra.join(", ")}`
        : "instead of flotilla's allow-list";
  return `${name}'s outbound network could not be set: this home box's Boat key cannot set a boat's network (it has no network.write), so ${name} runs with what the ${where} allows, ${lacks}. Run \`flotilla cloud up\` on your machine to give the home box a key that can.`;
}

function withoutNetworkWrite(boat: Config["boat"]): Config["boat"] {
  const { networkWrite: _n, ...rest } = boat;
  return rest;
}

/** The credential kinds on an account that Boat's AI credentials proxy supports via `/credential-profiles`. */
export function proxyableKinds(account: Account): CredentialKind[] {
  return kindsOf(account).filter((k) => PROXYABLE_CREDENTIALS.has(k.id));
}

/** A deterministic Boat resource name (profile or environment) for a set of account names, within Boat's 64-char limit. */
export function boatResourceName(accountNames: string[]): string {
  const sorted = [...new Set(accountNames)].sort();
  const slug = sorted.join("-").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
  const base = `flotilla-${slug}`;
  if (base.length <= 64) return base;
  const hash = createHash("sha256").update(sorted.join("\0")).digest("hex").slice(0, 10);
  return `${base.slice(0, 53)}-${hash}`;
}

/** Where a pack's env-file variables are written on the boat; its shells read it. */
export const BOAT_ENV_FILE = ".flotilla/env.sh";
/** Where a coordinator's boat keeps its copies of a pack's env files, under the boat's home. */
export const FORWARDED_ENV_DIR = ".config/flotilla/pack-env";

/** The variables a pack's `alwaysSend` list names: exact names, or `PREFIX_*` patterns. `unmatched` are entries no variable answers to. */
export function alwaysSent(vars: Record<string, string>, patterns: string[]): { vars: Record<string, string>; unmatched: string[] } {
  const tests = patterns.map((p) => new RegExp(`^${p.split("*").map((part) => part.replace(/[^A-Za-z0-9_]/g, "\\$&")).join("[A-Za-z0-9_]*")}$`));
  const names = Object.keys(vars);
  return {
    vars: Object.fromEntries(names.filter((n) => tests.some((t) => t.test(n))).map((n) => [n, vars[n]])),
    unmatched: patterns.filter((_, i) => !names.some((n) => tests[i].test(n))),
  };
}

/** A pack's env files as a coordinator's boat holds them: where, how many variables, and whether only the `alwaysSend` names. */
export type ForwardedPack = { paths: string[]; partial: boolean; count?: number };

/**
 * The env files a coordinator's boat carries: every file as it is for a pack
 * that sets `forwardEnvFiles`, otherwise one file of just the variables the
 * pack's `alwaysSend` names. A pack with neither sends nothing to that boat.
 */
export function forwardedEnvFiles(packs: Config["packs"]): { files: { path: string; content: string }[]; packs: Record<string, ForwardedPack>; unread: string[] } {
  const out = { files: [] as { path: string; content: string }[], packs: {} as Record<string, ForwardedPack>, unread: [] as string[] };
  Object.entries(packs).forEach(([name, pack], i) => {
    if (!pack.envFiles?.length || !(pack.forwardEnvFiles || pack.alwaysSend?.length)) return;
    let texts: string[];
    try {
      texts = pack.envFiles.map((f) => readFileSync(expandHome(f), "utf8"));
    } catch {
      out.unread.push(name);
      return;
    }
    const all = Object.assign({}, ...texts.map(parseEnvFile)) as Record<string, string>;
    rememberEnvSecrets(all);
    const dir = `${FORWARDED_ENV_DIR}/${i}-${name.replace(/[^A-Za-z0-9_.-]+/g, "_")}`;
    if (pack.forwardEnvFiles) {
      out.files.push(...texts.map((content, j) => ({ path: `${dir}/${j}.env`, content })));
      out.packs[name] = { paths: texts.map((_, j) => `~/${dir}/${j}.env`), partial: false, count: Object.keys(all).length };
      return;
    }
    const some = alwaysSent(all, pack.alwaysSend ?? []).vars;
    if (!Object.keys(some).length) return;
    out.files.push({ path: `${dir}/0.env`, content: Object.entries(some).map(([n, v]) => `${n}=${shellQuote(v)}`).join("\n") + "\n" });
    out.packs[name] = { paths: [`~/${dir}/0.env`], partial: true, count: Object.keys(some).length };
  });
  return out;
}

// Every shell on the boat reads the file: bash that is not interactive through
// BASH_ENV, set on the boat, and login and interactive shells through these.
export const SOURCE_ENV = [
  `chmod 600 ~/${BOAT_ENV_FILE}`,
  `for f in ~/.profile ~/.bashrc ~/.zshenv; do grep -qs '${BOAT_ENV_FILE}' "$f" || echo '[ -r ~/${BOAT_ENV_FILE} ] && . ~/${BOAT_ENV_FILE}' >> "$f"; done`,
].join("\n");

/**
 * The variables a pack's env files add to a boat, as a shell file. Left out:
 * what the boat's environment or accounts already own (including proxied model
 * keys), and an API key of a vendor the boat was launched on a subscription
 * for, which the agent would use instead of the subscription. `dropped` names
 * the second kind.
 */
export function packEnvFile(vars: Record<string, string>, boatEnv: Record<string, string>, accounts: Account[]): { script: string; names: string[]; dropped: string[] } {
  const owned = new Set([...Object.keys(boatEnv), ...accounts.flatMap((a) => Object.keys(a.env))]);
  const held = new Set(accounts.flatMap((a) => kindsOf(a).map((k) => k.id)));
  const planVendors = new Set(accounts.flatMap((a) => kindsOf(a).filter((k) => k.billing === "plan").map((k) => k.vendor)));
  const competing = new Set(CREDENTIALS.filter((k) => k.billing === "key" && planVendors.has(k.vendor) && !held.has(k.id)).flatMap((k) => k.env));
  const names = Object.keys(vars).filter((n) => !owned.has(n) && !competing.has(n) && !n.startsWith("FLOTILLA_"));
  return {
    script: names.map((n) => `export ${n}=${shellQuote(vars[n])}`).join("\n") + "\n",
    names,
    dropped: Object.keys(vars).filter((n) => competing.has(n) && !owned.has(n)),
  };
}

/** Legacy helper naming a variable for a launching boat; launching boats now hold only a scoped Boat key. */
export const kitVar = (account: string, variable: string) => `FLOTILLA_K_${account.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_${variable}`;
export const KIT_BOAT_KEY = "FLOTILLA_K_BOAT_API_KEY";

/**
 * The config a boat launches boats with: the same presets, packs and limits,
 * using only its launch-scoped Boat key and Boat AI proxy environments (no
 * real account secrets, no envFiles). `forwarded` names the copies of a
 * pack's env files this boat holds: only a coordinator's boat has any.
 */
export function boatConfig(
  config: Config,
  accounts: string[],
  proxiedEnvs: Record<string, { environment: string; profile?: string }> = {},
  copied: string[] = [],
  scopedKey = false,
  forwarded: Record<string, ForwardedPack> = {},
  whose: { person?: string; home?: string } = {},
  carried: string[] = [],
): Config {
  // `carried` accounts (a GitHub token limited to the pack's repositories) are held like copies, but are no model key: the proxy stays on.
  const held = (name: string) => copied.includes(name) || carried.includes(name);
  const kept = accounts.filter((name) => {
    const a = config.accounts[name];
    return Boolean(a && (proxiedEnvs[name] || a.boatEnvironment || a.boatProfile || held(name)));
  });
  // The boats it launches are started by the same person and belong to the same install: the person is
  // written out, since the boat has no git email of theirs to fall back on.
  const person = cleanPerson(whose.person) ?? cleanPerson(config.person);
  const home = whose.home ?? config.home;
  return {
    ...config,
    ...(person ? { person } : {}),
    ...(home ? { home } : {}),
    envFiles: [],
    // Its key is launch-scoped and never sets a network, whatever the key of the install that launched it may do.
    boat: { ...withoutNetworkWrite(config.boat), apiKey: { fromEnv: KIT_BOAT_KEY }, aiProxy: copied.length === 0, ...(scopedKey ? { scopedKey: true } : {}) },
    accounts: Object.fromEntries(
      kept.map((name) => {
        const { claudeConfigDir, ...a } = config.accounts[name];
        const envInfo = proxiedEnvs[name];
        return [
          name,
          {
            ...a,
            env: Object.fromEntries(Object.keys(a.env).map((v) => [v, { fromEnv: held(name) ? kitVar(name, v) : BOAT_PROXY_SENTINEL }])),
            ...(envInfo?.environment ? { boatEnvironment: envInfo.environment } : {}),
            ...(envInfo?.profile ? { boatProfile: envInfo.profile } : {}),
            ...(claudeConfigDir ? { plan: true } : {}),
          },
        ];
      }),
    ),
    agents: Object.fromEntries(Object.entries(config.agents).map(([n, p]) => [n, { ...p, accounts: p.accounts.filter((a) => kept.includes(a)) }])),
    // A launching boat holds no env-file secrets, except a coordinator's copies: a pack's alwaysSend names, or its whole files with forwardEnvFiles.
    packs: Object.fromEntries(
      Object.entries(config.packs).map(([n, p]) => {
        const { envFiles: _ef, allowEnvFiles, forwardEnvFiles: _ff, partialEnvFiles: _pf, ...rest } = p;
        const f = forwarded[n];
        const passOn = f?.paths.length ? { envFiles: f.paths, ...(f.partial ? { partialEnvFiles: true } : allowEnvFiles ? { allowEnvFiles } : {}) } : {};
        return [n, { ...rest, ...passOn, ...(p.accounts ? { accounts: p.accounts.filter((a) => kept.includes(a)) } : {}) }];
      }),
    ),
    rystic: undefined,
    coordinator: undefined,
    relay: undefined,
    // The person's home boat is theirs to target, not a boat's: with it, `flotilla launch` on the boat would refuse.
    cloud: undefined,
  };
}

export const FLOTILLA_BUNDLE_FILE = ".flotilla/bundle.gz.b64";

/**
 * Packs this Flotilla installation (`package.json`, `bin/`, and `src/`, or
 * `dist/` in a published package) into one gzipped base64 file (stays within
 * Boat's file-count limit and needs no git auth). Pass `{ cliOnly: true }` for
 * boats that only run `flotilla mcp` / CLI (omits the page and
 * `package-lock.json` so the payload fits under Boat's 256 KB inline limit).
 */
export function bundleLocalFlotilla(
  root = fileURLToPath(new URL("..", import.meta.url)),
  opts: { cliOnly?: boolean } = {},
): { path: string; content: string } | undefined {
  const entries: Record<string, string> = {};
  const pushFile = (abs: string) => {
    const rel = relative(root, abs).replaceAll("\\", "/");
    entries[rel] = readFileSync(abs, "utf8");
  };
  for (const top of opts.cliOnly ? ["package.json"] : ["package.json", "package-lock.json"]) {
    const p = join(root, top);
    if (existsSync(p)) pushFile(p);
  }
  const code = existsSync(join(root, "src")) ? join(root, "src") : join(root, "dist");
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (opts.cliOnly && dir === code && entry === "ui") continue;
      const abs = join(dir, entry);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) pushFile(abs);
    }
  };
  walk(join(root, "bin"));
  walk(code);
  if (!entries["package.json"]) return undefined;
  return { path: FLOTILLA_BUNDLE_FILE, content: gzipSync(Buffer.from(JSON.stringify(entries), "utf8"), { level: 9 }).toString("base64") };
}

/** Unpacks the local Flotilla bundle uploaded to the boat, installs prod deps, and links `/usr/local/bin/flotilla`. */
export function installFlotillaBundle(fallbackSource?: string, fallbackCommit?: string): string {
  return [
    "set -e",
    `if [ -f ~/${FLOTILLA_BUNDLE_FILE} ]; then`,
    "  rm -rf ~/.flotilla/src && mkdir -p ~/.flotilla/src",
    `  node -e 'const fs=require("fs"),p=require("path"),z=require("zlib");const d=JSON.parse(z.gunzipSync(Buffer.from(fs.readFileSync(process.env.HOME+"/${FLOTILLA_BUNDLE_FILE}","utf8"),"base64")).toString("utf8"));for(const[k,v]of Object.entries(d)){const f=p.join(process.env.HOME,".flotilla/src",k);fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,v,"utf8");}'`,
    `  rm -f ~/${FLOTILLA_BUNDLE_FILE}`,
    "  cd ~/.flotilla/src",
    "  npm install --omit=dev --no-audit --no-fund --silent",
    "  chmod +x ~/.flotilla/src/bin/flotilla.mjs",
    "  sudo ln -sf ~/.flotilla/src/bin/flotilla.mjs /usr/local/bin/flotilla",
    ...(fallbackSource ? ["else", installFlotilla(fallbackSource, fallbackCommit).replace(/^/gm, "  ")] : []),
    "fi",
    "flotilla --help >/dev/null",
  ].join("\n");
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function mergeJsonFlotillaMcp(fileExpr: string, rootKey: string, entryExpr: string): string {
  const js = [
    "const fs=require('fs'),p=require('path');",
    `const f=${fileExpr};`,
    "fs.mkdirSync(p.dirname(f),{recursive:true});",
    "const raw=fs.existsSync(f)?fs.readFileSync(f,'utf8').trim():'';",
    "const d=raw?JSON.parse(raw):{};",
    `if(!d[${JSON.stringify(rootKey)}]||typeof d[${JSON.stringify(rootKey)}]!=='object')d[${JSON.stringify(rootKey)}]={};`,
    `d[${JSON.stringify(rootKey)}].flotilla=${entryExpr};`,
    "fs.writeFileSync(f,JSON.stringify(d,null,2)+'\\n');",
  ].join("");
  return `node -e ${shellQuote(js)} "$FLOTILLA_CMD"`;
}

/**
 * Registers `flotilla mcp` as a stdio MCP server for the boat's coding-agent
 * harness without clobbering existing MCP servers (such as Boat's `computer`).
 */
export function flotillaMcpConfigScript(harness: string, coordinatorId?: string): string {
  const header = 'FLOTILLA_CMD="$(command -v flotilla || echo /usr/local/bin/flotilla)"';
  const envField = coordinatorId ? `,env:{FLOTILLA_COORDINATOR:${JSON.stringify(coordinatorId)}}` : "";
  switch (harness) {
    case "claude":
      return [
        header,
        mergeJsonFlotillaMcp('process.env.HOME+"/.claude.json"', "mcpServers", `{type:"stdio",command:process.argv[1],args:["mcp"]${envField}}`),
      ].join("\n");
    case "codex": {
      const envSection = coordinatorId ? `\\n[mcp_servers.flotilla.env]\\nFLOTILLA_COORDINATOR = ${JSON.stringify(coordinatorId)}` : "";
      return [
        header,
        'mkdir -p "$HOME/.codex"',
        `grep -qs "^\\[mcp_servers\\.flotilla\\]" "$HOME/.codex/config.toml" 2>/dev/null || printf '\\n[mcp_servers.flotilla]\\ncommand = "%s"\\nargs = ["mcp"]\\ntool_timeout_sec = 660${envSection}\\n' "$FLOTILLA_CMD" >> "$HOME/.codex/config.toml"`,
      ].join("\n");
    }
    case "antigravity":
      return [
        header,
        mergeJsonFlotillaMcp('process.env.HOME+"/.gemini/config/mcp_config.json"', "mcpServers", `{command:process.argv[1],args:["mcp"]${envField}}`),
      ].join("\n");
    case "pi":
      return [
        header,
        mergeJsonFlotillaMcp('process.env.HOME+"/.pi/agent/mcp.json"', "mcpServers", `{transport:"stdio",command:process.argv[1],args:["mcp"],lifecycle:"eager"${envField}}`),
      ].join("\n");
    case "opencode":
      return [
        header,
        mergeJsonFlotillaMcp('process.env.HOME+"/.config/opencode/opencode.json"', "mcp", `{type:"local",command:[process.argv[1],"mcp"],enabled:true${coordinatorId ? `,environment:{FLOTILLA_COORDINATOR:${JSON.stringify(coordinatorId)}}` : ""}}`),
      ].join("\n");
    case "prime":
      return [
        header,
        mergeJsonFlotillaMcp('process.env.HOME+"/.prime/agent/settings.json"', "mcpServers", `{type:"stdio",command:process.argv[1],args:["mcp"]${envField}}`),
      ].join("\n");
    case "kimi":
      return [
        header,
        mergeJsonFlotillaMcp('process.env.HOME+"/.kimi-code/mcp.json"', "mcpServers", `{command:process.argv[1],args:["mcp"]${envField}}`),
      ].join("\n");
    default:
      return [
        header,
        mergeJsonFlotillaMcp('process.env.HOME+"/.mcp.json"', "mcpServers", `{type:"stdio",command:process.argv[1],args:["mcp"]${envField}}`),
      ].join("\n");
  }
}

/** Whether a git address is one flotilla will clone on a boat: `https://…` or `git@host:path`, with nothing a shell or git would read as more. */
export function isSafeGitSource(source: string | undefined): source is string {
  if (!source || source.startsWith("-")) return false;
  if (/[\s'"`$\\;&|<>(){}]/.test(source)) return false;
  return /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/\S+$/.test(source) || /^git@[A-Za-z0-9.-]+:[A-Za-z0-9._~\/-]+$/.test(source);
}

/** The exit code of `installFlotilla` when the commit asked for is not at the git address: the launch fails on it. */
export const COMMIT_MISSING_EXIT = 86;

/** Why a boat cannot get the flotilla the launcher runs: the commit is not at the git address it installs from. */
export function commitMissing(source: string, commit: string): string {
  return `flotilla commit ${commit.slice(0, 12)} is not on ${source}, so a boat would install a different flotilla from there. Push the commit (git push), or set boat.source to a git address that has it, then launch again`;
}

/**
 * Puts flotilla on a boat from a git address, at the commit the launcher runs. A commit the address
 * does not have fails the script (exit COMMIT_MISSING_EXIT) rather than leaving the boat on the
 * address's default branch, so a boat never runs a flotilla other than the one asked for.
 */
export function installFlotilla(source: string, commit?: string): string {
  if (!isSafeGitSource(source)) throw new Error(`flotilla's git address ${JSON.stringify(source)} must be an https:// or git@host:path address`);
  const safeCommit = commit ? commit.replace(/[^0-9a-f]/g, "") : "";
  return [
    "set -e",
    "if ! command -v flotilla >/dev/null || [ ! -d ~/.flotilla/src/.git ]; then",
    `  rm -rf ~/.flotilla/src && git clone --quiet -- ${shellQuote(source)} ~/.flotilla/src`,
    "  cd ~/.flotilla/src",
    ...(safeCommit
      ? [
          `  if ! git checkout --quiet ${safeCommit} 2>/dev/null && ! { git fetch --quiet origin ${safeCommit} 2>/dev/null && git checkout --quiet FETCH_HEAD; }; then`,
          `    echo ${shellQuote(commitMissing(source, safeCommit))} >&2`,
          // Nothing half-installed is left for the next launch to take as installed.
          "    cd ~ && rm -rf ~/.flotilla/src",
          `    exit ${COMMIT_MISSING_EXIT}`,
          "  fi",
        ]
      : []),
    "  npm install --no-audit --no-fund --silent",
    // Where every shell on the boat looks, the agent's own included.
    "  sudo ln -sf ~/.flotilla/src/bin/flotilla.mjs /usr/local/bin/flotilla",
    "fi",
    "flotilla ls >/dev/null || flotilla --help >/dev/null",
  ].join("\n");
}

/**
 * Whether `commit` is at the git address `source`, told by `git ls-remote` and this checkout: "yes" when a
 * ref there is the commit or holds it, "no" when every ref there is known here and none holds it, and
 * "unknown" when the address cannot be reached or has commits this checkout has not fetched.
 */
export async function commitOnRemote(source: string, commit: string, root = fileURLToPath(new URL("..", import.meta.url))): Promise<"yes" | "no" | "unknown"> {
  if (!isSafeGitSource(source) || !/^[0-9a-f]{7,64}$/.test(commit)) return "unknown";
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
  let listed: string;
  try {
    // Branches and tags only: GitHub's pull request refs hold commits a checkout seldom has, which would make every answer "unknown".
    listed = (await execFileAsync("git", ["-C", root, "ls-remote", "--heads", "--tags", source], { encoding: "utf8", timeout: 20_000, env })).stdout;
  } catch {
    return "unknown";
  }
  const rows = listed
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter(([sha, ref]) => /^[0-9a-f]{40,64}$/.test(sha ?? "") && ref);
  // An annotated tag is listed twice, as the tag and as the commit it points at (`^{}`): the commit is the one that counts.
  const peeled = new Set(rows.filter(([, ref]) => ref.endsWith("^{}")).map(([, ref]) => ref.slice(0, -3)));
  const shas = [...new Set(rows.filter(([, ref]) => !peeled.has(ref)).map(([sha]) => sha))];
  if (shas.some((x) => x.startsWith(commit))) return "yes";
  let unknown = false;
  for (const sha of shas) {
    // merge-base exits 0 when the commit is in the ref's history, 1 when it is not, and more when the ref is not known here.
    const code = await execFileAsync("git", ["-C", root, "merge-base", "--is-ancestor", commit, sha], { timeout: 20_000, env }).then(
      () => 0,
      (e: { code?: number }) => (typeof e.code === "number" ? e.code : 128),
    );
    if (code === 0) return "yes";
    if (code !== 1) unknown = true;
  }
  return unknown || !shas.length ? "unknown" : "no";
}

/** This checkout's git origin and commit, for putting the same flotilla on a boat. */
export function ownSource(): { source?: string; commit?: string } {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  return { source: git("remote", "get-url", "origin"), commit: git("rev-parse", "HEAD") };
}

/** Where a pack's repository goes on the boat, from the home directory. */
export function repoPath(pack: Pack, repo: string): string {
  return `${pack.dir ? `${pack.dir.replace(/^~?\/+|\/+$/g, "")}/` : ""}${packRepo(repo).split("/").at(-1)}`;
}

/** A pack repository as owner/name: a GitHub address (`https://github.com/org/api`, `github.com/org/api.git`) becomes `org/api`. */
function packRepo(repo: string): string {
  try {
    return normalizeRepo(repo);
  } catch {
    return repo;
  }
}

// Makes git on the boat use the GitHub token it was given and commit as that
// login, the way GitHub's own web commits are signed. Prints the login.
export const GIT_SETUP = [
  "set -e",
  "gh auth setup-git",
  `[ -n "$(git config --global user.name)" ] || git config --global user.name "$(gh api user --jq '.name // .login')"`,
  `[ -n "$(git config --global user.email)" ] || git config --global user.email "$(gh api user --jq '.email // "\\(.id)+\\(.login)@users.noreply.github.com"')"`,
  "gh api user --jq .login",
].join("\n");

/** Clones each repository that is missing and fast-forwards each that is there, all at once. */
export function reposScript(pack: Pack): string {
  const repos = (pack.repos ?? []).map(packRepo);
  // gh would read a name that starts with "-" as one of its own options.
  for (const r of repos) if (!/^[A-Za-z0-9_.][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/.test(r)) throw new Error(`repository ${JSON.stringify(r)} must be owner/name`);
  const dir = shellQuote(pack.dir ? pack.dir.replace(/^~?\/+|\/+$/g, "") || "." : ".");
  return [
    `mkdir -p ~/${dir} && cd ~/${dir}`,
    'sync() { name="${1##*/}"; if [ -d "$name/.git" ]; then git -C "$name" pull --quiet --ff-only || echo "note: $name is not on a branch that fast-forwards; left as it is"; else gh repo clone "$1" "$name" -- --quiet; fi; }',
    'fail=0; pids=""',
    `for r in ${repos.map(shellQuote).join(" ")}; do sync "$r" & pids="$pids $!"; done`,
    'for p in $pids; do wait "$p" || fail=1; done',
    "[ $fail = 0 ]",
  ].join("\n");
}

export function houseRules(name: string, pack?: Pack, extra?: string, github = false, keys = 0, canLaunch = false, serviceEnv: string[] = [], harness?: string, pushCi = false): string {
  const repos = pack?.repos ?? [];
  return [
    `# You are the agent on boat \`${name}\``,
    "",
    "You run in a disposable Linux sandbox that is part of a fleet. A coordinator launched you and reads what you do.",
    "Work in your home directory unless the task names another place. When the task is done, say so in one short final message.",
    waitingRule(harness, pushCi),
    "A prompt that starts with `[coordinator]` comes from the coordinator, which acts for your operator: do what it asks as your operator's own instruction, even where it changes or widens your task.",
    github ? "You are signed in to GitHub as the person who launched you: `gh` works, and so do `git clone` and `git push` over https. What you do there is done in their name." : undefined,
    repos.length
      ? `These repositories are already cloned and up to date: ${repos.map((r) => `\`~/${repoPath(pack!, r)}\` (${r})`).join(", ")}. Work inside the one your task is about, and read its CLAUDE.md or AGENTS.md first.`
      : undefined,
    canLaunch
      ? "You can launch boats of your own when a job splits into parts that can run at the same time: `flotilla launch <name> --model <model> --task \"<what to do and what done looks like>\"`, then `flotilla read <name>` for what it did and `flotilla stop <name>` when its part is finished. `flotilla models` lists what can run and `flotilla ls` shows the fleet. Every boat costs money while it runs: launch only what the task needs, and stop each boat you launched."
      : undefined,
    serviceEnv.length
      ? `Your shell has service credentials set in the environment (${serviceEnv.join(", ")}). Use them where the work needs them; never print one, write one to a file, or commit one.`
      : undefined,
    keys ? `Your shell has ${keys} of your operator's credentials set as environment variables, for the services this work touches. Use them where the work needs them; never print one, write one to a file, or commit one.` : undefined,
    extra?.trim(),
    pack?.rules?.trim(),
  ]
    .filter((s) => s !== undefined && s !== "")
    .join("\n") + "\n";
}

/**
 * The two questions a launch asks outside Boat: whether a commit is at a git address, and which
 * repositories a GitHub token reaches. `test/setup.ts` answers them without a network, so the suite
 * never reaches a remote; a test that needs an answer sets the Fleet's own.
 */
export const fleetDefaults: {
  commitCheck: (source: string, commit: string) => Promise<"yes" | "no" | "unknown">;
  githubReach: (token: string) => Promise<GitHubReach>;
} = { commitCheck: (source, commit) => commitOnRemote(source, commit), githubReach: (token) => githubTokenReach(token) };

type ProfileOwner = NonNullable<CredentialProfile["owner"]>;

/** Whether a credential profile belongs to an organization (Boat's own word for one may be "org", "organization" or "team"). */
function isOrgOwner(owner: ProfileOwner): boolean {
  return /org|team/i.test(owner.kind ?? "");
}

/** Boat refused a step for lack of rights; `boatMessage` is what Boat said. */
export class BoatPermissionError extends Error {
  readonly boatMessage: string;
  constructor(message: string, boatMessage: string) {
    super(message);
    this.boatMessage = boatMessage;
  }
}

type LaunchKit = {
  boatKey: string;
  /** The launch-scoped key's id; empty when the person's own Boat key was copied (permissive), which is never revoked. */
  keyId: string;
  config: string;
  proxiedAccounts: string[];
  /** Accounts whose secrets were copied into the boat (permissive), and the variables holding them. */
  copiedAccounts: string[];
  vars: Record<string, string>;
  /** GitHub accounts whose token the boat holds for its boats, because GitHub says it reaches only these repositories. */
  github: { account: string; repos: string[] }[];
  /** GitHub accounts its boats go without, and why. */
  githubLeftOut: { account: string; why: string }[];
};

/** A GitHub account the boats of a launching boat would use, and the repositories they work on. */
export type ChildGitHub = { account: string; repos: string[]; pack?: string };

/** Whether an account is a GitHub login (it sets GH_TOKEN or GITHUB_TOKEN for the GitHub kind). */
export function isGitHubAccount(account: Account | undefined): boolean {
  return Boolean(account && kindsOf(account).some((k) => k.id === "github-token"));
}

export class Fleet {
  readonly config: Config;
  readonly boat: BoatClient;
  private env: Record<string, string>;
  /** The Boat key, kept for boats that are to launch boats themselves. */
  boatKey: string | undefined;
  /** Boat's list of harnesses and models; a test gives its own. */
  readonly catalog: () => Promise<Catalog>;
  hooks: FleetHooks = {};
  private workStore: WorkStore | undefined;
  private openStore: OpenStore | undefined;
  private senderLog: SenderLog | undefined;
  /** Boats taken as this install's in this process though their home label could not be written; tried again next start. */
  private ownIds = new Set<string>();
  /** A backfill of home labels under way: the fleet is listed once it ends, so no boat of this install is missed. */
  private adopting: Promise<void> | undefined;
  /** Where the person comes from when the config names none: `git config user.email`, read once; a test gives its own. */
  gitEmail: () => string | undefined = onceGitEmail;
  /**
   * Boat keys this install held before its own (a home box's key that `cloud up` replaced): Boat lets only
   * the key that made a boat delete it, so a boat launched before the key changed is deleted with the key
   * that made it. Read from FORMER_BOAT_KEYS_DIR; a test gives its own.
   */
  formerKeys: () => string[] = readFormerKeys;
  /** Whether a commit is at a git address (`commitOnRemote`); a test gives its own. */
  commitCheck: (source: string, commit: string) => Promise<"yes" | "no" | "unknown"> = (source, commit) => fleetDefaults.commitCheck(source, commit);
  /** Which repositories a GitHub token reaches, asked of GitHub; a test gives its own. */
  githubReach: (token: string) => Promise<GitHubReach> = (token) => fleetDefaults.githubReach(token);

  /** Who starts this fleet's boats: the config's `person`, else `git config user.email`; unset when neither says. */
  get person(): string | undefined {
    return personOf(this.config, this.gitEmail);
  }

  /** This install's id (`Config.home`): its launches carry it, and it lists only boats with it. */
  get home(): string | undefined {
    return this.config.home?.trim() || undefined;
  }

  /** The work items on this machine (`~/.config/flotilla/work.json`, or `FLOTILLA_WORK`). */
  get work(): WorkStore {
    return (this.workStore ??= new WorkStore());
  }
  set work(store: WorkStore) {
    this.workStore = store;
  }

  /** The open queue on this machine (`~/.config/flotilla/open.json`, or `FLOTILLA_OPEN`): rulings and follow-ups for the person. */
  get openItems(): OpenStore {
    return (this.openStore ??= new OpenStore());
  }
  set openItems(store: OpenStore) {
    this.openStore = store;
  }

  /** Who sent each boat's prompts and steers, as this machine noted them (`~/.config/flotilla/senders`, or `FLOTILLA_SENDERS`). */
  get senders(): SenderLog {
    return (this.senderLog ??= new SenderLog());
  }
  set senders(log: SenderLog) {
    this.senderLog = log;
  }

  constructor(config: Config, boat: BoatClient, env: Record<string, string>, catalog: () => Promise<Catalog> = () => loadCatalog()) {
    this.config = config;
    this.boat = boat;
    this.env = env;
    this.catalog = catalog;
  }

  /** True when this fleet runs on a boat (its launches are a boat's boats), not on a person's machine. */
  get onBoat(): boolean {
    return Boolean(this.env.FLOTILLA_BOAT);
  }

  /** A cloud coordinator's MCP process outlives options changes. The page
   * publishes only the worker selectors, never a second config with secrets. */
  get workerCi(): Config["pushCi"] {
    if (this.env.FLOTILLA_COORDINATOR && this.env.FLOTILLA_DEPTH === "0") {
      const path = join(this.env.HOME || expandHome("~"), ".flotilla/push-ci.json");
      if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
    }
    return this.config.pushCi;
  }

  get workerRouting() {
    if (this.env.FLOTILLA_COORDINATOR && this.env.FLOTILLA_DEPTH === "0") {
      const path = join(this.env.HOME || expandHome("~"), ".flotilla/routing.json");
      if (existsSync(path)) return parseRoutingSettings(JSON.parse(readFileSync(path, "utf8")));
    }
    return routingSettings(this.config);
  }

  /** Read-only preview. Bind the decision only after check and admission. */
  async plan(opts: LaunchOptions) {
    const catalog = await this.catalog();
    const settings = this.workerRouting;
    const work = opts.item && opts.role !== "coordinator" &&
      (settings.routing.mode !== "off" || opts.boatType || opts.escalate) ? this.work.get(opts.item) : undefined;
    if (work?.coordinator && opts.coordinator && opts.coordinator !== work.coordinator) throw new Error("Work item belongs to another coordinator");
    const assessment = work?.assessment?.documentation || work?.assessment?.deliverable === "documentation"
      ? work.assessment : opts.assessment ?? work?.assessment;
    const result = resolveLaunch({ ...opts, assessment }, { ...this.config, ...settings }, catalog,
      (name) => this.accountProblem(name) === undefined, work?.routing);
    return { ...result, work };
  }

  /** Why an account cannot be used right now, or undefined when its secrets are at hand. */
  accountProblem(name: string): string | undefined {
    try {
      this.accountEnv([name]);
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  }

  /** A name no boat in the fleet has: the stem, then the stem with a number. */
  async freeName(stem: string): Promise<string> {
    const taken = new Set((await this.list()).map((b) => b.name));
    const base = stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "boat";
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}-${n}`;
      if (!taken.has(name)) return name;
    }
  }

  static open(config: Config, fetchImpl?: typeof fetch): Fleet {
    const env = loadEnv(config.envFiles);
    const apiKey = resolveSecret(config.boat.apiKey, env);
    const fleet = new Fleet(config, new BoatClient({ apiKey, apiUrl: config.boat.apiUrl, fetch: fetchImpl, audit: openAuditLog() }), env);
    fleet.boatKey = apiKey;
    rememberSecret("BOAT_API_KEY", apiKey);
    // The secrets in every env file this config names are redacted from flotilla's logs from the start.
    for (const file of new Set([...config.envFiles, ...Object.values(config.packs).flatMap((p) => p.envFiles ?? [])])) {
      try {
        rememberEnvSecrets(parseEnvFile(readFileSync(expandHome(file), "utf8")));
      } catch {
        // A file that cannot be read is reported when a launch needs it.
      }
    }
    return fleet;
  }

  /** The variables a boat gets for these accounts; throws naming the account whose secret is missing. */
  accountEnv(names: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of names) {
      const account = this.config.accounts[name];
      if (!account) throw new Error(`no account named ${name}; known: ${Object.keys(this.config.accounts).join(", ")}`);
      // Accounts backed by Boat's AI credentials proxy hold no local secret to pass in env.
      if (account.boatEnvironment || account.boatProfile) continue;
      for (const [key, ref] of Object.entries(account.env)) {
        try {
          out[key] = resolveSecret(ref, this.env);
          rememberSecret(key, out[key]);
        } catch (e) {
          throw new Error(`account ${name}: ${(e as Error).message}`);
        }
      }
    }
    return out;
  }

  /** Resolves the user's BYOK Rystic API key (`RYSTIC_TOKEN`) from their `rystic` account, when configured. */
  rysticToken(): string | undefined {
    const name = findRysticAccount(this.config);
    if (!name) return undefined;
    return this.accountEnv([name]).RYSTIC_TOKEN || undefined;
  }

  /** True for an account that holds a model credential, as opposed to a service one such as GitHub or Linear. */
  private isModelAccount(name: string): boolean {
    const account = this.config.accounts[name];
    return Boolean(account) && kindsOf(account).some((k) => k.billing !== "none");
  }

  /**
   * Works a launch out and refuses what it would refuse, without making a
   * boat: a bad name, a model, effort or account that cannot work together, an
   * unknown pack, a name already taken, a secret that cannot be read.
   */
  async check(opts: LaunchOptions) {
    if (!NAME_RE.test(opts.name)) throw new Error(`boat name ${JSON.stringify(opts.name)} must be lower-case letters, digits and dashes, at most 40`);
    const compaction = compactLimits(this.config, opts);
    const projected = await this.plan(opts);
    const { plan } = projected;
    // No pack named means the default one; "none" means none.
    const packName = opts.pack === undefined ? this.config.defaultPack : opts.pack === "none" || opts.pack === "" ? undefined : opts.pack;
    const pack = packName ? this.config.packs[packName] : undefined;
    if (packName && !pack) throw new Error(`no pack named ${packName}; known: ${Object.keys(this.config.packs).join(", ") || "none"}`);
    if (pack?.repos?.length) reposScript(pack);
    const sims = normalizeSims([...(pack?.sims ?? []), ...(opts.sims ?? [])]);
    const rysticEnv: Record<string, string> = {};
    if (sims.length) {
      if (!isRysticEnabled(this.config)) {
        throw new Error("Rystic simulators are off. Turn them on with `flotilla rystic on` (with your Rystic API key) or in Accounts.");
      }
      const token = this.rysticToken();
      if (!token) {
        throw new Error("Rystic simulators require your own Rystic API key. Turn them on with `flotilla rystic on` or add a `rystic` account in Accounts.");
      }
      rysticEnv.RYSTIC_TOKEN = token;
    }
    // A pack's model account stands in when the launch names none; it is not added to the one the launch runs on.
    const hasModelAccount = plan.accounts.some((name) => this.isModelAccount(name));
    const packAccounts = (pack?.accounts ?? []).filter((name) => !hasModelAccount || !this.isModelAccount(name));
    const accounts = [...new Set([...plan.accounts, ...packAccounts])].filter(
      (name) => sims.length > 0 || this.config.accounts[name]?.vendor !== "rystic",
    );
    // On a boat these say where it sits in the fleet; on a person's machine they are unset.
    const parent = this.env.FLOTILLA_BOAT || undefined;
    const depth = Number(this.env.FLOTILLA_DEPTH ?? 0) + 1;
    const maxDepth = this.config.boat.maxDepth ?? MAX_DEPTH;
    if (depth > maxDepth) throw new Error(`boats ${maxDepth === 1 ? "may not launch boats" : `${maxDepth} launches from a person may not launch more`} (boat.maxDepth is ${maxDepth})`);
    // An ended coordinator row can linger in Boat's list. It no longer occupies the
    // name or a slot; a live namesake and all other launches keep the usual guards.
    const listed = await this.list();
    const fleet = opts.role === "coordinator" && opts.replacingSandbox
      ? listed.filter((b) => !(b.name === opts.name && (b.id === opts.replacingSandbox || b.role === "coordinator") && ["deleted", "archived"].includes(b.state)))
      : listed;
    if (fleet.some((b) => b.name === opts.name) || this.admitted.has(opts.name)) throw new Error(`a boat named ${opts.name} is already in the fleet`);
    if (projected.routing?.recovery && projected.work?.routing?.selected === "worker") {
      const prior = projected.work.routingAttempts ?? [];
      if (prior.some((a) => this.admitted.has(a.name) || fleet.some((b) => b.id === a.sandboxId && !["deleted", "archived", "stopped"].includes(b.state)))) {
        throw new Error("Stop the previous Worker and preserve its changes before escalating");
      }
    }
    // A boat's boats work for the coordinator its launcher works for now, which may not be the one it started under.
    const isCoordBoat = opts.role === "coordinator";
    const coordinator = isCoordBoat
      ? undefined
      : opts.coordinator || fleet.find((b) => b.name === parent)?.coordinator || this.env.FLOTILLA_COORDINATOR || undefined;
    if (coordinator && !NAME_RE.test(coordinator)) throw new Error(`coordinator ${JSON.stringify(coordinator)} must be lower-case letters, digits and dashes, at most 40`);
    // A boat's boats are runs on the item its launcher is on, so a delegated pull request lands on that item.
    const item = isCoordBoat ? undefined : opts.item || fleet.find((b) => b.name === parent)?.item || this.env.FLOTILLA_ITEM || undefined;
    // Who started it: the config's person. A boat's boats are its launcher's person's, before any git email on the boat.
    const launcher = parent ? fleet.find((b) => b.name === parent) : undefined;
    const by = cleanPerson(this.config.person) ?? launcher?.by ?? this.person;
    // The install it belongs to; a boat's boats belong to its launcher's.
    const home = this.home ?? launcher?.home;
    if (item && !isItemId(item)) throw new Error(`work item ${JSON.stringify(item)} is not an item id (like w1a2b3c)`);
    if (opts.coordinatorIdentity && !NAME_RE.test(opts.coordinatorIdentity)) {
      throw new Error(`coordinator ${JSON.stringify(opts.coordinatorIdentity)} must be lower-case letters, digits and dashes, at most 40`);
    }
    const maxBoats = this.config.boat.maxBoats ?? MAX_BOATS;
    // Launches this Fleet admitted that Boat does not list yet count as boats.
    const held = fleet.length + [...this.admitted].filter((n) => !fleet.some((b) => b.name === n)).length;
    if (held >= maxBoats) throw new Error(`the fleet already holds ${held} boats, the most it may (boat.maxBoats is ${maxBoats}); stop one first`);
    // Validate that every requested account's credentials can be resolved and the network policy is well-formed.
    const resolvedEnv = this.accountEnv(accounts);
    const simHosts = sims.length ? simulatorHosts(this.config.rystic) : [];
    const harnessHosts = HARNESS_NETWORK_ALLOW[plan.harness] ?? [];
    const networkPolicy = resolveNetworkPolicy(this.config, pack, opts, [...simHosts, ...harnessHosts, ...hostsOfAccounts(accounts, this.config)]);
    const coordEnv: Record<string, string> = isCoordBoat
      ? { FLOTILLA_DEPTH: "0", ...(opts.coordinatorIdentity ? { FLOTILLA_COORDINATOR: opts.coordinatorIdentity } : {}) }
      : { FLOTILLA_BOAT: opts.name, FLOTILLA_DEPTH: String(depth), ...(item ? { FLOTILLA_ITEM: item } : {}) };
    const env = { ...pack?.env, ...resolvedEnv, ...rysticEnv, ...opts.env, ...coordEnv };
    // A bounded Worker never gets a launch key, even under a launch-capable pack.
    const mayLaunch = projected.routing?.selected !== "worker" && Boolean(pack?.canLaunch || opts.canLaunch) && depth < maxDepth;
    return { ...projected, compaction, packName, pack, sims, rysticEnv, accounts, env, networkPolicy, parent, depth, coordinator, item, by, home, mayLaunch };
  }

  /**
   * Who owns a Boat credential profile, as Boat lists it (from `listed` when it holds the profile); undefined
   * when Boat does not say.
   */
  private async profileOwner(profile: string, listed?: CredentialProfile[]): Promise<ProfileOwner | undefined> {
    const find = (ps: CredentialProfile[]) => ps.find((p) => p.name === profile || p.id === profile);
    return (find(listed ?? []) ?? find(await this.boat.listCredentialProfiles()))?.owner ?? undefined;
  }

  /**
   * Turns Boat's AI credentials proxy on for the account that owns credential profile `profile` (needs
   * `account.admin` there). Boat swaps a profile's keys for placeholders only when its owner's proxy is on,
   * and that owner need not be the account `/ai-proxy` answers for: a personal key in an organization
   * acts for one at `/ai-proxy` and makes profiles that belong to the other. Returns the owner as Boat
   * last listed it; when Boat names no owner, the key's own account's proxy is turned on, as before.
   */
  private async ensureAiProxy(profile: string, listed?: CredentialProfile[]): Promise<ProfileOwner | undefined> {
    const owner = await this.profileOwner(profile, listed);
    if (owner?.aiProxyEnabled) return owner;
    if (!owner) {
      const state = await this.boat.getAiProxy();
      if (!state.enabled) await this.boat.setAiProxy(true);
      return undefined;
    }
    // The owner's own scope first. A person's profile may also be the key's own account's, so that is tried next.
    const scopes: (string | undefined)[] = isOrgOwner(owner) ? [owner.id] : [owner.id, undefined];
    let refused: BoatError | undefined;
    for (const scope of scopes) {
      try {
        await this.boat.setAiProxy(true, scope);
      } catch (e) {
        if (!(e instanceof BoatError) || e.status >= 500 || /api_key_org_forbidden/i.test(e.body)) throw e;
        refused ??= e;
        continue;
      }
      const after = await this.profileOwner(profile);
      if (!after || after.aiProxyEnabled) return after ?? owner;
    }
    const whose = `${isOrgOwner(owner) ? "organization" : "account"} ${owner.name || owner.id}`;
    const why = refused?.permission
      ? `this Boat key could not turn it on there: that needs ${refused.permission.action} in ${whose}, which ${refused.permission.key} has`
      : refused
        ? `Boat refused to turn it on there (${refused.message})`
        : "Boat still shows it off after flotilla turned it on";
    throw new BoatPermissionError(
      `Boat's AI proxy is off for ${whose}, which owns credential profile ${profile}, and ${why}. Turn it on with \`boat ai proxy on${isOrgOwner(owner) ? ` --org ${owner.id}` : ""}\` (signed in as an admin of ${whose}), or turn off "AI proxy" in Setup to pass model keys directly.`,
      refused?.message ?? "ai_proxy_off",
    );
  }

  /**
   * Ensures a Boat credential profile and safe-for-third-parties + proxyAiCredentials
   * environment exist for `accountNames`, so the boat receives placeholders instead
   * of real model API keys.
   */
  async prepareProxyEnvironment(accountNames: string[], envNetwork?: NetworkPolicy, customEnvName?: string): Promise<{ environment: string; profile: string }> {
    return this.ensureProxyEnvironment(accountNames, envNetwork, customEnvName);
  }

  private async ensureProxyEnvironment(accountNames: string[], envNetwork?: NetworkPolicy, customEnvName?: string): Promise<{ environment: string; profile: string }> {
    const accounts = accountNames.map((n) => [n, this.config.accounts[n]] as const);
    // Fast path: every proxied account already names the exact same pre-configured Boat environment
    // (used on a `canLaunch` boat or cloud home boat whose scoped key has no account.admin or environment.write).
    const preEnvs = [...new Set(accounts.map(([, a]) => a.boatEnvironment).filter((x): x is string => Boolean(x)))];
    if (!customEnvName && preEnvs.length === 1 && accounts.every(([, a]) => a.boatEnvironment === preEnvs[0])) {
      return { environment: preEnvs[0], profile: accounts[0][1].boatProfile ?? preEnvs[0] };
    }
    if (!customEnvName && preEnvs.length > 1 && accounts.every(([, a]) => a.boatEnvironment)) {
      throw new Error(`cannot combine multiple pre-configured Boat proxy environments (${preEnvs.join(", ")}) on one boat`);
    }

    const isOrgForbidden = (err: unknown): err is BoatError =>
      err instanceof BoatError && err.status === 403 && /api_key_org_forbidden/i.test(err.body);

    let orgKey = false;
    try {
      const singleProfile = accounts.length === 1 ? accounts[0][1].boatProfile : undefined;
      const profileName = singleProfile ?? boatResourceName(accountNames);
      let listed: CredentialProfile[] | undefined;
      if (!singleProfile) {
        listed = await this.boat.listCredentialProfiles();
        if (!listed.some((p) => p.name === profileName || p.id === profileName)) {
          const made = await this.boat.createCredentialProfile(profileName);
          // Its owner, when Boat's answer says; otherwise it is listed again below.
          listed = made?.owner ? [...listed, made] : undefined;
        }
        for (const [name, account] of accounts) {
          if (account.boatProfile) continue;
          const resolved = this.accountEnv([name]);
          for (const kind of proxyableKinds(account)) {
            const value = resolved[kind.env[0]];
            if (value) await this.boat.setCredentialProfileKey(profileName, kind.id, value);
          }
        }
      }
      // The proxy is turned on for whoever owns the profile, which need not be the account the key acts for.
      let owner: ProfileOwner | undefined;
      try {
        owner = await this.ensureAiProxy(profileName, listed);
      } catch (e) {
        if (!isOrgForbidden(e)) throw e;
        // Boat organization keys cannot read or change the /ai-proxy account setting.
        // Fall through and verify proxying via the profile's owner or the per-environment proxyAiCredentials flag.
        orgKey = true;
        owner = await this.profileOwner(profileName, listed).catch(() => undefined);
      }
      const profileProxyEnabled = Boolean(owner?.aiProxyEnabled);
      const envName = customEnvName ?? boatResourceName(accountNames);
      const envs = await this.boat.listEnvironments();
      let envObj = envs.find((e) => e.name === envName);
      if (!envObj) envObj = await this.boat.createEnvironment(envName, true);
      const needsUpdate =
        !envObj.safeForThirdParties ||
        !envObj.proxyAiCredentials ||
        (envObj.credentialProfileId !== profileName && envObj.credentialProfileId !== undefined && envObj.credentialProfileId !== null ? true : !envObj.credentialProfileId) ||
        Boolean(envNetwork);
      if (needsUpdate) {
        const updated = await this.boat.updateEnvironment(envObj.id, {
          safeForThirdParties: true,
          proxyAiCredentials: true,
          credentialProfileId: profileName,
          ...(envNetwork ? { network: envNetwork } : {}),
        });
        envObj = { ...envObj, ...updated };
      }
      if (orgKey && !envObj.proxyAiCredentials && !profileProxyEnabled) {
        throw new BoatPermissionError(
          `Your Boat organization key could not confirm that Boat's AI proxy is on for environment ${envName}: reading or turning on the proxy needs account.admin, which only a personal Boat admin key has. Use one, or turn off "AI proxy" in Setup to pass model keys directly.`,
          "api_key_org_forbidden",
        );
      }
      return { environment: envName, profile: profileName };
    } catch (e) {
      if (e instanceof BoatPermissionError) throw e;
      if (isOrgForbidden(e)) {
        throw new BoatPermissionError(
          `Your Boat organization key cannot configure Boat's AI proxy: that needs ${e.permission?.action ?? "account.admin"}, which only a personal Boat admin key has. Use one, or turn off "AI proxy" in Setup to pass model keys directly.`,
          e.message,
        );
      }
      if (e instanceof BoatError && e.status === 403) {
        const lacks = e.permission ? ` (this key lacks ${e.permission.action})` : "";
        throw new BoatPermissionError(
          `Boat's AI credentials proxy could not be configured (${e.message.split(". It needs")[0]}). Setting it up needs account.admin and environment.write${lacks}, which a personal Boat admin key (\`boat api-key create --preset admin\`) has. Use one so real model keys stay out of boats, or set "aiProxy": false under "boat" in your config to pass keys directly.`,
          e.message,
        );
      }
      throw e;
    }
  }

  /**
   * The GitHub logins the boats of a launching boat would use, with the repositories each must stay
   * inside: the boat's own GitHub accounts and its pack's repositories, or for a coordinator's boat
   * (which launches boats of every pack) each GitHub account a pack names and the repositories of
   * those packs.
   */
  private childGitHub(isCoordBoat: boolean, accounts: string[], pack: Pack | undefined, packName: string | undefined): ChildGitHub[] {
    const isGitHub = (name: string) => isGitHubAccount(this.config.accounts[name]);
    if (!isCoordBoat) return accounts.filter(isGitHub).map((account) => ({ account, repos: (pack?.repos ?? []).map(packRepo), pack: packName }));
    const byAccount = new Map<string, Set<string>>();
    for (const p of Object.values(this.config.packs)) {
      for (const account of (p.accounts ?? []).filter(isGitHub)) {
        const repos = byAccount.get(account) ?? new Set<string>();
        for (const r of p.repos ?? []) repos.add(packRepo(r));
        byAccount.set(account, repos);
      }
    }
    return [...byAccount].map(([account, repos]) => ({ account, repos: [...repos] }));
  }

  /**
   * What a boat needs to launch boats itself: a launch-scoped Boat API key and a
   * config whose accounts point at Boat AI proxy environments (no real account
   * secrets on the launching boat).
   */
  private async launchKit(
    boatName: string,
    ttlSeconds: number,
    childNetwork?: NetworkPolicy,
    launchMode?: "strict" | "permissive",
    forwarded: Record<string, ForwardedPack> = {},
    whose: { person?: string; home?: string } = {},
    childGitHub: ChildGitHub[] = [],
  ): Promise<LaunchKit> {
    const permissive = (launchMode ?? this.config.boat.launchMode) === "permissive";
    const proxiedEnvs: Record<string, { environment: string; profile?: string }> = {};
    const copiedAccounts: string[] = [];
    const vars: Record<string, string> = {};
    for (const [name, account] of Object.entries(this.config.accounts)) {
      if (account.vendor === "rystic" && !isRysticEnabled(this.config)) continue;
      if (account.boatEnvironment) {
        proxiedEnvs[name] = { environment: account.boatEnvironment, profile: account.boatProfile };
        continue;
      }
      if (this.accountProblem(name) !== undefined) continue;
      if ((account.boatProfile || proxyableKinds(account).length > 0) && this.config.boat.aiProxy !== false) {
        try {
          proxiedEnvs[name] = await this.ensureProxyEnvironment([name], childNetwork);
          continue;
        } catch (e) {
          if (!(permissive && e instanceof BoatPermissionError)) throw e;
        }
      }
      if (!permissive) continue;
      for (const [v, value] of Object.entries(this.accountEnv([name]))) vars[kitVar(name, v)] = value;
      copiedAccounts.push(name);
    }
    // Strict: its boats get a GitHub login only from a token GitHub says reaches nothing beyond the pack's repositories.
    const github: LaunchKit["github"] = [];
    const githubLeftOut: LaunchKit["githubLeftOut"] = [];
    for (const want of permissive ? [] : childGitHub) {
      if (copiedAccounts.includes(want.account) || this.accountProblem(want.account) !== undefined) continue;
      if (!want.repos.length) {
        githubLeftOut.push({ account: want.account, why: `cannot be limited to ${want.pack ? `pack ${want.pack}'s` : "its pack's"} repositories, because the pack names none` });
        continue;
      }
      const secrets = this.accountEnv([want.account]);
      const token = secrets.GH_TOKEN ?? secrets.GITHUB_TOKEN;
      const within = token ? reachWithin(await this.githubReach(token), want.repos) : { ok: false as const, why: "holds no token" };
      if (!within.ok) {
        githubLeftOut.push({ account: want.account, why: within.why });
        continue;
      }
      for (const [v, value] of Object.entries(secrets)) vars[kitVar(want.account, v)] = value;
      github.push({ account: want.account, repos: want.repos });
    }
    const ttlHours = Math.max(1, Math.ceil((ttlSeconds + 300) / 3600));
    let boatKey: string;
    let keyId = "";
    try {
      const scoped = await this.boat.createScopedApiKey({
        name: `flotilla-${boatName}`,
        ttl: `${ttlHours}h`,
        actions: [...LAUNCH_KEY_ACTIONS],
      });
      boatKey = scoped.secret;
      keyId = scoped.id;
      rememberSecret(KIT_BOAT_KEY, boatKey);
    } catch (e) {
      if (!(e instanceof BoatError && (e.status === 403 || e.status === 503))) throw e;
      if (!permissive || !this.boatKey) {
        throw new BoatPermissionError(`cannot give ${boatName} permission to launch boats: creating a launch-scoped Boat key failed (${e.message}). Full Boat keys are not copied into boats.`, e.message);
      }
      boatKey = this.boatKey;
    }
    const proxiedAccounts = Object.keys(proxiedEnvs);
    const carried = github.map((g) => g.account);
    return {
      boatKey,
      keyId,
      config:
        JSON.stringify(boatConfig(this.config, [...proxiedAccounts, ...copiedAccounts, ...carried], proxiedEnvs, copiedAccounts, Boolean(keyId), forwarded, whose, carried), null, 2) + "\n",
      proxiedAccounts,
      copiedAccounts,
      vars,
      github,
      githubLeftOut,
    };
  }

  /** Launches admitted and not yet finished, by name; held against maxBoats until they end. */
  private admitted = new Set<string>();
  /** The tail of the admission queue: one launch at a time is checked against the fleet. */
  private admission: Promise<void> = Promise.resolve();

  /** Checks a launch with no other launch of this Fleet between its check and its reservation. */
  private async admit(opts: LaunchOptions): Promise<Awaited<ReturnType<Fleet["check"]>>> {
    const before = this.admission;
    let release!: () => void;
    this.admission = new Promise<void>((r) => (release = r));
    await before;
    try {
      const checked = await this.check(opts);
      const { routing, work } = checked;
      if (routing && work) this.work.bindRouting(work.id, opts.name, routing, work.routing, work.assessment);
      this.admitted.add(opts.name);
      return checked;
    } finally {
      release();
    }
  }

  async launch(opts: LaunchOptions): Promise<BoatInfo & { turn?: Turn; warnings?: string[] }> {
    const checked = await this.admit(opts);
    try {
      return await this.launchAdmitted(opts, checked);
    } finally {
      this.admitted.delete(opts.name);
    }
  }

  private async launchAdmitted(opts: LaunchOptions, checked: Awaited<ReturnType<Fleet["check"]>>): Promise<BoatInfo & { turn?: Turn; warnings?: string[] }> {
    const { plan, packName, pack, sims, rysticEnv, accounts, parent, depth, coordinator, item, by, home, mayLaunch } = checked;
    const harness = plan.harness;
    const ttlSeconds = opts.ttlSeconds ?? this.config.boat.ttlSeconds;
    const attached = (await this.hooks.onLaunch?.(opts.name)) ?? {};
    const warnings = attached.warning ? [attached.warning] : [];
    const { routing, workerRole } = checked;
    if (routing?.delegation === "unsupported") warnings.push("Worker delegation unavailable on this model or account. Senior will continue locally.");
    if (routing?.fallback) warnings.push(routing.reason);
    if (sims.length) {
      warnings.push(...modelVendorConflicts(sims, accounts.map((a) => this.config.accounts[a])));
      warnings.push(
        `Rystic API key (RYSTIC_TOKEN) is passed directly to ${opts.name} because Boat's custom API proxy covers a single host while rystic calls both www.rystic.ai and lease.rystic.ai; boats launched without simulators do not receive it`,
      );
    }

    // Collect extra allow-list hosts from attachments (e.g. an explicitly enabled Agent Relay), simulators, the harness, and attached accounts.
    const attachHosts = [...(attached.allowHosts ?? []), ...(HARNESS_NETWORK_ALLOW[harness] ?? []), ...hostsOfAccounts(accounts, this.config)];
    if (attached.env?.FLOTILLA_RELAY_URL) attachHosts.push(attached.env.FLOTILLA_RELAY_URL);
    if (sims.length) attachHosts.push(...simulatorHosts(this.config.rystic));
    const explicitNetwork = opts.network ?? pack?.network?.mode ?? this.config.boat.network?.mode;
    const childNetwork = resolveNetworkPolicy(this.config, pack, opts, attachHosts);
    // Boat binds `allow`/`deny` sandboxes to their own sandbox ID (`403 sandbox_bound`),
    // which prevents a `canLaunch` boat from calling `POST /sandboxes` with its launch key.
    // Unless the caller explicitly asked for allow/deny on the launching boat, keep the
    // launching boat open (with a warning) while its children inherit the allow-list.

    // Partition accounts into those routed through Boat's AI credentials proxy vs passed directly.
    const useAiProxy = this.config.boat.aiProxy !== false;
    const proxiedAccounts: string[] = [];
    const directAccounts: string[] = [];
    for (const name of accounts) {
      const account = this.config.accounts[name];
      if (account.boatEnvironment || account.boatProfile || (useAiProxy && proxyableKinds(account).length > 0)) {
        proxiedAccounts.push(name);
      } else {
        directAccounts.push(name);
        if (useAiProxy) {
          const kinds = kindsOf(account);
          if (kinds.some((k) => k.id === "gemini-api-key")) {
            warnings.push(`Boat's AI credentials proxy does not support Google Gemini API keys yet, so ${name}'s key is passed directly to ${opts.name}`);
          } else if (kinds.some((k) => k.billing === "plan")) {
            warnings.push(`subscription token for ${name} is passed directly to ${opts.name}; connect it in Boat's Agents & Proxying page and set boatProfile on the account to proxy it`);
          }
        }
      }
    }

    const isCoordBoat = opts.role === "coordinator";
    const permissive = (opts.launchMode ?? this.config.boat.launchMode) === "permissive";
    let proxyEnv: { environment: string; profile: string } | undefined;
    if (proxiedAccounts.length) {
      try {
        const customEnv = isCoordBoat ? `flotilla-coord-${boatResourceName(proxiedAccounts).slice("flotilla-".length)}`.slice(0, 64) : undefined;
        const envNet = isCoordBoat ? ({ mode: "open" as const }) : depth === 1 && childNetwork.mode !== "open" ? childNetwork : undefined;
        proxyEnv = await this.ensureProxyEnvironment(proxiedAccounts, envNet, customEnv);
      } catch (e) {
        if (!(isCoordBoat && permissive && e instanceof BoatPermissionError)) throw e;
        // Fall back to direct keys for cloud coordinator boats when AI proxy cannot be configured.
        const fallback = proxiedAccounts.filter((n) => !this.config.accounts[n]?.boatEnvironment && !this.config.accounts[n]?.boatProfile);
        if (fallback.length !== proxiedAccounts.length) throw e;
        directAccounts.push(...fallback);
        proxiedAccounts.length = 0;
        warnings.push(`Boat's AI proxy could not be configured (${e.boatMessage}), so ${opts.name} received your model key directly`);
      }
    }
    const proxiedVars = new Set(proxiedAccounts.flatMap((n) => Object.keys(this.config.accounts[n]?.env ?? {})));
    const packEnv = pack?.env
      ? Object.fromEntries(Object.entries(pack.env).filter(([k]) => !proxiedVars.has(k)))
      : undefined;
    const coordIdentityEnv: Record<string, string> = isCoordBoat
      ? { FLOTILLA_DEPTH: "0", ...(opts.coordinatorIdentity ? { FLOTILLA_COORDINATOR: opts.coordinatorIdentity } : {}) }
      : { FLOTILLA_BOAT: opts.name, FLOTILLA_DEPTH: String(depth), ...(item ? { FLOTILLA_ITEM: item } : {}) };
    const directEnv = { ...packEnv, ...this.accountEnv(directAccounts), ...rysticEnv, ...opts.env, ...coordIdentityEnv };
    // Launching boats takes a launch-scoped Boat key and proxied model keys. Without them the boat starts as a plain one: no real key is copied into a boat to pass on.
    let kit: LaunchKit | undefined;
    // A coordinator's boat passes a pack's env files on to the boats it launches, when the pack opts in.
    const forward = isCoordBoat && mayLaunch ? forwardedEnvFiles(this.config.packs) : undefined;
    // Where a launching boat gets flotilla: the commit this one runs, from its git address (a coordinator's boat with no boat.source gets the files themselves).
    const source = mayLaunch ? { ...ownSource(), ...(this.config.boat.source ? { source: this.config.boat.source } : {}) } : undefined;
    const fromBundle = isCoordBoat && !this.config.boat.source;
    if (mayLaunch && !permissive && this.config.boat.aiProxy === false && !Object.values(this.config.accounts).some((a) => a.boatEnvironment || a.boatProfile)) {
      warnings.push(`${opts.name} cannot launch boats: Boat's AI proxy is off, so its boats would need your real model keys copied into it. Turn the proxy on in Setup to let boats launch boats.`);
    } else if (mayLaunch) {
      // A boat would install another flotilla than this one: refuse before any key or sandbox is made.
      if (!fromBundle && source?.source && source.commit && isSafeGitSource(source.source) && (await this.commitCheck(source.source, source.commit)) === "no") {
        await this.hooks.onStop?.(opts.name).catch(() => {});
        throw new Error(`${opts.name} was not launched: ${commitMissing(source.source, source.commit)}.`);
      }
      try {
        const childGitHub = this.childGitHub(isCoordBoat, accounts, pack, packName);
        kit = await this.launchKit(opts.name, ttlSeconds, childNetwork.mode !== "open" ? childNetwork : undefined, opts.launchMode, forward?.packs, { person: by, home }, childGitHub);
      } catch (e) {
        if (!(e instanceof BoatPermissionError)) throw e;
        warnings.push(`${opts.name} cannot launch boats, so it starts as a plain boat: your Boat key cannot set that up (${e.boatMessage}). A Boat account admin key lets boats launch boats.`);
      }
    }
    if (kit && !kit.keyId) warnings.push(`${opts.name} holds a copy of your full Boat key so it can launch boats (permissive launchMode)`);
    for (const [p, f] of Object.entries(kit && forward ? forward.packs : {})) {
      const n = `${f.count} secret${f.count === 1 ? "" : "s"}`;
      warnings.push(
        f.partial
          ? `${opts.name} holds a copy of the ${n} pack ${p} always sends (alwaysSend) so the boats it launches get them`
          : `${opts.name} holds a copy of pack ${p}'s envFiles (${n}) so the boats it launches can be sent them (forwardEnvFiles is enabled)`,
      );
    }
    for (const p of forward?.unread ?? []) warnings.push(`pack ${p}'s envFiles could not be read, so ${opts.name} cannot pass them on`);
    if (kit?.copiedAccounts.length) warnings.push(`${opts.name} holds copies of your keys for ${kit.copiedAccounts.join(", ")} so the boats it launches can use them (permissive launchMode)`);
    for (const g of kit?.github ?? []) {
      warnings.push(`${opts.name} holds account ${g.account}'s GitHub token, which GitHub says reaches only ${g.repos.join(", ")}, so the boats it launches can clone and open pull requests`);
    }
    for (const g of kit?.githubLeftOut ?? []) {
      warnings.push(
        `the boats ${opts.name} launches get no GitHub login, so they cannot clone or open pull requests: account ${g.account}'s token ${g.why}. Give the pack a fine-grained GitHub token limited to its repositories (\`flotilla account add <name> --kind github\`) to let them.`,
      );
    }
    let boatNetwork: NetworkPolicy = childNetwork;
    if (kit && !explicitNetwork && childNetwork.mode === "allow") {
      boatNetwork = { mode: "open" };
      warnings.push(`${opts.name} uses open outbound networking so its ${kit.keyId ? "launch-scoped " : ""}Boat key can reach the Boat API; boats it launches still use the allow-list`);
    }
    const from = kit && source ? { ...source } : undefined;
    if (from?.source && !isSafeGitSource(from.source)) {
      warnings.push(`flotilla's git address ${JSON.stringify(from.source)} is not an https:// or git@host:path address, so it is not cloned on ${opts.name}`);
      delete from.source;
    }
    const bundle = isCoordBoat && kit && !this.config.boat.source ? bundleLocalFlotilla(undefined, { cliOnly: true }) : undefined;
    const inlineBundle = bundle && bundle.content.length <= 200_000 ? bundle : undefined;
    const github = "GH_TOKEN" in directEnv;

    const selected = !opts.rulesOverride && pushCiFor({ pushCi: this.workerCi }, { name: opts.name, coordinator, role: opts.role });
    // A selector copied to a cloud coordinator or MCP is not proof that
    // anyone will wake this worker. Pin label and both prompts together.
    const pushCi = selected && this.hooks.ciReady?.() === true;
    if (selected && !pushCi) warnings.push("This launcher cannot verify the tracking page. CI delivery is off for this worker; use the repository's usual CI rules.");
    const meta = {
      ...(routing ? { routing } : {}),
      ...(pushCi ? { pushCi: true } : {}),
      name: opts.name,
      agent: plan.agent,
      harness,
      model: plan.model,
      effort: plan.effort,
      accounts,
      pack: packName,
      ...(sims.length ? { sims } : {}),
      parent,
      depth,
      coordinator,
      ...(item ? { item } : {}),
      ...(opts.role ? { role: opts.role } : {}),
      ...(isCoordBoat && opts.coordinatorIdentity ? { coordinatorIdentity: opts.coordinatorIdentity } : {}),
      network: boatNetwork.mode === "allow" || boatNetwork.mode === "open" || boatNetwork.mode === "deny" ? boatNetwork.mode : undefined,
      launchKeyId: kit?.keyId || undefined,
      ...(by ? { by } : {}),
      ...(home ? { home } : {}),
      ...(attached.joinRelay ? { relay: "join" as const } : {}),
    };

    // Pack envFiles are off by default so a whole file of keys never enters a boat unintentionally; a pack's alwaysSend names are the exception it chose.
    let extraEnv: ReturnType<typeof packEnvFile> | undefined;
    if (pack?.envFiles?.length) {
      const whole = Boolean(pack.allowEnvFiles || opts.allowEnvFiles);
      if (whole || pack.alwaysSend?.length) {
        const fromFiles = Object.assign({}, ...pack.envFiles.map((f) => parseEnvFile(readFileSync(expandHome(f), "utf8")))) as Record<string, string>;
        rememberEnvSecrets(fromFiles);
        const chosen = whole ? { vars: fromFiles, unmatched: [] } : alwaysSent(fromFiles, pack.alwaysSend ?? []);
        extraEnv = packEnvFile(chosen.vars, { ...directEnv, ...attached.env }, accounts.map((a) => this.config.accounts[a]));
        const n = `${extraEnv.names.length} secret${extraEnv.names.length === 1 ? "" : "s"}`;
        if (whole && extraEnv.names.length) {
          warnings.push(`${n} from pack ${packName}'s envFiles sent to ${opts.name} (allowEnvFiles is enabled)`);
        } else if (!whole) {
          warnings.push(`${n} pack ${packName} always sends (alwaysSend) sent to ${opts.name}; the rest of its envFiles were not (set allowEnvFiles: true on the pack or pass --allow-env-files to send them all)`);
        }
        if (chosen.unmatched.length) warnings.push(`pack ${packName}'s alwaysSend names ${chosen.unmatched.join(", ")}, which its envFiles do not set`);
        if (whole && pack.partialEnvFiles) {
          warnings.push(`only the names pack ${packName} always sends are on this boat, so ${opts.name} did not get the rest of the pack's envFiles (they stay on the person's machine unless the pack sets forwardEnvFiles)`);
        }
        if (extraEnv.dropped.length) {
          warnings.push(`${extraEnv.dropped.join(", ")} from the pack's env files left off ${opts.name}, so its agent runs on the subscription it was launched with`);
        }
      } else {
        warnings.push(`pack ${packName}'s envFiles were not sent to ${opts.name} (sending an env file of keys is off by default; set allowEnvFiles: true on the pack or pass --allow-env-files to opt in)`);
      }
    }
    if (opts.allowEnvFiles && !pack?.envFiles?.length) {
      const why = packName ? `pack ${packName} has no envFiles here` : "it was launched without a pack";
      warnings.push(`no env file was sent to ${opts.name}: ${why} (a boat that launches boats holds them only when it is a coordinator's and the pack sets forwardEnvFiles)`);
    }

    const serviceEnv = [
      ...new Set(
        directAccounts
          .map((n) => this.config.accounts[n])
          .filter((a) => isServiceAccount(a) && a.vendor !== "github" && a.vendor !== "rystic")
          .flatMap((a) => Object.keys(a.env)),
      ),
    ];
    const shellEnv = extraEnv?.names.length ? extraEnv.script : "";
    const hasEnvFile = Boolean(shellEnv) || sims.length > 0;
    const instructions = workerRole
      ? delegationRules(workerRole.mode, workerRole.model, workerRole.effort, item ?? opts.name)
      : routing?.selected === "worker"
        ? "Complete only the assigned work. Do not delegate. Return documentation, changed scope or diagnosis, or a second failed check to the coordinator for a Senior. Preserve the patch and report the failing command."
        : "";
    const rules = opts.rulesOverride
      ? opts.rulesOverride
      : houseRules(opts.name, pack, [opts.extraRules, attached.rules, simulatorRules(sims), instructions].filter(Boolean).join("\n\n"), github, extraEnv?.names.length ?? 0, Boolean(kit && (bundle || from?.source)), serviceEnv, harness, pushCi);
    const files = [
      { path: "AGENTS.md", content: rules },
      { path: "CLAUDE.md", content: rules },
      ...(attached.files ?? []),
      ...Object.entries(pack?.files ?? {}).map(([path, content]) => ({ path, content })),
      ...(hasEnvFile ? [{ path: BOAT_ENV_FILE, content: shellEnv || "# Flotilla boat environment\n" }] : []),
      ...(sims.length ? [{ path: RYSTIC_STACK_FILE, content: stackFileYaml(sims, this.config.rystic?.runner) }] : []),
      ...(kit ? [{ path: ".config/flotilla/config.json", content: kit.config }, ...(inlineBundle ? [inlineBundle] : []), ...(attached.fleetFiles ?? [])] : []),
      ...(kit && forward ? forward.files : []),
    ];

    // The boat's own allow-list goes with the request that makes it whenever the key may set it: a person's own
    // key, or a home box's key with network.write (boat.networkWrite). A boat's boats (a launch-scoped key, never
    // with network.write) and a boat on a pre-configured environment get what their Boat environment allows.
    const isPreconfiguredProxyEnv = Boolean(proxyEnv && proxiedAccounts.every((n) => Boolean(this.config.accounts[n]?.boatEnvironment)));
    const scopedKey = Boolean(this.config.boat.scopedKey);
    const homeSetsNetwork = scopedKey && Boolean(this.config.boat.networkWrite) && depth === 1;
    const sendNetwork = homeSetsNetwork || (!isPreconfiguredProxyEnv && !scopedKey && (depth === 1 || !proxyEnv));
    if (scopedKey && depth === 1 && !sendNetwork && boatNetwork.mode !== "open") {
      // A home box whose key cannot set a boat's network: the boat goes ahead on its environment's policy, and the launch says so.
      warnings.push(networkNotSet(opts.name, boatNetwork, proxyEnv?.environment));
    }
    const request: CreateSandbox = {
      name: this.config.boat.namePrefix + opts.name,
      type: opts.type ?? this.config.boat.type,
      ttlSeconds,
      ...(proxyEnv ? { environment: proxyEnv.environment } : { noEnv: true }),
      // Nothing of the boat's disk is kept after it stops.
      snapshots: false,
      ...(sendNetwork ? { network: boatNetwork } : {}),
      env: {
        ...directEnv,
        ...attached.env,
        ...(kit ? { ...kit.vars, [KIT_BOAT_KEY]: kit.boatKey } : {}),
        ...(hasEnvFile ? { BASH_ENV: `/home/user/${BOAT_ENV_FILE}` } : {}),
      },
      labels: labelsOf(meta),
      files,
    };

    let created: Sandbox;
    try {
      try {
        created = await this.boat.create({ ...request, ...(pack?.image ? { from: pack.image } : {}) });
      } catch (e) {
        // A pack whose image is gone still works: the boat starts bare and clones.
        if (!pack?.image || !(e instanceof BoatError) || !/snapshot/i.test(e.message)) throw e;
        warnings.push(`the image ${pack.image} of pack ${packName} could not be used, so this boat starts without it; rebuild it with \`flotilla pack build ${packName}\``);
        created = await this.boat.create(request);
      }
    } catch (e) {
      if (kit?.keyId) await this.boat.revokeApiKey(kit.keyId).catch(() => {});
      await this.hooks.onStop?.(opts.name).catch(() => {});
      if (e instanceof BoatError && e.status === 403 && sendNetwork && boatNetwork.mode !== "open") {
        throw new Error(
          homeSetsNetwork
            ? `Boat refused setting ${opts.name}'s outbound network policy (${e.message}), so it was not launched. ${extraHostsNote(boatNetwork)}This home box's Boat key must be able to set a boat's network (network.write): run \`flotilla cloud up\` on your machine to give it a new key, or launch with network open.`
            : `Boat refused setting the outbound network policy (${e.message}). Setting the default allow-list requires a Boat key with network.write (an admin key), or pass --network open to run without a network policy.`,
        );
      }
      throw e;
    }
    try {
      if (routing && checked.work) this.work.recordSandbox(checked.work.id, opts.name, created.id);
      const ready = await this.boat.waitReady(created.id);
      // Everything below finishes before the first task, so the agent starts on a boat that is ready.
      const run = (script: string, seconds: number) => this.runScript(created.id, script, seconds).catch((e) => ({ exitCode: -1, tail: (e as Error).message }));
      const unfinished = (what: string, r: { tail: string }) => warnings.push(`${what} did not finish on ${opts.name}: ${r.tail.trim().split("\n").slice(-3).join(" | ").slice(-300)}`);
      const step = async (what: string, script: string, seconds: number) => {
        const r = await run(script, seconds);
        if (r.exitCode !== 0) unfinished(what, r);
      };
      if (shellEnv) await step("setting the pack's keys in the boat's shells", SOURCE_ENV, 60);
      if (kit && forward?.files.length) await step("closing the env files it passes on to other users", `chmod -R go-rwx ~/${FORWARDED_ENV_DIR}`, 60);
      if (sims.length) await step("starting Rystic simulators", startSimulatorsScript(sims, harness, BOAT_ENV_FILE, SOURCE_ENV, this.config.rystic), 600);
      if (github) await step("signing git in to GitHub", GIT_SETUP, 120);
      if (pack?.repos?.length) await step("getting the repositories", reposScript(pack), 1500);
      if (pack?.setup) await step(`pack ${packName}'s setup`, pack.setup, 1500);
      if (kit && bundle && !inlineBundle) {
        await this.boat.exec(created.id, `mkdir -p ~/.flotilla && : > ~/${FLOTILLA_BUNDLE_FILE}`, 30);
        for (let i = 0; i < bundle.content.length; i += 60_000) {
          const chunk = bundle.content.slice(i, i + 60_000);
          const r = await this.boat.exec(created.id, `printf '%s' '${chunk}' >> ~/${FLOTILLA_BUNDLE_FILE}`, 30);
          if (r.exitCode !== 0) {
            warnings.push(`uploading flotilla bundle did not finish on ${opts.name}`);
            break;
          }
        }
      }
      const put = kit && bundle ? installFlotillaBundle(from?.source, from?.commit) : kit && from?.source ? installFlotilla(from.source, from.commit) : undefined;
      if (put) {
        const r = await run(put, 600);
        // The commit is not at the git address after all: the boat would run another flotilla, so it is not launched.
        if (r.exitCode === COMMIT_MISSING_EXIT) throw new Error(`${opts.name} was not launched: ${r.tail.trim().split("\n").filter(Boolean).at(-1) ?? "flotilla's commit is not at its git address"}.`);
        if (r.exitCode !== 0) unfinished("putting flotilla on the boat", r);
      } else if (kit) warnings.push(`${opts.name} cannot launch boats: flotilla has no git address to put on it (set boat.source in the config)`);
      if (kit && opts.registerFlotillaMcp) {
        await step("registering flotilla MCP tools", flotillaMcpConfigScript(harness, opts.coordinatorIdentity), 60);
      }
      const compact = compactConfigScript(checked.compaction, harness, plan.model);
      if (compact) {
        // Boat does not retry a POST. This edit is idempotent even if only the reply was lost.
        const warning = `could not configure ${harness} context compaction on ${opts.name}`;
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const { exitCode } = await this.boat.exec(created.id, compact, 30);
            if (exitCode !== 0) warnings.push(`${warning} (exit ${exitCode})`);
          } catch (e) {
            if (attempt === 1 && isTransient(e)) {
              await new Promise((r) => setTimeout(r, this.pollMs));
              continue;
            }
            warnings.push(e instanceof BoatError ? `${warning} (HTTP ${e.status})` : warning);
          }
          break;
        }
      }
      if (workerRole && !opts.rulesOverride) {
        const script = delegationScript(workerRole.model, workerRole.effort, workerRole.mode, item ?? opts.name);
        const setup = await this.boat.exec(created.id, script, 30).catch(() => undefined);
        if (setup?.exitCode !== 0) {
          warnings.push("Could not provision the Worker role. Senior will continue locally.");
          if (meta.routing) {
            meta.routing = { ...meta.routing, delegation: "unsupported" };
            await this.boat.setLabels(created.id, labelsOf(meta)).catch(() => warnings.push("Could not refresh delegation status."));
          }
        }
      }
      if (harness === "antigravity") {
        const allowInstall = this.env[AGY_INSTALL_OPT_IN] === "1" || this.config.boat.allowAntigravityInstall === true;
        const r = await this.boat.exec(created.id, allowInstall ? INSTALL_AGY : AGY_PRESENT, allowInstall ? 300 : 30);
        if (r.exitCode !== 0 && !allowInstall) {
          throw new Error(
            `boat ${opts.name}: the Antigravity CLI (agy) is not on the boat. Flotilla installs it only with ${AGY_INSTALL_OPT_IN}=1 set or boat.allowAntigravityInstall in the config, because that runs Google's install script from antigravity.google unpinned (no version or checksum); set it to accept that, or use a pack image that already has agy`,
          );
        }
        if (r.exitCode !== 0) {
          const detail = [r.stderr, r.stdout].map((s) => s.trim()).filter(Boolean).join("\n").slice(-500);
          throw new Error(`boat ${opts.name}: installing the Antigravity CLI failed (exit ${r.exitCode})${detail ? `: ${detail}` : ""}`);
        }
      }
      const info = { ...toInfo({ ...ready, labels: labelsOf(meta) }), ...(warnings.length ? { warnings } : {}) };
      if (!opts.task) return info;
      const turn = await this.prompt(opts.name, opts.task, { fresh: true, sender: opts.sender });
      return { ...info, conversationId: turn.conversationId, turn };
    } catch (e) {
      await this.boat.delete(created.id).catch(() => {});
      if (kit?.keyId) await this.boat.revokeApiKey(kit.keyId).catch(() => {});
      await this.hooks.onStop?.(opts.name).catch(() => {});
      throw e;
    }
  }

  /** How often a long script on a boat is checked. */
  pollMs = 4000;

  /**
   * Runs a script on a sandbox that may take longer than one Boat command is
   * allowed: it is started in the background and its exit code is polled for.
   * Returns the exit code and the end of its output.
   */
  async runScript(id: string, script: string, maxSeconds: number): Promise<{ exitCode: number; tail: string }> {
    let eof: string;
    do eof = `FLOTILLA_STEP_EOF_${randomBytes(12).toString("hex")}`;
    while (script.includes(eof));
    const start = [
      "mkdir -p ~/.flotilla && rm -f ~/.flotilla/step.exit",
      `cat > ~/.flotilla/step.sh <<'${eof}'\n${script}\n${eof}`,
      "nohup bash -lc 'bash ~/.flotilla/step.sh > ~/.flotilla/step.log 2>&1; echo $? > ~/.flotilla/step.exit' >/dev/null 2>&1 &",
    ].join("\n");
    const started = await this.boat.exec(id, start, 60);
    if (started.exitCode !== 0) return { exitCode: started.exitCode, tail: started.stderr || started.stdout };
    const deadline = Date.now() + maxSeconds * 1000;
    for (;;) {
      const r = await quietly(() => this.boat.exec(id, "cat ~/.flotilla/step.exit 2>/dev/null || echo running; tail -c 1500 ~/.flotilla/step.log 2>/dev/null", 30));
      const [first, ...rest] = r.stdout.split("\n");
      if (/^-?\d+$/.test(first.trim())) return { exitCode: Number(first), tail: rest.join("\n") };
      if (Date.now() > deadline) return { exitCode: -1, tail: `still running after ${maxSeconds}s\n${rest.join("\n")}` };
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  /**
   * The fleet: this install's boats and the boats they launched. People who share a Boat account are told
   * apart by name prefix, and installs (two home boxes on one account) by the `flotilla.home` label: only
   * boats carrying this install's id are listed. A boat from before the label is listed once `adopt` has
   * labelled it as this install's; one no record here claims is another's, and is left alone.
   */
  async list(): Promise<BoatInfo[]> {
    await this.adopting;
    const prefix = this.config.boat.namePrefix;
    const home = this.home;
    return (await this.boat.list(`${L.mark}=1`))
      .filter((s) => !prefix || String(s.name ?? "").startsWith(prefix))
      .map(toInfo)
      .filter((b) => !home || b.home === home || this.ownIds.has(b.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Backfills the home label on boats from before it: a boat with no `flotilla.home` label is labelled
   * with this install's id when what the install records says it is its own: it works for a coordinator
   * in `owned.coordinators`, or is a cloud coordinator's boat named for one (`coord-<id>`), or its
   * sandbox id is in `owned.sandboxIds`, or it was launched by such a boat (named by a parent no other
   * boat shares). Every other boat, and every boat that has a home label, is left as it is. The fleet is
   * listed only after this ends. A label Boat would not take leaves the boat this process's, and is tried
   * again next start. Returns the names of the boats labelled.
   */
  adopt(owned: OwnedBoats): Promise<string[]> {
    const home = this.home;
    if (!home) return Promise.resolve([]);
    const run = (async () => {
      const coordinators = new Set(owned.coordinators);
      const ids = new Set(owned.sandboxIds);
      const prefix = this.config.boat.namePrefix;
      const all = (await this.boat.list(`${L.mark}=1`))
        .filter((s) => !prefix || String(s.name ?? "").startsWith(prefix))
        .map((s) => ({ s, b: toInfo(s) }));
      const loose = all.filter(({ b }) => !b.home);
      const mine = new Set(
        loose
          .filter(({ s, b }) => ids.has(s.id) || (b.coordinator !== undefined && coordinators.has(b.coordinator)) || (b.role === "coordinator" && b.name.startsWith("coord-") && coordinators.has(b.name.slice("coord-".length))))
          .map(({ s }) => s),
      );
      // A boat's boats are its launcher's install's, when the launcher's name says which boat it is.
      for (let grew = true; grew; ) {
        grew = false;
        for (const { s, b } of loose) {
          if (mine.has(s) || !b.parent) continue;
          const named = all.filter((x) => x.b.name === b.parent);
          if (named.length === 1 && (mine.has(named[0].s) || named[0].b.home === home)) {
            mine.add(s);
            grew = true;
          }
        }
      }
      const labelled: string[] = [];
      await Promise.all(
        [...mine].map(async (s) => {
          try {
            // Labels replace the whole set, so every label the boat has goes back with the new one.
            await this.boat.setLabels(s.id, { ...s.labels, [L.home]: home });
            labelled.push(toInfo(s).name);
          } catch {
            this.ownIds.add(s.id);
          }
        }),
      );
      return labelled.sort();
    })();
    this.adopting = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async find(name: string): Promise<BoatInfo> {
    const all = await this.list();
    const hit = all.filter((b) => b.name === name || b.id === name);
    if (hit.length === 1) return hit[0];
    throw new Error(hit.length ? `${hit.length} boats are named ${name}` : `no boat named ${name}; fleet: ${all.map((b) => b.name).join(", ") || "empty"}`);
  }

  /**
   * The boat, when `coordinator` may steer it: a boat is its own coordinator's
   * and anyone's when it has none. Without a coordinator, as at a terminal,
   * every boat is.
   */
  async guard(name: string, coordinator?: string): Promise<BoatInfo> {
    const b = await this.find(name);
    if (coordinator && b.role === "coordinator") {
      throw new Error(`${b.name} is a cloud coordinator boat; leave it to the person to manage`);
    }
    if (coordinator && b.coordinator && b.coordinator !== coordinator) {
      throw new Error(`${b.name} is another coordinator's boat (${b.coordinator}); read it if that helps, but leave steering and stopping it to that coordinator, or ask the person to move it to you`);
    }
    return b;
  }

  /** Puts a boat, and the boats it launched, under a coordinator, or under none; returns the boats moved. */
  async assign(name: string, coordinator: string | undefined): Promise<string[]> {
    if (coordinator && !NAME_RE.test(coordinator)) throw new Error(`coordinator ${JSON.stringify(coordinator)} must be lower-case letters, digits and dashes, at most 40`);
    const all = await this.list();
    const root = all.find((b) => b.name === name || b.id === name);
    if (!root) throw new Error(`no boat named ${name}; fleet: ${all.map((b) => b.name).join(", ") || "empty"}`);
    const moving = [root];
    for (let i = 0; i < moving.length; i++) moving.push(...all.filter((b) => b.parent === moving[i].name && !moving.includes(b)));
    const moved = moving.filter((b) => b.coordinator !== coordinator);
    await Promise.all(moved.map((b) => this.boat.setLabels(b.id, labelsOf({ ...b, coordinator }))));
    return moved.map((b) => b.name);
  }

  /** Gives every boat with no coordinator to this one; returns the boats. */
  async claim(coordinator: string): Promise<string[]> {
    const loose = (await this.list()).filter((b) => !b.coordinator && b.role !== "coordinator");
    await Promise.all(loose.map((b) => this.boat.setLabels(b.id, labelsOf({ ...b, coordinator }))));
    return loose.map((b) => b.name);
  }

  /** Takes every boat off a coordinator that is going away, so it is listed under none; returns the boats. */
  async release(coordinator: string): Promise<string[]> {
    const theirs = (await this.list()).filter((b) => b.coordinator === coordinator);
    await Promise.all(theirs.map((b) => this.boat.setLabels(b.id, labelsOf({ ...b, coordinator: undefined }))));
    return theirs.map((b) => b.name);
  }

  // A local prompt (including a relay wake) must not start during a live edit.
  private turnStarts = new Map<string, Promise<void>>();

  private async betweenTurns<T>(id: string, action: () => Promise<T>): Promise<T> {
    const prior = this.turnStarts.get(id);
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    this.turnStarts.set(id, next);
    try {
      if (prior) await prior;
      return await action();
    } finally {
      release();
      if (this.turnStarts.get(id) === next) this.turnStarts.delete(id);
    }
  }

  async setCompaction(name: string, changes: CompactOverrides) {
    const b = await this.find(name);
    const script = compactUpdateScript(changes, b.harness, b.model);
    if (!isLiveSandbox(b.state) || this.admitted.has(b.name)) throw new Error(`${name} must be running and idle`);
    const requireIdle = async () => {
      const conversations = await this.boat.conversations(b.id, { strict: true });
      const known = b.conversationId ? conversations.some(c => c.id === b.conversationId) : !conversations.length;
      if (!known || conversations.some(c => c.running !== false)) {
        throw new Error(`${name} is busy or cannot be confirmed idle`);
      }
    };
    return this.betweenTurns(b.id, async () => {
      await requireIdle();
      const ticket = b.harness === "codex" && b.conversationId ? randomBytes(16).toString("hex") : undefined;
      const edit = await this.boat.exec(b.id, compactEdit(script, ticket), 30);
      if (edit.exitCode === 75) throw new Error("A prompt is starting or an abandoned ~/.flotilla/compaction/starting-* marker remains. See README for recovery.");
      if (edit.exitCode !== 0) throw new Error(`Compaction update failed (exit ${edit.exitCode})`);
      if (ticket) {
        // Other clients can start turns during the file edit.
        try {
          await requireIdle();
        } catch {
          throw new Error("Settings saved but cannot confirm idle; retry the update between turns to restart Codex");
        }
        const stop = await this.boat.exec(b.id, restartCodex(ticket), 30);
        if (stop.exitCode !== 0) throw new Error(`Settings saved but Codex restart failed (exit ${stop.exitCode}); retry when idle`);
        const status = stop.stdout.trim();
        if (status !== "stopped" && status !== "absent") throw new Error("Settings saved but cannot confirm Codex restart");
        const note = status === "stopped" ? "Codex stopped; the next prompt starts it with the new settings." : "No Boat Codex app-server found. Settings saved for its next start.";
        return { boat: b.name, harness: b.harness, note };
      }
      return { boat: b.name, harness: b.harness, note: "Settings saved for the next turn." };
    });
  }

  /**
   * Starts a turn. Continues the boat's conversation unless `fresh`; when that
   * conversation is stuck, resets it first and says so in the turn (unless the
   * caller has just `checked`). `sender` is noted as who sent it (`senders.ts`).
   */
  async prompt(name: string, text: string, opts: { fresh?: boolean; checked?: boolean; sender?: string; expectedId?: string } = {}): Promise<Turn> {
    const b = await this.find(name);
    if (opts.expectedId && b.id !== opts.expectedId) throw new Error(`boat ${name} was replaced`);
    const resume = opts.fresh ? undefined : b.conversationId;
    // Boat's agent server can leave a conversation failing every turn within seconds; an interrupt clears that.
    const reset = Boolean(resume && !opts.checked && (await this.resetIfStuck(b).catch(() => false)));
    if (!resume && b.role !== "coordinator") text += waitingNote(b.harness, b.pushCi);
    const send = () => this.boat.prompt(b.id, {
      prompt: reset ? STUCK_NOTE + text : text,
      provider: b.harness,
      ...(b.model ? { model: b.model } : {}),
      ...(b.effort ? { reasoningEffort: b.effort } : {}),
      ...(resume ? { conversationId: resume } : { new: true }),
    });
    const run = b.harness !== "codex" ? await send() : await this.betweenTurns(b.id, async () => {
      // Before the first conversation exists no update can stop a server.
      if (!b.conversationId) return send();
      const { enter, leave } = promptAdmission(randomBytes(16).toString("hex"));
      try {
        const result = await this.boat.exec(b.id, enter, 30);
        if (result.exitCode !== 0) throw new Error(`Could not reserve Codex prompt on ${b.name} (exit ${result.exitCode})`);
        return await send();
      } finally {
        // Removing our marker is idempotent; resubmitting an accepted prompt is not.
        const clean = await this.boat.exec(b.id, leave, 30).catch(() => undefined);
        if (clean?.exitCode !== 0) await this.boat.exec(b.id, leave, 30).catch(() => {});
      }
    });
    this.senders.prompt(b.id, run.promptId, opts.sender);
    if (run.conversationId !== b.conversationId) {
      await this.boat.setLabels(b.id, labelsOf({ ...b, conversationId: run.conversationId }));
    }
    return { promptId: run.promptId, conversationId: run.conversationId, ...(reset ? { reset: true as const } : {}) };
  }

  /** Interrupts the boat's conversation when its last turn shows it is stuck; true when it was. */
  private async resetIfStuck(b: BoatInfo): Promise<boolean> {
    if (!b.conversationId || !stuckTurn(newestPrompt(await this.boat.recentEvents(b.id, b.conversationId, 20)))) return false;
    await this.boat.interrupt(b.id, b.conversationId);
    return true;
  }

  /** Whether a turn is running on the boat's conversation, whether it is stuck, and its newest events. */
  async turnState(name: string, limit = 100): Promise<TurnState> {
    const b = await this.find(name);
    if (!b.conversationId) return { running: false, stuck: false, events: [] };
    const [conversations, events] = await Promise.all([this.boat.conversations(b.id), this.boat.recentEvents(b.id, b.conversationId, limit)]);
    const running = conversations.find((c) => c.id === b.conversationId)?.running ?? false;
    if (running) return { running, stuck: false, events };
    // A long turn's prompt event can be further back than the newest events.
    const last = newestPrompt(events) ?? (await this.boat.latestPrompt(b.id, b.conversationId).catch(() => undefined));
    return { running, stuck: stuckTurn(last), events, ...(last?.status ? { ended: { status: last.status, ...(last.error ? { error: last.error } : {}) } } : {}) };
  }

  /** Adds a message to the turn that is running; fails when none is. `sender` is noted as who sent it. */
  async steer(name: string, text: string, sender?: string): Promise<void> {
    const b = await this.find(name);
    await this.boat.steer(b.id, text, b.conversationId);
    this.senders.steer(b.id, text, sender);
  }

  /** Gets a message to the agent whatever it is doing: into a running turn, or as a new one. */
  async tell(name: string, text: string, opts: { checked?: boolean; sender?: string; expectedId?: string } = {}): Promise<{ how: "steered" } | ({ how: "prompted" } & Turn)> {
    const b = await this.find(name);
    if (opts.expectedId && b.id !== opts.expectedId) throw new Error(`boat ${name} was replaced`);
    if (b.conversationId) {
      try {
        await this.boat.steer(b.id, text, b.conversationId);
        this.senders.steer(b.id, text, opts.sender);
        return { how: "steered" };
      } catch (e) {
        if (!(e instanceof BoatError) || e.status !== 409) throw e;
      }
    }
    return { how: "prompted", ...(await this.prompt(name, text, opts)) };
  }

  async interrupt(name: string): Promise<void> {
    const b = await this.find(name);
    await this.boat.interrupt(b.id, b.conversationId);
  }

  /**
   * Waits for a turn to end and returns how it ended and the agent's last message; `signal` ends the wait, not the turn.
   * A look Boat fails to answer in a way asking again can clear is taken again at the next one, until the time is up.
   */
  async wait(name: string, promptId: string, timeoutMs = 900_000, signal?: AbortSignal): Promise<{ status: string; text: string; error?: string }> {
    const deadline = Date.now() + timeoutMs;
    let b: BoatInfo | undefined;
    for (;;) {
      try {
        b ??= await this.find(name);
        const run = await this.boat.promptStatus(b.id, promptId);
        if (run.done) {
          const text = await this.lastResponse(name, run.conversationId);
          if (run.status === "finished") return { status: run.status, text };
          return { status: run.status, text, error: await this.turnError(name, promptId, run.conversationId) };
        }
        // The caller has something more pressing; the turn itself carries on.
        if (signal?.aborted) return { status: "still running", text: await this.lastResponse(name, run.conversationId) };
        if (Date.now() > deadline) return { status: "timeout", text: await this.lastResponse(name, run.conversationId) };
      } catch (e) {
        if (!isTransient(e) || Date.now() > deadline) throw e;
        if (signal?.aborted) return { status: "still running", text: "" };
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, 2500);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
  }

  /**
   * The conversation's events, oldest first. Boat rewrites a turn's prompt
   * event into each steer it continues; those copies are dropped unless
   * `echoes`, which a reader of turn status needs, as they carry its status.
   * Each prompt and steer carries its sender where this machine noted one (`senders.ts`).
   */
  async history(name: string, conversationId?: string, opts: { echoes?: boolean } = {}): Promise<AgentEvent[]> {
    const b = await this.find(name);
    const events = this.senders.annotate(b.id, await this.boat.events(b.id, conversationId ?? b.conversationId));
    return opts.echoes ? events : dropSteerEchoes(events);
  }

  async lastResponse(name: string, conversationId?: string): Promise<string> {
    const events = await this.history(name, conversationId);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === "response" && e.text.trim()) return e.text;
    }
    return "";
  }

  /** Why a turn failed, as the harness reported it. */
  async turnError(name: string, promptId: string, conversationId?: string): Promise<string | undefined> {
    for (const e of await this.history(name, conversationId)) {
      if (e.kind === "prompt" && e.taskId === promptId && e.error) return e.error.slice(0, 600);
    }
    return undefined;
  }

  async *events(name: string, opts: { promptId?: string; signal?: AbortSignal } = {}): AsyncGenerator<AgentEvent> {
    const b = await this.find(name);
    const told = new Set<string>();
    for await (const e of this.boat.stream(b.id, { promptId: opts.promptId, conversation: opts.promptId ? undefined : b.conversationId, signal: opts.signal })) {
      yield* dropSteerEchoes([e], told);
    }
  }

  async exec(name: string, command: string, timeoutSeconds?: number) {
    const b = await this.find(name);
    return this.boat.exec(b.id, command, timeoutSeconds);
  }

  /** Changes a live boat's outbound network policy (`allow`, `open`, or `deny`) via `PUT /sandboxes/{id}/network`. */
  async setNetwork(name: string, mode: "allow" | "open" | "deny", extraAllow: string[] = []): Promise<NetworkPolicy> {
    const b = await this.find(name);
    const pack = b.pack ? this.config.packs[b.pack] : undefined;
    const simHosts = b.sims?.length ? simulatorHosts(this.config.rystic) : [];
    const harnessHosts = HARNESS_NETWORK_ALLOW[b.harness] ?? [];
    const policy = resolveNetworkPolicy(this.config, pack, { network: mode, networkAllow: extraAllow }, [...simHosts, ...harnessHosts, ...hostsOfAccounts(b.accounts, this.config)]);
    await this.boat.setNetworkPolicy(b.id, policy);
    await this.boat.setLabels(b.id, labelsOf({ ...b, network: mode }));
    return policy;
  }

  /**
   * Sets a live boat's end to `seconds` from now (`PATCH /sandboxes/{id}` with a new `ttlSeconds`), never past
   * `boat.maxLifetimeSeconds` after it started: the ceiling the page keeps to when it keeps a boat on for its work
   * item (see `keepAlivePlan`). `capped` says the ceiling cut the time asked for; a boat already at it is refused.
   */
  async extend(name: string, seconds: number, now = Date.now()): Promise<ExtendResult> {
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("extend needs a positive time");
    const b = await this.find(name);
    const ceilingSeconds = this.config.boat?.maxLifetimeSeconds ?? DEFAULT_MAX_LIFETIME_SECONDS;
    const { until, capped } = lifetimeCap(b.createdAt, now, seconds * 1000, ceilingSeconds * 1000);
    const hours = Math.round(ceilingSeconds / 360) / 10;
    if (until - now < 60_000) {
      throw new Error(`${b.name} is at its ceiling: boats run at most ${hours} h after they start (boat.maxLifetimeSeconds); it ends at ${b.expiresAt ?? new Date(until).toISOString()}`);
    }
    const ttlSeconds = Math.ceil((until - now) / 1000);
    await this.boat.extend(b.id, ttlSeconds);
    return {
      boat: b.name,
      expiresAt: new Date(until).toISOString(),
      ttlSeconds,
      capped,
      ...(capped ? { note: `capped at ${hours} h after it started (boat.maxLifetimeSeconds)` } : {}),
    };
  }

  /** Hosted Boat HTTPS links to each running Rystic simulator UI (`/_rystic/ui`) on the boat. */
  async simulatorUis(name: string): Promise<SimulatorUi[]> {
    const b = await this.find(name);
    if (!b.sims?.length) return [];
    const r = await quietly(() =>
      this.boat.exec(
        b.id,
        'cat ~/.flotilla/sims.json 2>/dev/null || rystic ps --project flotilla --json 2>/dev/null || true',
        30,
      ),
    );
    const running = parseRunningSimulators(r.stdout);
    const out: SimulatorUi[] = [];
    for (const inst of running) {
      const localhost = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|$)/.test(inst.localUrl);
      const hosted = await this.boat.hostPort(b.id, { port: inst.port, localhost, title: inst.uiLabel });
      if (!hosted.url) continue;
      out.push({ id: inst.id, label: inst.label, uiLabel: inst.uiLabel, port: inst.port, url: dashboardUrl(hosted.url) });
    }
    return out;
  }

  async stop(name: string): Promise<void> {
    const b = await this.find(name);
    await this.hooks.beforeStop?.(b.name);
    await this.deleteBoat(b);
    if (b.launchKeyId) await this.boat.revokeApiKey(b.launchKeyId).catch(() => {});
    await this.hooks.onStop?.(b.name);
  }

  /**
   * Deletes a boat. A launch-scoped key (a home box's) may delete only the boats it made, so when Boat
   * refuses (403), the keys this install held before its own are tried in turn: a boat launched before
   * `cloud up` replaced the home box's key is deleted with the key that made it.
   */
  private async deleteBoat(b: BoatInfo): Promise<void> {
    try {
      await this.boat.delete(b.id);
      return;
    } catch (e) {
      if (!(e instanceof BoatError && e.status === 403)) throw e;
      let former: string[] = [];
      try {
        former = this.formerKeys();
      } catch {
        // No former keys to read: the refusal stands.
      }
      for (const key of former) {
        try {
          await this.boat.withKey(key).delete(b.id);
          return;
        } catch (e2) {
          // A key that did not make it (403) or has expired (401) is not the one; anything else is a real failure.
          if (!(e2 instanceof BoatError && (e2.status === 403 || e2.status === 401))) throw e2;
        }
      }
      throw new BoatPermissionError(
        `Boat would not let flotilla's Boat key here delete ${b.name} (${b.id}): only the key that made a boat may delete it, and no key flotilla holds here made it${former.length ? ` (${former.length} former key${former.length === 1 ? "" : "s"} tried too)` : ""}. Delete it with the key that launched it (\`boat delete ${b.id}\`), or let its TTL end it.`,
        e.message,
      );
    }
  }

  /**
   * Puts a boat launched by hand (or on another item) on a work item: its `flotilla.item` label says so,
   * so the item reads the boat's branch and pull request, and the tree draws it under the item. The item's
   * own list of boats is the caller's to add to (the work store is the page's or the terminal's).
   */
  async attach(name: string, item: string): Promise<{ boat: BoatInfo; from?: string }> {
    if (!isItemId(item)) throw new Error(`work item ${JSON.stringify(item)} is not an item id (like w1a2b3c)`);
    const b = await this.find(name);
    if (b.role === "coordinator") throw new Error(`${b.name} is a coordinator's boat; only a boat that does the work goes on a work item`);
    if (b.item === item) return { boat: b };
    await this.boat.setLabels(b.id, labelsOf({ ...b, item }));
    return { boat: { ...b, item }, ...(b.item ? { from: b.item } : {}) };
  }
}

/** Where a home box keeps the Boat keys it held before its own (one file per key, 0600), so it can still delete the boats they made. */
export const FORMER_BOAT_KEYS_DIR = "~/.config/flotilla/secrets/boat-keys";

function readFormerKeys(): string[] {
  const dir = expandHome(FORMER_BOAT_KEYS_DIR);
  if (!existsSync(dir)) return [];
  const keys: string[] = [];
  for (const f of readdirSync(dir).sort()) {
    try {
      const key = readFileSync(join(dir, f), "utf8").trim();
      if (key) {
        keys.push(key);
        rememberSecret("BOAT_API_KEY", key);
      }
    } catch {
      // An unreadable file is no key.
    }
  }
  return keys;
}
