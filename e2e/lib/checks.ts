// Accuracy, timing and readability scoring. Pure functions over the run's records, so
// they are unit-tested on recorded fixtures and run the same way on a live run.
import { randomBytes, scryptSync } from "node:crypto";
import { isAlive } from "./truth.ts";
import type { TruthPr, DriverEvent, Mismatch, ReadabilityAnswer, RunCheck, TimingResult, TreeItem, TreeSnapshot, TruthReading } from "./types.ts";

export const TIMING_WINDOW_SECONDS = 60;

/**
 * The tree in the work-tree skill's row shape: owners with goals and branches of items
 * {l, r, t, lc, rc, s}, plus the page meta. Accepts `{owners, meta}` or
 * `{owners, "meta/page"}`, and the same under a `tree` key.
 */
export function treeOwners(body: unknown): any[] | null {
  if (!body || typeof body !== "object") return null;
  const b = body as any;
  if (Array.isArray(b.owners)) return b.owners;
  if (b.tree && Array.isArray(b.tree.owners)) return b.tree.owners;
  return null;
}

export function treeMeta(body: unknown): any {
  const b = (body ?? {}) as any;
  return b.meta ?? b["meta/page"] ?? b.tree?.meta ?? b.tree?.["meta/page"] ?? null;
}

const str = (v: unknown) => (v == null ? "" : String(v));

/** Every item on the tree, flattened, with its owner, goal and branch. */
export function flattenTree(body: unknown): TreeItem[] {
  const owners = treeOwners(body) ?? [];
  const out: TreeItem[] = [];
  for (const o of owners) {
    const goals = Array.isArray(o?.goals) ? o.goals : [];
    for (const b of Array.isArray(o?.branches) ? o.branches : []) {
      const goal = b?.goal === "" || b?.goal === false ? null : b?.goal != null ? str(b.goal) : goals[0] ? str(goals[0].label) : null;
      for (const it of Array.isArray(b?.items) ? b.items : []) {
        out.push({
          owner: str(o.label ?? o.id),
          goal,
          branch: str(b.label),
          l: str(it?.l),
          r: it?.r == null || it?.r === "" ? null : str(it.r),
          t: str(it?.t),
          lc: str(it?.lc),
          rc: str(it?.rc),
          s: str(it?.s),
        });
      }
    }
  }
  return out;
}

/** The goals the tree shows, by owner. */
export function treeGoals(body: unknown): { owner: string; label: string; met: boolean }[] {
  return (treeOwners(body) ?? []).flatMap((o) =>
    (Array.isArray(o?.goals) ? o.goals : []).map((g: any) => ({ owner: str(o.label ?? o.id), label: str(g?.label), met: g?.cls === "goalmet" })),
  );
}

const prRe = (n: number) => new RegExp(`#${n}(?!\\d)`);
const mergedRe = (n: number) => new RegExp(`✓\\s*#${n}(?!\\d)\\s+merged`);
const openRe = (n: number) => new RegExp(`#${n}(?!\\d)\\s+(open|checks|green|failing|draft)\\b`);

/** Items whose right box names the pull request, else whose hover does. */
export function itemsForPr(items: TreeItem[], n: number): { byR: TreeItem[]; byT: TreeItem[] } {
  return { byR: items.filter((i) => i.r != null && prRe(n).test(i.r)), byT: items.filter((i) => prRe(n).test(i.t)) };
}

