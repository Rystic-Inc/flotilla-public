// What the CLI says and does against a page that runs elsewhere: a coordinator's chat (`flotilla ask`,
// `flotilla chat`) on the home box or on this machine's page, and the home box's status (bare `flotilla`).
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "./config.ts";
import { configuredHomeBoat, isRemoteSelected, RemoteClient, resolveRemoteTarget, type RemoteChatEvent, type RemoteCoordinator, type RemoteCoordinatorRequest, type RemoteTarget } from "./remote.ts";

/** Where to write: stdout for what the coordinator says, stderr for the rest. */
export interface ChatOut {
  out: (s: string) => void;
  err: (s: string) => void;
}

const stdio: ChatOut = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) };

/**
 * The page a coordinator's chat is on: the home box when one is configured (unless `--local`) or when
 * `--remote` is passed, else the page this machine runs (`flotilla up`, on FLOTILLA_PORT or 4517).
 */
export function chatTarget(
  config: Pick<Config, "cloud" | "envFiles">,
  opts: { remote?: boolean; local?: boolean; port?: number; env?: Record<string, string | undefined> } = {},
): RemoteTarget & { home: boolean } {
  const env = opts.env ?? process.env;
  if (!opts.local && (configuredHomeBoat(config) || isRemoteSelected(config, { ...opts, env }))) {
    const target = resolveRemoteTarget(config, { remote: true, env });
    if (target) return { ...target, home: true };
  }
  const port = opts.port ?? Number(env.FLOTILLA_PORT ?? 4517);
  const authToken = env.FLOTILLA_AUTH_TOKEN?.trim() || undefined;
  return { url: `http://127.0.0.1:${port}`, ...(authToken ? { authToken } : {}), home: false };
}

/** Says why the page could not be reached, and how to reach the right one. */
export function unreachable(target: { url: string; home: boolean }, e: unknown): Error {
  const why = (e as Error).message;
  if (target.home) return new Error(`the home box's page at ${target.url} did not answer (${why}); \`flotilla cloud status\` says how it is`);
  return new Error(`no flotilla page answers at ${target.url} (${why}); start one with \`flotilla up\`, or pass --remote for the home box's`);
}

/** One chat event as the terminal shows it: the coordinator's words as they come, everything else on its own line. */
export function showChatEvent(e: RemoteChatEvent, o: ChatOut, state: { midLine: boolean }): void {
  const line = (s: string, to: "out" | "err" = "out") => {
    if (state.midLine) o.out("\n");
    state.midLine = false;
    o[to](s + "\n");
  };
  switch (e.kind) {
    case "text":
      if (e.text) {
        o.out(e.text);
        state.midLine = !e.text.endsWith("\n");
      }
      return;
    case "user":
      return line(`> ${(e.text ?? "").replace(/\n/g, "\n> ")}`);
    case "tool":
      return line(`  · ${e.name ?? "tool"}${toolBrief(e.input)}`, "err");
    case "relay":
      return line(`[relay from ${e.from ?? "?"}] ${e.text ?? ""}`, "err");
    case "checkin":
      return line(`[${e.midTurn ? "news" : "check-in"}] ${(e.text ?? "").split("\n")[0]}`, "err");
    case "note":
      return line(`[${e.tone === "error" ? "error" : "note"}] ${e.text ?? ""}`, "err");
    case "error":
      return line(`error: ${e.message ?? ""}`, "err");
    case "busy":
    case "done":
      // A turn's end closes the line its words were on.
      if (state.midLine) o.out("\n");
      state.midLine = false;
      return;
  }
}

function toolBrief(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const a = input as Record<string, unknown>;
  const pick = a.name ?? a.boat ?? a.id ?? a.title ?? a.goal ?? a.to;
  return typeof pick === "string" && pick ? ` ${pick.slice(0, 60)}` : "";
}

/**
 * `flotilla ask <coordinator> <text>`: writes to the coordinator, prints its replies as they come, and ends
 * when the turn the message is in has ended (with `wait: false`, as soon as the message is in).
 */
