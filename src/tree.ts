// The work tree: person → coordinator → goal → state → branch → work item → pull request, in the
// `work-tree` skill's row shape (docs/work-tree/DISPLAY-RULES.md). One pure builder joins the
// coordinators, the boats and the work items; `/api/tree`, the live `/tree` page and
// `flotilla tree --json|--html` all draw what it returns.
import { readFileSync } from "node:fs";
import { redactDeep } from "./redact.ts";
import type { WorkItem, WorkState } from "./work.ts";

/** A coordinator as the tree needs it (a subset of `/api/coordinators`' view). */
export interface TreeCoordinator {
  id: string;
  name: string;
  /** A turn is running. */
  busy?: boolean;
  /** the coordinator's own goal, one at a time. */
  goal?: { text: string; met?: boolean; setAt?: number; metAt?: number } | null;
  createdAt?: number;
}

/** A boat as the tree needs it (a subset of `/api/boats`' view). */
export interface TreeBoat {
  name: string;
  state: string;
  coordinator?: string;
  item?: string;
  role?: string;
  parent?: string;
  createdAt?: string;
  glance?: { working?: boolean; failed?: boolean; status?: string; reason?: string; prs?: { url: string; label?: string }[] };
}

export type BoxStyle = "person" | "agent" | "none" | "run" | "wait" | "future";

export interface TreeItem {
  l: string;
  r: string | null;
  t: string;
  lc: BoxStyle;
  rc: BoxStyle;
  s: WorkState;
  /** The work item's id; absent for a boat with no item or a goal. */
  id?: string;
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
  /** ISO time of the newest change on the page. */
  at: string;
}

/** `meta/page` and `owners/<id>`, as the skill's Artifact database held them. */
export interface Tree {
  meta: TreeMeta;
  owners: TreeOwner[];
}

export interface TreeInput {
  coordinators: TreeCoordinator[];
  boats: TreeBoat[];
  items: WorkItem[];
  person?: string;
}

// Column widths of the page, in characters (DISPLAY-RULES.md).
const MAX = { agent: 14, goal: 17, branch: 16, item: 13 };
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

