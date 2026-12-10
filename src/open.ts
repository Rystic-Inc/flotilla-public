// The open queue: what a coordinator needs the person to rule on, and what it or its boats found to do
// later, kept on this machine (`open.json`, beside `work.json`). A chat scrolls away, a boat expires and a
// goal is met; none of that touches this file. A coordinator records an item with open_add, and the person
// settles it with `flotilla open` (approve, reply, snooze, dismiss); approve and reply wake the coordinator.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expandHome } from "./env.ts";
import { withFileLock } from "./file-lock.ts";

export const OPEN_PATH = expandHome(process.env.FLOTILLA_OPEN ?? "~/.config/flotilla/open.json");

/** `ruling`: a decision or approval only the person can give. `followup`: a suggestion, or work found on the way. */
export const OPEN_KINDS = ["ruling", "followup"] as const;
export type OpenKind = (typeof OPEN_KINDS)[number];
/** `open`: waits on the person. `snoozed`: hidden until `snoozeUntil`, then open again. `done` and `dismissed` are settled. */
export const OPEN_STATUSES = ["open", "snoozed", "done", "dismissed"] as const;
export type OpenStatus = (typeof OPEN_STATUSES)[number];
/** What a list asks for: one status, or every one. */
export type OpenFilter = OpenStatus | "all";

/** A ruling open this long with nothing done about it is put to the person again, in one Slack digest. */
export const RULING_REMIND_MS = 4 * 60 * 60_000;
export const TITLE_MAX = 200;
export const TEXT_MAX = 4000;
/** The furthest a snooze reaches. */
const SNOOZE_MAX_MS = 366 * 24 * 60 * 60_000;

export interface OpenChange {
  at: string;
  from?: OpenStatus;
  to: OpenStatus;
  /** Who moved it: `person`, a coordinator id, or `flotilla` (a snooze that ran out). */
  by: string;
  why?: string;
}

export interface OpenItem {
  /** `o` and six hex digits, the same for the same coordinator, kind and title. */
  id: string;
  /** The coordinator it is for: approve and reply wake it. */
  coordinator: string;
  kind: OpenKind;
  status: OpenStatus;
  /** The ask or the idea, in one line. */
  title: string;
  /** What the coordinator does if the person approves. */
  recommendation: string;
  /** The boat it came from, the work item and the pull request it is about. */
  boat?: string;
  item?: string;
  pr?: string;
  /** ISO time a snoozed item opens again. */
  snoozeUntil?: string;
  /** How it was settled: the person's answer, what was approved, or why it was dismissed. */
  resolution?: string;
  /** ISO time the person was last reminded of it on Slack. */
  remindedAt?: string;
  createdAt: string;
  updatedAt: string;
  history: OpenChange[];
}

/** What an item is made from: by a coordinator's open_add, or by `POST /api/open`. */
export interface NewOpenItem {
  coordinator: string;
  kind: OpenKind;
  title: string;
  recommendation: string;
  boat?: string;
  item?: string;
  pr?: string;
  /** When it was first raised, for an item loaded from elsewhere (ISO, or ms); now when unset. */
  createdAt?: string;
}

/** No such item. */
export class OpenNotFound extends Error {}
/** The item is already settled, or its coordinator cannot take it. */
export class OpenConflict extends Error {}

export const isOpenKind = (s: unknown): s is OpenKind => typeof s === "string" && (OPEN_KINDS as readonly string[]).includes(s);
export const isOpenStatus = (s: unknown): s is OpenStatus => typeof s === "string" && (OPEN_STATUSES as readonly string[]).includes(s);
export const isOpenFilter = (s: unknown): s is OpenFilter => s === "all" || isOpenStatus(s);

const OPEN_ID_RE = /^o[a-z0-9]{1,16}$/;
export const isOpenId = (s: unknown): s is string => typeof s === "string" && OPEN_ID_RE.test(s);
const COORDINATOR_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The id an item has: the same coordinator, kind and title make the same item, so asking again does not make a second. */
export function openIdOf(coordinator: string, kind: OpenKind, title: string): string {
  return `o${createHash("sha256").update(`${coordinator}\u0000${kind}\u0000${oneLine(title).toLowerCase()}`).digest("hex").slice(0, 6)}`;
}

/**
 * A new item from what a caller sent (a tool's arguments, a request's body), checked: a coordinator id,
 * a kind, a one-line title and a recommendation; boat, item and pull request optional.
 */
