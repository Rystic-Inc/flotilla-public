// Native Relay lifecycle, using an already authenticated, initialized MCP
// connection dedicated to one coordinator. No enrollment, caller impersonation,
// workspace keys, invented endpoints, or automatic replacement launches.
// This is not yet an AgentRuntime: MCP spawn readiness is not a task/turn
// receipt, and transcript/interrupt integration needs its own verified seam.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const launchSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  cli: z.enum(["claude", "codex"]),
  target_node: z.string().min(1).max(128).refine((s) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)),
  task: z.string().min(1).refine((s) => s.trim().length > 0 && !s.includes("\0") && Buffer.byteLength(s) <= 8192),
  worker_cwd: z.string().max(1024).refine((s) => s.startsWith("/") && !/[\x00-\x1f\x7f$`]/u.test(s) && !s.split("/").includes("..")),
  approval_profile: z.literal("requester").default("requester"),
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
}).strict();
export type RelayLaunch = z.input<typeof launchSchema>;

const receiptSchema = z.object({
  spawn_id: z.string().uuid(), name: z.string(), cli: z.enum(["claude", "codex"]), target_node: z.string(),
  status: z.enum(["reserved", "accepted", "unknown", "ready", "failed", "releasing", "released"]),
  ready: z.boolean(), address: z.string().nullable(),
  warning: z.literal("spawn_task_unconfirmed").optional(),
}).refine((r) => r.ready === (r.status === "ready") && (!r.ready || Boolean(r.address?.startsWith(`${r.name}@`))));
export type RelayLaunchReceipt = z.infer<typeof receiptSchema>;
const entrySchema = z.object({ authority: z.string().min(1), request: launchSchema, receipt: receiptSchema.optional() });
type Entry = z.infer<typeof entrySchema>;

export interface RelayLaunchJournal {
  read(key: string): Entry | undefined;
  write(key: string, entry: Entry): void;
}

/** Private, atomic launch receipts. Keep this directory per coordinator. */
export class FileRelayLaunchJournal implements RelayLaunchJournal {
  private readonly directory: string;
  constructor(directory: string) { this.directory = directory; }
  private path(key: string) { return join(this.directory, createHash("sha256").update(key).digest("hex") + ".json"); }
  read(key: string): Entry | undefined {
    const file = this.path(key);
    if (!existsSync(file)) return undefined;
    const entry = entrySchema.parse(JSON.parse(readFileSync(file, "utf8")));
    if (entry.request.idempotency_key !== key) throw new Error("relay_journal_key_mismatch");
    return entry;
  }
  write(key: string, entry: Entry): void {
    const parsed = entrySchema.parse(entry);
    if (parsed.request.idempotency_key !== key) throw new Error("relay_journal_key_mismatch");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temp = join(this.directory, `.${randomUUID()}.tmp`);
    try {
      const fd = openSync(temp, "wx", 0o600);
      try { writeFileSync(fd, JSON.stringify(parsed) + "\n"); fsyncSync(fd); }
      finally { closeSync(fd); }
      renameSync(temp, this.path(key));
      if (process.platform !== "win32") {
        const directory = openSync(this.directory, "r");
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    } finally { rmSync(temp, { force: true }); }
  }
}

export interface RelayMcpSession {
  /** Read the actual transport's Mcp-Session-Id; a reconnect must not change it silently. */
  authorityId(): string | undefined;
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
}

export class RelayNativeError extends Error {
  readonly code: string;
  readonly idempotencyKey?: string;
  constructor(code: string, key?: string) {
    super(`${code}${key ? ` (launch ${key})` : ""}`);
    this.code = code;
    this.idempotencyKey = key;
  }
}

function payload(raw: unknown): { data: unknown; error: boolean } {
  const envelope = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() }).safeParse(raw);
  if (!envelope.success) throw new RelayNativeError("relay_invalid_response");
  const e = envelope.data;
  if (e.structuredContent !== undefined) return { data: e.structuredContent, error: e.isError === true };
  const text = e.content?.filter((c) => c.type === "text");
  if (text?.length !== 1 || !text[0].text) throw new RelayNativeError("relay_invalid_response");
  try { return { data: JSON.parse(text[0].text), error: e.isError === true }; }
  catch { throw new RelayNativeError("relay_invalid_response"); }
}

export class RelayNativeClient {
  private readonly session: RelayMcpSession;
  private readonly journal: RelayLaunchJournal;
  private readonly authority: string;
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(session: RelayMcpSession, journal: RelayLaunchJournal) {
    const authority = session.authorityId();
    if (!authority) throw new RelayNativeError("relay_initialized_session_required");
    this.authority = authority;
    this.session = session;
    this.journal = journal;
  }
  private checkAuthority(entry?: Entry) {
    if (this.session.authorityId() !== this.authority || (entry && entry.authority !== this.authority)) {
      throw new RelayNativeError("relay_session_changed_reconcile_existing_launch");
    }
  }
  /** Opaque initialized-connection identity, not a caller-selected agent name. */
  currentAuthority(): string { this.checkAuthority(); return this.authority; }
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    this.pending.set(key, current);
    try { return await current; }
    finally { if (this.pending.get(key) === current) this.pending.delete(key); }
  }
  private entry(key: string): Entry {
    this.checkAuthority();
    const entry = this.journal.read(key);
    if (!entry) throw new RelayNativeError("relay_launch_not_recorded", key);
    this.checkAuthority(entry);
    return entry;
  }
  private async call(name: string, args: Record<string, unknown>, key: string) {
    this.checkAuthority();
    let result: unknown;
    try { result = await this.session.callTool({ name, arguments: args }); }
    catch { throw new RelayNativeError("relay_transport_outcome_unknown_reuse_key", key); }
    this.checkAuthority();
    return payload(result);
  }
  private save(entry: Entry, data: unknown, error: boolean): RelayLaunchReceipt {
    const r = receiptSchema.safeParse(data);
    const key = entry.request.idempotency_key;
    if (!r.success) throw new RelayNativeError(error ? "relay_request_refused_or_unconfirmed" : "relay_invalid_launch_receipt", key);
    const receipt = r.data;
    if (receipt.name !== entry.request.name || receipt.cli !== entry.request.cli || receipt.target_node !== entry.request.target_node
      || (entry.receipt && entry.receipt.spawn_id !== receipt.spawn_id) || (error && receipt.status !== "failed")) {
      throw new RelayNativeError("relay_launch_receipt_mismatch", key);
    }
    this.journal.write(key, { ...entry, receipt });
    return receipt;
  }
  /** target_node must be the exact node id; do not substitute a name on retry. */
  async launch(input: RelayLaunch): Promise<RelayLaunchReceipt> {
    const parsed = launchSchema.safeParse(input);
    if (!parsed.success) throw new RelayNativeError("relay_invalid_or_unsupported_launch_options");
    const request = parsed.data;
    return this.serial(request.idempotency_key, async () => {
      this.checkAuthority();
      const old = this.journal.read(request.idempotency_key);
      if (old) {
        this.checkAuthority(old);
        if (JSON.stringify(old.request) !== JSON.stringify(request)) throw new RelayNativeError("relay_launch_key_conflict", request.idempotency_key);
        if (old.receipt) return this.refresh(old, "get_relay_spawn_status");
      }
      const entry = old ?? { authority: this.authority, request };
      // Before the request: a lost answer never authorizes a different launch.
      this.journal.write(request.idempotency_key, entry);
      const result = await this.call("spawn_relay_agent", request, request.idempotency_key);
      return this.save(entry, result.data, result.error);
    });
  }
  private async refresh(entry: Entry, method: "get_relay_spawn_status" | "release_relay_agent") {
    if (!entry.receipt) throw new RelayNativeError("relay_launch_receipt_unknown_reuse_launch_key", entry.request.idempotency_key);
    const result = await this.call(method, { spawn_id: entry.receipt.spawn_id }, entry.request.idempotency_key);
    return this.save(entry, result.data, result.error);
  }
  status(key: string) { return this.serial(key, () => this.refresh(this.entry(key), "get_relay_spawn_status")); }
  release(key: string) { return this.serial(key, () => this.refresh(this.entry(key), "release_relay_agent")); }
  /** An accepted DM is queued input, never proof it was read or that a turn ended. */
  send(key: string, text: string, messageKey: string) {
    return this.serial(key, async () => {
      const entry = this.entry(key);
      const receipt = await this.refresh(entry, "get_relay_spawn_status");
      if (!receipt.ready || !receipt.address) throw new RelayNativeError("relay_worker_not_ready", key);
      if (!text.trim() || text.length > 16_000 || !messageKey || messageKey.length > 256) throw new RelayNativeError("relay_invalid_message", key);
      const result = await this.call("send_relay_message", { to: receipt.address, text, idempotency_key: messageKey }, key);
      const parsed = z.object({ message_id: z.string().regex(/^[0-9]{1,30}$/), to_address: z.string() }).safeParse(result.data);
      if (result.error || !parsed.success || parsed.data.to_address !== receipt.address) throw new RelayNativeError("relay_message_outcome_unconfirmed_reuse_message_key", key);
      return { messageId: parsed.data.message_id, accepted: true as const, readConfirmed: false as const };
    });
  }
}
