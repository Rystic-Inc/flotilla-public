// A small client for the parts of Boat's HTTP API (https://docs.boat.dev/api/v1)
// that running agents in sandboxes needs.
import { boatCallEvent, type AuditLog } from "./audit.ts";

export interface NetworkPolicy {
  mode: "open" | "deny" | "allow" | "environment";
  allow?: string[];
  inbound?: "open" | "boat-only";
  inboundAllow?: string[];
}

export interface AiProxyState {
  enabled: boolean;
}

export interface CredentialProfile {
  id: string;
  name: string;
  isDefault?: boolean;
  connected?: string[];
  customApis?: string[];
  owner?: { id: string; kind: string; name: string; aiProxyEnabled?: boolean };
  canManage?: boolean;
}

export interface SandboxEnvironment {
  id: string;
  name: string;
  isDefault?: boolean;
  safeForThirdParties?: boolean;
  proxyAiCredentials?: boolean;
  credentialProfileId?: string | null;
  network?: NetworkPolicy | null;
}

export interface ScopedApiKeyRequest {
  name?: string;
  ttl?: string;
  preset?: "read-only" | "full-sandbox" | "ci" | "admin";
  actions?: string[];
  sandboxIds?: string[];
  environmentIds?: string[];
}

export interface ScopedApiKey {
  id: string;
  name: string;
  secret: string;
  expiresAt?: string | null;
}

export interface Sandbox {
  id: string;
  name: string;
  state: string;
  error?: string | null;
  labels?: Record<string, string>;
  type?: string;
  createdAt?: string;
  archiveAfter?: string;
  ttlSeconds?: number;
  network?: NetworkPolicy & { status?: string; apiBound?: boolean | null };
}

export interface CreateSandbox {
  name: string;
  type?: string;
  ttlSeconds?: number | null;
  env?: Record<string, string>;
  noEnv?: boolean;
  environment?: string;
  snapshots?: boolean;
  labels?: Record<string, string>;
  files?: { path: string; content: string }[];
  setupScript?: string;
  from?: string;
  network?: NetworkPolicy;
}

export interface PromptRequest {
  prompt: string;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  new?: boolean;
  conversationId?: string;
}

export interface PromptRun {
  promptId: string;
  conversationId: string;
  status: string;
  done: boolean;
}

export interface HostPortRequest {
  port: number;
  title?: string;
  localhost?: boolean;
  public?: boolean;
}

export interface HostPortResponse {
  port: number;
  url: string;
  access?: string;
  isProtected?: boolean;
  localhost?: boolean;
}

export interface ToolCall {
  name: string;
  input: unknown;
  result?: string;
}

/** Billable machine time for one sandbox from `GET /sandboxes/{id}/usage`. */
export interface SandboxUsage {
  sandboxId: string;
  sandboxType: string;
  billingMultiplier: number;
  since: string;
  until: string;
  /** Billable machine-seconds inside `[since, until]`, with `billingMultiplier` applied. */
  seconds: number;
  /** Exact Boat machine-time charge in dollars (`seconds / secondsPerDollar`). */
  dollars: number;
  secondsPerDollar: number;
  running: boolean;
}

