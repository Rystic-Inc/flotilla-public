// The audit log: every change flotilla makes through Boat (a launch, a prompt,
// a steer, a command, a stop, a key minted or revoked), who asked for it and
// when, one JSON line each, appended to a file per month under
// ~/.config/flotilla/audit. A launch's entry names the variables and env-file
// keys the boat got, never their values; every string is redacted. Each line
// carries the hash of the one before, so an edit or a deletion shows
// (`flotilla audit`). Files older than the retention are removed.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expandHome, parseEnvFile } from "./env.ts";
import { logLine, redactDeep } from "./redact.ts";

/** Kept this long: a year's SOC 2 observation window, and a month to spare. */
export const AUDIT_RETENTION_DAYS = 400;

/** Where the audit log is kept; FLOTILLA_AUDIT_DIR moves it. */
export function auditDir(): string {
  return expandHome(process.env.FLOTILLA_AUDIT_DIR ?? "~/.config/flotilla/audit");
}

function retentionDays(): number {
  const n = Number(process.env.FLOTILLA_AUDIT_RETENTION_DAYS);
  return Number.isFinite(n) && n > 0 ? n : AUDIT_RETENTION_DAYS;
}

const context = new AsyncLocalStorage<{ actor?: string; quiet?: boolean }>();
let defaultActor = "cli";

/** Who acts when nothing more specific is known: `cli` for a command, `flotilla-up` for the page's own process. */
export function setDefaultActor(actor: string): void {
  defaultActor = actor;
}

/** Runs `fn` on behalf of `actor` (`page`, `coordinator:<id>`, `relay`, ...): what it changes is recorded as theirs. */
export function asActor<T>(actor: string, fn: () => T): T {
  return context.run({ ...context.getStore(), actor }, fn);
}

/** Runs flotilla's own read-only polling (a setup step's exit code, usage, the mailbox) without recording it. */
export function quietly<T>(fn: () => T): T {
  return context.run({ ...context.getStore(), quiet: true }, fn);
}

export function currentActor(): string {
  return context.getStore()?.actor ?? defaultActor;
}

export interface AuditEvent {
  action: string;
  [field: string]: unknown;
}

const osUser = (() => {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? "unknown";
  }
})();

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const monthOf = (d: Date) => d.toISOString().slice(0, 7);
const FILE_RE = /^audit-(\d{4})-(\d{2})\.jsonl$/;

/** The hash on the last complete line of a file, or "" when it has none. */
function lastHash(file: string): string {
  if (!existsSync(file)) return "";
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const last = buf.toString("utf8").trimEnd().split("\n").at(-1);
    return last ? String(JSON.parse(last).hash ?? "") : "";
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

export class AuditLog {
  readonly dir: string;
  /** Days a monthly file is kept after its month ends. */
  readonly retention: number;
  private now: () => Date;

  constructor(dir = auditDir(), opts: { now?: () => Date; retentionDays?: number } = {}) {
    this.dir = dir;
    this.now = opts.now ?? (() => new Date());
    this.retention = opts.retentionDays ?? retentionDays();
  }

  /** Appends one entry; a failure to write is said in flotilla's log and never stops the change itself. */
  record(event: AuditEvent): void {
    if (context.getStore()?.quiet) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const now = this.now();
      const file = join(this.dir, `audit-${monthOf(now)}.jsonl`);
      const onBoat = process.env.FLOTILLA_BOAT;
      const body = {
        ts: now.toISOString(),
        actor: currentActor(),
        user: osUser,
        pid: process.pid,
        ...(onBoat ? { onBoat } : {}),
        ...redactDeep(event),
        prev: lastHash(file),
      };
      const line = JSON.stringify(body);
      appendFileSync(file, JSON.stringify({ ...body, hash: sha256(line) }) + "\n", { mode: 0o600 });
    } catch (e) {
      logLine(`audit log: could not record ${event.action}: ${(e as Error).message}`);
    }
  }

  /** Removes the monthly files whose month ended more than the retention ago; returns their names. */
  prune(): string[] {
    if (!existsSync(this.dir)) return [];
    const cutoff = this.now().getTime() - this.retention * 86_400_000;
    const removed: string[] = [];
    for (const f of readdirSync(this.dir)) {
      const m = FILE_RE.exec(f);
      if (!m || Date.UTC(Number(m[1]), Number(m[2]), 1) > cutoff) continue;
      rmSync(join(this.dir, f));
      removed.push(f);
    }
    return removed;
  }

  files(): string[] {
    return existsSync(this.dir) ? readdirSync(this.dir).filter((f) => FILE_RE.test(f)).sort().map((f) => join(this.dir, f)) : [];
  }
}

let opened: AuditLog | undefined;

/** This process's audit log at `auditDir()`, pruned of expired months the first time it is opened. */
export function openAuditLog(): AuditLog {
  if (opened?.dir === auditDir()) return opened;
  opened = new AuditLog();
  try {
    opened.prune();
  } catch (e) {
    logLine(`audit log: could not remove expired files: ${(e as Error).message}`);
  }
  return opened;
}

/**
 * The sandbox ids of every boat launched from this install, as its audit log records them (a `boat.create`
 * that Boat accepted, with the id it gave). Lines that cannot be read are passed over.
 */
export function launchedSandboxIds(dir = auditDir()): Set<string> {
  const ids = new Set<string>();
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => FILE_RE.test(f)) : [];
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(join(dir, f), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.includes('"boat.create"')) continue;
      try {
        const e = JSON.parse(line);
        if (e.action === "boat.create" && typeof e.sandbox === "string" && e.sandbox && Number(e.status) >= 200 && Number(e.status) < 300) ids.add(e.sandbox);
      } catch {
        // A line cut short by a crash names no boat.
      }
    }
  }
  return ids;
}

