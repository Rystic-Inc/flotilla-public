// Authenticated HTTP client for driving a cloud Flotilla instance (`flotilla --remote ...`).
import type { Config } from "./config.ts";
import type { ImageAttachment } from "./coordinator.ts";
import { loadEnv, resolveSecret } from "./env.ts";
import type { BoatInfo } from "./fleet.ts";
import type { SimulatorUi } from "./simulators.ts";
import type { UsageReport } from "./usage/tracker.ts";

export interface RemoteTarget {
  url: string;
  authToken: string;
  hostToken?: string;
}

export interface RemoteLaunchResult {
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
  private authToken: string;
  private hostToken: string | undefined;
  private fetchImpl: typeof fetch;

  constructor(target: RemoteTarget, fetchImpl: typeof fetch = fetch) {
    this.url = target.url.replace(/\/+$/, "");
    this.authToken = target.authToken;
    this.hostToken = target.hostToken;
    this.fetchImpl = fetchImpl;
  }

  private async call<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.authToken}`,
    };
    if (this.hostToken) headers.cookie = `_port_auth=${this.hostToken}`;
    if (method === "POST") {
      headers["x-flotilla"] = "1";
      headers["content-type"] = "application/json";
    }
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

  coordinators(): Promise<{ coordinators: { id: string; name: string; goal: { text: string; met?: boolean; setAt: number; metAt?: number } | null; busy: boolean; account: string | null }[]; choices: unknown[] }> {
    return this.call("GET", "/api/coordinators");
  }

  askCoordinator(id: string, text: string, images?: ImageAttachment[]): Promise<{ queued: boolean; id: string; name: string; busy: boolean }> {
    return this.call("POST", `/api/coordinators/${encodeURIComponent(id)}/ask`, {
      text,
      ...(images?.length ? { images } : {}),
    });
  }

  async coordinatorImage(id: string, imageId: string): Promise<{ mediaType: string; bytes: Buffer }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.authToken}` };
    if (this.hostToken) headers.cookie = `_port_auth=${this.hostToken}`;
    const res = await this.fetchImpl(`${this.url}/api/coordinators/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}`, {
      method: "GET",
      headers,
    });
    if (!res.ok) {
      throw new RemoteError(res.status, `GET coordinator image: HTTP ${res.status}`);
    }
    return {
      mediaType: res.headers.get("content-type") ?? "application/octet-stream",
      bytes: Buffer.from(await res.arrayBuffer()),
    };
  }

  launch(req: {
    name?: string;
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

  setNetwork(name: string, mode: "allow" | "open" | "deny", allow: string[] = []): Promise<{ boat: string; network: unknown }> {
    return this.call("POST", `/api/boats/${encodeURIComponent(name)}/network`, { mode, allow });
  }

  async simulatorUis(name: string): Promise<SimulatorUi[]> {
    const r = await this.call<{ simulators: SimulatorUi[] }>("GET", `/api/boats/${encodeURIComponent(name)}/simulators`);
    return r.simulators ?? [];
  }

  options(): Promise<unknown> {
    return this.call("GET", "/api/options");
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