export function newOpenItem(raw: unknown, now = Date.now()): NewOpenItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("an open item is an object with coordinator, kind, title and recommendation");
  const r = raw as Record<string, unknown>;
  const coordinator = typeof r.coordinator === "string" ? r.coordinator.trim() : "";
  if (!COORDINATOR_RE.test(coordinator)) throw new Error("coordinator must be a coordinator's id (lower-case letters, digits and dashes)");
  if (!isOpenKind(r.kind)) throw new Error(`kind must be ${OPEN_KINDS.join(" or ")}`);
  const title = typeof r.title === "string" ? oneLine(r.title) : "";
  if (!title) throw new Error("an open item needs a title: the ask or the idea, in one line");
  if (title.length > TITLE_MAX) throw new Error(`a title is at most ${TITLE_MAX} characters; put the detail in the recommendation`);
  const recommendation = typeof r.recommendation === "string" ? r.recommendation.trim() : "";
  if (!recommendation) throw new Error("an open item needs a recommendation: the concrete action you take if the person approves");
  if (recommendation.length > TEXT_MAX) throw new Error(`a recommendation is at most ${TEXT_MAX} characters`);
  const ref = (k: "boat" | "item" | "pr"): string | undefined => {
    const v = r[k];
    if (v === undefined || v === null || v === "") return undefined;
    if (k === "pr" && typeof v === "number" && Number.isInteger(v) && v > 0) return `#${v}`;
    if (typeof v !== "string") throw new Error(`${k} must be a string`);
    const s = v.trim();
    if (s.length > 300 || /\s/.test(s)) throw new Error(`${k} must be one word of at most 300 characters (a name, an id or a URL)`);
    return s || undefined;
  };
  const boat = ref("boat");
  const item = ref("item");
  const pr = ref("pr");
  let createdAt: string | undefined;
  if (r.createdAt !== undefined && r.createdAt !== null) {
    const at = typeof r.createdAt === "number" ? r.createdAt : typeof r.createdAt === "string" ? Date.parse(r.createdAt) : NaN;
    if (!Number.isFinite(at)) throw new Error("createdAt must be an ISO time or milliseconds since 1970");
    if (at > now + 60_000) throw new Error("createdAt cannot be in the future");
    createdAt = new Date(at).toISOString();
  }
  return { coordinator, kind: r.kind, title, recommendation, ...(boat ? { boat } : {}), ...(item ? { item } : {}), ...(pr ? { pr } : {}), ...(createdAt ? { createdAt } : {}) };
}

/**
 * When a snooze ends: a duration from now (`30m`, `4h`, `1d`, `2w`) or an ISO time (`2026-12-11T09:00Z`).
 * It must be in the future, and within a year.
 */
export function snoozeUntil(spec: string, now = Date.now()): string {
  const s = String(spec ?? "").trim();
  const d = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?)$/i.exec(s);
  let at: number;
  if (d) {
    const unit = d[2].toLowerCase()[0];
    at = now + Number(d[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[unit as "m" | "h" | "d" | "w"];
  } else {
    at = /^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s) : NaN;
    if (!Number.isFinite(at)) throw new Error(`snooze takes a duration (30m, 4h, 1d, 2w) or an ISO time (2026-12-11T09:00Z), not ${JSON.stringify(s)}`);
  }
  if (at <= now) throw new Error("a snooze must end in the future");
  if (at - now > SNOOZE_MAX_MS) throw new Error("a snooze ends within a year");
  return new Date(at).toISOString();
}

