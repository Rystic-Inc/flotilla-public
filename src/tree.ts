// The work tree: person → goal → coordinator → state → branch → work item → pull request, in the
// `work-tree` skill's row shape (docs/work-tree/DISPLAY-RULES.md). One pure builder joins the
// coordinators, the boats and the work items; `/api/tree`, the live `/tree` page and
// `flotilla tree --json|--html` all draw what it returns. Coordinators that serve one goal share one
// goal box, and a coordinator with no goal hangs straight off the person.
import { readFileSync } from "node:fs";
import { UNKNOWN_PERSON } from "./config.ts";
import { redactDeep } from "./redact.ts";
import { classify } from "./routing.ts";
import { withStyle } from "./style.ts";
import { treeTitle, withTitle } from "./title.ts";
import { openSummary, type OpenItem } from "./open.ts";
import { asRead, type WorkItem, type WorkState } from "./work.ts";

/** A coordinator as the tree needs it (a subset of `/api/coordinators`' view). */
export interface TreeCoordinator {
  id: string;
  name: string;
  /** A turn is running. */
  busy?: boolean;
  /** the coordinator's own goal, one at a time. */
  goal?: { text: string; met?: boolean; setAt?: number; metAt?: number } | null;
  /** Who started it (`CoordinatorInfo.person`); unset on one from before that. */
  person?: string;
  /** The person retired it (`flotilla retire`): the tree leaves it, its items and its boats out. */
  retired?: boolean;
  createdAt?: number;
}

/** A boat as the tree needs it (a subset of `/api/boats`' view). */
export interface TreeBoat {
  name: string;
  state: string;
  routing?: WorkItem["routing"];
  coordinator?: string;
  item?: string;
  role?: string;
  parent?: string;
  /** Who started it (its `flotilla.by` label); unset on a boat from before the label. */
  by?: string;
  createdAt?: string;
  glance?: { working?: boolean; failed?: boolean; status?: string; reason?: string; latest?: string; prs?: { url: string; label?: string }[] };
}

/** A box's style on the page (DISPLAY-RULES.md): `fail` is a boat that failed or a pull request whose check fails with no chat on it. */
export type BoxStyle = "person" | "agent" | "none" | "run" | "wait" | "future" | "fail";

export interface TreeItem {
  l: string;
  r: string | null;
  t: string;
  lc: BoxStyle;
  rc: BoxStyle;
  s: WorkState;
  /** The work item's id; absent for a boat with no item or a goal. */
  id?: string;
  /** Who started the boats on the row: a boat's own row, or a work item's with boats; `unknown` for a boat with no label. */
  by?: string;
}

export interface TreeBranch {
  label: string;
  title: string;
  /** The goal it sits under; `""` for none. */
  goal: string;
  items: TreeItem[];
}

export interface TreeOwner {
  id: string;
  order: number;
  label: string;
  title: string;
  cls: "run" | "wait" | "agent";
  /** ISO time of the newest change in its rows. */
  at: string;
  /**
   * Who started it: a coordinator's person (`unknown` for one from before that is recorded); for work no
   * open coordinator owns, the people who started its boats. Absent when there is no one to name.
   */
  by?: string;
  /**
   * The goals it serves, each drawn before it (Person → Goal → Agent). Owners whose goal has the same
   * label share one goal box, so every owner of one goal carries the same label, cls and title, and the
   * owners come one after another. None: the owner hangs straight off the person.
   */
  goals: { label: string; cls: "goal" | "goalmet"; title: string }[];
  branches: TreeBranch[];
}

export interface TreeMeta {
  h1: string;
  sub: string;
  note: string;
  /** What waits on the person, one line each, starting with what to do: "Approve #108: Word count implemented". */
  needs: string[];
  person: { label: string; title: string };
  counts: { n: string; label: string }[];
  /** The open queue (`flotilla open`), when any item in it is open: rulings, follow-ups, and rulings waiting over 4 hours. */
  open?: { rulings: number; followups: number; overdue: number };
  /** ISO time of the newest change on the page. */
  at: string;
  /** The cloud home box the tree is from (`zach-home`), which the page's title starts with; unset run locally. */
  box?: string;
}

/** `meta/page` and `owners/<id>`, as the skill's Artifact database held them. */
export interface Tree {
  meta: TreeMeta;
  owners: TreeOwner[];
}

export interface TreeInput {
  /** Preview assessed work before a launcher chooses an account or a trial arm. */
  routingEnabled?: boolean;
  coordinators: TreeCoordinator[];
  boats: TreeBoat[];
  items: WorkItem[];
  /** The open queue's items; only the open ones are counted. */
  open?: OpenItem[];
  /** The time a ruling's wait is judged by (the open queue's clock); now when unset. */
  now?: number;
  person?: string;
  /** The cloud home box this runs on, which the page is titled with. */
  box?: string;
}

// Longest names sent, in characters (DISPLAY-RULES.md); the page cuts each to the width its box is drawn at.
const MAX = { agent: 28, goal: 34, branch: 80, item: 80 };
const GONE = new Set(["stopped", "archived", "deleted"]);
const FAILED = new Set(["failed", "error"]);
const BY_HAND = "by-hand";
const FOUND = "Found on the way";
/** The group of the work item that is a coordinator's goal's end step. */
const GOAL = "Goal";