export interface AiUsageTotals {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AiUsageRow extends AiUsageTotals {
  /** UTC day (`YYYY-MM-DD`). */
  day: string;
  /** Boat credential id (e.g. `anthropic-api-key`, `claude-subscription`, `custom:<NAME>`). */
  credential: string;
  /** Model reported by the provider, or empty. */
  model: string;
  /** Optional per-row dollar amount if reported by Boat. */
  dollars?: number;
}

/** Proxied AI usage for one sandbox from `GET /sandboxes/{id}/ai-usage`. */
export interface SandboxAiUsage {
  sandboxId: string;
  blocked: boolean;
  /** True when the sandbox holds placeholders and routes AI calls through Boat's proxy. */
  proxied: boolean;
  credentialProfileId: string | null;
  since: string;
  usage: AiUsageRow[];
  totals: AiUsageTotals;
  /** Boat AI proxy charge in dollars ($1 per 1,000 requests). */
  dollars: number;
}

export interface AccountSandboxAiUsage {
  sandboxId: string | null;
  name: string | null;
  blocked: boolean;
  usage: AiUsageRow[];
  totals: AiUsageTotals;
  /** Boat AI proxy charge in dollars ($1 per 1,000 requests). */
  dollars: number;
}

/** Proxied AI usage across the wallet in scope from `GET /ai-usage`. */
export interface AccountAiUsage {
  accountId: string | null;
  profileId: string | null;
  since: string;
  sandboxes: AccountSandboxAiUsage[];
  usage: AiUsageRow[];
  totals: AiUsageTotals;
  /** Boat AI proxy charge in dollars ($1 per 1,000 requests). */
  dollars: number;
}

/** One thing an agent did, in the shape the CLI, the bridge and the UI all read. */
export type AgentEvent =
  /** `sender`: who sent it, where Flotilla noted it (`senders.ts`); Boat does not record it. */
  | { kind: "prompt"; id: string; at: number; conversationId?: string; taskId?: string; text: string; status?: string; error?: string; restatesSteer?: true; sender?: string }
  | { kind: "response"; id: string; at: number; conversationId?: string; text: string; model?: string; tools: ToolCall[] }
  | { kind: "steer"; id: string; at: number; conversationId?: string; text: string; sender?: string }
  | { kind: "delta"; text: string }
  | { kind: "done"; status: string; promptId?: string; conversationId?: string }
  | { kind: "error"; message: string }
  /** The live stream dropped and is being reopened; the turn itself is untouched. */
  | { kind: "lost"; message: string }
  | { kind: "other"; id: string; at: number; type: string };

/** A Boat API key action, and the kind of key that has it. */
export interface BoatPermission {
  action: string;
  key: string;
}

/** The keys that hold each kind of action, in the words a refusal names them. */
const ADMIN_KEY = "a personal Boat admin key (`boat api-key create --preset admin`, made outside any organization's scope); an organization key never has it";
const SANDBOX_KEY = "a Boat key made with the full-sandbox or admin preset (a launch-scoped key has it too)";
const READ_KEY = "any Boat key made with the read-only, full-sandbox or admin preset";

/**
 * The Boat permission one API call needs, and the kind of key that has it, so a refusal can name both.
 * Boat's own answer names neither for some calls (resume, api-key create and rotate among them).
 */
export function boatPermission(method: string, path: string, body?: unknown): BoatPermission {
  const p = path.split("?")[0];
  const b = (body ?? {}) as { network?: NetworkPolicy | null };
  const widens = Boolean(b.network && b.network.mode !== "open");
  if (p === "/ai-proxy" || p.startsWith("/credential-profiles") || p.startsWith("/api-keys")) return { action: "account.admin", key: ADMIN_KEY };
  if (p.startsWith("/environments")) {
    if (method === "GET") return { action: "environment.read", key: ADMIN_KEY };
    return { action: widens || b.network === null ? "environment.write and network.write" : "environment.write", key: ADMIN_KEY };
  }
  if (/^\/sandboxes\/[^/]+\/network$/.test(p) && method !== "GET") return { action: "network.write", key: ADMIN_KEY };
  if (p === "/sandboxes" && method === "POST") return widens ? { action: "sandbox.create and network.write", key: ADMIN_KEY } : { action: "sandbox.create", key: SANDBOX_KEY };
  if (/^\/sandboxes\/[^/]+\/(prompt|steer|interrupt)$/.test(p)) return { action: "agent.prompt", key: SANDBOX_KEY };
  if (/^\/sandboxes\/[^/]+\/(commands|files\/upload-url)$/.test(p)) return { action: "exec", key: SANDBOX_KEY };
  if (/^\/sandboxes\/[^/]+\/host$/.test(p)) return { action: "host", key: "a Boat key made with the admin preset, or a scoped key granted host" };
  if (p.startsWith("/saved-snapshots")) {
    return method === "GET" ? { action: "snapshot.read", key: SANDBOX_KEY } : { action: "snapshot.create", key: "a Boat key made with the full-sandbox or admin preset" };
  }
  if (method === "DELETE" && /^\/sandboxes\/[^/]+$/.test(p)) {
    return { action: "sandbox.delete", key: `${SANDBOX_KEY.replace(" (a launch-scoped key has it too)", "")}; a launch-scoped key deletes only the boats it made (sandbox.delete-own)` };
  }
  if (method === "GET") return { action: "sandbox.read", key: READ_KEY };
  // PATCH (labels, TTL), stop, resume and the desktop.
  return { action: "sandbox.update", key: SANDBOX_KEY };
}

/** Whether a Boat answer is a refusal for lack of rights (a 401 is a key Boat does not know, not a missing right). */
export function isPermissionRefusal(status: number, body: string): boolean {
  return status === 403 && !/sandbox_bound/i.test(body);
}

/** The action a Boat refusal names itself, when it does: a field of its own, or "cannot perform <action>". */
export function refusedAction(body: string): string | undefined {
  try {
    const d = JSON.parse(body) as Record<string, unknown>;
    for (const k of ["action", "requiredAction", "missingAction", "required", "missing"]) {
      const v = d[k] ?? (d.error as Record<string, unknown> | undefined)?.[k];
      if (typeof v === "string" && /^[a-z][a-z-]*(\.[a-z-]+)*$/.test(v)) return v;
      if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return v.join(" and ");
    }
  } catch {
    // Not JSON: read the text.
  }
  return /cannot perform ([a-z][a-z-]*(?:\.[a-z-]+)+)/i.exec(body)?.[1];
}

export class BoatError extends Error {
  status: number;
  body: string;
  /** For a refusal: the permission the call needed and the kind of key that has it. */
  permission?: BoatPermission;
  constructor(status: number, body: string, what: string, need?: BoatPermission) {
    const permission = need && isPermissionRefusal(status, body) ? { ...need, action: refusedAction(body) ?? need.action } : undefined;
    const orgKey = /api_key_org_forbidden/i.test(body);
    const why = permission
      ? orgKey
        ? `. An organization Boat key cannot do this: it needs ${permission.action}, which only ${permission.key.replace(/; an organization key never has it$/, "")} has`
        : `. It needs the Boat permission ${permission.action}, which this key lacks; ${permission.key} has it`
      : "";
    super(`${what}: HTTP ${status} ${body.slice(0, 300)}${why}`);
    this.status = status;
    this.body = body;
    if (permission) this.permission = permission;
  }
}

/** A failure asking Boat again can clear: a 5xx answer, or the connection breaking. */
export function isTransient(e: unknown): boolean {
  if (e instanceof BoatError) return e.status >= 500;
  return e instanceof TypeError;
}

/** How long a GET waits before each of its two further tries. */
const GET_RETRY_MS = [300, 1500];
/** How long a lost stream waits before each reopening that follows one that brought no event. */
const STREAM_REOPEN_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];