export async function askCoordinator(client: RemoteClient, ref: string, text: string, opts: { wait?: boolean; signal?: AbortSignal; o?: ChatOut } = {}): Promise<{ id: string; ended: boolean }> {
  const o = opts.o ?? stdio;
  const c = await client.findCoordinator(ref);
  const asked = await client.askCoordinator(c.id, text);
  if (opts.wait === false) {
    o.err(`sent to ${c.name} (${c.id})${asked.busy ? asked.joined ? "; it is working and reads it now" : "; it is working and reads it next" : ""}\n`);
    return { id: c.id, ended: false };
  }
  // An older page does not say where the message is in its chat: read from the end of the chat as it is now.
  const since = asked.seq ?? (await client.coordinatorHistory(c.id)).events.at(-1)?.seq ?? 0;
  // The message's turn is the one it joined, else the next one to start after it.
  let started = Boolean(asked.joined);
  const state = { midLine: false };
  await client.followCoordinator(
    c.id,
    since,
    (e) => {
      if (e.kind === "busy") {
        if (e.busy) started = true;
        else if (started) {
          if (state.midLine) o.out("\n");
          return true;
        }
        return;
      }
      showChatEvent(e, o, state);
    },
    opts.signal,
  );
  return { id: c.id, ended: true };
}

/**
 * `flotilla chat <coordinator>`: prints the coordinator's chat (its last `last` turns), and while a turn is
 * running, follows it until it ends.
 */
export async function showChat(client: RemoteClient, ref: string, opts: { last?: number; signal?: AbortSignal; o?: ChatOut } = {}): Promise<{ id: string; followed: boolean }> {
  const o = opts.o ?? stdio;
  const c = await client.findCoordinator(ref);
  const h = await client.coordinatorHistory(c.id);
  const last = opts.last ?? 3;
  // A turn is what one message of the person's (or a relay message, or a check-in) started: it begins at the busy event before it.
  const starts = h.events.flatMap((e, i) => (e.kind === "busy" && e.busy ? [i] : []));
  const from = last > 0 && starts.length > last ? Math.max(0, starts[starts.length - last] - 1) : 0;
  const shown = h.events.slice(from);
  const state = { midLine: false };
  o.err(`${c.name} (${c.id})${c.goal ? ` · goal: ${c.goal.text}${c.goal.met ? " (met)" : ""}` : ""} · ${coordinatorStatus(c, h.busy)}\n`);
  if (!h.events.length) o.err("no messages yet. Write to it: flotilla ask " + ref + ' "…"\n');
  for (const e of shown) showChatEvent(e, o, state);
  if (!h.busy) {
    if (state.midLine) o.out("\n");
    return { id: c.id, followed: false };
  }
  const since = h.events.at(-1)?.seq ?? 0;
  await client.followCoordinator(
    c.id,
    since,
    (e) => {
      if (e.kind === "busy" && !e.busy) {
        if (state.midLine) o.out("\n");
        return true;
      }
      showChatEvent(e, o, state);
    },
    opts.signal,
  );
  return { id: c.id, followed: true };
}

/** The flags `flotilla coordinator new` takes, as the CLI parsed them. */
export interface CoordinatorNewFlags {
  mode?: string;
  name?: string;
  account?: string[];
  agent?: string;
  harness?: string;
  model?: string;
  effort?: string;
  type?: string;
  ttl?: string;
}

const CLOUD_ONLY = ["agent", "harness", "model", "effort", "type", "ttl"] as const;

/**
 * The body of `POST /api/coordinators` for `flotilla coordinator new`: local unless `--mode cloud`. A local
 * coordinator takes a name and one account; the agent, model, effort, size and TTL are a cloud one's.
 */
