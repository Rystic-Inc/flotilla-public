// Work items: what a coordinator planned and what came of it, kept on this
// machine so a boat's branch and pull request outlive the boat. An item is a
// ticket; a boat is a run on it. The page moves items between states from what
// it sees on Boat and GitHub; a coordinator, the page and `flotilla work` can
// change them too.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CiCheck } from "./ci.ts";
import { expandHome } from "./env.ts";
import { withFileLock } from "./file-lock.ts";
import type { Assessment, RoutingDecision } from "./routing.ts";

export const WORK_PATH = expandHome(process.env.FLOTILLA_WORK ?? "~/.config/flotilla/work.json");

/**
 * Not started (`left`), being worked (`now`), stopped with nothing asked of the person (`waiting`: its
 * coordinator moves it on), waiting on a person (`you`), finished (`done`).
 */
export const WORK_STATES = ["left", "now", "waiting", "you", "done"] as const;
export type WorkState = (typeof WORK_STATES)[number];

export interface PullRequest {
  url: string;
  /** `owner/name` on GitHub. */
  repo: string;
  number: number;
  state: "open" | "merged" | "closed";
  /** The branch it merges from, as GitHub reports it. */
  branch?: string;
  /** Opened as a draft. */
  draft?: boolean;
  /**
   * It merges itself once its checks pass, with no one to approve it: GitHub
   * auto-merge is on, or it carries an automerge label (such as
   * `codex-automerge`) and no label asking for a person (such as `needs-human`).
   */
  automerge?: boolean;
  /** Its head commit's checks, while it is open: any failing, any still running, or all passed. */
  checks?: "pending" | "green" | "failing";
  /** The names of its head commit's failing checks, while it is open and some fail. */
  failing?: string[];
  /** From the rollup on opted-in items. No log text is stored here. */
  ci?: { decision: string; jobs: CiCheck[]; gated?: boolean; mergeBlocked?: boolean };
  /** Who opened it, as GitHub names them. */
  author?: string;
  /** Its newest review, while it is open: a reply its author made to a review comment does not count. */
  review?: PrReview;
  mergedAt?: string;
  closedAt?: string;
  /** When it was opened, as GitHub reports it. */
  createdAt?: string;
  /** When GitHub was last asked about it (ms). */
  checkedAt?: number;
  /** The commit its head branch points at. */
  head?: string;
}

/** A branch a boat of an item pushed its own commits to. */
export interface BoatBranchRecord {
  /** `owner/name` on GitHub. */
  repo: string;
  branch: string;
  /** The boat that pushed it. */
  boat: string;
  /** A reused boat name must not inherit ownership. */
  sandboxId?: string;
  /** When that boat was made, or the item planned if later (ms): a pull request opened before then is not its. */
  since?: number;
  /** The boat's own commits seen at the branch's tip, newest last: a pull request from the branch is its only with one of these as its head. */
  heads?: string[];
}

/** A review left on a pull request, as GitHub reports it. */
export interface PrReview {
  id: number;
  /** Who left it, as GitHub names them. */
  by: string;
  state: "approved" | "changes_requested" | "commented";
  at?: string;
  url?: string;
}

export interface StateChange {
  at: number;
  from?: WorkState;
  to: WorkState;
  /** Who moved it: `flotilla` (from what it saw), a coordinator id, or `person`. */
  by: string;
  why?: string;
}

