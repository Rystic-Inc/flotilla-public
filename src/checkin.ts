// The coordinator's regular look over the fleet. Deciding whether a look is
// worth a model turn is mechanical: only boats that did something, finished,
// failed or went quiet mid-turn since the last look are worth the coordinator's
// time, and a fleet where nothing moved costs nothing.
import type { AgentEvent, ToolCall } from "./boat.ts";
import type { BoatInfo, Fleet } from "./fleet.ts";

export const DEFAULT_CHECK_IN_MINUTES = 10;
/** How often, between check-ins, the page looks at boats with a turn running for news that cannot wait. */
export const DEFAULT_WATCH_SECONDS = 60;
/** How soon a look that could not reach Boat tries again. */
export const OUTAGE_RETRY_MS = 30_000;

/** Plain-language status of a boat as shown on its card. */
export type BoatStatus = "working" | "needs_you" | "done" | "failed" | "stopped";

/** A pull request the boat opened or whose head it pushed. */
export interface PullRequestLink {
  url: string;
  label: string;
}

/** One boat as a check-in sees it: how far its conversation has got, and whether a turn is open. */
export interface Glance {
  name: string;
  events: number;
  /** A turn is running: the last event is not the end of one. */
  working: boolean;
  /** The last turn ended in an error. */
  failed: boolean;
  /** Plain-language status for the boat card. */
  status?: BoatStatus;
  /** One-line reason pulled from the agent's last message or error. */
  reason?: string;
  /** The agent's last message or error, flattened and cut to 300 characters: what it is doing now, for the tree's hover. */
  latest?: string;
  /** Creation results and branch-verified pull requests for this sandbox. */
  prs?: PullRequestLink[];
  /** Other links can prompt a branch read, never a badge or CI warning. */
  prHints?: string[];
  /** Number of unique files created by the agent. */
  filesCreated?: number;
  /** True when the agent's latest test command passed. */
  testsPassed?: boolean;
  /** The Boat prompt id of the boat's latest turn, when its events carry one. */
  promptId?: string;
}

export interface GlanceOptions {
  /** Local work tracker matches for this sandbox, including PRs absent from the conversation. */
  verifiedPrs?: string[];
  /** Collect discovery hints for the work tracker without exposing them on boat cards. */
  collectPrHints?: boolean;
  /** True when the coordinator called `notify_person` about this boat. */
  notified?: boolean;
  /** The Boat sandbox state (e.g. "idle", "ready", "running", "stopped", "archived", "failed", "error"). */
  state?: string;
  /** Authoritative status of the latest prompt run from Boat's prompt-status API, when checked. */
  promptRun?: { status: string; done: boolean };
}

const STOPPED_STATES = new Set(["stopped", "archived", "deleted"]);
const FAILED_STATES = new Set(["failed", "error"]);
const PROMPT_FAILED_RE = /^(?:fail(?:ed)?|error|timed?_?out)$/i;
const PROMPT_DONE_RE = /^(?:finish(?:ed)?|complet(?:e|ed)|done|succeed(?:ed)?|success|ok|cancel(?:led|ed)|interrupt(?:ed)?|abort(?:ed)?|stopped)$/i;
const OTHER_DONE_RE = /^(?:done|turn_end|turn\.completed|task_complete|agent_end|result|complete|completed|finished|message_stop|response\.completed)$/i;
const OTHER_FAILED_RE = /^(?:turn\.failed|task_failed|error|failed)$/i;

/** The Boat taskId/promptId of the latest prompt event in `events`, if present. */
export function latestPromptTaskId(events: AgentEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === "prompt") return e.taskId;
  }
  return undefined;
}

const PR_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const CREATE_TOOLS = new Set(["write", "write_file", "create_file", "new_file"]);
const CMD_TOOLS = new Set(["bash", "shell", "exec", "exec_command", "run_command", "command", "terminal", "execute", "sh", "zsh"]);
const TEST_CMD_RE = /\b(npm\s+(run\s+)?test|pnpm\s+(run\s+)?test|yarn\s+test|bun\s+test|node\s+--test|pytest|vitest|jest|mocha|go\s+test|cargo\s+test|rspec|phpunit|mvn\s+test|gradle\s+test|dotnet\s+test)\b/i;
const TEST_FAIL_RE = /\b(?:[1-9]\d*\s+fail(?:ed|ing|ures?)|fail\s+[1-9]\d*|exit(?:ed with)? code\s+[1-9]\d*|assertionerror)\b/i;
const TEST_FAIL_UPPER_RE = /(?:^|\s)(?:FAIL|FAILED)(?:\s|$)/;
const TEST_PASS_RE = /\b(?:pass(?:ed|ing)?\s+[1-9]\d*|[1-9]\d*\s+pass(?:ed|ing)?|tests?\s+passed|all\s+\S+\s+pass(?:ed)?|0\s+fail(?:ed|ures?)|fail\s+0|exited with code\s+0|ok\s+\d+)\b/i;
const TEST_PASS_UPPER_RE = /(?:^|\s)(?:PASS|PASSED)(?:\s|$)/;
const NEEDS_HUMAN_RE = /\b(waiting for (your|human|user)|needs? (your|human) (approval|input|review|decision|sign-?in|credentials?)|please (approve|confirm|sign in|log in|provide|enter|choose|let me know))\b/i;