export function coordinatorRequest(flags: CoordinatorNewFlags): RemoteCoordinatorRequest {
  const mode = flags.mode ?? "local";
  if (mode !== "local" && mode !== "cloud") throw new Error("--mode must be local or cloud");
  const name = flags.name?.trim() || undefined;
  if (mode === "local") {
    const accounts = (flags.account ?? []).map((a) => a.trim()).filter(Boolean);
    const cloudOnly = CLOUD_ONLY.filter((k) => flags[k] !== undefined);
    if (cloudOnly.length) throw new Error(`${cloudOnly.map((k) => `--${k}`).join(", ")} ${cloudOnly.length === 1 ? "is" : "are"} for a cloud coordinator: add --mode cloud`);
    if (accounts.length > 1) throw new Error("a local coordinator runs on one --account");
    return { mode, ...(name ? { name } : {}), ...(accounts[0] ? { account: accounts[0] } : {}) };
  }
  return {
    mode,
    ...(name ? { name } : {}),
    ...cloudOptions(flags),
    ...(flags.agent ? { agent: flags.agent } : {}),
    ...(flags.harness ? { harness: flags.harness } : {}),
    ...(flags.model ? { model: flags.model } : {}),
    ...(flags.effort ? { effort: flags.effort } : {}),
    ...(flags.type ? { type: flags.type } : {}),
  };
}

function cloudOptions(flags: Pick<CoordinatorNewFlags, "ttl" | "account">) {
  const accounts = (flags.account ?? []).map((a) => a.trim());
  if (accounts.some((a) => !a)) throw new Error("--account needs an account name");
  let ttl: number | undefined;
  if (flags.ttl !== undefined) {
    ttl = Number(flags.ttl);
    if (!Number.isFinite(ttl) || ttl < 1 || ttl > 1440) throw new Error("--ttl must be minutes, between 1 and 1440");
  }
  return {
    ...(accounts.length ? { accounts } : {}),
    ...(ttl !== undefined ? { ttl_minutes: ttl } : {}),
  };
}

/**
 * `flotilla coordinator new`: makes a coordinator on the page `client` reaches and prints its id and name
 * (with `json`, the coordinator as the page lists it), then how to write to it.
 */
export async function newCoordinator(client: RemoteClient, req: RemoteCoordinatorRequest, opts: { json?: boolean; o?: ChatOut } = {}): Promise<RemoteCoordinator> {
  const o = opts.o ?? stdio;
  const { created, warnings } = await client.createCoordinator(req);
  for (const w of warnings ?? []) o.err(`warning: ${w}\n`);
  if (opts.json) {
    o.out(JSON.stringify(created, null, 2) + "\n");
    return created;
  }
  const cloud = created.cloud;
  const how = cloud
    ? ` · cloud on ${cloud.boat} (${cloud.harness}${cloud.model ? ` ${cloud.model}` : ""}${cloud.effort ? ` ${cloud.effort}` : ""} · ${cloud.type} · ${cloud.ttlMinutes}m TTL)${created.starting ? ", starting" : ""}`
    : " · local";
  o.out(`${created.id}  ${created.name}${how}\n`);
  // Its name as a shell takes it; its id when the name cannot be quoted simply.
  const ref = /^[\w.-]+$/.test(created.name) ? created.name : created.name.includes("'") ? created.id : `'${created.name}'`;
  o.out(`  Give it its goal and work: flotilla ask ${ref} "…"\n`);
  return created;
}