export interface WorkItem {
  assessment?: Assessment;
  initialRouting?: RoutingDecision;
  routing?: RoutingDecision;
  routingAttempts?: { name: string; sandboxId?: string; at: number; decision: RoutingDecision }[];
  id: string;
  /** The coordinator whose plan it is; unset for an item made by hand. */
  coordinator?: string;
  goal?: string;
  /** The branch of the plan it sits on, e.g. "Checkout" (a name, not a git branch). */
  group: string;
  title: string;
  state: WorkState;
  /** Boats that ran on it, oldest first, including ones that are gone. */
  boats: string[];
  /** When each boat was put on it (ms), so one Boat does not list yet is told from one that is gone. */
  boatsAddedAt?: Record<string, number>;
  /** The git branch its work is on, as last read from a boat or GitHub. */
  branch?: string;
  /** `owner/name` of the repository the branch is in. */
  repo?: string;
  /** The pull request that decides its state (the newest open one, else the newest merged or closed). */
  pr?: PullRequest;
  /** Every pull request its boats opened, oldest first; `pr` is one of them. */
  prs?: PullRequest[];
  /**
   * The git branches its boats pushed their own commits to, as read from each boat: a pull request
   * joins the item only from one of these, so a branch keeps finding its pull request after the boat is gone.
   */
  boatBranches?: BoatBranchRecord[];
  /** The local item for a selected worker launched without one on this machine. */
  ciSandbox?: string;
  /** Event key to first delivery attempt, including coordinator escalations. */
  ciSent?: Record<string, number>;
  /**
   * Each finished pull request (by URL) and the state its coordinator was told it ended in. Kept with the
   * item, so a merge another process recorded (`flotilla stop` at a terminal) is still told by the page.
   * Unset on an item from before it was kept: its pull requests finished then count as told.
   */
  told?: Record<string, "merged" | "closed">;
  notes?: string;
  /** The ids of the work items it waits for: while one is not done, it says so when it stops. */
  after?: string[];
  history: StateChange[];
  createdAt: number;
  updatedAt: number;
  /** The state flotilla last derived from evidence; a manual state holds until the evidence moves off this. */
  derived?: WorkState;
}

export interface NewItem {
  assessment?: Assessment;
  title: string;
  group?: string;
  goal?: string;
  notes?: string;
  coordinator?: string;
  state?: WorkState;
  /** The ids of the work items it waits for. */
  after?: string[];
}

export interface ItemChange {
  assessment?: Assessment;
  title?: string;
  group?: string;
  goal?: string;
  notes?: string;
  state?: WorkState;
  /** The ids of the work items it waits for (replaces the list; empty for none). */
  after?: string[];
  branch?: string;
  repo?: string;
  pr?: PullRequest;
  prs?: PullRequest[];
  /** Branches its boats pushed, added to the ones it has. */
  boatBranches?: BoatBranchRecord[];
  /** The finished pull requests its coordinator has been told of (replaces the record). */
  told?: Record<string, "merged" | "closed">;
  /** What flotilla's evidence says, recorded without moving the state (a hand-set state it does not override). */
  derived?: WorkState;
  /** Boats to add to its list. */
  boats?: string[];
}

export const isWorkState = (s: unknown): s is WorkState => typeof s === "string" && (WORK_STATES as readonly string[]).includes(s);

const ITEM_ID_RE = /^w[a-z0-9]{1,16}$/;
export const isItemId = (s: unknown): s is string => typeof s === "string" && ITEM_ID_RE.test(s);

/** The items, kept in one JSON file and re-read when another process changed it. */
export class WorkStore {
  readonly path: string;
  private items = new Map<string, WorkItem>();
  private now: () => number;

  constructor(path = WORK_PATH, now: () => number = Date.now) {
    this.path = path;
    this.now = now;
    this.load();
  }

  // Re-read on every call: the file is small, and another process (the page, `flotilla mcp`, `flotilla work`) may have changed it.
  private load(): void {
    if (!existsSync(this.path)) return;
    const raw = JSON.parse(readFileSync(this.path, "utf8")) as { items?: WorkItem[] };
    this.items = new Map((raw.items ?? []).map((i) => [i.id, { ...i, boats: i.boats ?? [], history: i.history ?? [] }]));
  }