/** Cut to `n` characters, ending in an ellipsis when cut. */
export function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
}

const utc = (ms: number | string | undefined): string => {
  if (ms === undefined || ms === "") return "";
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "" : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
};
const iso = (ms: number): string => new Date(ms || 0).toISOString();
/** Who started a boat, as shown: its label, or `unknown` for a boat from before the label. */
const byOf = (b: TreeBoat): string => b.by?.trim() || UNKNOWN_PERSON;
/** The people who started these boats, each once, in the order first seen; undefined for no boats. */
const byAll = (boats: TreeBoat[]): string | undefined => (boats.length ? [...new Set(boats.map(byOf))].join(", ") : undefined);
const lines = (...xs: (string | undefined | false)[]): string => xs.filter(Boolean).join("\n");

/**
 * What the `now` box on the right says for an open pull request. `checks` is unset when GitHub
 * reports no checks on it: nothing runs and nothing fails, so it reads green.
 */
function openPr(pr: NonNullable<WorkItem["pr"]>): string {
  if (pr.draft) return `#${pr.number} draft`;
  if (pr.checks === "pending") return `#${pr.number} checks`;
  if (pr.checks === "failing") return `#${pr.number} failing`;
  return `#${pr.number} green`;
}

/** An open pull request's box: running while a chat works on it, failed when a check fails and none does, else open. */
function prBox(pr: NonNullable<WorkItem["pr"]>, working: boolean): { r: string; rc: BoxStyle } {
  const r = openPr(pr);
  return { r, rc: working ? "run" : r.endsWith(" failing") ? "fail" : "none" };
}

/** The right box of an item, from DISPLAY-RULES.md's table and nowhere else. */
function rightBox(item: WorkItem, pr: WorkItem["pr"], live: TreeBoat[], ranBefore: boolean, waitsFor: WorkItem[] = []): { r: string; rc: BoxStyle } {
  // Running means Boat shows a turn running; a boat still launching has none yet.
  const working = live.some((b) => b.glance?.working);
  switch (item.state) {
    case "done":
      return { r: pr?.state === "merged" ? `✓ #${pr.number} merged` : "✓ done", rc: "agent" };
    case "you":
      return { r: pr?.state === "open" ? "your yes" : "your hands", rc: "wait" };
    case "waiting": {
      if (pr?.state === "open") return prBox(pr, false);
      // What it waits for comes first: one item by its open pull request when it has one, several by their number.
      const first = waitsFor[0]?.pr?.state === "open" ? waitsFor[0].pr : undefined;
      if (waitsFor.length) return { r: waitsFor.length === 1 ? (first ? `after #${first.number}` : "after 1 item") : `after ${waitsFor.length} items`, rc: "none" };
      if (live.length) return { r: "waiting: boat idle", rc: "none" };
      return { r: ranBefore ? "waiting: boat gone" : "waiting: no boat", rc: "none" };
    }
    case "left":
      return { r: "not started", rc: "future" };
    case "now": {
      if (pr?.state === "open") return prBox(pr, working);
      if (pr?.state === "closed") return { r: "blocked: PR closed", rc: "none" };
      if (pr?.state === "merged") return { r: "blocked: merged", rc: "none" };
      if (working) return { r: "running", rc: "run" };
      if (live.some((b) => FAILED.has(b.state) || b.glance?.failed)) return { r: "blocked: boat failed", rc: "fail" };
      if (live.some((b) => b.state === "launching")) return { r: "blocked: boat starting", rc: "none" };
      if (live.length) return { r: "blocked: boat idle", rc: "none" };
      return { r: ranBefore ? "blocked: boat gone" : "blocked: no boat", rc: "none" };
    }
  }
}

/** The left box's style: whose it is, or that it waits or has not started. */
function leftStyle(item: WorkItem): BoxStyle {
  if (item.state === "left") return "future";
  if (item.state === "you") return "wait";
  return !item.coordinator || item.history.some((h) => h.by === "person") ? "person" : "agent";
}

/** What a person must do for an item that waits on them. */
function ask(item: WorkItem): string {
  const prs = prsOf(item);
  // Every pull request closed and none merged: the work was not taken, and the person redoes or drops it.
  if (prs.length && prs.every((p) => p.state === "closed")) {
    const nums = prs.map((p) => `#${p.number}`).join(", ");
    return `pull request${prs.length > 1 ? "s" : ""} ${nums} closed without merging: redo the work or drop it`;
  }
  // Part of it merged (its own row under Done) and a follow-up is open. The merged one is not named here,
  // so it is never read as sitting on this item too.
  const open = prs.filter((p) => p.state === "open");
  if (mergedBefore(item).length && open.length) {
    return `${open.map((p) => `#${p.number}`).join(", ")} ${open.length > 1 ? "are follow-ups" : "is a follow-up"} to work that already merged, open for your review`;
  }
  const why = [...item.history].reverse().find((h) => h.to === "you" && h.why)?.why;
  const pr = item.pr?.state === "open" ? ` (${item.pr.url})` : "";
  return why || item.notes || (item.pr?.state === "open" ? `review and merge #${item.pr.number}` : "decide how it goes on") + pr;
}