/** Replace only the sandbox, not the coordinator whose id owns the work. */
export async function restartCoordinator(client: RemoteClient, ref: string, flags: Pick<CoordinatorNewFlags, "ttl" | "account"> & { json?: boolean; wait?: boolean }, o: ChatOut = stdio): Promise<void> {
  const req = cloudOptions(flags);
  const { id, cloud } = await client.findCoordinator(ref);
  let result = await client.restartCoordinator(id, req);
  // A launch can outlast fetch's header timeout. Submit once and follow by id
  // with short reads; never repeat a POST to find out how the launch ended.
  if (flags.wait && "restarting" in result) {
    let view = await client.coordinatorView(id);
    while (view.starting) {
      await delay(1000);
      view = await client.coordinatorView(id);
    }
    if (view.error) throw new Error(`Could not restart ${view.name}: ${view.error}`);
    if (view.ended || view.cloud?.inactiveState || !view.cloud?.sandboxId || view.cloud.sandboxId === cloud?.sandboxId) {
      throw new Error(`The replacement sandbox for ${view.name} is not ready; check flotilla chat ${id}`);
    }
    result = { restarted: view };
  }
  const c = "restarting" in result ? result.restarting : "recovered" in result ? result.recovered : result.restarted;
  if ("restarted" in result) for (const w of result.warnings ?? []) o.err(`warning: ${w}\n`);
  if (flags.json) o.out(JSON.stringify(c, null, 2) + "\n");
  else {
    const status = "restarting" in result ? `restarting on ${c.cloud?.boat}; check with flotilla chat ${id}`
      : "recovered" in result ? result.message : `restarted on ${c.cloud?.boat} (${c.cloud?.sandboxId})`;
    o.out(`${id}  ${c.name} ${status}${c.paused ? " · paused" : ""}\n`);
  }
}

function coordinatorStatus(c: RemoteCoordinator, busy = c.busy): string {
  if (c.starting) return "starting";
  if (c.ended) return `ended · ${c.restartCommand}`;
  if (c.cloud?.inactiveState) return `${c.cloud.inactiveState} · resume or remove the sandbox first`;
  return busy ? "working" : "idle";
}

/** `flotilla coordinator ls`: the page's coordinators, one a line (with `json`, as the page lists them). */
export async function listCoordinators(client: RemoteClient, opts: { json?: boolean; o?: ChatOut } = {}): Promise<RemoteCoordinator[]> {
  const o = opts.o ?? stdio;
  const { coordinators } = await client.coordinators();
  if (opts.json) {
    o.out(JSON.stringify(coordinators, null, 2) + "\n");
    return coordinators;
  }
  if (!coordinators.length) o.err('no coordinators. Make one: flotilla coordinator new\n');
  for (const c of coordinators) {
    o.out(`${c.id}  ${c.name}  ${c.paused && !c.ended && !c.cloud?.inactiveState && !c.starting ? "paused" : coordinatorStatus(c)}${c.retired ? " · retired" : ""}${c.goal ? ` · goal: ${c.goal.text}${c.goal.met ? " (met)" : ""}` : ""}\n`);
  }
  return coordinators;
}

/**
 * `flotilla pause <coordinator>`: holds the coordinator and its boats where they stand. Nothing is stopped, so
 * nothing is lost; the boats are kept on (and go on costing machine time) until `flotilla resume`.
 */
export async function pauseCoordinator(client: RemoteClient, ref: string, opts: { json?: boolean; o?: ChatOut } = {}): Promise<void> {
  const o = opts.o ?? stdio;
  const c = await client.findCoordinator(ref);
  const r = await client.pauseCoordinator(c.id);
  if (opts.json) return void o.out(JSON.stringify(r, null, 2) + "\n");
  o.out(`paused ${c.name} (${c.id}): ${r.boats.length} boat${r.boats.length === 1 ? "" : "s"} held, none stopped\n`);
  for (const b of r.boats) {
    o.out(`  ${b.name}  ${b.interrupted ? "turn interrupted" : "no turn interrupted"}${b.keptUntil ? ` · kept on until ${b.keptUntil}` : ""}${b.error ? ` · ${b.error}` : ""}\n`);
  }
  o.out(
    "  Only your own messages reach it now; boats' messages and check-ins wait.\n" +
      "  Its boats are kept on until you resume it, past the usual lifetime limit, and cost machine time meanwhile.\n" +
      "  Do not stop a boat to save money: a stopped boat's disk is not kept. Have it push its work first.\n" +
      `  Carry on with: flotilla resume ${ref}\n`,
  );
}