  /**
   * Runs a change with the file locked, read fresh inside the lock, so two
   * processes changing items at once each keep the other's change.
   */
  private locked<T>(change: () => T): T {
    return withFileLock(this.path, "work items", () => {
      this.load();
      return change();
    });
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ items: [...this.items.values()] }, null, 1) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  private newId(): string {
    for (;;) {
      const id = `w${randomBytes(3).toString("hex")}`;
      if (!this.items.has(id)) return id;
    }
  }

  /** The ids as kept: each once, each an item there is, none the item itself. */
  private afterOf(ids: unknown, self?: string): string[] {
    if (!Array.isArray(ids)) throw new Error("after must be a list of work item ids");
    const out = [...new Set(ids.map((x) => String(x).trim()).filter(Boolean))];
    for (const id of out) {
      if (id === self) throw new Error("a work item cannot wait for itself");
      if (!this.items.has(id)) throw new Error(`after names no work item ${id}`);
    }
    return out;
  }

  get(id: string): WorkItem | undefined {
    this.load();
    const i = this.items.get(id);
    return i && structuredClone(i);
  }

  /** Every item, oldest first; with `coordinator`, that coordinator's. */
  list(filter: { coordinator?: string; state?: WorkState; includeCi?: boolean } = {}): WorkItem[] {
    this.load();
    return [...this.items.values()]
      .filter((i) => (!i.ciSandbox || filter.includeCi) && (filter.coordinator === undefined || i.coordinator === filter.coordinator) && (!filter.state || i.state === filter.state))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((i) => structuredClone(i));
  }

  add(items: NewItem[], by = "person"): WorkItem[] {
    return this.locked(() => this.addLocked(items, by));
  }

  private addLocked(items: NewItem[], by: string, ciSandbox?: string): WorkItem[] {
    const now = this.now();
    const made: WorkItem[] = [];
    for (const n of items) {
      const title = n.title?.trim();
      if (!title) throw new Error("a work item needs a title");
      if (n.state !== undefined && !isWorkState(n.state)) throw new Error(`state must be one of ${WORK_STATES.join(", ")}`);
      const state = n.state ?? "left";
      const after = n.after === undefined ? [] : this.afterOf(n.after);
      const item: WorkItem = {
        id: this.newId(),
        ...(n.assessment ? { assessment: structuredClone(n.assessment) } : {}),
        ...(ciSandbox ? { ciSandbox } : {}),
        ...(n.coordinator ? { coordinator: n.coordinator } : {}),
        ...(n.goal?.trim() ? { goal: n.goal.trim() } : {}),
        group: n.group?.trim() || title,
        title,
        state,
        boats: [],
        ...(n.notes?.trim() ? { notes: n.notes.trim() } : {}),
        ...(after.length ? { after } : {}),
        history: [{ at: now, to: state, by, why: "planned" }],
        createdAt: now,
        updatedAt: now,
      };
      this.items.set(item.id, item);
      made.push(structuredClone(item));
    }
    if (made.length) this.save();
    return made;
  }

  /** Commit the checked assignment before provisioning. Another launcher
   * may have changed the item while this process was contacting Boat. */
  bindRouting(id: string, name: string, decision: RoutingDecision, previous?: RoutingDecision, assessment?: Assessment): void {
    this.locked(() => {
      const item = this.items.get(id);
      if (!item || JSON.stringify(item.routing) !== JSON.stringify(previous) ||
          JSON.stringify(item.assessment) !== JSON.stringify(assessment)) {
        throw new Error(`Work item ${id} changed during launch. Check its routing and retry.`);
      }
      item.initialRouting ??= structuredClone(decision);
      item.routing = structuredClone(decision);
      (item.routingAttempts ??= []).push({ name, at: this.now(), decision: structuredClone(decision) });
      this.save();
    });
  }

  recordSandbox(id: string, name: string, sandboxId: string): void {
    this.locked(() => {
      const item = this.items.get(id);
      const attempt = item?.routingAttempts?.findLast((a) => a.name === name && !a.sandboxId);
      if (!attempt) return;
      attempt.sandboxId = sandboxId;
      this.save();
    });
  }

  /**
   * Changes an item. A state given by a person or coordinator holds until the
   * evidence changes (`derived` marks what flotilla last saw); flotilla's own
   * moves pass `derived: true`, and `restate` records a new reason for the
   * state an item is already in.
   */
  update(id: string, change: ItemChange, by = "person", why?: string, opts: { derived?: boolean; restate?: boolean } = {}): WorkItem {
    return this.locked(() => this.updateLocked(id, change, by, why, opts));
  }

  private updateLocked(id: string, change: ItemChange, by: string, why: string | undefined, opts: { derived?: boolean; restate?: boolean }): WorkItem {
    const item = this.items.get(id);
    if (!item) throw new Error(`no work item ${id}`);
    if (change.state !== undefined && !isWorkState(change.state)) throw new Error(`state must be one of ${WORK_STATES.join(", ")}`);
    const now = this.now();
    let changed = false;
    const set = <K extends keyof WorkItem>(k: K, v: WorkItem[K] | undefined) => {
      if (v === undefined) return;
      if (JSON.stringify(item[k]) === JSON.stringify(v)) return;
      item[k] = v;
      changed = true;
    };
    if (change.title !== undefined && change.title.trim()) set("title", change.title.trim());
    if (change.group !== undefined && change.group.trim()) set("group", change.group.trim());
    if (change.goal !== undefined) set("goal", change.goal.trim());
    if (change.notes !== undefined) set("notes", change.notes.trim());
    set("assessment", change.assessment);
    if (change.after !== undefined && JSON.stringify(item.after ?? []) !== JSON.stringify(this.afterOf(change.after, id))) set("after", this.afterOf(change.after, id));
    set("branch", change.branch);
    set("repo", change.repo);
    // An item from before told was kept takes the pull requests it had finished as told, the first time its pull requests change.
    if ((change.prs || change.pr) && item.told === undefined && change.told === undefined) {
      const was = item.prs?.length ? item.prs : item.pr ? [item.pr] : [];
      item.told = Object.fromEntries(was.filter((p) => p.state !== "open").map((p) => [p.url, p.state as "merged" | "closed"]));
      changed = true;
    }
    set("pr", change.pr);
    set("prs", change.prs);
    set("told", change.told);
    for (const b of change.boatBranches ?? []) {
      const list = item.boatBranches ?? [];
      const at = list.findIndex((x) => x.repo === b.repo && x.branch === b.branch && x.boat === b.boat && x.sandboxId === b.sandboxId);
      if (at < 0) {
        item.boatBranches = [...list, { ...b, ...(b.heads ? { heads: b.heads.slice(-10) } : {}) }];
        changed = true;
        continue;
      }
      // The same branch read again: its new tips join the ones seen.
      const was = list[at];
      const heads = [...new Set([...(was.heads ?? []), ...(b.heads ?? [])])].slice(-10);
      if (JSON.stringify(heads) === JSON.stringify(was.heads ?? [])) continue;
      item.boatBranches = list.map((x, i) => (i === at ? { ...x, heads } : x));
      changed = true;
    }
    for (const b of change.boats ?? []) {
      if (!item.boats.includes(b)) {
        item.boats.push(b);
        item.boatsAddedAt = { ...item.boatsAddedAt, [b]: now };
        changed = true;
      }
    }
    const seen = opts.derived && change.state ? change.state : change.derived;
    if (seen && item.derived !== seen) {
      item.derived = seen;
      changed = true;
    }
    if (change.state && change.state !== item.state) {
      item.history.push({ at: now, from: item.state, to: change.state, by, ...(why ? { why } : {}) });
      item.state = change.state;
      changed = true;
    } else if (change.state && opts.restate && why && item.history.at(-1)?.why !== why) {
      // The same state for a new reason, as when an open pull request is closed unmerged: the reason shown is the newest.
      item.history.push({ at: now, from: item.state, to: item.state, by, why });
      changed = true;
    }
    if (changed) {
      item.updatedAt = now;
      this.save();
    }
    return structuredClone(item);
  }

  /**
   * Records that the item's coordinator is told these pull requests ended, and forgets the told end of
   * ones open again. Returns the URLs newly recorded: each end is told once, by whichever process asks
   * first. An item from before told was kept records nothing.
   */
  markTold(id: string, ended: { url: string; state: "merged" | "closed" }[], reopened: string[] = []): string[] {
    return this.locked(() => {
      const item = this.items.get(id);
      if (!item || item.told === undefined) return [];
      const told = { ...item.told };
      const fresh: string[] = [];
      for (const e of ended) {
        if (told[e.url] === e.state) continue;
        told[e.url] = e.state;
        fresh.push(e.url);
      }
      let changed = fresh.length > 0;
      for (const u of reopened) {
        if (!told[u]) continue;
        delete told[u];
        changed = true;
      }
      if (changed) {
        item.told = told;
        this.save();
      }
      return fresh;
    });
  }

  /** A CLI worker can have no item; a cloud launcher may keep its plan in another work.json. */
  ciItem(boat: { name: string; id: string; coordinator?: string }): WorkItem {
    return this.locked(() => {
      const existing = [...this.items.values()].find((i) => i.ciSandbox === boat.id);
      if (existing) return structuredClone(existing);
      return this.addLocked([{ title: boat.name, coordinator: boat.coordinator }], "flotilla", boat.id)[0];
    });
  }

  /** Claim before the network calls: a concurrent pass or restart cannot refetch a log or wake twice. */
  claimCi(id: string, key: string): boolean {
    return this.locked(() => {
      const item = this.items.get(id);
      if (!item || item.ciSent?.[key] !== undefined) return false;
      (item.ciSent ??= {})[key] = this.now();
      this.save();
      return true;
    });
  }

  remove(id: string): void {
    this.locked(() => {
      if (this.items.delete(id)) this.save();
    });
  }
}

