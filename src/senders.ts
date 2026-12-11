// Who sent each prompt and steer a boat got. Boat records the message but not
// its sender, so Flotilla notes the sender where it sends one: a prompt by the
// id Boat gave it, a steer by a hash of its text (never the text itself). The
// notes are kept per boat under ~/.config/flotilla/senders (FLOTILLA_SENDERS
// moves them), and a boat's history carries them as each event's `sender`,
// which the board's feed names in the message's strip. An event with no note
// (one from before this, or sent from another machine) has no sender.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "./boat.ts";
import { expandHome } from "./env.ts";
import { logLine } from "./redact.ts";

/** The person, from the page or a terminal. */
export const YOU = "You";
/** Flotilla itself: its own notes, check-ins and news of pull requests. */
export const FLOTILLA = "Flotilla";
/** A coordinator, which acts for the person. */
export const coordinatorSender = (name: string): string => `Coordinator ${name}`;
/** Several senders whose messages went in one delivery, each named once, in order. */
export const joinSenders = (senders: (string | undefined)[]): string | undefined => [...new Set(senders.filter((s): s is string => Boolean(s)))].join(", ") || undefined;

/** Who sends from this process when the person runs it: a boat that runs flotilla sends as itself. */
export function localSender(env: Record<string, string | undefined> = process.env): string {
  return env.FLOTILLA_BOAT?.trim() || YOU;
}

/** Where the notes are kept; FLOTILLA_SENDERS moves them. */
export function sendersDir(): string {
  return expandHome(process.env.FLOTILLA_SENDERS ?? "~/.config/flotilla/senders");
}

/** A boat's notes are trimmed to the newest KEEP once its file passes this size. */
const MAX_BYTES = 256 * 1024;
const KEEP = 1000;
/** A boat's notes are removed this long after they last changed. */
const RETENTION_MS = 60 * 86_400_000;

/**
 * One note: `prompt` is the prompt id Boat gave; `steer` the hash of a steer's text; `text` the hash of a
 * message that went in as a steer or a prompt, it is not known which (one a cloud coordinator sent).
 */
interface Note {
  at: number;
  sender: string;
  prompt?: string;
  steer?: string;
  text?: string;
}

const hash = (text: string) => createHash("sha256").update(text.trim()).digest("hex").slice(0, 32);
const fileOf = (dir: string, sandbox: string) => join(dir, `${sandbox.replace(/[^A-Za-z0-9_-]/g, "_")}.jsonl`);

export class SenderLog {
  readonly dir: string;
  private now: () => number;
  private cache = new Map<string, { stamp: string; notes: Note[] }>();
  private pruned = false;

  constructor(dir = sendersDir(), now: () => number = Date.now) {
    this.dir = dir;
    this.now = now;
  }

  /** Notes who sent the prompt Boat gave `promptId`. */
  prompt(sandbox: string, promptId: string, sender: string | undefined): void {
    if (sender && promptId) this.add(sandbox, { at: this.now(), sender, prompt: promptId });
  }

  /** Notes who sent a steer with this text. */
  steer(sandbox: string, text: string, sender: string | undefined): void {
    if (sender && text.trim()) this.add(sandbox, { at: this.now(), sender, steer: hash(text) });
  }

  /** Notes who sent a message with this text that went in as a steer or a prompt. */
  message(sandbox: string, text: string, sender: string | undefined): void {
    if (sender && text.trim()) this.add(sandbox, { at: this.now(), sender, text: hash(text) });
  }

  /**
   * The events with the sender of each prompt and steer that has a note. A prompt is matched by its id, a
   * steer by its text, newest first, so where the same text went in more than once, the newest events take
   * the newest notes and one from before the notes has none. A prompt Boat wrote around a steer (it records
   * one told mid-turn twice) takes the sender of that steer.
   */
  annotate<E extends AgentEvent>(sandbox: string, events: E[]): E[] {
    const notes = this.read(sandbox);
    if (!notes.length) return events;
    const byPrompt = new Map(notes.filter((n) => n.prompt).map((n) => [n.prompt!, n.sender]));
    const byText = new Map<string, Note[]>();
    for (const n of notes) {
      const h = n.steer ?? n.text;
      if (h) byText.set(h, [...(byText.get(h) ?? []), n]);
    }
    /** Takes the newest note left for this text; `any` takes a steer's too, else only one sent as either. */
    const take = (text: string, any: boolean): string | undefined => {
      const left = byText.get(hash(text)) ?? [];
      const at = left.findLastIndex((n) => any || Boolean(n.text));
      return at >= 0 ? left.splice(at, 1)[0].sender : undefined;
    };
    const out = [...events];
    const steered = new Map<string, string>();
    for (let i = out.length - 1; i >= 0; i--) {
      const e = out[i];
      const sender = e.kind === "steer" ? take(e.text, true) : e.kind === "prompt" && e.taskId ? byPrompt.get(e.taskId) : undefined;
      if (!sender) continue;
      out[i] = { ...e, sender };
      if (e.kind === "steer" && !steered.has(hash(e.text))) steered.set(hash(e.text), sender);
    }
    for (let i = out.length - 1; i >= 0; i--) {
      const e = out[i];
      if (e.kind !== "prompt" || e.sender) continue;
      const sender = e.restatesSteer ? (take(e.text, true) ?? steered.get(hash(e.text))) : take(e.text, false);
      if (sender) out[i] = { ...e, sender };
    }
    return out;
  }

  private read(sandbox: string): Note[] {
    const file = fileOf(this.dir, sandbox);
    let stamp: string;
    try {
      const s = statSync(file);
      stamp = `${s.mtimeMs}:${s.size}`;
    } catch {
      return [];
    }
    const cached = this.cache.get(file);
    if (cached?.stamp === stamp) return cached.notes;
    const notes: Note[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const n = JSON.parse(line);
        if (typeof n?.sender === "string" && n.sender) notes.push(n);
      } catch {
        // A line cut short by a crash names nobody.
      }
    }
    notes.sort((a, b) => a.at - b.at);
    this.cache.set(file, { stamp, notes });
    return notes;
  }

  /** Appends a note; a failure to write is said in flotilla's log and never stops the message itself. */
  private add(sandbox: string, note: Note): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.prune();
      const file = fileOf(this.dir, sandbox);
      appendFileSync(file, JSON.stringify(note) + "\n", { mode: 0o600 });
      if (statSync(file).size > MAX_BYTES) {
        const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
        writeFileSync(file, lines.slice(-KEEP).join("\n") + "\n", { mode: 0o600 });
      }
    } catch (e) {
      logLine(`senders: could not note who sent a message to ${sandbox}: ${(e as Error).message}`);
    }
  }

  /** Removes the notes of boats nobody has sent to for RETENTION_MS, once per process. */
  private prune(): void {
    if (this.pruned) return;
    this.pruned = true;
    if (!existsSync(this.dir)) return;
    const cutoff = this.now() - RETENTION_MS;
    for (const f of readdirSync(this.dir)) {
      const file = join(this.dir, f);
      try {
        if (f.endsWith(".jsonl") && statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      } catch {
        // Gone already, or not ours to remove: the note is written all the same.
      }
    }
  }
}
