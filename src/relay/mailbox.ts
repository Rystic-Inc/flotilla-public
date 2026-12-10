// Built-in mailbox over Boat: each boat writes outgoing messages to
// `~/.flotilla/outbox/*.json`, and this polls every live boat via `exec`,
// keeps `~/.flotilla/peers.json` up to date, and emits messages in order.
import { quietly } from "../audit.ts";
import type { BoatInfo, Fleet } from "../fleet.ts";
import type { RelayHub, RelayMessage } from "./hub.ts";

const COORDINATOR = "coordinator";
const SKIP_STATES = new Set(["creating", "starting", "booting", "launching", "error", "failed", "archived", "deleted", "stopped"]);
const SAFE_FILE = /^[^/.\s][^/\s]*\.json$/;

export interface RawMailboxMessage {
  file: string;
  id?: string;
  to: string;
  text: string;
  at?: number;
}

/**
 * Runs on a boat: removes acknowledged outbox files, optionally refreshes
 * `~/.flotilla/peers.json`, and prints remaining outbox messages as one JSON line.
 */
export const BOAT_MAILBOX_POLL_SCRIPT = String.raw`
import base64, json, os

arg = json.loads(base64.b64decode(os.environ.get("FLOTILLA_MB_ARG", "e30=")).decode("utf-8"))
base = os.path.expanduser("~/.flotilla")
outbox = os.path.join(base, "outbox")

peers = arg.get("peers")
if isinstance(peers, list):
    os.makedirs(base, mode=0o700, exist_ok=True)
    tmp = os.path.join(base, f".peers.{os.getpid()}.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(peers, f)
        f.write("\n")
    os.replace(tmp, os.path.join(base, "peers.json"))

for name in arg.get("ack") or []:
    if isinstance(name, str) and name.endswith(".json") and "/" not in name and not name.startswith("."):
        try:
            os.unlink(os.path.join(outbox, name))
        except OSError:
            pass

items = []
if not arg.get("ackOnly") and os.path.isdir(outbox):
    for name in sorted(os.listdir(outbox)):
        if not name.endswith(".json") or name.startswith("."):
            continue
        p = os.path.join(outbox, name)
        try:
            with open(p, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                items.append({
                    "file": name,
                    "id": data.get("id"),
                    "to": str(data.get("to", "")),
                    "text": str(data.get("text", "")),
                    "at": data.get("at"),
                })
        except ValueError:
            # Drop a corrupt file so it cannot block later messages.
            try:
                os.unlink(p)
            except OSError:
                pass
        except OSError:
            pass

print(json.dumps({"messages": items}))
`;

