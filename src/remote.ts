// Authenticated HTTP client for driving a cloud Flotilla instance (`flotilla --remote ...`).
import { createHmac } from "node:crypto";
import type { CompactArgs } from "./compaction.ts";
import type { Config } from "./config.ts";
import type { CoordinatorCloud, ImageAttachment } from "./coordinator.ts";
import { loadEnv, resolveSecret } from "./env.ts";
import type { BoatInfo } from "./fleet.ts";
import { PageOnlyError } from "./page-only.ts";
import type { RoutingAsk, RoutingDecision } from "./routing.ts";
import type { SimulatorUi } from "./simulators.ts";
import type { UsageReport } from "./usage/tracker.ts";
import type { NewOpenItem, OpenItem } from "./open.ts";
import type { WorkItem } from "./work.ts";

export interface RemoteTarget {
  url: string;
  /** The page's access token; a page on this machine started without one takes none. */
  authToken?: string;
  hostToken?: string;
}

/**
 * The token of a link that can only view the work tree (`flotilla cloud open --read-only`): made from the
 * page's access token, so the page knows it without being told and a new access token makes a new one.
 * It signs a browser in to `/tree` and `/api/tree` and nothing else, so it can be shared where the access
 * token cannot.
 */
export function treeViewToken(authToken: string): string {
  return createHmac("sha256", authToken).update("flotilla-tree-view-v1").digest("base64url");
}

/** One event of a coordinator's chat, as the page streams it (src/ui/server.ts ChatEvent). */
export type RemoteChatEvent = { seq: number; kind: string; text?: string; name?: string; input?: unknown; message?: string; from?: string; busy?: boolean; tone?: string; midTurn?: boolean };

export interface RemoteCoordinator {
  id: string;
  name: string;
  goal: { text: string; met?: boolean; setAt: number; metAt?: number } | null;
  busy: boolean;
  mode?: "local" | "cloud";
  starting?: boolean;
  error?: string;
  cloud?: CoordinatorCloud;
  ended?: boolean;
  restartCommand?: string;
  /** True while the person's pause holds (`flotilla pause`). */
  paused?: boolean;
  /** True once the person retired it (`flotilla retire`): the work tree leaves it out. */
  retired?: boolean;
  account: string | null;
}

/** One of a paused coordinator's boats, as `flotilla pause` left it. */
export interface RemoteHeldBoat {
  name: string;
  interrupted: boolean;
  keptUntil?: string;
  error?: string;
}

/** What `POST /api/coordinators` takes: a local coordinator runs in the page's process; a cloud one on its own boat. */
export interface RemoteCoordinatorRequest {
  mode: "local" | "cloud";
  name?: string;
  /** A local coordinator's one account. */
  account?: string;
  /** A cloud coordinator's accounts, and the boat it runs on. */
  accounts?: string[];
  agent?: string;
  harness?: string;
  model?: string;
  effort?: string;
  type?: string;
  ttl_minutes?: number;
}

export type RemoteCreatedCoordinator = RemoteCoordinator;
export type RemoteRestartRequest = Pick<RemoteCoordinatorRequest, "accounts" | "ttl_minutes"> & { sync?: boolean };
export type RemoteRestartResult =
  | { restarting: RemoteCoordinator }
  | { restarted: RemoteCoordinator; warnings?: string[] }
  | { recovered: RemoteCoordinator; message: string };

export interface RemoteLaunchResult {
  routing?: RoutingDecision;
  boat: string;
  id: string;
  state: string;
  harness: string;
  model?: string;
  effort?: string;
  accounts: string[];
  sims?: string[];
  network?: string;
  prompt_id?: string;
  warnings?: string[];
}

/** The page's open queue as `GET /api/open` gives it: the items, the open counts, and each coordinator's name by id. */
export interface RemoteOpenList {
  items: OpenItem[];
  counts: { rulings: number; followups: number; overdue: number };
  coordinators: Record<string, string>;
}

/**
 * What approving or answering an item did: the item (now done), and the coordinator woken with the answer
 * (`busy`: it was working when the answer came; `joined`: the answer went into that turn).
 */
export interface RemoteOpenAnswer {
  item: OpenItem;
  coordinator: { id: string; name: string; busy: boolean };
  seq?: number;
  joined?: boolean;
}

export class RemoteError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Resolves whether this CLI invocation should target the configured cloud home boat. */
export function isRemoteSelected(
  config: Pick<Config, "cloud">,
  opts: { remote?: boolean; local?: boolean; env?: Record<string, string | undefined> } = {},
): boolean {
  if (opts.local) return false;
  if (opts.remote) return true;
  const env = opts.env ?? process.env;
  const envFlag = (env.FLOTILLA_REMOTE ?? "").trim().toLowerCase();
  if (envFlag === "1" || envFlag === "true" || envFlag === "yes") return true;
  if (envFlag === "0" || envFlag === "false" || envFlag === "no") return false;
  return Boolean(config.cloud?.defaultRemote);
}