/** Waits `ms`, or until the signal aborts. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

type Fetch = typeof fetch;

const LIVE = new Set(["ready", "idle", "running"]);
export const isLiveSandbox = (state: string): boolean => LIVE.has(state);
const DEAD = new Set(["error", "failed", "archived", "deleted", "stopped"]);

function toolResultText(result: unknown): string | undefined {
  if (result == null) return undefined;
  if (typeof result === "string") return result;
  const content = (result as { content?: unknown }).content;
  return typeof content === "string" ? content : JSON.stringify(content ?? result);
}

function normalizeAiTotals(raw: any): AiUsageTotals {
  return {
    requests: Number(raw?.requests ?? 0),
    errors: Number(raw?.errors ?? 0),
    inputTokens: Number(raw?.inputTokens ?? 0),
    outputTokens: Number(raw?.outputTokens ?? 0),
    cacheReadTokens: Number(raw?.cacheReadTokens ?? 0),
    cacheWriteTokens: Number(raw?.cacheWriteTokens ?? 0),
  };
}

function normalizeAiRow(raw: any): AiUsageRow {
  return {
    day: String(raw?.day ?? ""),
    credential: String(raw?.credential ?? ""),
    model: String(raw?.model ?? ""),
    ...normalizeAiTotals(raw),
    ...(typeof raw?.dollars === "number" ? { dollars: raw.dollars } : {}),
  };
}

/**
 * How the Boat agent server fails every turn on a conversation whose abort
 * signal a steer left aborted (docs/upstream/agent-server-steer-races.md):
 * each turn ends with this within about two seconds, until the conversation is
 * interrupted, which is what gives it a fresh signal.
 */
export const STUCK_ABORT_RE = /^Operation aborted\b/;

/** One conversation on a boat as Boat lists it. */
export interface ConversationInfo {
  id: string;
  running: boolean;
  prompts: number;
}

/** In a worker's house rules and again after its first task. */
export function waitingRule(harness?: string, pushCi = false): string {
  const monitor = harness === "claude" ? " or Monitor" : "";
  const yieldTime = harness === "codex" ? " Set the shell tool's `yield_time_ms` to cover the wait." : "";
  return (
    `Do useful work while a process runs. Otherwise use one blocking command${monitor}; never poll every few seconds.${yieldTime} ` +
    "Wait at most 25 minutes. Stop waiting when it finishes or fails, on a failure line, at the first gate to fail, or after a stretch with no output. On timeout, look once and block again." +
    (pushCi ? " For CI results only, this replaces repository wait-and-poll rules (including babysit-pr's wait-pr.sh). After a push, open the PR if needed and end your turn. Flotilla will wake you with results; do not poll GitHub for checks. Fix and push on the first failure, then end your turn again. If unrelated, end your turn until told the run finished, then use `gh run rerun <run-id> --failed`; never push an empty commit. Say PASSING for CI only when told all checks passed; this does not mean reviewed. End your turn while awaiting review. When notified of a review, read the threads and keep the repository's rules for review comments and conflicts." : "")
  );
}

export function waitingNote(harness: string, pushCi = false): string {
  return `\n\n[flotilla] ${waitingRule(harness, pushCi)}`;
}

const WAIT_NOTES = ["codex", "claude", ""].flatMap((h) => [waitingNote(h), waitingNote(h, true)]);

const STEER_WRAPPER = /^This is a message from the user, the same person who gave you the original task\.[\s\S]*?The user's instruction: /;

/** Boat rewrites a steered turn's prompt as its own preamble plus the instruction; keep the instruction. */
export function unwrapSteer(text: string): string {
  return text.replace(STEER_WRAPPER, "");
}

/**
 * Boat records a message told mid-turn twice: as a steer, then as the turn's
 * prompt rewritten around it. Drops the second where the first is listed.
 * `told` carries the steers seen so far when events arrive one at a time.
 */
export function dropSteerEchoes<E extends AgentEvent>(events: E[], told = new Set<string>()): E[] {
  for (const e of events) if (e.kind === "steer") told.add(e.text.trim());
  return events.filter((e) => !(e.kind === "prompt" && e.restatesSteer && !e.error && told.has(e.text.trim())));
}

const DONE_EVENT_TYPES = new Set([
  "done",
  "turn_end",
  "turn.completed",
  "turn.failed",
  "task_complete",
  "task_failed",
  "agent_end",
  "result",
  "complete",
  "completed",
  "finished",
  "message_stop",
  "response.completed",
]);