/** One line for the header's "Needs you" list, starting with what the person does. */
function need(item: WorkItem): string {
  const prs = prsOf(item);
  const nums = (ps: typeof prs) => ps.map((p) => `#${p.number}`).join(", ");
  if (prs.length && prs.every((p) => p.state === "closed")) return `Redo or drop ${nums(prs)}: ${item.title} (closed without merging)`;
  const open = prs.filter((p) => p.state === "open");
  if (open.length) return `Approve ${nums(open)}: ${item.title}${mergedBefore(item).length ? " (follow-up to merged work)" : ""}`;
  const why = [...item.history].reverse().find((h) => h.to === "you" && h.why)?.why || item.notes;
  return `Decide: ${why ? `${why} (${item.title})` : `how ${item.title} goes on`}`;
}

/** Every pull request of an item: `prs` when the store has it, else the one `pr` (as `prsOfItem` in work-tracker.ts). */
const prsOf = (item: WorkItem): NonNullable<WorkItem["pr"]>[] => (item.prs?.length ? item.prs : item.pr ? [item.pr] : []);
/** The pull requests that merged while the item goes on with another one: finished work in their own right. */
const mergedBefore = (item: WorkItem): NonNullable<WorkItem["pr"]>[] =>
  item.state === "done" ? [] : prsOf(item).filter((p) => p.state === "merged" && (!item.pr || p.url !== item.pr.url));
// A closed pull request is said to be unmerged in so many words: a reader takes "closed" for finished.
const PR_STATE: Record<NonNullable<WorkItem["pr"]>["state"], string> = { open: "open", merged: "merged", closed: "closed, not merged" };
const prLine = (pr: NonNullable<WorkItem["pr"]>): string =>
  `#${pr.number} ${PR_STATE[pr.state]}: ${pr.url}${pr.mergedAt ? `, merged ${utc(pr.mergedAt)}` : ""}${pr.closedAt && !pr.mergedAt ? `, closed ${utc(pr.closedAt)}` : ""}`;

/** What a boat said last: its last message or error, up to 300 characters. */
const latestOf = (b: TreeBoat): string | undefined => b.glance?.latest || b.glance?.reason || undefined;

/**
 * A row whose boats have said something hovers as its name and what they said last, and nothing else:
 * one boat's words alone, several boats' each after the boat's name.
 */
function saidLast(title: string, live: TreeBoat[]): string | undefined {
  const said = live.filter(latestOf);
  if (!said.length) return undefined;
  return lines(title, ...said.map((b) => (said.length === 1 ? latestOf(b) : `${b.name}: ${latestOf(b)}`)));
}

function routeLine(r: WorkItem["routing"]): string | undefined {
  if (!r) return;
  return [r.selected ?? r.requested, r.model, r.mode === "shadow" && r.suggested && `suggested ${r.suggested}`, r.reason].filter(Boolean).join(" · ");
}

function hover(item: WorkItem, live: TreeBoat[], goal: string | undefined, holder?: WorkItem, after: WorkItem[] = [], routingEnabled = false): string {
  // Done work keeps its full hover (what merged, and when); work under way shows only what its boats said last.
  const short = item.state === "done" ? undefined : saidLast(item.title, live);
  let route = routeLine(item.routing ?? live.find((b) => b.routing)?.routing);
  if (!route && routingEnabled && item.state === "left" && item.assessment) {
    const suggestion = classify(item.assessment);
    route = `Suggested ${suggestion.type} · ${suggestion.reason}`;
  }
  if (short) return lines(short, route);
  const last = item.history[item.history.length - 1];
  const boats = item.boats.map((n) => {
    const b = live.find((x) => x.name === n);
    return b ? `${n} (${b.glance?.working ? "working" : b.state}, started by ${byOf(b)})` : `${n} (gone)`;
  });
  for (const b of live) if (!item.boats.includes(b.name)) boats.push(`${b.name} (${b.glance?.working ? "working" : b.state}, started by ${byOf(b)})`);

  // A pull request another item shows is named there only, so it is never read as on two items.
  const pr = holder && holder !== item ? undefined : item.pr;
  return lines(
    item.title,
    `Work item ${item.id} · ${item.group}${goal ? ` · goal: ${goal}` : ""}`,
    route,
    item.state === "you" && `Waits on you: ${ask(item)}`,
    item.state === "waiting" && `Waiting, not on you: ${item.coordinator ? "its coordinator moves it on" : "nothing here asks for you"}`,
    after.length > 0 && `After: ${after.map((a) => `${a.title} (${a.id}, ${a.state === "done" ? "done" : "not done"})`).join("; ")}`,
    last && `${last.to} since ${utc(last.at)}${last.by ? `, by ${last.by}` : ""}${last.why ? `: ${last.why}` : ""}`,
    boats.length > 0 && `Boats: ${boats.join(", ")}`,
    item.branch && `Branch: ${item.repo ? `${item.repo} ` : ""}${item.branch}`,
    pr && `Pull request ${prLine(pr)}`,
    // The item's other pull requests, oldest first (DISPLAY-RULES.md, Items 8: the box shows the one that decides its state).
    // One that merged while the item goes on is its own done row, and is named there only.
    ...prsOf(item)
      .filter((p) => (!item.pr || p.url !== item.pr.url) && !mergedBefore(item).includes(p))
      .map((p) => `Also pull request ${prLine(p)}`),
    mergedBefore(item).length > 0 && "Part of this work already merged; it shows as its own row under Done",
    holder && holder !== item && `Its pull request is shown on ${holder.title} (${holder.id})`,
    item.notes && `Notes: ${item.notes}`,
    `Planned ${utc(item.createdAt)}, changed ${utc(item.updatedAt)}`,
  );
}