/** Checks a file's chain: every line's hash is its own, and names the line before. `badLine` counts from 1. */
export function verifyAuditFile(file: string): { entries: number; ok: boolean; badLine?: number } {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  let prev = "";
  for (const [i, line] of lines.entries()) {
    try {
      const { hash, ...body } = JSON.parse(line);
      if (body.prev !== prev || sha256(JSON.stringify(body)) !== hash) return { entries: lines.length, ok: false, badLine: i + 1 };
      prev = hash;
    } catch {
      return { entries: lines.length, ok: false, badLine: i + 1 };
    }
  }
  return { entries: lines.length, ok: true };
}

const ACTIONS: [string, RegExp, string][] = [
  ["POST", /^\/sandboxes$/, "boat.create"],
  ["DELETE", /^\/sandboxes\/[^/]+$/, "boat.delete"],
  ["PATCH", /^\/sandboxes\/[^/]+$/, "boat.update"],
  ["POST", /^\/sandboxes\/[^/]+\/commands$/, "boat.exec"],
  ["POST", /^\/sandboxes\/[^/]+\/prompt$/, "boat.prompt"],
  ["POST", /^\/sandboxes\/[^/]+\/steer$/, "boat.steer"],
  ["POST", /^\/sandboxes\/[^/]+\/interrupt$/, "boat.interrupt"],
  ["POST", /^\/sandboxes\/[^/]+\/stop$/, "boat.stop"],
  ["POST", /^\/sandboxes\/[^/]+\/resume$/, "boat.resume"],
  ["PUT", /^\/sandboxes\/[^/]+\/network$/, "boat.network"],
  ["POST", /^\/sandboxes\/[^/]+\/host$/, "boat.host-port"],
  ["POST", /^\/sandboxes\/[^/]+\/desktop$/, "boat.desktop"],
  ["POST", /^\/api-keys\/scoped$/, "key.create"],
  ["DELETE", /^\/api-keys\/[^/]+$/, "key.revoke"],
  ["PUT", /^\/ai-proxy$/, "ai-proxy.set"],
  ["POST", /^\/credential-profiles$/, "credential-profile.create"],
  ["PUT", /^\/credential-profiles\/[^/]+\/keys\/[^/]+$/, "credential-profile.set-key"],
  ["POST", /^\/environments$/, "environment.create"],
  ["PUT", /^\/environments\/[^/]+$/, "environment.update"],
  ["POST", /^\/saved-snapshots$/, "snapshot.save"],
];

/** Body fields an entry may carry as they are; anything else (a key's value, env values, file contents) is left out. */
const KEPT = [
  "command", "timeoutSeconds", "prompt", "message", "provider", "model", "reasoningEffort", "conversation", "conversationId", "new",
  "labels", "ttlSeconds", "type", "name", "ttl", "preset", "actions", "sandboxIds", "environmentIds", "enabled",
  "mode", "allow", "inbound", "inboundAllow", "port", "public", "localhost", "title", "sandboxId", "safeForThirdParties", "proxyAiCredentials", "credentialProfileId",
];
const ENV_FILE_RE = /(^|\/)(env\.sh|[^/]*\.env)$/;
const TEXT_MAX = 4000;

const clip = (s: unknown) => (typeof s === "string" && s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)} … (${s.length - TEXT_MAX} more characters)` : s);
const flotillaLabels = (labels: Record<string, string> = {}) =>
  Object.fromEntries(Object.entries(labels).filter(([k]) => k.startsWith("flotilla.")).map(([k, v]) => [k.slice("flotilla.".length), v]));

/** The audit entry for one call to Boat's API that changes something. */
export function boatCallEvent(method: string, path: string, body: any, status: number, response?: any): AuditEvent {
  const p = path.split("?")[0];
  const action = ACTIONS.find(([m, re]) => m === method && re.test(p))?.[2] ?? `${method} ${p}`;
  const ev: AuditEvent = { action, status };
  const sandbox = /^\/sandboxes\/([^/]+)/.exec(p)?.[1];
  if (sandbox) ev.sandbox = sandbox;
  if (action === "boat.create" && body) {
    Object.assign(ev, {
      boat: body.name,
      ...(response?.sandbox?.id ?? response?.id ? { sandbox: response?.sandbox?.id ?? response?.id } : {}),
      type: body.type,
      ttlSeconds: body.ttlSeconds,
      ...(body.environment ? { environment: body.environment } : {}),
      ...(body.from ? { from: body.from } : {}),
      network: body.network?.mode ?? (body.environment ? "environment" : undefined),
      labels: flotillaLabels(body.labels),
      env: Object.keys(body.env ?? {}).sort(),
      files: (body.files ?? []).map((f: { path: string; content: string }) =>
        ENV_FILE_RE.test(f.path) ? { path: f.path, vars: Object.keys(parseEnvFile(f.content)).sort() } : f.path,
      ),
    });
    return ev;
  }
  if (body && typeof body === "object") for (const k of KEPT) if (k in body) ev[k] = k === "labels" ? flotillaLabels(body.labels) : clip(body[k]);
  if (action === "boat.exec" && typeof response?.exitCode === "number") ev.exitCode = response.exitCode;
  if (action === "key.create" && response?.id) ev.keyId = response.id;
  return ev;
}