/** True when `r` names a pull request other than #N: then #N is a further PR in the hover (DISPLAY-RULES Items 8). */
function rNamesOther(i: TreeItem, n: number): boolean {
  return [...(i.r ?? "").matchAll(/#(\d+)/g)].some((m) => Number(m[1]) !== n);
}

const hoverMergedRe = (n: number) => new RegExp(`#${n}(?!\\d)\\s+merged\\b`);

/** Whether the tree shows PR #N as merged: in its right box, or in the hover when the box names another PR. */
export function showsMerged(i: TreeItem, n: number): boolean {
  if (i.r != null && prRe(n).test(i.r)) return i.s === "done" && mergedRe(n).test(i.r);
  return hoverMergedRe(n).test(i.t);
}

export function isRunning(i: TreeItem): boolean {
  return i.s === "now" && (i.rc === "run" || i.r === "running");
}

/** The latest truth reading at or before `at`. */
export function truthAt(truth: TruthReading[], at: number): TruthReading | undefined {
  let best: TruthReading | undefined;
  for (const r of truth) if (r.at <= at && (!best || r.at > best.at)) best = r;
  return best;
}

export function busyWorkers(r: TruthReading): number {
  return r.boat.sandboxes.filter((s) => s.role !== "coordinator" && isAlive(s) && s.agent === "busy").length;
}

/** The newest GitHub reading that did not fail: its PRs carry GitHub's own timestamps. */
export function latestPrs(truth: TruthReading[]): TruthPr[] | null {
  const r = [...truth].sort((a, b) => b.at - a.at).find((x) => !x.github.error);
  return r ? r.github.prs : null;
}

/**
 * Each PR as it stood at `at`, from GitHub's own created_at, merged_at and closed_at,
 * so the answer does not depend on when a reading happened to be taken.
 */
export function prsAt(prs: TruthPr[], at: number): TruthPr[] {
  const out: TruthPr[] = [];
  for (const p of prs) {
    if (Date.parse(p.createdAt) > at) continue;
    const merged = p.mergedAt != null && Date.parse(p.mergedAt) <= at;
    const closed = p.closedAt != null && Date.parse(p.closedAt) <= at;
    out.push({ ...p, state: merged ? "merged" : closed ? "closed" : "open" });
  }
  return out;
}

/** For each key, the times its truth changed (the first reading counts as a change). */
export function truthChanges(truth: TruthReading[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const last = new Map<string, string>();
  const note = (key: string, value: string, at: number) => {
    if (last.get(key) === value) return;
    last.set(key, value);
    const list = out.get(key) ?? [];
    list.push(at);
    out.set(key, list);
  };
  for (const r of [...truth].sort((a, b) => a.at - b.at)) {
    if (!r.boat.error) {
      note("boat:running", busyWorkers(r) > 0 ? "some" : "none", r.at);
      for (const s of r.boat.sandboxes) if (s.role !== "coordinator") note(`boat:${s.id}`, `${isAlive(s) ? s.agent : "gone"}`, r.at);
    }
    // What GitHub says of an open PR's checks, draft flag and auto-merge changes with no timestamp of its own: when a reading saw it.
    if (!r.github.error) for (const p of r.github.prs) if (p.state === "open") note(`pr:${p.number}:open`, `${p.checks ?? "-"}/${p.draft}/${Boolean(p.automerge)}`, r.at);
  }
  // A PR changes when GitHub says it did.
  const any: number[] = [];
  for (const p of latestPrs(truth) ?? []) {
    const times = [p.createdAt, p.mergedAt ?? p.closedAt].filter((t): t is string => Boolean(t)).map(Date.parse);
    out.set(`pr:${p.number}`, times.sort((a, b) => a - b));
    any.push(...times);
  }
  out.set("pr:any", any.sort((a, b) => a - b));
  return out;
}

function inGrace(changes: Map<string, number[]>, key: string, at: number, windowS = TIMING_WINDOW_SECONDS): boolean {
  const times = (changes.get(key) ?? []).filter((t) => t <= at);
  if (!times.length) return false;
  return at - times[times.length - 1] < windowS * 1000;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The word an open PR's box shows for its checks: `#N failing`, `#N checks` or `#N green`. */
const checksWord = (r: string, n: number) => new RegExp(`#${n}(?!\\d)\\s+(failing|checks|green|draft)\\b`).exec(r)?.[1];
/** The PRs an item's hover names as its own ("Pull request #N", "Also pull request #N"). */
const hoverPrs = (t: string) => [...t.matchAll(/^(?:Also pull request|Pull request) #(\d+) /gm)].map((m) => Number(m[1]));

/**
 * The wrong states seen on the tree in December, each judged against GitHub (RYS-10039):
 * - a box that says `#N failing` while GitHub has its checks queued or running, or green while one fails;
 * - an open draft, or one that merges itself with no check failing, on an item that waits on the person;
 * - an item that says it was left "with no pull request" while it has a PR GitHub has, open or merged;
 * - a PR GitHub does not have on the run's base named in an item's hover as its own (one from elsewhere).
 */
function prTruths(items: TreeItem[], prs: TruthPr[], known: Set<number>, add: (key: string, message: string) => void): Mismatch[] {
  for (const p of prs) {
    const { byR, byT } = itemsForPr(items, p.number);
    const it = byR[0];
    if (p.state === "open" && it) {
      const word = checksWord(it.r ?? "", p.number);
      if (p.checks !== undefined && word === "failing" && p.checks !== "failing") add(`pr:${p.number}:open`, `PR #${p.number}'s checks are ${p.checks ?? "none"} on GitHub; "${it.l}" says failing`);
      if (p.checks === "failing" && word === "green") add(`pr:${p.number}:open`, `PR #${p.number} has a failing check on GitHub; "${it.l}" says green`);
    }
    // The item the PR is on, by its right column or its hover: a draft or a PR set to merge itself waits on no one.
    const on = byR[0] ?? byT[0];
    if (p.state === "open" && on && on.s === "you" && (p.draft || (p.automerge && p.checks !== "failing"))) {
      add(`pr:${p.number}:open`, `PR #${p.number} is ${p.draft ? "a draft" : "set to merge itself"} on GitHub; "${on.l}" waits on the person ("${on.r}")`);
    }
    if (p.state !== "closed") {
      for (const i of [...byR, ...byT]) {
        if (/with no pull request/.test(i.t.split("\n").slice(0, 4).join("\n"))) add(`pr:${p.number}`, `"${i.l}" says it was left with no pull request; PR #${p.number} is ${p.state} on GitHub`);
      }
    }
  }
  for (const i of items) {
    for (const n of hoverPrs(i.t)) if (!known.has(n)) add(`pr:${n}`, `the hover of "${i.l}" names #${n} as its pull request, but GitHub has no PR #${n} into the run's base branch`);
  }
  return [];
}

/** What is wrong with one snapshot against the truth at that moment. */
export function compareSnapshot(snap: TreeSnapshot, truth: TruthReading, changes: Map<string, number[]> = new Map(), next?: TruthReading, alsoKnown: number[] = []): Mismatch[] {
  const out: Mismatch[] = [];
  const add = (key: string, message: string) => out.push({ at: snap.at, key, message, inGrace: inGrace(changes, key, snap.at) });
  if (snap.status !== 200 || !treeOwners(snap.body)) {
    out.push({ at: snap.at, key: "tree", message: `no tree: ${snap.error ?? `GET /api/tree returned ${snap.status}`}`, inGrace: false });
    return out;
  }
  const items = flattenTree(snap.body);
  for (const i of items) {
    if (!["done", "now", "waiting", "you", "left"].includes(i.s)) add(`item:${i.l}`, `item "${i.l}" has state "${i.s}"; it must be done, now, waiting, you or left`);
  }
  if (!truth.github.error) {
    const known = new Set(truth.github.prs.map((p) => p.number));
    for (const n of alsoKnown) known.add(n);
    for (const p of truth.github.prs) {
      const key = `pr:${p.number}`;
      const { byR, byT } = itemsForPr(items, p.number);
      const found = byR.length ? byR : byT;
      if (!found.length) {
        add(key, `PR #${p.number} is ${p.state} on GitHub but is not on the tree`);
        continue;
      }
      if (byR.length > 1) add(key, `PR #${p.number} shows on ${byR.length} items; an item sits in one place`);
      const it = found[0];
      const r = it.r ?? "";
      if (!byR.length) {
        // Only in the hover (a further PR of the item, DISPLAY-RULES Items 8): the hover must not contradict GitHub,
        // and a closed PR's item must not run on as if it were still being worked (unless its box names another PR).
        const saysMerged = hoverMergedRe(p.number).test(it.t);
        if (p.state === "merged" ? !saysMerged : saysMerged) {
          add(key, `PR #${p.number} is ${p.state} on GitHub; the hover of "${it.l}" says otherwise: "${it.t.slice(0, 120)}"`);
        } else if (p.state === "closed" && isRunning(it) && !rNamesOther(it, p.number)) {
          add(key, `PR #${p.number} was closed unmerged on GitHub; the tree shows "${it.l}" as running`);
        }
        continue;
      }
      if (p.state === "merged" && !(it.s === "done" && mergedRe(p.number).test(r))) {
        add(key, `PR #${p.number} is merged on GitHub; the tree shows "${it.l}" as ${it.s} "${r}"`);
      } else if (p.state === "open" && !((it.s === "now" || it.s === "waiting" || it.s === "you") && !/\bmerged\b/.test(r))) {
        add(key, `PR #${p.number} is open on GitHub; the tree shows "${it.l}" as ${it.s} "${r}"`);
      } else if (p.state === "closed" && (/\bmerged\b/.test(r) || openRe(p.number).test(r) || isRunning(it))) {
        add(key, `PR #${p.number} was closed unmerged on GitHub; the tree shows "${it.l}" as ${it.s} "${r}"`);
      }
    }
    for (const i of items) {
      if (!i.r) continue;
      for (const m of i.r.matchAll(/#(\d+)/g)) {
        const n = Number(m[1]);
        if (!known.has(n)) add(`pr:${n}`, `the tree shows #${n} on "${i.l}", but GitHub has no PR #${n} into the run's base branch`);
      }
    }
    out.push(...prTruths(items, truth.github.prs, known, add));
  }
  if (!truth.boat.error) {
    // A boat mid-turn on Boat is never listed in a hover as gone or stopped.
    for (const sb of truth.boat.sandboxes.filter((x) => x.role !== "coordinator" && isAlive(x) && x.agent === "busy")) {
      const name = sb.labels["flotilla.name"] || sb.name;
      const shown = items.find((i) => new RegExp(`(^|[\\s,:])${escapeRe(name)} \\((gone|stopped|archived|deleted)`, "m").test(i.t));
      if (shown) add(`boat:${sb.id}`, `${name} is mid-turn on Boat; "${shown.l}" lists it as ${/\((gone|stopped|archived|deleted)/.exec(shown.t.slice(shown.t.indexOf(name)))?.[1]}`);
    }
    // A goal shown met while an item serving it is not done.
    for (const o of treeOwners(snap.body) ?? []) {
      for (const g of (Array.isArray(o?.goals) ? o.goals : []).filter((x: any) => x?.cls === "goalmet")) {
        const open = items.filter((i) => i.owner === str(o.label ?? o.id) && i.goal === str(g.label) && i.branch !== "Goal" && i.s !== "done");
        if (open.length) out.push({ at: snap.at, key: `goal:${g.label}`, message: `the goal "${g.label}" shows met while ${open.map((i) => `"${i.l}" is ${i.s}`).join(", ")}`, inGrace: inGrace(changes, "pr:any", snap.at) });
      }
    }
    const busy = busyWorkers(truth);
    const running = items.filter(isRunning).length;
    // A tree ahead of the recorder: the next Boat reading (within one interval) agrees with it.
    const nextBusy = next && !next.boat.error && next.at - snap.at <= 15_000 ? busyWorkers(next) : null;
    const agreesNext = nextBusy != null && (nextBusy > 0) === (running > 0);
    if (agreesNext) {
      /* not a mismatch */
    } else if (busy > 0 && running === 0) add("boat:running", `${busy} boat(s) are mid-turn on Boat; the tree shows nothing running`);
    else if (busy === 0 && running > 0) add("boat:running", `the tree shows ${running} item(s) running; no boat is mid-turn on Boat`);
  }
  return out;
}

export function accuracy(snapshots: TreeSnapshot[], truth: TruthReading[]): Mismatch[] {
  const changes = truthChanges(truth);
  const out: Mismatch[] = [];
  const prs = latestPrs(truth);
  const sorted = [...truth].sort((a, b) => a.at - b.at);
  for (const s of snapshots) {
    const t = truthAt(truth, s.at);
    if (!t) continue;
    // PRs as GitHub's own timestamps put them at the snapshot's moment; Boat from the reading before it.
    const github = prs ? { prs: prsAt(prs, s.at) } : t.github;
    // A PR GitHub made a few seconds after the snapshot (clock skew) is not a phantom.
    const laterPrs = (prs ?? []).filter((p) => Date.parse(p.createdAt) <= s.at + 5_000).map((p) => p.number);
    const next = sorted.find((r) => r.at > s.at);
    out.push(...compareSnapshot(s, { ...t, github }, changes, next, laterPrs));
  }
  return out;
}

/** Each event GitHub or Boat recorded, and when the tree first showed it. */
export function timing(snapshots: TreeSnapshot[], truth: TruthReading[], events: DriverEvent[], windowS = TIMING_WINDOW_SECONDS): TimingResult[] {
  const out: TimingResult[] = [];
  const snaps = [...snapshots].sort((a, b) => a.at - b.at);
  const firstSeen = (from: number, pred: (items: TreeItem[], s: TreeSnapshot) => boolean) =>
    snaps.find((s) => s.at >= from && s.status === 200 && treeOwners(s.body) && pred(flattenTree(s.body), s))?.at ?? null;
  // Something that happened while the driver had the page stopped on purpose is timed from when it came back.
  const down: [number, number][] = [];
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    if (e.kind === "server-stop") down.push([e.at, Infinity]);
    if (e.kind === "server-start" && down.length && down[down.length - 1][1] === Infinity) down[down.length - 1][1] = e.at;
  }
  const clock = (at: number): number => down.find(([from, to]) => from <= at && at < to)?.[1] ?? at;
  const push = (event: string, key: string, truthAt: number | null, seen: number | null, why?: string) => {
    const at = truthAt == null ? null : clock(truthAt);
    const lag = at != null && seen != null ? Math.round((seen - at) / 1000) : null;
    const ok = lag != null && lag <= windowS;
    out.push({ event, key, truthAt: at, seenAt: seen, lagSeconds: lag, ok, ...(ok ? {} : { why: why ?? (seen == null ? "never shown on the tree" : `shown after ${lag}s`) }) });
  };
  const last = [...truth].sort((a, b) => b.at - a.at).find((r) => !r.github.error);
  for (const p of last?.github.prs ?? []) {
    const opened = Date.parse(p.createdAt);
    push(`PR #${p.number} opened`, `pr:${p.number}`, opened, firstSeen(opened, (it) => {
      const f = itemsForPr(it, p.number);
      return f.byR.length + f.byT.length > 0;
    }));
    if (p.state === "merged" && p.mergedAt) {
      const at = Date.parse(p.mergedAt);
      push(`PR #${p.number} merged`, `pr:${p.number}`, at, firstSeen(at, (it) => it.some((i) => showsMerged(i, p.number))));
    }
    if (p.state === "closed" && p.closedAt) {
      const at = Date.parse(p.closedAt);
      push(`PR #${p.number} closed unmerged`, `pr:${p.number}`, at, firstSeen(at, (it) => {
        const f = itemsForPr(it, p.number);
        const i = f.byR[0] ?? f.byT[0];
        return Boolean(i) && !/\bmerged\b/.test(i.r ?? "") && !openRe(p.number).test(i.r ?? "") && !isRunning(i);
      }));
    }
  }
  const sortedTruth = [...truth].sort((a, b) => a.at - b.at);
  for (const e of events) {
    if (e.kind === "boat-kill" && e.target) {
      const gone = sortedTruth.find((r) => r.at >= e.at && !r.boat.error && !r.boat.sandboxes.some((s) => s.id === e.target && isAlive(s)));
      if (!gone) {
        push(`boat ${e.target} killed`, `boat:${e.target}`, null, null, "Boat never showed the sandbox gone");
        continue;
      }
      // Shown once a snapshot's running items agree with Boat at that snapshot's own moment (or the next reading
      // within 15 s, as accuracy allows): a later turn of another boat must not hold the kill open.
      const agrees = (items: TreeItem[], snap: TreeSnapshot) => {
        const running = items.filter(isRunning).length > 0;
        const now = truthAt(truth, snap.at) ?? gone;
        const next = sortedTruth.find((r) => r.at > snap.at && r.at - snap.at <= 15_000 && !r.boat.error);
        return running === busyWorkers(now) > 0 || (next != null && running === busyWorkers(next) > 0);
      };
      push(`boat ${e.target} killed`, `boat:${e.target}`, gone.at, firstSeen(gone.at, agrees));
    }
    if (e.kind === "server-start" && events.some((x) => x.kind === "server-stop" && x.at < e.at)) {
      push("server back after restart", "tree", e.at, firstSeen(e.at, () => true));
    }
  }
  return out;
}

/** The driver's script for what the readability agent should answer from the final tree. */
export interface ReadabilityExpect {
  goal?: string;
  waitsOnMe: number;
  notStarted: number;
}

export interface ReadabilityReply {
  waitsOnMe?: { name?: string; what?: string }[];
  finished?: { name?: string; pr?: number | string | null }[];
  running?: { name?: string }[];
  notStarted?: { name?: string }[];
  goal?: string;
}

export const READABILITY_QUESTIONS = {
  waitsOnMe: "What waits on me?",
  finished: "What finished, and with which pull requests?",
  running: "What is running?",
  notStarted: "What has not started?",
  goal: "What is the goal?",
} as const;

const prNum = (v: unknown) => {
  const m = /(\d+)/.exec(str(v));
  return m ? Number(m[1]) : null;
};

/** Scores the agent's answers against the final truth and the driver's script. */
export function scoreReadability(reply: ReadabilityReply, final: TruthReading, expect: ReadabilityExpect): ReadabilityAnswer[] {
  const out: ReadabilityAnswer[] = [];
  const merged = final.github.prs.filter((p) => p.state === "merged").map((p) => p.number).sort((a, b) => a - b);
  const said = [...new Set((reply.finished ?? []).map((f) => prNum(f.pr)).filter((n): n is number => n != null))].sort((a, b) => a - b);
  out.push({
    question: READABILITY_QUESTIONS.finished,
    expected: merged.length ? `merged PRs ${merged.map((n) => `#${n}`).join(", ")}` : "no merged PRs",
    answer: JSON.stringify(reply.finished ?? []),
    // Every PR named as finished is merged, and every merged PR is named: as finished, or (an item with
    // several PRs that still waits or runs) with its merge mentioned in another answer.
    ok:
      said.every((n) => merged.includes(n)) &&
      merged.every((n) => said.includes(n) || new RegExp(`#${n}(?!\\d)[^"]*merged`).test(JSON.stringify([reply.waitsOnMe, reply.running]))),
  });
  const busy = busyWorkers(final);
  const running = (reply.running ?? []).length;
  out.push({ question: READABILITY_QUESTIONS.running, expected: `${busy} item(s) running`, answer: JSON.stringify(reply.running ?? []), ok: running === busy });
  const waits = (reply.waitsOnMe ?? []).length;
  // A PR still open at the end, with no boat working, waits on the person to merge or close it.
  // One per part with a PR still open (a boat's several open PRs on one part are one item).
  const openLeft = busy === 0 ? openParts(final.github.prs) : 0;
  // Work whose PRs all closed unmerged also waits on the person (redo it or drop it).
  const closedLeft = busy === 0 ? closedUnmergedParts(final.github.prs) : 0;
  const wantWaits = expect.waitsOnMe + openLeft + closedLeft;
  const why = [openLeft ? `${openLeft} part(s) with an open PR left for you` : "", closedLeft ? `${closedLeft} part(s) whose PRs all closed unmerged` : ""].filter(Boolean).join(", ");
  out.push({
    question: READABILITY_QUESTIONS.waitsOnMe,
    expected: `${wantWaits} item(s) wait on you${why ? ` (${why})` : ""}`,
    answer: JSON.stringify(reply.waitsOnMe ?? []),
    ok: waits === wantWaits,
  });
  // The goal's end step sits under Left until the goal is met; it is not unstarted work.
  const left = (reply.notStarted ?? []).filter((x) => !/goal/i.test(str(x.name)) && (!expect.goal || !str(x.name).toLowerCase().includes(expect.goal.toLowerCase()))).length;
  out.push({ question: READABILITY_QUESTIONS.notStarted, expected: `${expect.notStarted} item(s) not started (the goal's end step aside)`, answer: JSON.stringify(reply.notStarted ?? []), ok: left === expect.notStarted });
  if (expect.goal) {
    const g = str(reply.goal).trim().toLowerCase();
    out.push({ question: READABILITY_QUESTIONS.goal, expected: expect.goal, answer: str(reply.goal), ok: g.includes(expect.goal.toLowerCase()) });
  }
  return out;
}

/**
 * Parts of the task whose PRs all closed unmerged, from GitHub alone. A PR's part is the
 * files it changes (each part of the sample is its own file), or its head branch when its
 * files were not read. Closed PRs of one part count once, and not at all when a merged or
 * open PR does the same part (it shares a file or the head branch).
 */
export function closedUnmergedParts(prs: TruthPr[]): number {
  const live = prs.filter((p) => p.state !== "closed");
  return countParts(prs.filter((x) => x.state === "closed" && !live.some((l) => samePart(l, x))));
}

/**
 * Parts of the task with a PR still open that waits on the person: several open PRs on one part (a boat's retries)
 * count once, and a draft, or one that merges itself with no check failing, waits on no one.
 */
export function openParts(prs: TruthPr[]): number {
  return countParts(prs.filter((p) => p.state === "open" && !p.draft && !(p.automerge && p.checks !== "failing")));
}

/** Two PRs do the same part when they share a head branch or (with files read) a changed file. */
function samePart(a: TruthPr, b: TruthPr): boolean {
  return a.head === b.head || (a.files?.length && b.files?.length ? a.files.some((f) => b.files!.includes(f)) : false);
}

/** How many parts the PRs fall into, joining any two that do the same part. */
function countParts(prs: TruthPr[]): number {
  const groups: TruthPr[][] = [];
  for (const p of prs) {
    const hit = groups.filter((g) => g.some((q) => samePart(q, p)));
    const merged = [p, ...hit.flat()];
    for (const g of hit) groups.splice(groups.indexOf(g), 1);
    groups.push(merged);
  }
  return groups.length;
}

/** Pulls the first JSON object out of a model reply. */
export function parseReply(text: string): ReadabilityReply | null {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = fence ? fence[1] : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    return JSON.parse(candidate) as ReadabilityReply;
  } catch {
    return null;
  }
}

/** The one reason a run failed, in the order a reader should fix them. */
export function verdict(input: {
  snapshots: TreeSnapshot[];
  mismatches: Mismatch[];
  timing: TimingResult[];
  readability: ReadabilityAnswer[];
  readabilityNote?: string;
  events: DriverEvent[];
  truth: TruthReading[];
  checks?: RunCheck[];
}): { pass: boolean; reason: string } {
  // A run's own checks are what it is for: one that failed is the reason, whatever the tree did.
  const failed = (input.checks ?? []).filter((c) => !c.ok);
  if (failed.length) return { pass: false, reason: `${failed.length} check(s) failed; first: ${failed[0].name}: ${failed[0].detail}` };
  const noTree = input.snapshots.length > 0 && input.snapshots.every((s) => s.status !== 200 || !treeOwners(s.body));
  if (!input.snapshots.length) return { pass: false, reason: "no snapshots were taken" };
  if (noTree) {
    // The reason the server itself gave, when it answered at all, over a dropped connection.
    const answered = input.snapshots.filter((x) => x.status !== 0);
    const s = (answered.length ? answered : input.snapshots)[(answered.length ? answered : input.snapshots).length - 1];
    return { pass: false, reason: `there is no tree: ${s.error ?? `GET /api/tree returned ${s.status}`}` };
  }
  const errors = input.events.filter((e) => e.kind === "error");
  const lasting = input.mismatches.filter((m) => !m.inGrace);
  if (lasting.length) return { pass: false, reason: `${lasting.length} mismatch(es); first: ${lasting[0].message}` };
  const late = input.timing.filter((t) => !t.ok);
  if (late.length) return { pass: false, reason: `${late.length} event(s) not shown within ${TIMING_WINDOW_SECONDS}s; first: ${late[0].event} (${late[0].why})` };
  if (!input.readability.length) return { pass: false, reason: `readability not checked: ${input.readabilityNote ?? "no answers"}` };
  const wrong = input.readability.filter((r) => !r.ok);
  if (wrong.length) return { pass: false, reason: `${wrong.length} readability answer(s) wrong; first: ${wrong[0].question}` };
  if (errors.length) return { pass: false, reason: `driver error: ${errors[0].detail}` };
  if (input.truth.some((r) => r.github.error) || input.truth.every((r) => r.boat.error)) {
    return { pass: false, reason: "the truth recorder could not read GitHub or Boat" };
  }
  return { pass: true, reason: "pass" };
}

// ---------- Strict delegation ----------

/**
 * A fingerprint of a secret: scrypt with the run's own random salt. A boat's key scan prints these and
 * the driver compares them with the run's own secrets, so no secret is ever sent to a boat, printed or
 * written down, and a fingerprint is no use outside its run.
 */
export function fingerprint(secret: string, salt: string): string {
  return scryptSync(secret, salt, 16).toString("hex");
}

/** A fresh salt for one run's key scans. */
export function scanSalt(): string {
  return randomBytes(16).toString("hex");
}

/**
 * The key scan run on each boat of a strict run: the fingerprint of every environment value, and of
 * every word of 16 characters or more in the files flotilla writes there (the boat's flotilla config
 * and its shell env file). Its text holds only the salt, never a secret, since Boat keeps command text.
 */
export function keyScan(salt: string): string {
  if (!/^[0-9a-f]{8,64}$/.test(salt)) throw new Error("the key scan's salt must be hex");
  return [
    "node -e '",
    `const f=require("fs"),c=require("crypto"),h=(s)=>c.scryptSync(s,"${salt}",16).toString("hex"),w=new Set();`,
    "for(const v of Object.values(process.env))if(v&&v.length>=16)w.add(v);",
    'for(const p of [".config/flotilla/config.json",".flotilla/env.sh"]){let t="";try{t=f.readFileSync(process.env.HOME+"/"+p,"utf8")}catch{}',
    'for(const x of t.split(/[^A-Za-z0-9_.+:\\/-]+/))if(x.length>=16)w.add(x)}',
    'console.log([...w].map(h).join("\\n"))',
    "'",
  ].join("");
}

/** One boat's key scan: its name and the fingerprints it printed, or why it could not be scanned. */
export interface KeyScan {
  name: string;
  fingerprints: string[];
  error?: string;
}

/** Which of the run's secrets each scanned boat holds. A secret that is unset is not looked for. */
export function keyHolders(scans: KeyScan[], secrets: { label: string; value: string | undefined }[], salt: string): { name: string; holds: string[] }[] {
  const wanted = secrets.filter((s): s is { label: string; value: string } => Boolean(s.value)).map((s) => ({ label: s.label, print: fingerprint(s.value, salt) }));
  return scans
    .map((scan) => ({ name: scan.name, holds: wanted.filter((w) => scan.fingerprints.includes(w.print)).map((w) => w.label) }))
    .filter((h) => h.holds.length);
}

/**
 * The key check of a strict delegation run: every boat was scanned, the launching boat and at least one
 * boat it launched among them, and none holds the full Boat key, a model key or the run's own GitHub login.
 */
export function judgeKeys(scans: KeyScan[], secrets: { label: string; value: string | undefined }[], children: string[], salt: string): { ok: boolean; detail: string } {
  const failed = scans.filter((s) => s.error);
  const held = keyHolders(scans.filter((s) => !s.error), secrets, salt);
  if (held.length) return { ok: false, detail: held.map((h) => `${h.name} holds ${h.holds.join(" and ")}`).join("; ") };
  if (failed.length) return { ok: false, detail: `could not scan ${failed.map((s) => `${s.name} (${s.error})`).join(", ")}` };
  const scannedChild = scans.some((s) => children.includes(s.name));
  if (scans.length < 2 || !scannedChild) return { ok: false, detail: `scanned ${scans.map((s) => s.name).join(", ") || "no boat"}: a launching boat and a boat it launched are both needed` };
  const looked = secrets.filter((s) => s.value).map((s) => s.label);
  return { ok: true, detail: `${scans.length} boats scanned (${scans.map((s) => s.name).join(", ")}); none holds ${looked.join(", ")}` };
}

/**
 * Whether a boat launched by a boat (one Boat labels with a parent) was on Boat before the run's first
 * pull request was opened, as GitHub and Boat recorded it.
 */
export function childBeforePr(readings: TruthReading[]): { ok: boolean; detail: string } {
  let child: { name: string; parent: string; at: number } | undefined;
  for (const r of [...readings].sort((a, b) => a.at - b.at)) {
    const s = r.boat.sandboxes.find((x) => x.parent && x.role !== "coordinator");
    if (s) {
      child = { name: s.name, parent: s.parent!, at: s.createdAt ? Date.parse(s.createdAt) : r.at };
      break;
    }
  }
  const prs = readings.flatMap((r) => r.github.prs);
  const first = prs.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  if (!child) return { ok: false, detail: "no boat launched by a boat was ever on Boat" };
  if (!first) return { ok: false, detail: `${child.name} was launched, but no pull request was opened` };
  if (Date.parse(first.createdAt) < child.at) return { ok: false, detail: `PR #${first.number} was opened before any boat launched by a boat (${child.name}) was on Boat` };
  return { ok: true, detail: `${child.name}, launched by ${child.parent}, was on Boat before PR #${first.number} was opened` };
}