/** A boat no work item names, drawn as its own item so no running work goes unseen. */
function boatItem(b: TreeBoat): TreeItem {
  const pr = b.glance?.prs?.[0];
  const by = byOf(b);
  const t = lines(
    saidLast(`Boat ${b.name}`, [b]) ??
      lines(`Boat ${b.name}, on no work item`, `Boat state: ${b.glance?.working ? "working" : b.state}`, `Started by ${by}`, pr && `Pull request: ${pr.url}`, b.createdAt && `Launched ${utc(b.createdAt)}`),
    routeLine(b.routing),
  );
  const l = clip(b.name, MAX.item);
  if (b.glance?.working) return { l, r: "running", t, lc: "agent", rc: "run", s: "now", by };
  if (FAILED.has(b.state) || b.glance?.failed) return { l, r: "blocked: boat failed", t, lc: "agent", rc: "fail", s: "now", by };
  if (b.state === "launching") return { l, r: "blocked: boat starting", t, lc: "agent", rc: "none", s: "now", by };
  if (b.glance?.status === "needs_you") return { l, r: "your hands", t, lc: "wait", rc: "wait", s: "you", by };
  if (GONE.has(b.state)) return { l, r: "✓ done", t, lc: "agent", rc: "agent", s: "done", by };
  return { l, r: "blocked: boat idle", t, lc: "agent", rc: "none", s: "now", by };
}

const STATE_ORDER: Record<WorkState, number> = { done: 0, now: 1, waiting: 2, you: 3, left: 4 };