/** Rulings first, then follow-ups; each oldest first. */
export function rulingsFirst(items: OpenItem[]): OpenItem[] {
  return [...items].sort((a, b) => Number(a.kind !== "ruling") - Number(b.kind !== "ruling") || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** When an item last became open: made, raised again, or back from a snooze. */
export function openedAt(item: OpenItem): number {
  const back = item.history.findLast((h) => h.to === "open");
  return Date.parse(back?.at ?? item.createdAt);
}

/** A ruling open past RULING_REMIND_MS with nothing done about it. */
export function isOverdue(item: OpenItem, now = Date.now()): boolean {
  return item.kind === "ruling" && item.status === "open" && now - openedAt(item) >= RULING_REMIND_MS;
}

/** "5m", "3h", "2d": how long ago, in the largest unit. */
export function ageText(sinceMs: number, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - sinceMs) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** The open items, kept in one JSON file and re-read on every call, since another process may have changed it. */
export class OpenStore {
  readonly path: string;
  private items = new Map<string, OpenItem>();
  private clock: () => number;
  /** A snooze ran out inside the change under way: the file is written even if the change itself left it as it was. */
  private woke = false;

  constructor(path = OPEN_PATH, now: () => number = Date.now) {
    this.path = path;
    this.clock = now;
  }

  /** The store's clock: a snooze runs out, and a ruling waits too long, by it. */
  now(): number {
    return this.clock();
  }

  private load(): void {
    if (!existsSync(this.path)) {
      this.items = new Map();
      return;
    }
    const raw = JSON.parse(readFileSync(this.path, "utf8")) as { items?: OpenItem[] };
    this.items = new Map((raw.items ?? []).map((i) => [i.id, { ...i, history: i.history ?? [] }]));
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ items: [...this.items.values()] }, null, 1) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  /** Runs a change with the file locked and read fresh; it is written when `change` says it changed something. */
  private locked<T>(change: () => { result: T; changed: boolean }): T {
    return withFileLock(this.path, "open items", () => {
      this.load();
      this.woke = false;
      const { result, changed } = change();
      if (changed || this.woke) this.save();
      this.woke = false;
      return result;
    });
  }

  /** Opens again each snoozed item whose snooze has run out, and returns them. Runs inside the lock. */
  private wakeSnoozed(at: string): OpenItem[] {
    const woke: OpenItem[] = [];
    const now = Date.parse(at);
    for (const i of this.items.values()) {
      if (i.status !== "snoozed" || (i.snoozeUntil && Date.parse(i.snoozeUntil) > now)) continue;
      const until = i.snoozeUntil;
      i.history.push({ at, from: "snoozed", to: "open", by: "flotilla", why: until ? `snoozed until ${until}` : "snooze ended" });
      i.status = "open";
      delete i.snoozeUntil;
      i.updatedAt = at;
      woke.push(structuredClone(i));
    }
    if (woke.length) this.woke = true;
    return woke;
  }

  private dueSnoozes(): boolean {
    const now = this.now();
    return [...this.items.values()].some((i) => i.status === "snoozed" && (!i.snoozeUntil || Date.parse(i.snoozeUntil) <= now));
  }

  /** Reads the file, opening again any item whose snooze has run out (and writing that down). */
  private fresh(): void {
    this.load();
    if (this.dueSnoozes()) this.reopenDue();
  }

  /** Opens again every snoozed item whose snooze has run out; returns them. */
  reopenDue(): OpenItem[] {
    return this.locked(() => {
      const woke = this.wakeSnoozed(new Date(this.now()).toISOString());
      return { result: woke, changed: woke.length > 0 };
    });
  }

  get(id: string): OpenItem | undefined {
    this.fresh();
    const i = this.items.get(id);
    return i && structuredClone(i);
  }

  /** The items with this status (open by default; `all` for every one), rulings first; with `coordinator`, that coordinator's. */
  list(filter: { status?: OpenFilter; coordinator?: string } = {}): OpenItem[] {
    this.fresh();
    const status = filter.status ?? "open";
    return rulingsFirst([...this.items.values()].filter((i) => (status === "all" || i.status === status) && (!filter.coordinator || i.coordinator === filter.coordinator))).map((i) =>
      structuredClone(i),
    );
  }

  /**
   * Records an item. The same coordinator, kind and title is the same item: one still open or snoozed is
   * given back as it is (`existing`), its recommendation and references brought up to date; one settled is
   * raised again (open, its old resolution kept in its history).
   */
  add(n: NewOpenItem, by = n.coordinator): { item: OpenItem; existing: boolean } {
    return this.locked(() => {
      const r = this.addLocked(newOpenItem(n, this.now()), by);
      return { result: r, changed: r.changed };
    });
  }

  /** Records several items at once: each is checked first, so one that is wrong records none. */
  addMany(list: NewOpenItem[], by?: string): { item: OpenItem; existing: boolean }[] {
    const checked = list.map((n, i) => {
      try {
        return newOpenItem(n, this.now());
      } catch (e) {
        throw new Error(`item ${i + 1}: ${(e as Error).message}`);
      }
    });
    return this.locked(() => {
      const made = checked.map((n) => this.addLocked(n, by ?? n.coordinator));
      return { result: made.map(({ item, existing }) => ({ item, existing })), changed: made.some((m) => m.changed) };
    });
  }

  private addLocked(n: NewOpenItem, by: string): { item: OpenItem; existing: boolean; changed: boolean } {
    const at = new Date(this.now()).toISOString();
    this.wakeSnoozed(at);
    let id = openIdOf(n.coordinator, n.kind, n.title);
    const had = this.items.get(id);
    const same = had && had.coordinator === n.coordinator && had.kind === n.kind && oneLine(had.title).toLowerCase() === n.title.toLowerCase();
    if (had && !same) while (this.items.has(id)) id = `o${randomBytes(3).toString("hex")}`;
    const refs = { ...(n.boat ? { boat: n.boat } : {}), ...(n.item ? { item: n.item } : {}), ...(n.pr ? { pr: n.pr } : {}) };
    if (had && same) {
      const before = JSON.stringify(had);
      Object.assign(had, { recommendation: n.recommendation, ...refs });
      if (had.status === "done" || had.status === "dismissed") {
        had.history.push({ at, from: had.status, to: "open", by, why: `raised again${had.resolution ? `; it was settled: ${had.resolution}` : ""}` });
        had.status = "open";
        delete had.resolution;
        delete had.remindedAt;
        had.updatedAt = at;
        return { item: structuredClone(had), existing: false, changed: true };
      }
      const changed = JSON.stringify(had) !== before;
      if (changed) had.updatedAt = at;
      return { item: structuredClone(had), existing: true, changed };
    }
    const created = n.createdAt ?? at;
    const item: OpenItem = {
      id,
      coordinator: n.coordinator,
      kind: n.kind,
      status: "open",
      title: n.title,
      recommendation: n.recommendation,
      ...refs,
      createdAt: created,
      updatedAt: at,
      history: [{ at: created, to: "open", by, why: n.kind === "ruling" ? "asked for a ruling" : "recorded a follow-up" }],
    };
    this.items.set(id, item);
    return { item: structuredClone(item), existing: false, changed: true };
  }

  /** Settles an item still open or snoozed: done (handled, approved or answered) or dismissed. */
  resolve(id: string, status: "done" | "dismissed", by: string, resolution?: string): OpenItem {
    if (status !== "done" && status !== "dismissed") throw new Error("an item is settled as done or dismissed");
    const why = resolution?.trim() ? resolution.trim().slice(0, TEXT_MAX) : undefined;
    return this.locked(() => {
      const at = new Date(this.now()).toISOString();
      this.wakeSnoozed(at);
      const i = this.items.get(id);
      if (!i) throw new OpenNotFound(`no open item ${id}`);
      if (i.status === "done" || i.status === "dismissed") throw new OpenConflict(`${id} is already ${i.status}${i.resolution ? ` (${i.resolution})` : ""}`);
      i.history.push({ at, from: i.status, to: status, by, ...(why ? { why } : {}) });
      i.status = status;
      if (why) i.resolution = why;
      else delete i.resolution;
      delete i.snoozeUntil;
      i.updatedAt = at;
      return { result: structuredClone(i), changed: true };
    });
  }

  /** Hides an item still open (or snoozed already) until `until` (ISO); then it is open again. */
  snooze(id: string, until: string, by: string): OpenItem {
    const at = Date.parse(until);
    if (!Number.isFinite(at)) throw new Error("snooze needs an ISO time to end at");
    return this.locked(() => {
      const now = new Date(this.now()).toISOString();
      this.wakeSnoozed(now);
      const i = this.items.get(id);
      if (!i) throw new OpenNotFound(`no open item ${id}`);
      if (i.status === "done" || i.status === "dismissed") throw new OpenConflict(`${id} is already ${i.status}`);
      if (at <= Date.parse(now)) throw new Error("a snooze must end in the future");
      const iso = new Date(at).toISOString();
      i.history.push({ at: now, from: i.status, to: "snoozed", by, why: `until ${iso}` });
      i.status = "snoozed";
      i.snoozeUntil = iso;
      i.updatedAt = now;
      return { result: structuredClone(i), changed: true };
    });
  }

  /**
   * The rulings that have waited on the person past RULING_REMIND_MS since they last became open, and
   * since they were last reminded, each marked reminded now: whoever asks first sends the one reminder.
   */
  takeReminders(): OpenItem[] {
    return this.locked(() => {
      const nowMs = this.now();
      const at = new Date(nowMs).toISOString();
      this.wakeSnoozed(at);
      const due = rulingsFirst(
        [...this.items.values()].filter((i) => isOverdue(i, nowMs) && (!i.remindedAt || nowMs - Date.parse(i.remindedAt) >= RULING_REMIND_MS)),
      );
      for (const i of due) i.remindedAt = at;
      return { result: due.map((i) => structuredClone(i)), changed: due.length > 0 };
    });
  }
}

/** The line `flotilla tree` and the page's tree show when items wait on the person: counts by kind, and rulings overdue. */
export function openSummary(items: OpenItem[], now = Date.now()): { rulings: number; followups: number; overdue: number } {
  const open = items.filter((i) => i.status === "open");
  return {
    rulings: open.filter((i) => i.kind === "ruling").length,
    followups: open.filter((i) => i.kind === "followup").length,
    overdue: open.filter((i) => isOverdue(i, now)).length,
  };
}

/** One Slack message for the rulings that have waited too long: how many, and each title. */
export function reminderDigest(due: OpenItem[], name: (coordinator: string) => string = (c) => c): string {
  const n = due.length;
  const lines = due.slice(0, 10).map((i) => `• ${i.id} ${i.title} (${name(i.coordinator)})`);
  if (n > 10) lines.push(`• and ${n - 10} more`);
  return [`${n} ruling${n === 1 ? " has" : "s have"} waited over ${RULING_REMIND_MS / 3_600_000} hours for you:`, ...lines, "Settle them with `flotilla open` (approve, reply, snooze or dismiss)."].join("\n");
}