/** Turns one raw Boat event (from the list or the stream) into an AgentEvent. */
export function normalizeEvent(raw: Record<string, any>): AgentEvent {
  const data = raw.data ?? {};
  const base = { id: String(raw.id ?? ""), at: Number(raw.timestamp ?? 0), conversationId: raw.conversationId };
  if (raw.type === "prompt") {
    // Keep the original task in the feed and in the relay's check for a message already delivered.
    const rawPrompt = String(data.prompt ?? "");
    const note = WAIT_NOTES.find((s) => rawPrompt.endsWith(s));
    const prompt = note ? rawPrompt.slice(0, -note.length) : rawPrompt;
    const text = unwrapSteer(prompt);
    return { kind: "prompt", ...base, taskId: raw.taskId, text, status: data.status, ...(data.error ? { error: String(data.error) } : {}), ...(text !== prompt ? { restatesSteer: true as const } : {}) };
  }
  if (raw.type === "steer") return { kind: "steer", ...base, text: String(data.message ?? data.prompt ?? data.content ?? "") };
  if (raw.type === "response") {
    const tools: ToolCall[] = (data.tools ?? []).map((t: any) => ({
      name: String(t.use?.name ?? t.name ?? "tool"),
      input: t.use?.input ?? t.input,
      result: toolResultText(t.result),
    }));
    return { kind: "response", ...base, text: String(data.content ?? ""), model: data.model, tools };
  }
  if (raw.type === "error") {
    return { kind: "error", message: String(data.error ?? data.message ?? raw.error ?? raw.message ?? "error") };
  }
  if (typeof raw.type === "string" && DONE_EVENT_TYPES.has(raw.type)) {
    const isErr = raw.type === "turn.failed" || raw.type === "task_failed" || Boolean(data.is_error || data.error);
    const run = data.promptRun ?? raw.promptRun ?? {};
    const status = String(run.status ?? data.status ?? (isErr ? "failed" : data.subtype ?? raw.status ?? "finished"));
    return {
      kind: "done",
      status,
      ...(run.promptId || raw.taskId ? { promptId: String(run.promptId ?? raw.taskId) } : {}),
      ...(run.conversationId || base.conversationId ? { conversationId: String(run.conversationId ?? base.conversationId) } : {}),
    };
  }
  return { kind: "other", id: base.id, at: base.at, type: String(raw.type ?? "unknown") };
}

/** Turns one NDJSON line of `/events/stream` into an AgentEvent, or null for a heartbeat; `lost` is the stream's own failure, which is not the turn's. */
export function parseStreamLine(line: string): { event: AgentEvent | null; cursor?: string; reconnect?: boolean; lost?: string } {
  const d = (JSON.parse(line) ?? {}) as Record<string, any>;
  switch (d.type) {
    case "event":
      return { event: normalizeEvent(d.event ?? {}), cursor: d.cursor };
    case "text_delta":
      return { event: { kind: "delta", text: String(d.text ?? d.delta ?? "") }, cursor: d.cursor };
    case "done": {
      const run = d.promptRun ?? {};
      return { event: { kind: "done", status: String(run.status ?? d.status ?? "finished"), promptId: run.promptId, conversationId: run.conversationId } };
    }
    case "error":
      return { event: null, lost: String(d.error ?? d.message ?? "stream error") };
    case "reconnect":
      return { event: null, cursor: d.cursor, reconnect: true };
    default:
      return { event: null, cursor: d.cursor };
  }
}

/** The header that puts one Boat call in an account's scope (`boat --org <id>` sends it). */
export const BOAT_ORG_HEADER = "x-boat-org";

export class BoatClient {
  private apiUrl: string;
  private apiKey: string;
  private fetchImpl: Fetch;
  /** Where every call that changes something is recorded (see audit.ts). */
  readonly audit?: AuditLog;