/** Builds the tree. Secrets in titles, notes and reasons are redacted. */
export function buildTree(raw: TreeInput): Tree {
  // Redacted before anything is cut to a column's width: a cut secret no longer matches what redaction looks for.
  const redacted = redactDeep(raw);
  // A retired coordinator, its work items and its boats are left out; the counts say how many coordinators that is.
  const retired = new Set(redacted.coordinators.filter((c) => c.retired).map((c) => c.id));
  const input: TreeInput = retired.size
    ? {
        ...redacted,
        coordinators: redacted.coordinators.filter((c) => !retired.has(c.id)),
        items: redacted.items.filter((i) => !(i.coordinator && retired.has(i.coordinator))),
        boats: redacted.boats.filter((b) => !(b.coordinator && retired.has(b.coordinator))),
      }
    : redacted;
  const person = input.person?.trim() || "You";
  const boats = input.boats.filter((b) => b.role !== "coordinator");
  const coords = [...input.coordinators].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  // Each item as GitHub has it when the tree is read (`asRead` in src/work.ts): a state its pull requests say
  // otherwise of (merged, yet not done; open, yet done or not started; a draft, yet waiting on the person) is not shown.
  const items = input.items.map((i) => asRead(i, boats.some((b) => (b.item === i.id || i.boats.includes(b.name)) && b.glance?.working)));
  const itemIds = new Set(items.map((i) => i.id));
  const byId = new Map(items.map((i) => [i.id, i]));

  type Draft = { id: string; label: string; title: string; busy: boolean; goal?: TreeCoordinator["goal"]; person?: string; open: boolean; branches: Map<string, TreeBranch>; boats: TreeBoat[]; at: number; order: number };
  const owners = new Map<string, Draft>();
  const ownerOf = (coordinator: string | undefined): Draft => {
    const id = coordinator && coordinator.trim() ? coordinator : BY_HAND;
    let o = owners.get(id);
    if (!o) {
      const c = coords.find((x) => x.id === id);
      o = {
        id,
        label: clip(c?.name ?? (id === BY_HAND ? "By hand" : id), MAX.agent),
        title: c ? `Coordinator ${c.name} (${c.id})` : id === BY_HAND ? "Work no coordinator owns" : `Coordinator ${id} (closed)`,
        busy: Boolean(c?.busy),
        goal: c?.goal,
        person: c?.person?.trim() || undefined,
        open: Boolean(c),
        branches: new Map(),
        boats: [],
        at: c?.goal?.setAt ?? 0,
        order: c ? coords.indexOf(c) : coords.length + (id === BY_HAND ? 1000 : owners.size),
      };
      owners.set(id, o);
    }
    return o;
  };
  for (const c of coords) ownerOf(c.id);

  // Keyed by the whole group name: two long names that cut to the same label stay two branches.
  const branchOf = (o: Draft, group: string): TreeBranch => {
    let b = o.branches.get(group);
    if (!b) o.branches.set(group, (b = { label: clip(group, MAX.branch), title: group, goal: "", items: [] }));
    return b;
  };
  // One pull request sits on one item (DISPLAY-RULES.md, Items 1): the oldest item that carries it.
  const prOwner = new Map<string, WorkItem>();
  const prKey = (pr: NonNullable<WorkItem["pr"]>) => `${pr.repo}#${pr.number}`.toLowerCase();
  for (const item of items) if (item.pr && !prOwner.has(prKey(item.pr))) prOwner.set(prKey(item.pr), item);

  const counts = { done: 0, total: 0, you: 0, goals: 0, goalsMet: 0, running: 0 };
  const openPrs = new Set<string>();
  const waits: string[] = [];
  const needs: string[] = [];
  let newest = 0;

  for (const item of items) {
    const o = ownerOf(item.coordinator);
    // Its boats: those labelled with it, and those it lists whose label names no item there is.
    const live = boats.filter((b) => b.item === item.id || (item.boats.includes(b.name) && !(b.item && itemIds.has(b.item))));
    o.boats.push(...live);
    const goalText = o.goal?.text;
    const holder = item.pr && prOwner.get(prKey(item.pr));
    const pr = holder === item ? item.pr : undefined;
    // The items it waits for (`after`), as they read now.
    const after = (item.after ?? []).flatMap((id) => byId.get(id) ?? []);
    const { r, rc } = rightBox(item, pr, live, item.boats.length > 0, after.filter((a) => a.state !== "done"));
    const by = byAll(live);
    branchOf(o, item.group).items.push({
      l: clip(item.title, MAX.item),
      r,
      t: hover(item, live, goalText ?? item.goal, holder, after, input.routingEnabled),
      lc: leftStyle(item),
      rc,
      s: item.state,
      id: item.id,
      ...(by ? { by } : {}),
    });
    // A pull request that merged while its item goes on with a follow-up is finished work in its own right:
    // its own done row, the only place it is named, so it is never read as on two rows.
    for (const p of mergedBefore(item)) {
      branchOf(o, item.group).items.push({
        l: clip(item.title, MAX.item),
        r: `✓ #${p.number} merged`,
        t: lines(`${item.title}: pull request #${p.number}`, `Pull request ${prLine(p)}`, `Finished. Work item ${item.id} goes on with a follow-up.`),
        lc: "agent",
        rc: "agent",
        s: "done",
      });
    }
    // A boat can go on working after its item is done (its pull request merged). The item stays done, and
    // the turn shows as its own running row beside it, so running work never goes unseen.
    if (item.state === "done") {
      for (const b of live.filter((x) => x.glance?.working)) {
        branchOf(o, item.group).items.push({
          l: clip(b.name, MAX.item),
          r: "running",
          t: saidLast(`${b.name}, after ${item.title}`, [b]) ?? lines(`Boat ${b.name} is working on after ${item.title} (${item.id}) was done`, `Started by ${byOf(b)}`),
          lc: "agent",
          rc: "run",
          s: "now",
          by: byOf(b),
        });
      }
    }
    // The goal's end step is counted as the goal ("goals met"), not as an item.
    if (item.group !== GOAL) {
      counts.total++;
      if (item.state === "done") counts.done++;
    }
    // Every open pull request on the page, not only the one each box shows (DISPLAY-RULES.md, Header 2).
    for (const p of prsOf(item)) if (p.state === "open") openPrs.add(prKey(p));
    if (item.state === "you") {
      counts.you++;
      waits.push(`${item.title}: ${ask(item)}`);
      needs.push(need(item));
    }
    o.at = Math.max(o.at, item.updatedAt);
    newest = Math.max(newest, item.updatedAt);
  }

  for (const b of boats) {
    if (b.item && itemIds.has(b.item)) continue;
    if (items.some((i) => i.boats.includes(b.name))) continue; // shown as one of that item's boats
    const o = ownerOf(b.coordinator);
    o.boats.push(b);
    const it = boatItem(b);
    branchOf(o, FOUND).items.push(it);
    counts.total++;
    if (it.s === "done") counts.done++;
    if (it.s === "you") {
      counts.you++;
      waits.push(`${b.name}: the boat asks for a person`);
      needs.push(`Decide: ${b.glance?.reason || `boat ${b.name} asks for a person`}`);
    }
    const at = b.createdAt ? Date.parse(b.createdAt) || 0 : 0;
    o.at = Math.max(o.at, at);
    newest = Math.max(newest, at);
  }

  // Owners that serve one goal share one goal box (Person → Goal → Agent): the goal is keyed by its text,
  // whatever its case, and drawn with the first owner's words. It is met once every owner serving it has met it.
  const goalKey = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
  type SharedGoal = { key: string; text: string; label: string; met: boolean; owners: Draft[]; hasEndStep: boolean };
  const shared = new Map<string, SharedGoal>();
  const kept = [...owners.values()].filter((o) => o.branches.size || o.goal?.text).sort((a, b) => a.order - b.order);
  for (const o of kept) {
    if (!o.goal?.text) continue;
    const key = goalKey(o.goal.text);
    let g = shared.get(key);
    if (!g) shared.set(key, (g = { key, text: o.goal.text, label: clip(o.goal.text, MAX.goal), met: true, owners: [], hasEndStep: false }));
    g.owners.push(o);
    g.met &&= Boolean(o.goal.met);
    // The goal's end step is a work item in the group "Goal" when a coordinator made one.
    if (o.branches.has(GOAL)) g.hasEndStep = true;
  }
  const goalOf = (o: Draft): SharedGoal | undefined => (o.goal?.text ? shared.get(goalKey(o.goal.text)) : undefined);
  const goalTitle = (g: SharedGoal): string => {
    if (g.owners.length === 1) {
      const c = g.owners[0].goal!;
      return lines(`Goal: ${g.text}`, g.met ? `Met ${utc(c.metAt)}` : "Not met yet", c.setAt !== undefined && `Set by the coordinator ${utc(c.setAt)}`);
    }
    const by = (o: Draft, at: number | undefined) => `${o.label}${at !== undefined ? ` ${utc(at)}` : ""}`;
    const met = g.owners.filter((o) => o.goal!.met);
    const notYet = g.owners.filter((o) => !o.goal!.met);
    return lines(
      `Goal: ${g.text}`,
      g.met ? `Met by every coordinator serving it: ${met.map((o) => by(o, o.goal!.metAt)).join(", ")}` : "Not met yet",
      !g.met && met.length > 0 && `Met by ${met.map((o) => by(o, o.goal!.metAt)).join(", ")}; not yet by ${notYet.map((o) => o.label).join(", ")}`,
      `Served by ${g.owners.length} coordinators: ${g.owners.map((o) => o.label).join(", ")}`,
      `Set by ${g.owners.map((o) => by(o, o.goal!.setAt)).join(", ")}`,
    );
  };
  for (const g of shared.values()) {
    counts.goals++;
    if (g.met) counts.goalsMet++;
  }
  // Each goal's owners one after another, where its first owner stands; an owner with no goal stays where it stands.
  const firstOf = (o: Draft): number => goalOf(o)?.owners[0].order ?? o.order;
  kept.sort((a, b) => firstOf(a) - firstOf(b) || a.order - b.order);
  // Every coordinator keeps its own end step for its goal (a work item in the group "Goal"). When several serve
  // one goal, their end steps are one step of that goal: drawn once (DISPLAY-RULES.md, Items 7), on the goal's
  // last owner, so it ends the goal's box. The row shown is the one furthest from done (one waiting on the person
  // first), so it reads done only when every one is; its hover names each of them.
  const END_FIRST: Record<WorkState, number> = { you: 0, waiting: 1, now: 2, left: 3, done: 4 };
  for (const g of shared.values()) {
    const ends = g.owners.flatMap((o) => (o.branches.get(GOAL)?.items ?? []).map((i) => ({ o, i })));
    const steps = ends.filter((e) => e.i.id);
    if (g.owners.length < 2 || steps.length < 2) continue;
    const shown = [...steps].sort((a, b) => END_FIRST[a.i.s] - END_FIRST[b.i.s])[0];
    const STATE_WORD: Record<WorkState, string> = { done: "done", now: "now", waiting: "waiting, not on you", you: "waits on you", left: "not started" };
    const t = lines(
      shown.i.t,
      `One end step for the goal, which ${g.owners.map((o) => o.label).join(", ")} serve; each keeps its own:`,
      ...steps.map((e) => `  ${e.o.label}: work item ${e.i.id}, ${STATE_WORD[e.i.s]}`),
    );
    const last = g.owners[g.owners.length - 1];
    const merged: TreeBranch = { label: GOAL, title: GOAL, goal: "", items: [{ ...shown.i, t }, ...ends.filter((e) => !e.i.id).map((e) => e.i)] };
    for (const o of g.owners) o.branches.delete(GOAL);
    last.branches.set(GOAL, merged);
  }

  const out: TreeOwner[] = [];
  for (const o of kept) {
    // The goal's end step is a work item in the group "Goal" when the coordinator made one; it is drawn last.
    const goalBranch = o.branches.get(GOAL);
    const branches = [...o.branches.values()].filter((b) => b !== goalBranch);
    if (goalBranch) branches.push(goalBranch);
    for (const b of branches) b.items.sort((x, y) => STATE_ORDER[x.s] - STATE_ORDER[y.s]);
    const goals: TreeOwner["goals"] = [];
    const g = goalOf(o);
    if (g) {
      goals.push({ label: g.label, cls: g.met ? "goalmet" : "goal", title: goalTitle(g) });
      for (const b of branches) b.goal = g.label;
      // No coordinator of the goal made its end step: a stand-in is the last item under Left, in a branch named
      // "Goal" (DISPLAY-RULES.md, Items 7), drawn once per goal, on its last owner, so it ends the goal's box.
      if (!g.hasEndStep && g.owners[g.owners.length - 1] === o) {
        const served = g.owners.length > 1 ? `\nServed by ${g.owners.map((x) => x.label).join(", ")}` : "";
        branches.push({
          label: "Goal",
          title: `Goal: ${g.text}`,
          goal: g.label,
          items: [
            g.met
              ? { l: clip(g.text, MAX.item), r: "✓ done", t: `Goal met: ${g.text}${served}`, lc: "agent", rc: "agent", s: "done" }
              : { l: clip(g.text, MAX.item), r: "not started", t: `Goal: ${g.text}${served}`, lc: "future", rc: "future", s: "left" },
          ],
        });
      }
    }
    const working = o.boats.filter((b) => b.glance?.working);
    counts.running += working.length + (o.busy ? 1 : 0);
    const waiting = branches.some((b) => b.items.some((i) => i.s === "you"));
    const boatNames = [...new Set(o.boats.map((b) => b.name))];
    // A coordinator names who started it; work no open coordinator owns names who started its boats.
    const by = o.open ? (o.person ?? UNKNOWN_PERSON) : byAll(o.boats);
    out.push({
      id: o.id,
      // Where it is drawn: owners of one goal sit together.
      order: out.length,
      label: o.label,
      title: lines(o.title, by && `Started by ${by}`, g && `Goal: ${g.text}`, o.busy ? "Its chat is working" : "Its chat is idle", boatNames.length > 0 && `Boats: ${boatNames.join(", ")}`),
      cls: o.busy || working.length ? "run" : waiting ? "wait" : "agent",
      at: iso(o.at),
      goals,
      branches,
      ...(by ? { by } : {}),
    });
  }

  // Each goal once, however many coordinators serve it.
  const goalTexts = [...shared.values()].map((g) => g.text);
  const names = out.map((o) => o.label);
  const meta: TreeMeta = {
    h1: goalTexts.length ? goalTexts.join(" · ") : "Work tree",
    sub: names.length
      ? `${goalTexts.length ? `Goal${goalTexts.length === 1 ? "" : "s"} of ` : "Work of "}${names.join(", ")}, as flotilla sees its coordinators, boats and work items.`
      : "No coordinators, boats or work items yet.",
    note: waits.length ? waits.map((w) => `Waits on you: ${w}`).join("\n") : "Nothing waits on you.",
    needs,
    person: { label: person, title: `${person}: every coordinator and boat below works for you` },
    counts: [
      { n: `${counts.goalsMet}/${counts.goals}`, label: "goals met" },
      { n: `${counts.done}/${counts.total}`, label: "items done" },
      { n: String(counts.running), label: "chats running" },
      { n: String(openPrs.size), label: "pull requests open" },
      { n: String(counts.you), label: "waiting on you" },
      ...(retired.size ? [{ n: String(retired.size), label: `retired coordinator${retired.size === 1 ? "" : "s"} hidden` }] : []),
    ],
    at: iso(newest),
    ...(input.box ? { box: input.box } : {}),
  };
  const open = openSummary(input.open ?? [], input.now);
  if (open.rulings + open.followups) meta.open = open;
  return redactDeep({ meta, owners: out });
}