/** The right box of an item, from DISPLAY-RULES.md's table and nowhere else. */
function rightBox(item: WorkItem, pr: WorkItem["pr"], live: TreeBoat[], ranBefore: boolean): { r: string; rc: BoxStyle } {
  // Running means Boat shows a turn running; a boat still launching has none yet.
  const working = live.some((b) => b.glance?.working);
  switch (item.state) {
    case "done":
      return { r: pr?.state === "merged" ? `✓ #${pr.number} merged` : "✓ done", rc: "agent" };
    case "you":
      return { r: pr?.state === "open" ? "your yes" : "your hands", rc: "wait" };
    case "left":
      return { r: "not started", rc: "future" };
    case "now": {
      if (pr?.state === "open") return { r: openPr(pr), rc: working ? "run" : "none" };
      if (pr?.state === "closed") return { r: "blocked: PR closed", rc: "none" };
      if (pr?.state === "merged") return { r: "blocked: merged", rc: "none" };
      if (working) return { r: "running", rc: "run" };
      if (live.some((b) => FAILED.has(b.state) || b.glance?.failed)) return { r: "blocked: boat failed", rc: "none" };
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

function hover(item: WorkItem, live: TreeBoat[], goal: string | undefined, holder?: WorkItem): string {
  const last = item.history[item.history.length - 1];
  const boats = item.boats.map((n) => {
    const b = live.find((x) => x.name === n);
    return b ? `${n} (${b.glance?.working ? "working" : b.state})` : `${n} (gone)`;
  });
  for (const b of live) if (!item.boats.includes(b.name)) boats.push(`${b.name} (${b.glance?.working ? "working" : b.state})`);
  // A pull request another item shows is named there only, so it is never read as on two items.
  const pr = holder && holder !== item ? undefined : item.pr;
  return lines(
    item.title,
    `Work item ${item.id} · ${item.group}${goal ? ` · goal: ${goal}` : ""}`,
    item.state === "you" && `Waits on you: ${ask(item)}`,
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
  const t = lines(`Boat ${b.name}, on no work item`, `Boat state: ${b.glance?.working ? "working" : b.state}`, b.glance?.reason, pr && `Pull request: ${pr.url}`, b.createdAt && `Launched ${utc(b.createdAt)}`);
  const l = clip(b.name, MAX.item);
  if (b.glance?.working) return { l, r: "running", t, lc: "agent", rc: "run", s: "now" };
  if (FAILED.has(b.state) || b.glance?.failed) return { l, r: "blocked: boat failed", t, lc: "agent", rc: "none", s: "now" };
  if (b.state === "launching") return { l, r: "blocked: boat starting", t, lc: "agent", rc: "none", s: "now" };
  if (b.glance?.status === "needs_you") return { l, r: "your hands", t, lc: "wait", rc: "wait", s: "you" };
  if (GONE.has(b.state)) return { l, r: "✓ done", t, lc: "agent", rc: "agent", s: "done" };
  return { l, r: "blocked: boat idle", t, lc: "agent", rc: "none", s: "now" };
}

const STATE_ORDER: Record<WorkState, number> = { done: 0, now: 1, you: 2, left: 3 };

/** Builds the tree. Secrets in titles, notes and reasons are redacted. */
export function buildTree(raw: TreeInput): Tree {
  // Redacted before anything is cut to a column's width: a cut secret no longer matches what redaction looks for.
  const input = redactDeep(raw);
  const person = input.person?.trim() || "You";
  const boats = input.boats.filter((b) => b.role !== "coordinator");
  const coords = [...input.coordinators].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const itemIds = new Set(input.items.map((i) => i.id));

  type Draft = { id: string; label: string; title: string; busy: boolean; goal?: TreeCoordinator["goal"]; branches: Map<string, TreeBranch>; boats: TreeBoat[]; at: number; order: number };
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
  for (const item of input.items) if (item.pr && !prOwner.has(prKey(item.pr))) prOwner.set(prKey(item.pr), item);

  const counts = { done: 0, total: 0, you: 0, goals: 0, goalsMet: 0, running: 0 };
  const openPrs = new Set<string>();
  const waits: string[] = [];
  const needs: string[] = [];
  let newest = 0;

  for (const item of input.items) {
    const o = ownerOf(item.coordinator);
    // Its boats: those labelled with it, and those it lists whose label names no item there is.
    const live = boats.filter((b) => b.item === item.id || (item.boats.includes(b.name) && !(b.item && itemIds.has(b.item))));
    o.boats.push(...live);
    const goalText = o.goal?.text;
    const holder = item.pr && prOwner.get(prKey(item.pr));
    const pr = holder === item ? item.pr : undefined;
    const { r, rc } = rightBox(item, pr, live, item.boats.length > 0);
    branchOf(o, item.group).items.push({
      l: clip(item.title, MAX.item),
      r,
      t: hover(item, live, goalText ?? item.goal, holder),
      lc: leftStyle(item),
      rc,
      s: item.state,
      id: item.id,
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
          t: lines(`Boat ${b.name} is working on after ${item.title} (${item.id}) was done`, b.glance?.reason),
          lc: "agent",
          rc: "run",
          s: "now",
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
    if (input.items.some((i) => i.boats.includes(b.name))) continue; // shown as one of that item's boats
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

  const out: TreeOwner[] = [];
  for (const o of owners.values()) {
    // The goal's end step is a work item in the group "Goal" when the coordinator made one;
    // it is drawn last, and the stand-in below is drawn only when there is none.
    const goalBranch = o.branches.get(GOAL);
    const branches = [...o.branches.values()].filter((b) => b !== goalBranch);
    if (goalBranch) branches.push(goalBranch);
    if (!branches.length && !o.goal?.text) continue;
    for (const b of branches) b.items.sort((x, y) => STATE_ORDER[x.s] - STATE_ORDER[y.s]);
    const goals: TreeOwner["goals"] = [];
    if (o.goal?.text && goalBranch) {
      const label = clip(o.goal.text, MAX.goal);
      const met = Boolean(o.goal.met);
      goals.push({ label, cls: met ? "goalmet" : "goal", title: lines(`Goal: ${o.goal.text}`, met ? `Met ${utc(o.goal.metAt)}` : "Not met yet", o.goal.setAt !== undefined && `Set by the coordinator ${utc(o.goal.setAt)}`) });
      for (const b of branches) b.goal = label;
      counts.goals++;
      if (met) counts.goalsMet++;
    } else if (o.goal?.text) {
      const label = clip(o.goal.text, MAX.goal);
      const met = Boolean(o.goal.met);
      goals.push({ label, cls: met ? "goalmet" : "goal", title: lines(`Goal: ${o.goal.text}`, met ? `Met ${utc(o.goal.metAt)}` : "Not met yet", o.goal.setAt !== undefined && `Set by the coordinator ${utc(o.goal.setAt)}`) });
      for (const b of branches) b.goal = label;
      // The goal is the last item under Left, in a branch named "Goal" (DISPLAY-RULES.md, Items 7).
      branches.push({
        label: "Goal",
        title: `Goal: ${o.goal.text}`,
        goal: label,
        items: [
          met
            ? { l: clip(o.goal.text, MAX.item), r: "✓ done", t: `Goal met: ${o.goal.text}`, lc: "agent", rc: "agent", s: "done" }
            : { l: clip(o.goal.text, MAX.item), r: "not started", t: `Goal: ${o.goal.text}`, lc: "future", rc: "future", s: "left" },
        ],
      });
      counts.goals++;
      if (met) counts.goalsMet++;
    }
    const working = o.boats.filter((b) => b.glance?.working);
    counts.running += working.length + (o.busy ? 1 : 0);
    const waiting = branches.some((b) => b.items.some((i) => i.s === "you"));
    const boatNames = [...new Set(o.boats.map((b) => b.name))];
    out.push({
      id: o.id,
      order: o.order,
      label: o.label,
      title: lines(o.title, o.busy ? "Its chat is working" : "Its chat is idle", boatNames.length > 0 && `Boats: ${boatNames.join(", ")}`),
      cls: o.busy || working.length ? "run" : waiting ? "wait" : "agent",
      at: iso(o.at),
      goals,
      branches,
    });
  }
  out.sort((a, b) => a.order - b.order);

  const goalTexts = out.flatMap((o) => o.goals.map((g) => g.title.split("\n")[0].replace(/^Goal: /, "")));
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
    ],
    at: iso(newest),
  };
  return redactDeep({ meta, owners: out });
}

/** The tree as plain text: heading, counts, each owner's items by state, and what waits on the person. */
export function treeText(tree: Tree): string {
  const STATE: Record<WorkState, string> = { done: "Done", now: "Now", you: "On you", left: "Left" };
  // Finished work first: every merged pull request, whatever the state of its item, so work that merged
  // reads as finished even when its item goes on with a follow-up.
  const nameOf = (i: TreeItem): string => (i.id ? i.t.split("\n")[0] : i.r?.startsWith("✓ #") ? i.t.split("\n")[0].replace(/: pull request #\d+$/, "") : i.l);
  const merged = tree.owners.flatMap((o) =>
    o.branches.flatMap((b) => b.items.flatMap((i) => [...new Set([...`${i.r ?? ""}\n${i.t}`.matchAll(/#(\d+) merged/g)].map((m) => Number(m[1])))].map((n) => ({ n, of: nameOf(i) })))),
  );
  const listed = [...new Map(merged.sort((a, b) => a.n - b.n).map((m) => [m.n, `pull request #${m.n} (${m.of})`])).values()];
  const out: string[] = [
    tree.meta.h1,
    tree.meta.counts.map((c) => `${c.n} ${c.label}`).join(" · "),
    listed.length ? `Finished, merged: ${listed.join(", ")}` : "Finished, merged: no pull requests",
  ];
  for (const o of tree.owners) {
    out.push("", `${o.label}${o.goals.length ? ` → goal: ${o.goals.map((g) => `${g.label}${g.cls === "goalmet" ? " (met)" : " (not met)"}`).join(", ")}` : ""}`);
    for (const s of ["done", "now", "you", "left"] as const) {
      // An item's whole title (its hover's first line) and its other pull requests, which the boxes leave to the hover.
      const row = (b: TreeBranch, i: TreeItem): string => {
        // Every pull request its hover names that its box does not, with its state: "#42 closed, not merged".
        const also = [...i.t.matchAll(/^(?:Also pull request|Pull request) (#\d+) ([^:]+):/gm)]
          .filter((m) => !new RegExp(`${m[1]}\\b`).test(i.r ?? ""))
          .map((m) => `${m[1]} ${m[2]}`);
        const followUp = /^Part of this work already merged/m.test(i.t) ? ["a follow-up to work that already merged"] : [];
        const rest = [...followUp, ...(also.length ? [`pull request ${also.join(", ")}`] : [])];
        return `    ${b.label.padEnd(16)} ${i.r ?? ""}`.padEnd(42) + ` ${nameOf(i)}${rest.length ? ` (${rest.join("; ")})` : ""}`;
      };
      const rows = o.branches.flatMap((b) => b.items.filter((i) => i.s === s).map((i) => row(b, i)));
      if (rows.length) out.push(`  ${STATE[s]}`, ...rows);
    }
  }
  // What waits on the person, as the page's "Needs you" list; a tree saved before that list keeps its footnote.
  const needs = tree.meta.needs;
  if (!needs) out.push("", tree.meta.note);
  else out.push("", needs.length ? "Needs you:" : "Nothing needs you.", ...needs.map((n, i) => `  ${i + 1}. ${n}`));
  return out.join("\n") + "\n";
}

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const PAGE = new URL("./ui/tree.html", import.meta.url);

/** The page's HTML; with a tree, that tree is baked in, so the file opens with no server. */
export function treeHtml(tree?: Tree): string {
  const page = readFileSync(PAGE, "utf8");
  if (!tree) return page;
  tree = redactDeep(tree);
  // A reader that runs no script (or reads the file as text) gets the same tree as an outline.
  const outline = `<details class="outline"><summary>The tree as text</summary><pre>${escapeHtml(treeText(tree))}</pre></details>`;
  // `<` is escaped so no title can close the script element.
  const json = JSON.stringify({ ...tree, madeAt: new Date().toISOString() }).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return page.replace("<!-- outline -->", () => outline).replace("var BAKED = null;", () => `var BAKED = ${json};`);
}