function asksHuman(text: string): boolean {
  const plain = text.replace(/https?:\/\/\S+/g, "").replace(/`[^`]*`/g, "");
  if (/\?(?:\s|$|["')\]])/.test(plain)) return true;
  return NEEDS_HUMAN_RE.test(plain);
}

/** How much of the agent's last message the tree's hover shows. */
const LATEST_MAX = 300;

function cleanLine(text: string, max = 110): string {
  const flat = text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/g, "PR #$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  return (cut.lastIndexOf(" ") > max / 2 ? cut.slice(0, cut.lastIndexOf(" ")) : cut) + "…";
}

function reasonFromText(text: string, needsYou: boolean): string | undefined {
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  if (needsYou) {
    // Prefer the sentence or line that asks the question or states what is needed.
    const sentences = text.replace(/\n+/g, " ").split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
    const ask = sentences.find((s) => asksHuman(s));
    if (ask) return cleanLine(ask);
  }
  const first = lines.find((l) => !/^#{1,6}\s/.test(l)) ?? lines[0];
  return cleanLine(first);
}

const EXACT_PR = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;

/** Remote coordinators can keep the work item elsewhere. Accept a direct create result
 * even without a local branch record. Ignore the echoed command and PR body. */
function createdPr(t: ToolCall): string | undefined {
  if (!t.result) return;
  const name = t.name.toLowerCase();
  if (CMD_TOOLS.has(name)) {
    const input = t.input as { command?: unknown; cmd?: unknown } | undefined;
    const command = typeof t.input === "string" ? t.input : input?.command ?? input?.cmd;
    if (typeof command !== "string") return;
    // A batch containing a lookup as well as a create has ambiguous output.
    const calls = [...command.replace(/\\\n/g, " ").matchAll(/(?:^|[\n;&|])\s*gh\s+([^\n;&|]+)/g)];
    if (calls.length !== 1) return;
    const args = calls[0][1];
    const post = /^api\s/.test(args) && /\s(?:-X\s*|--method[= ]+)POST\b/.test(args)
      && /\s['"]?\/?repos\/[\w.-]+\/[\w.-]+\/pulls['"]?(?:\s|$)/.test(args);
    if (/\s--dry-run\b/.test(args) || (!post && !/^pr\s+create(?:\s|$)/.test(args))) return;
  } else if (!/(?:^|__)create_pull_request$/.test(name)) return;

  let output = t.result.trim();
  if (output.startsWith("{")) {
    try {
      const result = JSON.parse(output);
      if (result.error || result.isError || result.pending || result.exit_code || result.exitCode) return;
      output = result.content ?? result.html_url ?? result.url;
      if (typeof output !== "string") return;
    } catch { /* A command can print several lines, including JSON. */ }
  }
  if (/exit(?:ed with)? code [1-9]|already exists|pull request create failed/i.test(output)) return;
  const urls = new Set<string>();
  for (const line of output.split("\n")) {
    // gh pr create, gh api --jq .html_url, or a projected [number, html_url, ...] row.
    const text = line.trim().replace(/^Created\s+/i, "");
    if (EXACT_PR.test(text)) urls.add(text);
    else if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const row = JSON.parse(text);
        const url = Array.isArray(row) ? row[1] : row.html_url;
        if (typeof url === "string" && EXACT_PR.test(url) && (!Array.isArray(row) || url.endsWith("/pull/" + row[0]))) urls.add(url);
      } catch { /* Ordinary shell output. */ }
    }
  }
  return urls.size === 1 ? [...urls][0] : undefined;
}

function extractPrs(events: AgentEvent[], verified: string[] = []): PullRequestLink[] {
  const seen = new Map<string, { repo: string; num: string }>();
  const add = (url: string | undefined) => {
    const m = url?.match(EXACT_PR);
    if (url && m) seen.set(url, { repo: m[1].split("/")[1], num: m[2] });
  };
  verified.forEach(add);
  for (const e of events) {
    if (e.kind !== "response") continue;
    for (const t of e.tools) add(createdPr(t));
  }
  const counts = new Map<string, number>();
  for (const { num } of seen.values()) counts.set(num, (counts.get(num) ?? 0) + 1);
  return [...seen.entries()].map(([url, { repo, num }]) => ({ url, label: (counts.get(num) ?? 0) > 1 ? `${repo}#${num}` : `PR #${num}` }));
}