/** One box that hangs off the person: a goal with every agent that serves it, or an agent with no goal. */
export interface TreeTop {
  goal: TreeOwner["goals"][number] | null;
  agents: { owner: TreeOwner; branches: TreeBranch[] }[];
}

/**
 * What hangs off the person, as the page draws it (Person → Goal → Agent), in the order it first appears:
 * one goal per goal label, holding each agent that serves it with its branches under that goal, and an
 * agent's branches under no goal as that agent alone. A branch sits under the goal its `goal` names, else
 * the owner's first goal; `goal: ""` (or an owner with no goals) is no goal. A goal reads met only when
 * every agent serving it says so. `tops()` in src/ui/tree.html does the same for the page.
 */
export function treeTops(tree: Tree): TreeTop[] {
  const out: TreeTop[] = [];
  const byGoal = new Map<string, TreeTop>();
  for (const o of tree.owners) {
    const goals = (o.goals ?? []).filter((g) => g?.label);
    const under = new Map<string, TreeBranch[]>(goals.map((g) => [g.label, []]));
    const none: TreeBranch[] = [];
    for (const b of o.branches ?? []) {
      if (!b.items?.length) continue;
      const g = !goals.length || b.goal === "" ? undefined : (goals.find((x) => x.label === b.goal) ?? goals[0]);
      (g ? under.get(g.label)! : none).push(b);
    }
    for (const g of goals) {
      let top = byGoal.get(g.label);
      if (!top) byGoal.set(g.label, (top = { goal: { ...g }, agents: [] })), out.push(top);
      else if (g.cls !== "goalmet") top.goal!.cls = "goal";
      top.agents.push({ owner: o, branches: under.get(g.label)! });
    }
    if (none.length) out.push({ goal: null, agents: [{ owner: o, branches: none }] });
  }
  return out;
}