/** The shell command that polls (or acknowledges) one boat's mailbox. */
export function mailboxPollCommand(opts: { ack?: string[]; peers?: string[]; ackOnly?: boolean } = {}): string {
  const payload = {
    ...(opts.ack?.length ? { ack: opts.ack.filter((f) => SAFE_FILE.test(f)) } : {}),
    ...(opts.peers ? { peers: opts.peers } : {}),
    ...(opts.ackOnly ? { ackOnly: true } : {}),
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return `FLOTILLA_MB_ARG='${b64}' python3 - <<'FLOTILLA_MAILBOX_EOF'\n${BOAT_MAILBOX_POLL_SCRIPT}\nFLOTILLA_MAILBOX_EOF`;
}

export function parseMailboxOutput(stdout: string): RawMailboxMessage[] {
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const line = lines.at(-1) ?? "";
  if (!line) return [];
  const parsed = JSON.parse(line) as { messages?: unknown };
  if (!Array.isArray(parsed.messages)) throw new Error("the mailbox reader printed no messages list");
  return parsed.messages.filter((m): m is RawMailboxMessage => Boolean(m && typeof m === "object" && typeof (m as RawMailboxMessage).file === "string"));
}

/** A boat that is up: not still starting, and not stopped or gone. */
export const isPollable = (b: BoatInfo) => !b.state || !SKIP_STATES.has(b.state);

export class Mailbox implements RelayHub {
  private fleet: Fleet;
  private log: RelayMessage[] = [];
  private listeners = new Set<(m: RelayMessage) => void>();
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  /** Filenames already read per boat id, so a failed ack never delivers a message twice. */
  private seen = new Map<string, Set<string>>();
  /** Filenames read and awaiting deletion on each boat id. */
  private pendingAck = new Map<string, Set<string>>();
  /** Last peer list written to each boat id, as JSON. */
  private lastPeers = new Map<string, string>();
  /** Latest known BoatInfo by id, for flushing acks without a second fleet.list(). */
  private known = new Map<string, BoatInfo>();
  private sentSeq = 0;

  constructor(fleet: Fleet) {
    this.fleet = fleet;
  }

  private boatKey(b: BoatInfo): string {
    return b.id || b.name;
  }

  private execBoat(b: BoatInfo, command: string, timeoutSeconds = 15) {
    return quietly(() => (this.fleet.boat ? this.fleet.boat.exec(b.id, command, timeoutSeconds) : this.fleet.exec(b.name, command, timeoutSeconds)));
  }

  private emit(m: RelayMessage): void {
    this.log.push(m);
    if (this.log.length > 500) this.log.splice(0, this.log.length - 500);
    for (const fn of this.listeners) fn(m);
  }

  /** Records a message sent straight from the coordinator so logs and the UI see both sides. */
  recordSent(to: string, text: string): RelayMessage {
    const m: RelayMessage = { id: `coordinator:${Date.now()}-${++this.sentSeq}`, from: COORDINATOR, to, text, at: Date.now() };
    this.emit(m);
    return m;
  }

  /** Drops cached state for a stopped boat. */
  forget(name: string): void {
    for (const [key, b] of this.known) {
      if (b.name !== name && key !== name) continue;
      this.known.delete(key);
      this.seen.delete(key);
      this.pendingAck.delete(key);
      this.lastPeers.delete(key);
    }
  }

  /** Polls every live boat's outbox once and returns new messages, oldest first. */
  async poll(): Promise<RelayMessage[]> {
    const boats = await this.fleet.list();
    const liveKeys = new Set(boats.map((b) => this.boatKey(b)));
    for (const key of [...this.known.keys()]) {
      if (!liveKeys.has(key)) {
        this.known.delete(key);
        this.seen.delete(key);
        this.pendingAck.delete(key);
        this.lastPeers.delete(key);
      }
    }
    const peers = [...new Set([...boats.map((b) => b.name), COORDINATOR])].sort();
    const peersJson = JSON.stringify(peers);
    const pollable = boats.filter(isPollable);
    const perBoat: { boat: BoatInfo; messages: RelayMessage[] }[] = [];

    await Promise.all(
      pollable.map(async (b) => {
        const key = this.boatKey(b);
        this.known.set(key, b);
        const ack = [...(this.pendingAck.get(key) ?? [])];
        const sendPeers = this.lastPeers.get(key) !== peersJson ? peers : undefined;
        try {
          const r = await this.execBoat(b, mailboxPollCommand({ ack, peers: sendPeers }));
          if (r.exitCode !== 0) return;
          if (sendPeers) this.lastPeers.set(key, peersJson);
          if (ack.length) {
            const pending = this.pendingAck.get(key);
            if (pending) {
              for (const f of ack) pending.delete(f);
              if (!pending.size) this.pendingAck.delete(key);
            }
          }
          const raw = parseMailboxOutput(r.stdout);
          if (!raw.length) return;
          let seen = this.seen.get(key);
          if (!seen) this.seen.set(key, (seen = new Set()));
          let pending = this.pendingAck.get(key);
          if (!pending) this.pendingAck.set(key, (pending = new Set()));
          const out: RelayMessage[] = [];
          let lastAt = 0;
          for (const item of raw) {
            pending.add(item.file);
            if (seen.has(item.file)) continue;
            seen.add(item.file);
            if (seen.size > 1000) {
              const first = seen.values().next().value;
              if (first !== undefined) seen.delete(first);
            }
            const to = item.to.trim();
            if (!to) continue;
            const rawAt = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : Date.now();
            const at = Math.max(lastAt, rawAt);
            lastAt = at;
            // The sender is always the boat we polled, never a claim inside the file.
            out.push({
              id: `${key}:${item.id || item.file}`,
              from: b.name,
              to,
              text: item.text,
              at,
            });
          }
          if (out.length) perBoat.push({ boat: b, messages: out });
        } catch {
          // A boat that cannot be reached on this tick is tried again on the next.
        }
      }),
    );

    // Keep each boat's own order intact and order messages from different boats by timestamp.
    const indexed = perBoat.flatMap(({ messages }) => messages.map((m, i) => ({ m, i })));
    indexed.sort((a, b) => a.m.at - b.m.at || a.i - b.i);
    return indexed.map((x) => x.m);
  }

  /** Deletes outbox files already read from boats so a restart never delivers them twice. */
  async flushAcks(): Promise<void> {
    const entries = [...this.pendingAck.entries()].filter(([, files]) => files.size > 0);
    await Promise.all(
      entries.map(async ([key, files]) => {
        const boat = this.known.get(key);
        if (!boat) return;
        const ack = [...files];
        try {
          const r = await this.execBoat(boat, mailboxPollCommand({ ack, ackOnly: true }));
          if (r.exitCode === 0) {
            for (const f of ack) files.delete(f);
            if (!files.size) this.pendingAck.delete(key);
          }
        } catch {
          // Left in pendingAck to be removed on the next poll tick.
        }
      }),
    );
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.polling) return;
      this.polling = true;
      try {
        const batch = await this.poll();
        for (const m of batch) this.emit(m);
        if (batch.length) await this.flushAcks();
      } catch {
        // A failed poll is retried on the next tick.
      } finally {
        this.polling = false;
      }
    };
    void tick();
    this.timer = setInterval(() => void tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async status(): Promise<{ up: boolean; mode: "mailbox"; agents?: string[] }> {
    try {
      const boats = await this.fleet.list();
      return { up: true, mode: "mailbox", agents: [...new Set([...boats.map((b) => b.name), COORDINATOR])].sort() };
    } catch {
      return { up: false, mode: "mailbox" };
    }
  }

  async recent(): Promise<RelayMessage[]> {
    return this.log.slice(-200);
  }

  onMessage(fn: (m: RelayMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
