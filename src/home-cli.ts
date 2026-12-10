// What the CLI says and does against a page that runs elsewhere: a coordinator's chat (`flotilla ask`,
// `flotilla chat`) on the home box or on this machine's page, and the home box's status (bare `flotilla`).
import type { Config } from "./config.ts";
import { configuredHomeBoat, isRemoteSelected, RemoteClient, resolveRemoteTarget, type RemoteChatEvent, type RemoteTarget } from "./remote.ts";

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
  o.err(`${c.name} (${c.id})${c.goal ? ` · goal: ${c.goal.text}${c.goal.met ? " (met)" : ""}` : ""}${h.busy ? " · working" : " · idle"}\n`);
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
        lines.push(`coordinator:  ${c.name} (${c.id}) ${c.busy ? "working" : "idle"}${c.goal ? ` · goal: ${c.goal.text}${c.goal.met ? " (met)" : ""}` : ""}`);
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