function extractResults(events: AgentEvent[]): { filesCreated: number; testsPassed: boolean } {
  const created = new Set<string>();
  let anonCreated = 0;
  let testsPassed = false;
  for (const e of events) {
    if (e.kind !== "response") continue;
    for (const t of e.tools) {
      const name = t.name.toLowerCase();
      const input = t.input && typeof t.input === "object" ? (t.input as Record<string, unknown>) : undefined;
      if (CREATE_TOOLS.has(name)) {
        const path = input?.file_path ?? input?.path ?? input?.filename ?? input?.TargetFile;
        if (typeof path === "string" && path.trim()) created.add(path.trim());
        else anonCreated++;
      } else if (CMD_TOOLS.has(name)) {
        const cmd = typeof input?.command === "string" ? input.command : typeof t.input === "string" ? t.input : "";
        if (TEST_CMD_RE.test(cmd) && typeof t.result === "string") {
          if (TEST_FAIL_RE.test(t.result) || TEST_FAIL_UPPER_RE.test(t.result)) testsPassed = false;
          else if (TEST_PASS_RE.test(t.result) || TEST_PASS_UPPER_RE.test(t.result)) testsPassed = true;
        }
      }
    }
  }
  return { filesCreated: created.size + anonCreated, testsPassed };
}

export function glanceOf(name: string, events: AgentEvent[], opts?: GlanceOptions): Glance {
  const state = opts?.state?.toLowerCase();
  const sandboxStopped = Boolean(state && STOPPED_STATES.has(state));
  const sandboxFailed = Boolean(state && FAILED_STATES.has(state));

  const last = events.at(-1);
  const lastPrompt = [...events].reverse().find((e): e is Extract<AgentEvent, { kind: "prompt" }> => e.kind === "prompt");

  let failed = false;
  let turnEnded = false;
  if (last?.kind === "error") {
    failed = true;
    turnEnded = true;
  } else if (last?.kind === "done") {
    failed = /fail|error|timed?_?out/i.test(last.status);
    turnEnded = true;
  } else if (last?.kind === "other" && OTHER_FAILED_RE.test(last.type)) {
    failed = true;
    turnEnded = true;
  } else if (last?.kind === "other" && OTHER_DONE_RE.test(last.type)) {
    turnEnded = true;
  } else if (opts?.promptRun?.done) {
    failed = /fail|error|timed?_?out/i.test(opts.promptRun.status);
    turnEnded = true;
  } else if (lastPrompt?.error || (lastPrompt?.status && PROMPT_FAILED_RE.test(lastPrompt.status))) {
    failed = true;
    turnEnded = true;
  } else if (lastPrompt?.status && PROMPT_DONE_RE.test(lastPrompt.status)) {
    turnEnded = true;
  }

  if (sandboxStopped) {
    failed = false;
    turnEnded = true;
  } else if (sandboxFailed) {
    failed = true;
    turnEnded = true;
  }

  const working = !sandboxStopped && !sandboxFailed && Boolean(last) && !failed && !turnEnded;

  const lastResponse = [...events].reverse().find((e): e is Extract<AgentEvent, { kind: "response" }> => e.kind === "response" && Boolean(e.text.trim()));
  const lastText = lastResponse?.text.trim() ?? "";
  const needsYou = !sandboxStopped && !failed && (Boolean(opts?.notified) || (!working && Boolean(lastText) && asksHuman(lastText)));

  const status: BoatStatus | undefined = sandboxStopped
    ? "stopped"
    : failed
      ? "failed"
      : needsYou
        ? "needs_you"
        : working
          ? "working"
          : events.length
            ? "done"
            : undefined;

  let reason: string | undefined;
  let latest: string | undefined;
  if (failed) {
    const errText = last?.kind === "error" ? last.message : lastPrompt?.error ? lastPrompt.error : lastText;
    if (errText) {
      reason = cleanLine(errText);
      latest = cleanLine(errText, LATEST_MAX);
    }
  } else if (lastText) {
    reason = reasonFromText(lastText, needsYou);
    latest = cleanLine(lastText, LATEST_MAX);
  }

  const prs = extractPrs(events, opts?.verifiedPrs);
  const hints = new Set<string>();
  if (opts?.collectPrHints) for (const e of events) {
    if (e.kind !== "response") continue;
    for (const text of [e.text, ...e.tools.map((t) => t.result ?? "")]) {
      for (const m of text.matchAll(PR_RE)) hints.add(m[0]);
    }
  }
  const { filesCreated, testsPassed } = extractResults(events);
  const promptId = latestPromptTaskId(events);

  return {
    name,
    events: events.length,
    working,
    failed,
    ...(status ? { status } : {}),
    ...(reason ? { reason } : {}),
    ...(latest ? { latest } : {}),
    ...(prs.length ? { prs } : {}),
    ...(hints.size ? { prHints: [...hints] } : {}),
    ...(filesCreated > 0 ? { filesCreated } : {}),
    ...(testsPassed ? { testsPassed } : {}),
    ...(promptId ? { promptId } : {}),
  };
}

