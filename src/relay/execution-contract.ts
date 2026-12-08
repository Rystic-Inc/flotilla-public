// Proposed internal execution seam. No wire endpoint or supported Desktop
// method is implied by this interface. A production producer must prove the
// caller's spawn ownership and derive evidence from the harness, not text.
import { z } from "zod";
import type { RelayLaunchReceipt } from "./native.ts";

const id = z.string().min(1).max(512);
const code = z.string().regex(/^[a-z][a-z0-9_]{0,95}$/);
export const nativeTargetSchema = z.object({
  sandboxId: id, nodeId: id, workspaceId: id, requesterId: id,
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  harness: z.enum(["claude", "codex"]),
  directory: z.string().min(1).max(1024).refine((s) => s.startsWith("/") && !/[\x00-\x1f\x7f$`]/u.test(s) && !s.split("/").includes("..")),
  profileRevision: id, model: z.string().min(1).optional(), effort: z.string().min(1).optional(),
}).strict();
export type NativeTarget = z.infer<typeof nativeTargetSchema>;

export const nativeBindingSchema = z.object({
  target: nativeTargetSchema, spawnId: z.string().uuid(), agentId: id, sessionId: id,
  initialInputId: id,
}).strict();
export type NativeBinding = z.infer<typeof nativeBindingSchema>;

export const nativeEventSchema = z.object({
  id, turnId: id, at: z.number().int().nonnegative().safe(),
  // Final assistant messages may contain tools, but cannot assert turn state.
  text: z.string().max(512 * 1024),
  tools: z.array(z.object({ name: z.string().min(1).max(256), input: z.unknown(), result: z.string().max(512 * 1024).optional() }).strict()).max(100).default([]),
}).strict();
const outcome = z.enum(["finished", "failed", "interrupted"]);
export const nativeTaskPageSchema = z.object({
  binding: nativeBindingSchema,
  inputId: id, turnId: id.nullable(),
  state: z.enum(["queued", "running", "finished", "failed", "interrupted"]),
  terminal: z.object({ inputId: id, turnId: id, outcome, errorCode: code.optional() }).strict().optional(),
  after: z.string().nullable(), next: z.string().min(1), more: z.boolean(),
  events: z.array(nativeEventSchema).max(1000),
}).strict().refine((p) => {
  if (p.events.some((event) => event.turnId !== p.turnId)) return false;
  if (p.state === "queued") return p.turnId === null && !p.terminal;
  if (p.state === "running") return p.turnId !== null && !p.terminal;
  return p.turnId !== null && p.terminal?.inputId === p.inputId && p.terminal?.turnId === p.turnId && p.terminal?.outcome === p.state;
});
export type NativeTaskPage = z.infer<typeof nativeTaskPageSchema>;

/** Capability loss ends control, without asserting any task outcome. */
export const nativeExecutionRefusalSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unsupported"), reason: z.enum(["harness", "native_input", "turn_evidence"]) }).strict(),
  z.object({ state: z.literal("control_ended"), reason: z.enum(["takeover", "native_input_disabled", "exit", "release", "revocation", "ledger_missing"]) }).strict(),
]);

export const nativeInterruptReceiptSchema = z.object({
  binding: nativeBindingSchema, inputId: id, turnId: id, idempotencyKey: id,
  state: z.enum(["accepted", "stale_turn", "unsupported_harness", "unknown"]),
}).strict();

export const nativeInputReceiptSchema = z.object({
  binding: nativeBindingSchema, inputId: id, idempotencyKey: id,
  state: z.literal("queued"),
}).strict();

export interface NativeExecutionPort {
  /** Must reflect authenticated producer negotiation, never a worker-supplied flag. */
  readonly contract: "flotilla-native-execution-proposal-v1";
  /** Authenticated negotiation binds this producer to the lifecycle connection. */
  authorityId(): string | undefined;
  /** Every operation may return nativeExecutionRefusalSchema; never infer task failure from it. */
  verifyTarget(target: NativeTarget): Promise<unknown>;
  /** Resolve immutable worker/session and initial-input ids from the launch ledger. */
  attach(target: NativeTarget, receipt: RelayLaunchReceipt): Promise<unknown>;
  /** Ownership-checked native enqueue; a name-based messaging method is insufficient. */
  send(binding: NativeBinding, text: string, idempotencyKey: string): Promise<unknown>;
  /** A per-input snapshot plus a resumable, input-scoped event page. */
  read(binding: NativeBinding, inputId: string, after: string | null, signal?: AbortSignal): Promise<unknown>;
  /** Core must compare and interrupt atomically under its input delivery lock. */
  interrupt(binding: NativeBinding, inputId: string, turnId: string, idempotencyKey: string): Promise<unknown>;
}

// Proposed provisioning receipt, returned by a trusted controller. This is
// not an enrollment API or a substitute for independently verifying Linux
// isolation. No credential can be embedded in this public receipt.
export const vmBootstrapReceiptSchema = z.object({
  version: z.literal(1), provider: z.literal("boat"), target: nativeTargetSchema,
  ownerId: id, expiresAt: z.string().datetime(),
  credentialPurpose: z.literal("native-worker-node"),
  isolation: z.object({
    serviceUid: z.number().int().positive(), workerUid: z.number().int().positive(),
    workerCanReadServiceCredentials: z.literal(false), workerHasPasswordlessSudo: z.literal(false),
  }).strict(),
  capabilities: z.tuple([z.literal("correlated_observation"), z.literal("native_input"), z.literal("exact_turn_interrupt")]),
}).strict().refine((r) => r.isolation.serviceUid !== r.isolation.workerUid);
export type VmBootstrapReceipt = z.infer<typeof vmBootstrapReceiptSchema>;

export function validateVmBootstrapReceipt(raw: unknown, expected: { sandboxId: string; workspaceId: string; requesterId: string; ownerId: string }, now = Date.now()): VmBootstrapReceipt {
  const receipt = vmBootstrapReceiptSchema.parse(raw);
  if (receipt.target.sandboxId !== expected.sandboxId || receipt.target.workspaceId !== expected.workspaceId
    || receipt.target.requesterId !== expected.requesterId || receipt.ownerId !== expected.ownerId
    || Date.parse(receipt.expiresAt) <= now || Date.parse(receipt.expiresAt) - now > 60 * 60_000) throw new Error("native_bootstrap_binding_refused");
  return receipt;
}