/** `flotilla retire|unretire <coordinator>`: the work tree leaves out (or draws again) the coordinator and its work items. */
export async function retireCoordinator(client: RemoteClient, ref: string, retire: boolean, opts: { json?: boolean; o?: ChatOut } = {}): Promise<void> {
  const o = opts.o ?? stdio;
  const c = await client.findCoordinator(ref);
  const r = await client.retireCoordinator(c.id, retire);
  if (opts.json) return void o.out(JSON.stringify(r, null, 2) + "\n");
  if (!r.changed) return void o.out(`${c.name} (${c.id}) was ${retire ? "already" : "not"} retired\n`);
  o.out(retire ? `retired ${c.name} (${c.id}): the work tree no longer shows it or its items; bring it back with flotilla unretire ${ref}\n` : `unretired ${c.name} (${c.id}): the work tree shows it again\n`);
}

/** `flotilla resume <coordinator>`: lifts the pause; the coordinator is handed what waited. */
export async function resumeCoordinator(client: RemoteClient, ref: string, opts: { json?: boolean; o?: ChatOut } = {}): Promise<void> {
  const o = opts.o ?? stdio;
  const c = await client.findCoordinator(ref);
  const r = await client.resumeCoordinator(c.id);
  if (opts.json) return void o.out(JSON.stringify(r, null, 2) + "\n");
  o.out(r.resumed ? `resumed ${c.name} (${c.id}): it reads what waited; tell it what to do next with flotilla ask ${ref} "…"\n` : `${c.name} (${c.id}) was not paused\n`);
}

/**
 * What bare `flotilla` prints when a home box is configured, instead of starting a page here: the home box's
 * status (from Boat with this machine's key, else from the home box's page), its coordinators, and what to run next.
 */
export async function homeStatusLines(
  config: Config,
  opts: { boatStatus?: () => Promise<string[]>; client?: RemoteClient; env?: Record<string, string | undefined> } = {},
): Promise<string[]> {
  const home = configuredHomeBoat(config);
  const lines: string[] = [];
  let boatLines: string[] | undefined;
  if (opts.boatStatus) {
    try {
      boatLines = await opts.boatStatus();
    } catch {
      // No Boat key here, or Boat not answering: the home box's own page says what it can.
    }
  }
  if (boatLines) lines.push(...boatLines);
  else lines.push(`home boat:    ${home?.name ?? "unnamed"}`, ...(home?.url ? [`url:          ${home.url}`] : []));
  let client = opts.client;
  if (!client) {
    try {
      const target = resolveRemoteTarget(config, { remote: true, env: opts.env });
      if (target) client = new RemoteClient(target);
    } catch (e) {
      lines.push(`page:         not asked (${(e as Error).message})`);
    }
  }
  if (client) {
    try {
      const [{ coordinators }, boats] = await Promise.all([client.coordinators(), client.list()]);
      if (!boatLines) lines.push(`service:      healthy (${coordinators.length} coordinator${coordinators.length === 1 ? "" : "s"}, ${boats.length} boat${boats.length === 1 ? "" : "s"})`);
      for (const c of coordinators) {
        lines.push(`coordinator:  ${c.name} (${c.id}) ${coordinatorStatus(c)}${c.goal ? ` · goal: ${c.goal.text}${c.goal.met ? " (met)" : ""}` : ""}`);
      }
    } catch (e) {
      if (!boatLines) lines.push(`service:      unreachable (${(e as Error).message})`);
    }
  }
  lines.push(
    "",
    "A home boat is configured, so this machine starts no page. From here:",
    "  flotilla cloud open [--tree | --read-only]   the home boat's page, its work tree, or a view-only tree link",
    "  flotilla --remote ls | work | tree            its boats, work items and tree (`flotilla cloud use remote` drops --remote)",
    '  flotilla ask <coordinator> "…"                write to a coordinator and print its reply',
    "  flotilla chat <coordinator>                   read a coordinator's chat",
    "  flotilla open                                 rulings and follow-ups waiting on you, across coordinators",
    "  flotilla --local                              start a page on this machine anyway",
  );
  return lines;
}