/** These boats, or the whole fleet, at a glance; a boat that cannot be read is left out. */
export async function glanceFleet(fleet: Fleet, boats?: BoatInfo[]): Promise<Glance[]> {
  boats ??= await fleet.list();
  const read = await Promise.all(
    boats.map(async (b) => {
      // Boat rewrites a turn's prompt event into each steer it continues; that copy carries the turn's status.
      const ev = await fleet.history(b.name, undefined, { echoes: true }).catch(() => undefined);
      if (!ev) return undefined;
      const initial = glanceOf(b.name, ev, { state: b.state, collectPrHints: true });
      if (initial.working && b.id && typeof fleet.boat?.promptStatus === "function") {
        const taskId = latestPromptTaskId(ev);
        if (taskId) {
          const promptRun = await fleet.boat.promptStatus(b.id, taskId).catch(() => undefined);
          if (promptRun) return glanceOf(b.name, ev, { state: b.state, promptRun, collectPrHints: true });
        }
      }
      return initial;
    }),
  );
  return read.filter((g): g is Glance => g !== undefined);
}

function statusOf(g: Glance): BoatStatus | undefined {
  return g.status ?? (g.failed ? "failed" : g.working ? "working" : g.events > 0 ? "done" : undefined);
}

function describeGlance(g: Glance, status: BoatStatus | undefined, newEvents: number, isFirst: boolean): string {
  const count = newEvents > 0 ? ` (${newEvents} new event${newEvents === 1 ? "" : "s"}${isFirst ? " in all" : ""})` : "";
  switch (status) {
    case "working":
      return `working${count}`;
    case "needs_you":
      return `needs you${g.reason ? `: ${g.reason}` : ""}${count}`;
    case "failed":
      return `failed${g.reason ? `: ${g.reason}` : ""}${count}`;
    case "stopped":
      return "stopped";
    case "done":
      return `finished${g.reason ? `: ${g.reason}` : ""}${count}`;
    default:
      return "idle";
  }
}

const ENDED = new Set<BoatStatus>(["done", "failed", "needs_you", "stopped"]);
const CHECK_IN_CLOSE =
  "Read what changed on each boat listed (fleet_read). Help a boat yourself when you can. Decide whether any of it needs the person, and if it does and you can reach them on Slack, tell them once. Do not launch or stop boats. Then say in one or two lines how the fleet is doing.";

/** What the coordinator was last told of a boat; `stalled` is true once its quiet stretch was reported. */
type Seen = { events: number; status?: BoatStatus; stalled: boolean; promptId?: string };
/** One boat in one look: what to remember once the coordinator is told, the line that tells it, and whether it cannot wait. */
type Look = { name: string; entry: Seen; line?: string; urgent?: boolean };

/** Remembers what the coordinator was told, and says what a look should tell it. */
export class CheckIns {
  private seen = new Map<string, Seen>();
  /** By boat, from every look: its event count, when that last changed, and whether a turn was running. */
  private pace = new Map<string, { events: number; since: number; working: boolean }>();
  /** By boat: the turn whose end the coordinator saw for itself, through a wait. */
  private acked = new Map<string, string>();

  /** The coordinator saw this turn end, so its end is not news. */
  acknowledge(boat: string, promptId: string): void {
    this.acked.set(boat, promptId);
  }

  /** False for a boat last seen with no turn running, which looks between check-ins pass over. */
  watching(boat: string): boolean {
    return this.pace.get(boat)?.working ?? true;
  }