/** Every pull request an item has; an item from before there could be several has one in `pr`. */
export function prsOfItem(item: Pick<WorkItem, "pr" | "prs">): PullRequest[] {
  return item.prs?.length ? item.prs : item.pr ? [item.pr] : [];
}

/** The pull request that decides an item's state: the newest open one, else the newest merged, else the newest closed. */
export function decidingPr(prs: PullRequest[]): PullRequest | undefined {
  const newest = (state: PullRequest["state"]) =>
    prs.filter((p) => p.state === state).sort((x, y) => (x.createdAt ?? "").localeCompare(y.createdAt ?? "") || x.number - y.number).at(-1);
  return newest("open") ?? newest("merged") ?? newest("closed");
}

/** An open pull request that waits on no one: a draft (its boat or coordinator finishes it), or one that merges itself with no check failing. */
export function waitsOnNoOne(pr: PullRequest): boolean {
  return pr.state === "open" && Boolean(pr.draft || (pr.automerge && pr.checks !== "failing"));
}

/**
 * An open pull request with a failing check, on an item a coordinator has: the coordinator is told of the
 * check and has it fixed, so nothing is asked of the person yet. An item no coordinator has is the person's own.
 */
export function waitsOnCoordinator(item: Pick<WorkItem, "coordinator">, pr: PullRequest): boolean {
  return pr.state === "open" && !pr.draft && pr.checks === "failing" && Boolean(item.coordinator);
}