/** The cloud home boat `flotilla cloud up` saved in this config (a stopped one counts: it resumes), or undefined. */
export function configuredHomeBoat(config: Pick<Config, "cloud">): { name?: string; url?: string } | undefined {
  const cloud = config.cloud;
  // `flotilla cloud use local` alone writes `cloud: { defaultRemote: false }`: that is no home boat.
  if (!cloud?.sandboxId && !cloud?.url) return undefined;
  return { ...(cloud.name ? { name: cloud.name } : {}), ...(cloud.url ? { url: cloud.url } : {}) };
}

/**
 * Why `flotilla up`, `flotilla ui` or `flotilla launch` must not start on this machine, or
 * undefined when it may. With a cloud home boat configured, a local page would run a second set
 * of coordinators and check-ins beside the home boat's, and a local launch would put boats outside
 * it, so neither starts unless `--local` is passed. The home boat itself never refuses.
 */
export function localStartRefusal(
  config: Pick<Config, "cloud">,
  command: "up" | "ui" | "launch",
  opts: { local?: boolean; env?: Record<string, string | undefined> } = {},
): string | undefined {
  if (opts.local) return undefined;
  const env = opts.env ?? process.env;
  if (env.FLOTILLA_CLOUD_HOME === "1") return undefined;
  const home = configuredHomeBoat(config);
  if (!home) return undefined;
  const which = [home.name, home.url].filter(Boolean).join(" at ");
  const lead = `a cloud home boat is configured${which ? ` (${which})` : ""}; its coordinators and check-ins run there`;
  const steps: [string, string][] =
    command === "launch"
      ? [
          ["Launch on the home boat:", "flotilla --remote launch …"],
          ["Make the home boat the default:", "flotilla cloud use remote"],
          ["Launch from this machine anyway:", "flotilla launch --local …"],
        ]
      : [
          ["Open the home boat's page:", `flotilla ${command} --remote   (or flotilla cloud open)`],
          ["Make the home boat the default:", "flotilla cloud use remote"],
          ["Start on this machine anyway:", `flotilla ${command} --local`],
        ];
  const what = command === "launch" ? "start boats from this machine" : "start a second page and coordinator on this machine";
  return `${lead}, so \`flotilla ${command}\` does not ${what}.\n` + steps.map(([label, cmd]) => `  ${label.padEnd(33)}${cmd}`).join("\n");
}

/** Resolves the cloud URL and stored auth/host tokens for remote CLI calls, or returns undefined in local mode. */
export function resolveRemoteTarget(
  config: Pick<Config, "cloud" | "envFiles">,
  opts: { remote?: boolean; local?: boolean; env?: Record<string, string | undefined> } = {},
): RemoteTarget | undefined {
  if (!isRemoteSelected(config, opts)) return undefined;
  const env = opts.env ?? process.env;
  const loaded = loadEnv(config.envFiles, env);
  const url = (env.FLOTILLA_REMOTE_URL?.trim() || config.cloud?.url?.trim() || "").replace(/\/+$/, "");
  if (!url) {
    throw new Error("no cloud Flotilla instance is configured; run `flotilla cloud up` first");
  }
  const authToken =
    env.FLOTILLA_AUTH_TOKEN?.trim() ||
    (config.cloud?.authToken ? resolveSecret(config.cloud.authToken, loaded).trim() : "");
  if (!authToken) {
    throw new Error("cloud access token is missing; run `flotilla cloud up` to reconnect");
  }
  let hostToken = env.FLOTILLA_HOST_TOKEN?.trim() || undefined;
  if (!hostToken && config.cloud?.hostToken) {
    try {
      hostToken = resolveSecret(config.cloud.hostToken, loaded).trim() || undefined;
    } catch {
      // Optional Boat edge cookie; omit if not stored.
    }
  }
  return { url, authToken, ...(hostToken ? { hostToken } : {}) };
}

export class RemoteClient {
  readonly url: string;
  private authToken: string | undefined;
  private hostToken: string | undefined;
  private fetchImpl: typeof fetch;