  private assess(glances: Glance[], minutes: number, now: number): Look[] {
    return glances.map((g) => {
      const before = this.seen.get(g.name);
      const prev = this.pace.get(g.name);
      const since = prev && prev.events === g.events ? prev.since : now;
      this.pace.set(g.name, { events: g.events, since, working: g.working });
      const status = statusOf(g);
      const stalled = g.working && now - since >= minutes * 60_000;
      const entry: Seen = { events: g.events, status, stalled, ...(g.promptId ? { promptId: g.promptId } : {}) };
      const ended = status !== undefined && ENDED.has(status);
      if (ended && g.promptId && this.acked.get(g.name) === g.promptId) {
        this.seen.set(g.name, entry);
        return { name: g.name, entry };
      }
      if (stalled && !before?.stalled) {
        return { name: g.name, entry, line: `working, mid-turn with nothing new for ${minutes} minutes; it may be stuck or waiting`, urgent: true };
      }
      if (before && g.events === before.events && status === before.status) return { name: g.name, entry };
      // A boat never seen working is no news: after a restart every finished boat would be.
      const newTurn = Boolean(g.promptId && before?.promptId && g.promptId !== before.promptId);
      const urgent = ended && (before ? status !== before.status || newTurn : prev?.working === true);
      return { name: g.name, entry, line: describeGlance(g, status, before ? g.events - before.events : g.events, !before), urgent };
    });
  }

  /** The check-in prompt, or undefined when nothing moved; `commit` records it once it is sent. */
  plan(glances: Glance[], minutes: number, now = Date.now()): { text: string; commit: () => void } | undefined {
    const looks = this.assess(glances, minutes, now);
    const changed = looks.filter((l) => l.line).map((l) => `- ${l.name}: ${l.line}`);
    if (!changed.length) return undefined;
    const quiet = looks.filter((l) => !l.line).map((l) => l.name);
    const text =
      `[check-in] The page's ${minutes}-minute look at the fleet. Since the last check-in:\n${changed.join("\n")}` +
      (quiet.length ? `\nNothing new on: ${quiet.join(", ")}.` : "") +
      `\n\n${CHECK_IN_CLOSE}`;
    const next = new Map(looks.map((l) => [l.name, l.entry]));
    return { text, commit: () => (this.seen = next) };
  }

  /**
   * What cannot wait for the next check-in: a turn that ended, failed or asks
   * for the person, or a boat quiet mid-turn for `minutes`. `steerText` goes
   * into a running turn, `wakeText` starts one; `commit` records only these.
   */
  news(glances: Glance[], minutes: number, now = Date.now()): { steerText: string; wakeText: string; commit: () => void } | undefined {
    const looks = this.assess(glances, minutes, now).filter((l) => l.urgent);
    if (!looks.length) return undefined;
    const lines = looks.map((l) => `- ${l.name}: ${l.line}`).join("\n");
    return {
      steerText:
        `[check-in] News from your boats while you work. This is the page's timer, not the person.\n${lines}\n\n` +
        "A wait you were in may have ended early for this; wait again for boats still working. Read each boat listed (fleet_read), deal with what it needs, then go back to what you were doing. Launch or stop boats only if the request you are working on calls for it.",
      wakeText: `[check-in] News from your boats. This is the page's timer, not the person.\n${lines}\n\n${CHECK_IN_CLOSE}`,
      commit: () => {
        for (const l of looks) this.seen.set(l.name, l.entry);
      },
    };
  }
}

/** Whether Boat answered the last look: logged once when it stops and once when it answers again. */
export class Outage {
  private since: number | undefined;
  private log: (line: string) => void;
  private now: () => number;

  constructor(log: (line: string) => void, now: () => number = Date.now) {
    this.log = log;
    this.now = now;
  }

  get down(): boolean {
    return this.since !== undefined;
  }

  fail(e: unknown): void {
    if (this.since !== undefined) return;
    this.since = this.now();
    this.log(`check-in: Boat is unreachable (${e instanceof Error ? e.message : String(e)}); retrying every ${OUTAGE_RETRY_MS / 1000} seconds`);
  }

  /** True when this answer ends an outage. */
  ok(): boolean {
    if (this.since === undefined) return false;
    const minutes = Math.max(1, Math.round((this.now() - this.since) / 60_000));
    this.since = undefined;
    this.log(`check-in: Boat is reachable again after ${minutes} minute${minutes === 1 ? "" : "s"}`);
    return true;
  }
}