  private sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(opts: { apiKey: string; apiUrl?: string; fetch?: Fetch; audit?: AuditLog; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }) {
    this.apiKey = opts.apiKey;
    this.apiUrl = (opts.apiUrl ?? "https://boat.dev/api/v1").replace(/\/$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
    this.audit = opts.audit;
    this.sleep = opts.sleep ?? pause;
  }

  /** The same Boat API, called with another key (one this install held before, for a boat only that key may delete). */
  withKey(apiKey: string): BoatClient {
    return new BoatClient({ apiKey, apiUrl: this.apiUrl, fetch: this.fetchImpl, audit: this.audit, sleep: this.sleep });
  }

  /** One call to the Boat API. A GET that fails in a way asking again can clear is asked again, twice; nothing else is repeated. */
  private async call(method: string, path: string, body?: unknown, what = `${method} ${path}`, extra: Record<string, string> = {}): Promise<any> {
    const audited = method !== "GET" && this.audit;
    let res: Response;
    let text: string;
    for (let tries = 0; ; tries++) {
      const again = method === "GET" && tries < GET_RETRY_MS.length;
      try {
        res = await this.fetchImpl(this.apiUrl + path, {
          method,
          headers: { authorization: `Bearer ${this.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        text = await res.text();
      } catch (e) {
        if (again && isTransient(e)) {
          await this.sleep(GET_RETRY_MS[tries]);
          continue;
        }
        if (audited) audited.record({ ...boatCallEvent(method, path, body, 0), error: (e as Error).message });
        throw e;
      }
      if (!again || res.status < 500) break;
      await this.sleep(GET_RETRY_MS[tries]);
    }
    let parsed: any;
    try {
      parsed = res.ok && text ? JSON.parse(text) : {};
    } finally {
      if (audited) audited.record(boatCallEvent(method, path, body, res.status, parsed));
    }
    if (!res.ok) throw new BoatError(res.status, text, what, boatPermission(method, path, body));
    return parsed;
  }

  async create(req: CreateSandbox): Promise<Sandbox> {
    const d = await this.call("POST", "/sandboxes", req, `create boat ${req.name}`);
    const s = d.sandbox ?? d.sandboxes?.[0] ?? d;
    if (!s.id) throw new Error(`create boat ${req.name}: no id in ${JSON.stringify(d).slice(0, 200)}`);
    return s as Sandbox;
  }

  async get(id: string): Promise<Sandbox> {
    const d = await this.call("GET", `/sandboxes/${id}`);
    return (d.sandbox ?? d) as Sandbox;
  }

  async list(label?: string, opts: { state?: string } = {}): Promise<Sandbox[]> {
    const out: Sandbox[] = [];
    let cursor: string | undefined;
    do {
      const q = new URLSearchParams({ limit: "200" });
      if (label) q.set("label", label);
      if (opts.state) q.set("state", opts.state);
      if (cursor) q.set("cursor", cursor);
      const d = await this.call("GET", `/sandboxes?${q}`);
      out.push(...((d.sandboxes ?? []) as Sandbox[]));
      cursor = d.pageInfo?.hasMore ? d.pageInfo.nextCursor : undefined;
    } while (cursor);
    return out;
  }

  /** Polls until the boat can take a prompt; throws if it ends up in a dead state. */
  async waitReady(id: string, timeoutMs = 300_000, pollMs = 2000): Promise<Sandbox> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const s = await this.get(id);
      if (isLiveSandbox(s.state)) return s;
      if (DEAD.has(s.state)) throw new Error(`boat ${id} is ${s.state}${s.error ? `: ${s.error}` : ""}`);
      if (Date.now() > deadline) throw new Error(`boat ${id} was still ${s.state} after ${timeoutMs / 1000}s`);
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /** Starts freezing a sandbox's state under a name; `savedSnapshot` says when it is ready. */
  async saveSnapshot(sandboxId: string, name: string): Promise<void> {
    await this.call("POST", "/saved-snapshots", { sandboxId, name }, `save boat ${sandboxId} as ${name}`);
  }

  /** A saved snapshot's status (`saving`, `ready`, `failed`), or undefined when there is none of that name. */
  async savedSnapshot(name: string): Promise<{ status: string; error?: string } | undefined> {
    try {
      const d = await this.call("GET", `/saved-snapshots/${encodeURIComponent(name)}`);
      const s = d.snapshot ?? d;
      return { status: String(s.status ?? "unknown"), ...(s.error ? { error: String(s.error) } : {}) };
    } catch (e) {
      if (e instanceof BoatError && e.status === 404) return undefined;
      throw e;
    }
  }

  async setLabels(id: string, labels: Record<string, string>): Promise<void> {
    await this.call("PATCH", `/sandboxes/${id}`, { labels });
  }

  async extend(id: string, ttlSeconds: number | null): Promise<void> {
    await this.call("PATCH", `/sandboxes/${id}`, { ttlSeconds });
  }

  /** Stops a sandbox while keeping its disk snapshot so it can be resumed later. */
  async stop(id: string): Promise<void> {
    await this.call("POST", `/sandboxes/${id}/stop`, {}, `stop boat ${id}`);
  }

  /** Resumes a stopped (`archived`) sandbox from its latest disk snapshot. */
  async resume(id: string, opts: { type?: string; ttlSeconds?: number | null } = {}): Promise<Sandbox> {
    const body: Record<string, unknown> = {};
    if (opts.type !== undefined) body.type = opts.type;
    if (opts.ttlSeconds !== undefined) body.ttlSeconds = opts.ttlSeconds;
    const d = await this.call("POST", `/sandboxes/${id}/resume`, body, `resume boat ${id}`);
    return (d.sandbox ?? d) as Sandbox;
  }

  async delete(id: string): Promise<void> {
    // Boat refuses a delete that does not repeat the id it targets.
    await this.call("DELETE", `/sandboxes/${id}`, undefined, `delete boat ${id}`, { "x-ascii-confirm-delete": id });
  }

  /**
   * Whether Boat's AI credentials proxy is on (needs `account.admin`): for the account the key acts for,
   * or for the account `org` names (an organization's id, as `boat ai proxy --org` sends it).
   */
  async getAiProxy(org?: string): Promise<AiProxyState> {
    const d = await this.call("GET", "/ai-proxy", undefined, `read AI proxy status${org ? ` of ${org}` : ""}`, org ? { [BOAT_ORG_HEADER]: org } : {});
    return { enabled: Boolean(d.enabled ?? d.aiProxy?.enabled) };
  }

  /** Turn Boat's AI credentials proxy on or off (needs `account.admin`), for the key's account or the one `org` names. */
  async setAiProxy(enabled: boolean, org?: string): Promise<AiProxyState> {
    const d = await this.call("PUT", "/ai-proxy", { enabled }, `${enabled ? "enable" : "disable"} AI proxy${org ? ` for ${org}` : ""}`, org ? { [BOAT_ORG_HEADER]: org } : {});
    return { enabled: Boolean(d.enabled ?? d.aiProxy?.enabled ?? enabled) };
  }

  /** List AI credential profiles accessible to this key (needs `account.admin`). */
  async listCredentialProfiles(): Promise<CredentialProfile[]> {
    const d = await this.call("GET", "/credential-profiles", undefined, "list credential profiles");
    return (d.profiles ?? []) as CredentialProfile[];
  }

  /** Create a named AI credential profile (needs `account.admin`). */
  async createCredentialProfile(name: string): Promise<CredentialProfile> {
    const d = await this.call("POST", "/credential-profiles", { name }, `create credential profile ${name}`);
    return (d.profile ?? d) as CredentialProfile;
  }

  /** Store an API key in a Boat credential profile so sandboxes receive placeholders (needs `account.admin`). */
  async setCredentialProfileKey(profile: string, credential: string, value: string): Promise<void> {
    await this.call("PUT", `/credential-profiles/${encodeURIComponent(profile)}/keys/${encodeURIComponent(credential)}`, { value }, `set ${credential} on profile ${profile}`);
  }

  /** List Boat sandbox environments (needs `environment.read`). */
  async listEnvironments(): Promise<SandboxEnvironment[]> {
    const d = await this.call("GET", "/environments", undefined, "list Boat environments");
    return (d.environments ?? []) as SandboxEnvironment[];
  }

  /** Create a Boat sandbox environment; starts with safeForThirdParties on by default (needs `environment.write`). */
  async createEnvironment(name: string, safeForThirdParties = true): Promise<SandboxEnvironment> {
    const d = await this.call("POST", "/environments", { name, safeForThirdParties }, `create Boat environment ${name}`);
    const list = (d.environments ?? []) as SandboxEnvironment[];
    const match = list.find((e) => e.name === name) ?? (d.environment as SandboxEnvironment | undefined);
    if (!match?.id) throw new Error(`create Boat environment ${name}: environment missing from response`);
    return match;
  }

  /** Update a Boat sandbox environment (needs `environment.write`, plus `network.write` when setting `network`). */
  async updateEnvironment(
    id: string,
    body: { safeForThirdParties?: boolean; proxyAiCredentials?: boolean; credentialProfileId?: string | null; network?: NetworkPolicy | null },
  ): Promise<SandboxEnvironment> {
    const d = await this.call("PUT", `/environments/${encodeURIComponent(id)}`, body, `update Boat environment ${id}`);
    return (d.environment ?? d) as SandboxEnvironment;
  }

  /** Read a sandbox's network policy. */
  async getNetworkPolicy(id: string): Promise<NetworkPolicy & { status?: string; apiBound?: boolean | null }> {
    const d = await this.call("GET", `/sandboxes/${id}/network`, undefined, `read network policy for ${id}`);
    return (d.network ?? d) as NetworkPolicy & { status?: string; apiBound?: boolean | null };
  }

  /** Replace a sandbox's outbound/inbound network policy (needs `network.write`). */
  async setNetworkPolicy(id: string, policy: NetworkPolicy): Promise<void> {
    await this.call("PUT", `/sandboxes/${id}/network`, policy, `set network policy on ${id}`);
  }

  /** Create a scoped, expiring Boat API key (needs `account.admin`). */
  async createScopedApiKey(req: ScopedApiKeyRequest): Promise<ScopedApiKey> {
    const d = await this.call("POST", "/api-keys/scoped", req, `create scoped Boat key${req.name ? ` ${req.name}` : ""}`);
    const meta = d.apiKey ?? d;
    if (!d.secret) throw new Error("create scoped Boat key: response held no secret");
    return { id: String(meta.id ?? ""), name: String(meta.name ?? req.name ?? ""), secret: String(d.secret), expiresAt: meta.expiresAt ?? null };
  }

  /** Revoke a Boat API key by id (needs `account.admin`). */
  async revokeApiKey(id: string): Promise<void> {
    await this.call("DELETE", `/api-keys/${encodeURIComponent(id)}`, undefined, `revoke Boat key ${id}`);
  }

  async prompt(id: string, req: PromptRequest): Promise<PromptRun> {
    const d = await this.call("POST", `/sandboxes/${id}/prompt`, req, `prompt boat ${id}`);
    const run = d.promptRun ?? {};
    return {
      promptId: String(d.promptId ?? run.promptId ?? run.id),
      conversationId: String(d.conversationId ?? run.conversationId),
      status: String(d.status ?? run.status ?? "queued"),
      done: Boolean(run.done),
    };
  }

  async promptStatus(id: string, promptId: string): Promise<PromptRun> {
    const d = await this.call("GET", `/sandboxes/${id}/prompts/${promptId}`);
    const run = d.promptRun ?? d;
    return { promptId: String(run.promptId ?? run.id), conversationId: String(run.conversationId), status: String(run.status), done: Boolean(run.done) };
  }

  async steer(id: string, message: string, conversation?: string): Promise<{ status: string }> {
    const d = await this.call("POST", `/sandboxes/${id}/steer`, { message, ...(conversation ? { conversation } : {}) }, `steer boat ${id}`);
    return { status: String(d.status ?? "steered") };
  }

  async interrupt(id: string, conversation?: string): Promise<void> {
    await this.call("POST", `/sandboxes/${id}/interrupt`, conversation ? { conversation } : {});
  }

  async exec(id: string, command: string, timeoutSeconds = 120): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const d = await this.call("POST", `/sandboxes/${id}/commands`, { command, timeoutSeconds }, `run a command on boat ${id}`);
    return { exitCode: Number(d.exitCode ?? -1), stdout: String(d.stdout ?? ""), stderr: String(d.stderr ?? "") };
  }

  /**
   * Puts a file of any size on a boat. A create's inline `files` are capped at 256 KB in total, so a
   * bigger file goes this way: Boat hands out an upload URL for the path
   * (`POST /sandboxes/{id}/files/upload-url`) and the bytes are PUT there. The URL carries its own
   * grant, so the Boat key is not sent with the bytes.
   */
  async uploadFile(id: string, path: string, content: string): Promise<void> {
    const grant = await this.uploadUrl(id, path);
    let res: Response;
    try {
      res = await this.fetchImpl(grant.url, { method: grant.method, headers: grant.headers, body: new TextEncoder().encode(content) });
    } catch (e) {
      throw new Error(`upload ${path} to boat ${id}: ${(e as Error).message}`);
    }
    if (!res.ok) throw new BoatError(res.status, await res.text().catch(() => ""), `upload ${path} to boat ${id}`);
  }

  /**
   * Where to send a file for a path on a boat (`POST /sandboxes/{id}/files/upload-url`): an absolute URL
   * carrying its own grant, and the method and headers to send the bytes with. Whoever holds it can put
   * that one file there without the Boat key, so it is a secret until it is used.
   */
  async uploadUrl(id: string, path: string): Promise<{ url: string; method: string; headers: Record<string, string> }> {
    const d = await this.call("POST", `/sandboxes/${id}/files/upload-url`, { path }, `get an upload URL for ${path} on boat ${id}`);
    const url = typeof d.url === "string" ? d.url : typeof d.uploadUrl === "string" ? d.uploadUrl : "";
    if (!url) throw new Error(`upload ${path} to boat ${id}: Boat's answer to files/upload-url has no url (keys: ${Object.keys(d).join(", ") || "none"})`);
    return {
      url: new URL(url, this.apiUrl + "/").toString(),
      method: typeof d.method === "string" ? d.method : "PUT",
      headers: d.headers && typeof d.headers === "object" ? d.headers : {},
    };
  }

  async desktopUrl(id: string): Promise<string> {
    const d = await this.call("POST", `/sandboxes/${id}/desktop`, {});
    return String(d.url ?? d.desktopUrl ?? "");
  }

  /** Machine time and cost for one sandbox, over its life or a `[since, until]` window. Works after it stops too. */
  async sandboxUsage(id: string, opts: { since?: string; until?: string } = {}): Promise<SandboxUsage> {
    const q = new URLSearchParams();
    if (opts.since) q.set("since", opts.since);
    if (opts.until) q.set("until", opts.until);
    const qs = q.size ? `?${q}` : "";
    const d = await this.call("GET", `/sandboxes/${id}/usage${qs}`, undefined, `read usage of boat ${id}`);
    return {
      sandboxId: String(d.sandboxId ?? id),
      sandboxType: String(d.sandboxType ?? "default"),
      billingMultiplier: Number(d.billingMultiplier ?? 1),
      since: String(d.since ?? ""),
      until: String(d.until ?? ""),
      seconds: Number(d.seconds ?? 0),
      dollars: Number(d.dollars ?? 0),
      secondsPerDollar: Number(d.secondsPerDollar ?? 100_000),
      running: Boolean(d.running),
    };
  }

  /** Proxied AI usage for one sandbox, per UTC day, credential and model. */
  async sandboxAiUsage(id: string, days = 30): Promise<SandboxAiUsage> {
    const q = new URLSearchParams({ days: String(Math.max(1, Math.min(365, Math.round(days)))) });
    const d = await this.call("GET", `/sandboxes/${id}/ai-usage?${q}`, undefined, `read AI usage of boat ${id}`);
    return {
      sandboxId: String(d.sandboxId ?? id),
      blocked: Boolean(d.blocked),
      proxied: Boolean(d.proxied),
      credentialProfileId: d.credentialProfileId ?? null,
      since: String(d.since ?? ""),
      usage: Array.isArray(d.usage) ? d.usage.map(normalizeAiRow) : [],
      totals: normalizeAiTotals(d.totals),
      dollars: Number(d.dollars ?? 0),
    };
  }

  /** Proxied AI usage across all sandboxes of the wallet in scope, per UTC day, credential and model. */
  async aiUsage(opts: { days?: number; profile?: string } = {}): Promise<AccountAiUsage> {
    const q = new URLSearchParams();
    if (opts.days !== undefined) q.set("days", String(Math.max(1, Math.min(365, Math.round(opts.days)))));
    if (opts.profile) q.set("profile", opts.profile);
    const qs = q.size ? `?${q}` : "";
    const d = await this.call("GET", `/ai-usage${qs}`, undefined, "read account AI usage");
    return {
      accountId: d.accountId ?? null,
      profileId: d.profileId ?? null,
      since: String(d.since ?? ""),
      sandboxes: Array.isArray(d.sandboxes)
        ? d.sandboxes.map((s: any) => ({
            sandboxId: s.sandboxId ?? null,
            name: s.name ?? null,
            blocked: Boolean(s.blocked),
            usage: Array.isArray(s.usage) ? s.usage.map(normalizeAiRow) : [],
            totals: normalizeAiTotals(s.totals),
            dollars: Number(s.dollars ?? 0),
          }))
        : [],
      usage: Array.isArray(d.usage) ? d.usage.map(normalizeAiRow) : [],
      totals: normalizeAiTotals(d.totals),
      dollars: Number(d.dollars ?? 0),
    };
  }

  /** Exposes a port inside a sandbox on a stable HTTPS URL (token-gated by default). Idempotent. */
  async hostPort(id: string, req: HostPortRequest): Promise<HostPortResponse> {
    const d = await this.call("POST", `/sandboxes/${id}/host`, req, `host port ${req.port} on boat ${id}`);
    return {
      port: Number(d.port ?? req.port),
      url: String(d.url ?? ""),
      access: d.access ? String(d.access) : undefined,
      isProtected: d.isProtected === undefined ? undefined : Boolean(d.isProtected),
      localhost: d.localhost === undefined ? undefined : Boolean(d.localhost),
    };
  }

  /** The conversations on a boat, and whether a turn is running in each. */
  async conversations(id: string, requireComplete = false): Promise<ConversationInfo[]> {
    const d = await this.call("GET", `/sandboxes/${id}/conversations`, undefined, `list conversations of boat ${id}`);
    // A best-effort display may treat missing data as idle. A restart must not.
    if (requireComplete) {
      const complete = Array.isArray(d.conversations) && !d.pageInfo?.hasMore &&
        d.conversations.every((c: any) => c?.id && typeof c.running === "boolean");
      if (!complete) throw new Error("cannot confirm the boat is idle: incomplete conversation list");
    }
    return ((d.conversations ?? []) as any[]).map((c) => ({ id: String(c.id), running: Boolean(c.running), prompts: Number(c.prompts ?? 0) }));
  }

  /** The newest `limit` events (at most 100), oldest first. */
  async recentEvents(id: string, conversation?: string, limit = 50): Promise<AgentEvent[]> {
    const q = new URLSearchParams({ sort: "desc", limit: String(Math.max(1, Math.min(100, limit))) });
    if (conversation) q.set("conversation", conversation);
    const d = await this.call("GET", `/sandboxes/${id}/events?${q}`);
    return ((d.events ?? []) as Record<string, any>[]).map(normalizeEvent).reverse();
  }

  /** The conversation's newest prompt event, looking back through at most `pages` pages of 100 events. */
  async latestPrompt(id: string, conversation?: string, pages = 5): Promise<Extract<AgentEvent, { kind: "prompt" }> | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < pages; page++) {
      const q = new URLSearchParams({ sort: "desc", limit: "100" });
      if (conversation) q.set("conversation", conversation);
      if (cursor) q.set("cursor", cursor);
      const d = await this.call("GET", `/sandboxes/${id}/events?${q}`);
      const found = ((d.events ?? []) as Record<string, any>[]).find((e) => e.type === "prompt");
      if (found) return normalizeEvent(found) as Extract<AgentEvent, { kind: "prompt" }>;
      if (!d.pageInfo?.hasMore || !d.pageInfo.nextCursor) return undefined;
      cursor = String(d.pageInfo.nextCursor);
    }
    return undefined;
  }

  /** Past events, oldest first. */
  async events(id: string, conversation?: string): Promise<AgentEvent[]> {
    const out: AgentEvent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const q = new URLSearchParams({ sort: "asc" });
      if (conversation) q.set("conversation", conversation);
      if (cursor) q.set("cursor", cursor);
      const d = await this.call("GET", `/sandboxes/${id}/events?${q}`);
      const batch = (d.events ?? []) as Record<string, any>[];
      out.push(...batch.map(normalizeEvent));
      if (batch.length < 100) break;
      const last = batch.at(-1)!;
      cursor = Buffer.from(`${last.timestamp}:${last.id}`).toString("base64url");
    }
    return out;
  }

  /**
   * Live events until the prompt is done (when promptId is given) or the signal aborts.
   * A stream Boat fails, closes early or cannot open for now says so with a `lost`
   * event and is reopened from its cursor after a pause, for as long as the prompt
   * runs; a prompt found done meanwhile ends the stream with that status.
   */
  async *stream(id: string, opts: { promptId?: string; conversation?: string; cursor?: string; signal?: AbortSignal } = {}): AsyncGenerator<AgentEvent> {
    let cursor = opts.cursor;
    let misses = 0;
    for (;;) {
      const q = new URLSearchParams();
      if (opts.promptId) q.set("promptId", opts.promptId);
      if (opts.conversation) q.set("conversation", opts.conversation);
      if (cursor) q.set("cursor", cursor);
      let reconnect = false;
      let lost: string | undefined;
      try {
        const res = await this.fetchImpl(`${this.apiUrl}/sandboxes/${id}/events/stream?${q}`, {
          headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/x-ndjson" },
          signal: opts.signal,
        });
        if (!res.ok || !res.body) {
          const refused = new BoatError(res.status, await res.text(), `stream boat ${id}`);
          if (!isTransient(refused)) throw refused;
          lost = refused.message;
        } else {
          const decoder = new TextDecoder();
          let buffer = "";
          read: for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              const parsed = parseStreamLine(line);
              if (parsed.cursor) cursor = parsed.cursor;
              if (parsed.reconnect) reconnect = true;
              if (parsed.lost !== undefined) {
                lost = parsed.lost;
                break read;
              }
              if (parsed.event) {
                misses = 0;
                yield parsed.event;
                if (parsed.event.kind === "done" && opts.promptId) return;
              }
            }
          }
          if (lost === undefined && !reconnect && opts.promptId) lost = "the stream closed before the turn ended";
        }
      } catch (e) {
        if (opts.signal?.aborted || !isTransient(e)) throw e;
        lost = (e as Error).message;
      }
      if (opts.signal?.aborted) return;
      if (lost === undefined) continue;
      yield { kind: "lost", message: lost };
      await this.sleep(STREAM_REOPEN_MS[Math.min(misses++, STREAM_REOPEN_MS.length - 1)], opts.signal);
      if (opts.signal?.aborted) return;
      if (!opts.promptId) continue;
      // The turn may have ended while nothing was listening; only its status can say so now.
      const run = await this.promptStatus(id, opts.promptId).catch((e) => {
        if (!isTransient(e)) throw e;
        return undefined;
      });
      if (run?.done) {
        yield { kind: "done", status: run.status, promptId: run.promptId, conversationId: run.conversationId };
        return;
      }
    }
  }
}