  constructor(target: RemoteTarget, fetchImpl: typeof fetch = fetch) {
    this.url = target.url.replace(/\/+$/, "");
    this.authToken = target.authToken;
    this.hostToken = target.hostToken;
    this.fetchImpl = fetchImpl;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.authToken) headers.authorization = `Bearer ${this.authToken}`;
    if (this.hostToken) headers.cookie = `_port_auth=${this.hostToken}`;
    return headers;
  }

  private async call<T = any>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    const headers = this.headers();
    if (method !== "GET") headers["x-flotilla"] = "1";
    if (method === "POST") headers["content-type"] = "application/json";
    const res = await this.fetchImpl(this.url + path, {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const text = await res.text();
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text.slice(0, 200) || res.statusText };
    }
    if (!res.ok) {
      if (res.status === 409 && parsed?.code === PageOnlyError.code) throw new PageOnlyError();
      if (res.status === 401) {
        throw new RemoteError(401, `cloud Flotilla rejected the access token (${parsed.error ?? "unauthorized"}); run \`flotilla cloud status\` or \`flotilla cloud up\``);
      }
      throw new RemoteError(res.status, String(parsed.error ?? `${method} ${path}: HTTP ${res.status}`));
    }
    return parsed as T;
  }

  list(): Promise<BoatInfo[]> {
    return this.call("GET", "/api/boats");
  }

  coordinators(): Promise<{ coordinators: RemoteCoordinator[]; choices: unknown[] }> {
    return this.call("GET", "/api/coordinators");
  }

  /** Makes a coordinator on the page; a cloud one's boat goes on starting after this returns. */
  async createCoordinator(req: RemoteCoordinatorRequest): Promise<{ created: RemoteCreatedCoordinator; warnings?: string[] }> {
    const { created, warnings } = await this.call<{ created: RemoteCreatedCoordinator; warnings?: string[] }>("POST", "/api/coordinators", req);
    return { created, ...(warnings?.length ? { warnings } : {}) };
  }

  /** The single coordinator view, including launch progress and any startup error. */
  coordinatorView(id: string): Promise<RemoteCoordinator> {
    return this.call("GET", `/api/coordinators/${encodeURIComponent(id)}/account`);
  }

  restartCoordinator(id: string, req: RemoteRestartRequest): Promise<RemoteRestartResult> {
    return this.call("POST", `/api/coordinators/${encodeURIComponent(id)}/restart`, req);
  }

  /** The coordinator a person names: by its id, else by its name (any case); an error naming them all when none or several match. */
  async findCoordinator(ref: string): Promise<RemoteCoordinator> {
    const { coordinators } = await this.coordinators();
    const byId = coordinators.find((c) => c.id === ref);
    if (byId) return byId;
    const byName = coordinators.filter((c) => c.name.toLowerCase() === ref.trim().toLowerCase());
    if (byName.length === 1) return byName[0];
    const known = coordinators.map((c) => `${c.id} (${c.name})`).join(", ") || "none";
    throw new Error(byName.length ? `${byName.length} coordinators are named ${ref}; name one by its id: ${known}` : `no coordinator ${ref}; the coordinators are ${known}`);
  }

  /**
   * Writes to a coordinator. `seq` is the number of the person's message in the chat, and `joined` says it
   * went into the turn that was running rather than waiting for its own.
   */
  askCoordinator(id: string, text: string, images?: ImageAttachment[]): Promise<{ queued: boolean; id: string; name: string; busy: boolean; seq?: number; joined?: boolean }> {
    return this.call("POST", `/api/coordinators/${encodeURIComponent(id)}/ask`, {
      text,
      ...(images?.length ? { images } : {}),
    });
  }

  /** Pauses a coordinator and its boats where they stand: nothing is stopped, so nothing is lost. */
  pauseCoordinator(id: string): Promise<RemoteCoordinator & { boats: RemoteHeldBoat[] }> {
    return this.call("POST", `/api/coordinators/${encodeURIComponent(id)}/pause`, {});
  }

  /** Lifts a coordinator's pause; `resumed` is false when it was not paused. */
  resumeCoordinator(id: string): Promise<RemoteCoordinator & { resumed: boolean }> {
    return this.call("POST", `/api/coordinators/${encodeURIComponent(id)}/resume`, {});
  }

  /** Retires a coordinator (the tree leaves it and its items out) or brings it back; `changed` is false when it already was. */
  retireCoordinator(id: string, retire: boolean): Promise<RemoteCoordinator & { changed: boolean }> {
    return this.call("POST", `/api/coordinators/${encodeURIComponent(id)}/${retire ? "retire" : "unretire"}`, {});
  }

  /** A coordinator's chat so far (after `since`), and whether a turn is running. */
  coordinatorHistory(id: string, since = 0): Promise<{ events: RemoteChatEvent[]; busy: boolean; id: string; name: string }> {
    return this.call("GET", `/api/coordinators/${encodeURIComponent(id)}/history${since ? `?since=${encodeURIComponent(String(since))}` : ""}`);
  }

  /**
   * Reads a coordinator's chat as it happens, from after `since`: each event goes to `onEvent`, and the
   * stream is closed once `onEvent` returns true (as when the turn it waits on has ended) or `signal` aborts.
   */
  async followCoordinator(id: string, since: number, onEvent: (e: RemoteChatEvent) => boolean | void, signal?: AbortSignal): Promise<void> {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const res = await this.fetchImpl(`${this.url}/api/coordinators/${encodeURIComponent(id)}/stream?since=${encodeURIComponent(String(since))}`, {
        method: "GET",
        headers: { ...this.headers(), accept: "text/event-stream" },
        signal: ctl.signal,
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        let error = text.slice(0, 200) || res.statusText;
        try {
          error = JSON.parse(text).error ?? error;
        } catch {
          // Not JSON: the text says what went wrong.
        }
        throw new RemoteError(res.status, res.status === 401 ? `cloud Flotilla rejected the access token (${error}); run \`flotilla cloud status\` or \`flotilla cloud up\`` : String(error));
      }
      const decoder = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let end: number;
        while ((end = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, end);
          buf = buf.slice(end + 2);
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).replace(/^ /, ""))
            .join("\n");
          if (!data) continue;
          let event: RemoteChatEvent;
          try {
            event = JSON.parse(data) as RemoteChatEvent;
          } catch {
            continue;
          }
          if (onEvent(event) === true) return;
        }
      }
      throw new Error("the coordinator's chat stream ended before the turn did");
    } catch (e) {
      if (ctl.signal.aborted) return;
      throw e;
    } finally {
      signal?.removeEventListener("abort", abort);
      ctl.abort();
    }
  }

  async coordinatorImage(id: string, imageId: string): Promise<{ mediaType: string; bytes: Buffer }> {
    const res = await this.fetchImpl(`${this.url}/api/coordinators/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}`, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new RemoteError(res.status, `GET coordinator image: HTTP ${res.status}`);
    }
    return {
      mediaType: res.headers.get("content-type") ?? "application/octet-stream",
      bytes: Buffer.from(await res.arrayBuffer()),
    };
  }

  launch(req: CompactArgs & Pick<RoutingAsk, "boatType" | "assessment" | "escalate"> & {
    name?: string;
    item?: string;
    agent?: string;
    harness?: string;
    model?: string;
    effort?: string;
    accounts?: string[];
    sims?: string[];
    pack?: string;
    type?: string;
    ttl_minutes?: number;
    task?: string;
    coordinator?: string;
    network?: "allow" | "open" | "deny";
    network_allow?: string[];
    allow_env_files?: boolean;
  }): Promise<RemoteLaunchResult> {
    return this.call("POST", "/api/boats", { ...req, sync: true });
  }

  prompt(name: string, text: string, opts: { fresh?: boolean } = {}): Promise<{ prompt_id: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/prompt`, { text, ...(opts.fresh ? { fresh: true } : {}) });
  }

  tell(name: string, text: string): Promise<{ delivered: string; prompt_id?: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/tell`, { text });
  }

  async read(name: string, last?: number): Promise<string> {
    const q = last ? `?last=${encodeURIComponent(String(last))}` : "";
    const r = await this.call<{ text: string }>("GET", `/api/boats/${encodeURIComponent(name)}/read${q}`);
    return r.text;
  }

  interrupt(name: string): Promise<{ interrupted: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/interrupt`, {});
  }

  exec(name: string, command: string, timeoutSeconds?: number): Promise<{ exit_code: number; stdout: string; stderr: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/exec`, { command, ...(timeoutSeconds ? { timeout_seconds: timeoutSeconds } : {}) });
  }

  wait(name: string, promptId: string, timeoutSeconds?: number): Promise<{ status: string; text: string; error?: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/wait`, { prompt_id: promptId, ...(timeoutSeconds ? { timeout_seconds: timeoutSeconds } : {}) });
  }

  stop(name: string): Promise<{ stopped: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/stop`, {});
  }

  compaction(name: string, args: CompactArgs): Promise<{ boat: string; note: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/compaction`, args);
  }

  extend(name: string, minutes?: number): Promise<{ boat: string; expiresAt: string; ttlSeconds: number; capped: boolean; note?: string }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/extend`, minutes !== undefined ? { minutes } : {});
  }

  setNetwork(name: string, mode: "allow" | "open" | "deny", allow: string[] = []): Promise<{ boat: string; network: unknown }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/network`, { mode, allow });
  }

  async simulatorUis(name: string): Promise<SimulatorUi[]> {
    const r = await this.call<{ simulators: SimulatorUi[] }>("GET", `/api/boats/${encodeURIComponent(name)}/simulators`);
    return r.simulators ?? [];
  }

  pushCiStatus(): Promise<Pick<Config, "pushCi" | "home"> & { ready: boolean }> {
    return this.call("GET", "/api/options/push-ci");
  }

  setPushCi(change: { enabled: boolean; boat?: string; coordinator?: string }): Promise<{ note: string }> {
    return this.call("POST", "/api/options/push-ci", change);
  }

  options(): Promise<unknown> {
    return this.call("GET", "/api/options");
  }

  /** The work items the page keeps (on a home box, the home box's). */
  async work(filter: { coordinator?: string; state?: string } = {}): Promise<WorkItem[]> {
    const q = new URLSearchParams();
    if (filter.coordinator) q.set("coordinator", filter.coordinator);
    if (filter.state) q.set("state", filter.state);
    const r = await this.call<{ items: WorkItem[] }>("GET", `/api/work${q.size ? `?${q}` : ""}`);
    return r.items ?? [];
  }

  async addWork(items: { title: string; group?: string; goal?: string; notes?: string; coordinator?: string; state?: string }[]): Promise<WorkItem[]> {
    const r = await this.call<{ items: WorkItem[] }>("POST", "/api/work", { items });
    return r.items ?? [];
  }

  updateWork(id: string, change: { title?: string; group?: string; goal?: string; notes?: string; state?: string }): Promise<WorkItem> {
    return this.call("POST", `/api/work/${encodeURIComponent(id)}`, change);
  }

  removeWork(id: string): Promise<{ removed: string }> {
    return this.call("DELETE", `/api/work/${encodeURIComponent(id)}`);
  }

  /** Puts a boat on a work item, as `flotilla work attach` does on the page's machine. */
  attachWork(id: string, boat: string): Promise<{ item: WorkItem; boat: string; from?: string }> {
    return this.call("POST", `/api/work/${encodeURIComponent(id)}/attach`, { boat });
  }

  /** The open queue (src/open.ts): open items by default; `all` for every status. */
  openItems(filter: { status?: string; coordinator?: string } = {}): Promise<RemoteOpenList> {
    const q = new URLSearchParams();
    if (filter.status) q.set("status", filter.status);
    if (filter.coordinator) q.set("coordinator", filter.coordinator);
    return this.call("GET", `/api/open${q.size ? `?${q}` : ""}`);
  }

  /** Records an item for a coordinator of the page's, as its open_add would; the same coordinator, kind and title is the same item. */
  addOpen(item: NewOpenItem): Promise<{ item: OpenItem; existing: boolean }> {
    return this.call("POST", "/api/open", item);
  }

  /** Approves an item's recommendation: it is done, and its coordinator is woken with "Approved: <recommendation>". */
  approveOpen(id: string): Promise<RemoteOpenAnswer> {
    return this.call("POST", `/api/open/${encodeURIComponent(id)}/approve`, {});
  }

  /** Answers an item in the person's own words: it is done, and its coordinator is woken with the answer. */
  replyOpen(id: string, text: string): Promise<RemoteOpenAnswer> {
    return this.call("POST", `/api/open/${encodeURIComponent(id)}/reply`, { text });
  }

  /** Hides an item until `until` (a duration such as 4h, or an ISO time); it is open again after. */
  snoozeOpen(id: string, until: string): Promise<{ item: OpenItem }> {
    return this.call("POST", `/api/open/${encodeURIComponent(id)}/snooze`, { until });
  }

  /** Closes an item without waking its coordinator. */
  dismissOpen(id: string, reason?: string): Promise<{ item: OpenItem }> {
    return this.call("POST", `/api/open/${encodeURIComponent(id)}/dismiss`, reason ? { reason } : {});
  }

  /** The work tree (src/tree.ts), as the cloud page draws it. */
  tree(): Promise<import("./tree.ts").Tree> {
    return this.call("GET", "/api/tree");
  }

  usage(days?: number, fresh = true): Promise<UsageReport & { tracked: boolean }> {
    const q = days ? `?days=${encodeURIComponent(String(days))}` : "";
    return this.call(fresh ? "POST" : "GET", `/api/usage${q}`, fresh ? {} : undefined);
  }

  setup(): Promise<{ ok: boolean; steps?: unknown[] }> {
    return this.call("GET", "/api/setup");
  }

  relayStatus(): Promise<{ up: boolean; mode?: "mailbox" | "relay"; url?: string; agents?: string[] }> {
    return this.call("GET", "/api/relay/status");
  }
}