/**
 * What GitHub says against the state an item has, from its pull requests as last read: one merged and none
 * open is done; an open one is never done or not started, and a draft, or one that merges itself with no
 * check failing, does not wait on the person; nor does one with a failing check on an item a coordinator
 * has, which that coordinator is told of (`waiting`); pull requests all closed unmerged are not "not started".
 * `working` is whether a boat of the item has a turn running. Undefined when they say nothing against it.
 */
export function prTruth(item: Pick<WorkItem, "state" | "pr" | "prs" | "coordinator">, working = false): { state: WorkState; why: string; at?: number } | undefined {
  const prs = prsOfItem(item);
  const pr = decidingPr(prs);
  if (!pr) return undefined;
  const at = (iso?: string) => (iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : undefined);
  if (pr.state === "merged") return item.state === "done" ? undefined : { state: "done", why: `pull request #${pr.number} merged`, at: at(pr.mergedAt) };
  if (pr.state === "open") {
    const failing = waitsOnCoordinator(item, pr);
    const why = pr.draft
      ? `pull request #${pr.number} is a draft`
      : pr.automerge && pr.checks !== "failing"
        ? `pull request #${pr.number} merges itself once its checks pass`
        : failing
          ? `pull request #${pr.number} has a failing check`
          : `pull request #${pr.number} is open for review`;
    const open: WorkState = working || waitsOnNoOne(pr) ? "now" : failing ? "waiting" : "you";
    if (item.state === "done" || item.state === "left") return { state: open, why, at: at(pr.createdAt) };
    if (item.state === "you" && waitsOnNoOne(pr)) return { state: "now", why, at: at(pr.createdAt) };
    // Stopped with nothing asked of the person, and its pull request now is ready for them (or moving again).
    if (item.state === "waiting" && open !== "waiting") return { state: open, why, at: at(pr.createdAt) };
    return undefined;
  }
  // Closed without merging is not finished, and not unstarted either; a `done` set after it (the work dropped) holds.
  if (item.state === "left") return { state: "you", why: `pull request #${pr.number} closed without merging`, at: at(pr.closedAt) };
  return undefined;
}

/**
 * The item as it reads now: its state as GitHub has it (`prTruth`), with the change as the newest line of its
 * history, so a box, its hover and what waits on the person all say the same. The item itself when they agree.
 */
export function asRead(item: WorkItem, working = false): WorkItem {
  const t = prTruth(item, working);
  if (!t) return item;
  return { ...item, state: t.state, history: [...item.history, { at: t.at ?? item.updatedAt, from: item.state, to: t.state, by: "flotilla", why: `${t.why} (GitHub)` }] };
}

/**
 * The item a coordinator may change: its own, or one no coordinator has.
 * Without a coordinator, as at a terminal or on the page, any item.
 */
export function guardItem(store: WorkStore, id: string, coordinator?: string): WorkItem {
  const item = store.get(id);
  if (!item) throw new Error(`no work item ${id}`);
  if (coordinator && item.coordinator && item.coordinator !== coordinator) {
    throw new Error(`${id} is another coordinator's work item (${item.coordinator}); leave it to that coordinator`);
  }
  return item;
}