/** The open queue in one line: "Open: 2 rulings (1 waiting over 4h), 1 follow-up · flotilla open". */
export function openLine(open: NonNullable<TreeMeta["open"]>): string {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts = [
    ...(open.rulings ? [`${plural(open.rulings, "ruling", "rulings")}${open.overdue ? ` (${open.overdue} waiting over 4h)` : ""}`] : []),
    ...(open.followups ? [plural(open.followups, "follow-up", "follow-ups")] : []),
  ];
  return `Open: ${parts.join(", ")} · flotilla open`;
}

/** The tree as plain text: the open queue's count when any is open, heading, counts, each goal and its agents' items by state, and what waits on the person. */
export function treeText(tree: Tree): string {
  const STATE: Record<WorkState, string> = { done: "Done", now: "Now", waiting: "Waiting", you: "On you", left: "Left" };
  // Finished work first: every merged pull request, whatever the state of its item, so work that merged
  // reads as finished even when its item goes on with a follow-up.
  const nameOf = (i: TreeItem): string => (i.id ? i.t.split("\n")[0] : i.r?.startsWith("✓ #") ? i.t.split("\n")[0].replace(/: pull request #\d+$/, "") : i.l);
  const merged = tree.owners.flatMap((o) =>
    o.branches.flatMap((b) => b.items.flatMap((i) => [...new Set([...`${i.r ?? ""}\n${i.t}`.matchAll(/#(\d+) merged/g)].map((m) => Number(m[1])))].map((n) => ({ n, of: nameOf(i) })))),
  );
  const listed = [...new Map(merged.sort((a, b) => a.n - b.n).map((m) => [m.n, `pull request #${m.n} (${m.of})`])).values()];
  const out: string[] = [
    ...(tree.meta.open ? [openLine(tree.meta.open)] : []),
    tree.meta.h1,
    tree.meta.counts.map((c) => `${c.n} ${c.label}`).join(" · "),
    listed.length ? `Finished, merged: ${listed.join(", ")}` : "Finished, merged: no pull requests",
  ];
  // Person → Goal → Agent, as the page draws it: a goal, then each agent serving it, one step in; an agent with no goal at the left.
  const agent = (o: TreeOwner, branches: TreeBranch[], pad: string): void => {
    out.push(`${pad}${o.label}${o.by ? ` (started by ${o.by})` : ""}`);
    for (const s of ["done", "now", "waiting", "you", "left"] as const) {
      // An item's whole title (its hover's first line) and its other pull requests, which the boxes leave to the hover.
      const row = (b: TreeBranch, i: TreeItem): string => {
        // Every pull request its hover names that its box does not, with its state: "#42 closed, not merged".
        const also = [...i.t.matchAll(/^(?:Also pull request|Pull request) (#\d+) ([^:]+):/gm)]
          .filter((m) => !new RegExp(`${m[1]}\\b`).test(i.r ?? ""))
          .map((m) => `${m[1]} ${m[2]}`);
        const followUp = /^Part of this work already merged/m.test(i.t) ? ["a follow-up to work that already merged"] : [];
        const rest = [...followUp, ...(also.length ? [`pull request ${also.join(", ")}`] : [])];
        return `${pad}    ${b.label.padEnd(16)} ${i.r ?? ""}`.padEnd(42 + pad.length) + ` ${nameOf(i)}${rest.length ? ` (${rest.join("; ")})` : ""}${i.by ? `  [by ${i.by}]` : ""}`;
      };
      const rows = branches.flatMap((b) => b.items.filter((i) => i.s === s).map((i) => row(b, i)));
      if (rows.length) out.push(`${pad}  ${STATE[s]}`, ...rows);
    }
  };
  for (const top of treeTops(tree)) {
    out.push("");
    if (top.goal) out.push(`Goal: ${top.goal.label} (${top.goal.cls === "goalmet" ? "met" : "not met"})`);
    for (const a of top.agents) agent(a.owner, a.branches, top.goal ? "  " : "");
  }
  // What waits on the person, as the page's "Needs you" list; a tree saved before that list keeps its footnote.
  const needs = tree.meta.needs;
  if (!needs) out.push("", tree.meta.note);
  else out.push("", needs.length ? "Needs you:" : "Nothing needs you.", ...needs.map((n, i) => `  ${i + 1}. ${n}`));
  return out.join("\n") + "\n";
}

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const PAGE = new URL("./ui/tree.html", import.meta.url);
/** The live page's link back to the board; a baked file and a read-only tree link have no board to go to. */
export const BOARD_LINK = `<a class="pagelink" id="boardLink" href="/" title="The board: launch boats, talk to coordinators, setup">← Board</a>`;

/**
 * The page's HTML; with a tree, that tree is baked in, so the file opens with no server. `boardLink` adds the link
 * back to the board, for the live page served to a signed-in person. Its title is the one the
 * page sets once it has the tree: after the name of the home box the tree is from (the tree's, else `box`).
 */
export function treeHtml(tree?: Tree, box?: string, opts: { boardLink?: boolean } = {}): string {
  const styled = withStyle(readFileSync(PAGE, "utf8")).replace("<!-- boardlink -->", () => (opts.boardLink && !tree ? BOARD_LINK : ""));
  if (!tree) return withTitle(styled, treeTitle(undefined, box));
  tree = redactDeep(tree);
  const page = withTitle(styled, treeTitle(tree.meta.h1, tree.meta.box ?? box));
  // A reader that runs no script (or reads the file as text) gets the same tree as an outline.
  const outline = `<details class="outline"><summary>The tree as text</summary><pre>${escapeHtml(treeText(tree))}</pre></details>`;
  // `<` is escaped so no title can close the script element.
  const json = JSON.stringify({ ...tree, madeAt: new Date().toISOString() }).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return page.replace("<!-- outline -->", () => outline).replace("var BAKED = null;", () => `var BAKED = ${json};`);
}
