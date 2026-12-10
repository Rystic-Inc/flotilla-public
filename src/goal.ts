// A coordinator's goal: the box in the work tree's Goal column, which the coordinator sets itself.
import { asRead, type WorkItem } from "./work.ts";

/** The most characters a coordinator's goal has: it is a box in the work tree's Goal column. */
export const GOAL_MAX = 60;

/** What a coordinator is working towards, set by the coordinator itself (goal_set) or by an `Outcome:` line from the person. */
export interface CoordinatorGoal {
  /** The end state, at most GOAL_MAX characters: "Checkout shipped". The tree cuts a long one to fit its box; its hover has all of it. */
  text: string;
  met?: boolean;
  setAt: number;
  metAt?: number;
}

/** A goal as written, with its spaces tidied; undefined when it is empty or longer than GOAL_MAX. */
export function goalText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/\s+/g, " ").trim();
  return text && text.length <= GOAL_MAX ? text : undefined;
}

/** The person's `Outcome: <#> <text>` line in a message, if it has one; the outcome is a number, as "#3" or "12". */
export function outcomeOf(message: string): { outcome: string; text: string } | undefined {
  const m = /^[ \t]*Outcome:[ \t]*(#?\d+)[ \t]+(\S.*?)[ \t]*$/im.exec(message);
  return m ? { outcome: m[1], text: m[2] } : undefined;
}

/**
 * The goal after a goal_set call: a new text starts a new goal (met only if the call says so),
 * the same text keeps when it was set. Undefined when the call is not a valid goal (goal_set refuses it too).
 */
export function nextGoal(prev: CoordinatorGoal | undefined, input: unknown, now: number): CoordinatorGoal | undefined {
  const a = (input && typeof input === "object" ? input : {}) as { goal?: unknown; met?: unknown };
  const text = goalText(a.goal);
  if (!text) return undefined;
  const same = prev?.text === text;
  const met = typeof a.met === "boolean" ? a.met : same ? Boolean(prev?.met) : false;
  return {
    text,
    ...(met ? { met: true, metAt: same && prev?.met ? (prev.metAt ?? now) : now } : {}),
    setAt: same && prev ? prev.setAt : now,
  };
}

/** Whether a tool call a turn reports is goal_set, whatever prefix its harness gives MCP tools (`mcp__flotilla__goal_set`, `flotilla.goal_set`). */
export function isGoalSet(name: string): boolean {
  return name.split(/__|[.:/]/).pop() === "goal_set";
}

/** The group of a coordinator's plan that holds its goal's end step. */
export const GOAL_GROUP = "Goal";

/**
 * A coordinator's plan items that keep its goal from being met: those serving it (or no goal), the end step aside,
 * that are not done as GitHub has them now (`asRead`), so an item set done by hand while its pull request is open still counts.
 */
export function openForGoal(plan: WorkItem[], goal: string): WorkItem[] {
  const text = goal.replace(/\s+/g, " ").trim();
  return plan.filter((i) => i.group !== GOAL_GROUP && (!i.goal || i.goal === text)).filter((i) => asRead(i).state !== "done");
}

/** What a goal_set with met: true is told while items are open. */
export function goalNotMet(open: WorkItem[]): string {
  const list = open.map((i) => {
    const pr = i.pr ? ` (pull request #${i.pr.number} ${i.pr.state})` : "";
    return `"${i.title}" is ${asRead(i).state}${pr}`;
  });
  return `the goal is not met yet: ${list.join("; ")}. Met means what it names exists, e.g. its pull requests are merged.`;
}

/** Where a coordinator's `flotilla mcp` keeps that its goal is set, in the home of the machine it runs on. */
export function goalFile(coordinator: string, home: string): string {
  return `${home.replace(/\/+$/, "")}/.flotilla/goal-${coordinator}`;
}

/** The shell command that ends a coordinator's goal on its own boat: its goal file goes, so its next launch waits for a new goal. */
export function endGoalCommand(coordinator: string): string {
  if (!/^[a-z0-9-]{1,40}$/.test(coordinator)) throw new Error(`coordinator ${JSON.stringify(coordinator)} is not a coordinator id`);
  return `rm -f "$HOME/.flotilla/goal-${coordinator}"`;
}
