import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AgentEvent, PromptRequest, PromptRun } from "../boat.ts";
import type { AgentRuntime } from "../runtime.ts";
import { RelayNativeClient } from "./native.ts";
import { nativeBindingSchema, nativeEventSchema, nativeExecutionRefusalSchema, nativeInputReceiptSchema, nativeInterruptReceiptSchema, nativeTargetSchema, nativeTaskPageSchema,
  type NativeBinding, type NativeExecutionPort, type NativeTarget } from "./execution-contract.ts";

export const MAX_NATIVE_JOURNAL_BYTES = 16 * 1024 * 1024;
export const MAX_NATIVE_PAGE_BYTES = 1024 * 1024;

const taskSchema = z.object({
  id: z.string().uuid(), text: z.string(), createdAt: z.number(), inputId: z.string().optional(),
  turnId: z.string().optional(), state: z.enum(["submitting", "queued", "running", "finished", "failed", "interrupted"]),
  cursor: z.string().nullable(), more: z.boolean(), errorCode: z.string().optional(),
  events: z.array(nativeEventSchema),
  interrupt: z.object({ key: z.string(), turnId: z.string(), inputId: z.string(), accepted: z.boolean() }).optional(),
});
const workerSchema = z.object({
  revision: z.number().int().nonnegative().safe(),
  target: nativeTargetSchema, authority: z.string().min(1), launchKey: z.string(), conversationId: z.string(),
  binding: nativeBindingSchema.optional(), tasks: z.array(taskSchema), released: z.boolean(),
});
type Task = z.infer<typeof taskSchema>;
export type NativeWorkerState = z.infer<typeof workerSchema>;
export interface NativeExecutionStore {
  read(sandboxId: string): NativeWorkerState | undefined;
  /** Compare-and-swap on state.revision; return the committed revision. */
  write(sandboxId: string, state: NativeWorkerState): number;
}

export class FileNativeExecutionStore implements NativeExecutionStore {
  private readonly directory: string;
  constructor(directory: string) { this.directory = directory; }
  private path(id: string) { return join(this.directory, createHash("sha256").update(id).digest("hex") + ".json"); }
  read(id: string) {
    const file = this.path(id);
    if (!existsSync(file)) return undefined;
    if (statSync(file).size > MAX_NATIVE_JOURNAL_BYTES) throw new NativeExecutionError("native_journal_capacity_exceeded");
    const state = workerSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    if (state.target.sandboxId !== id) throw new NativeExecutionError("native_worker_binding_mismatch");
    return structuredClone(state);
  }
  write(id: string, state: NativeWorkerState) {
    const parsed = workerSchema.parse(state);
    if (parsed.target.sandboxId !== id) throw new NativeExecutionError("native_worker_binding_mismatch");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const lock = this.path(id) + ".lock";
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new NativeExecutionError("native_journal_write_lock_busy", true);
      throw new NativeExecutionError("native_journal_write_unavailable");
    }
    const temp = join(this.directory, `.${randomUUID()}.tmp`);
    try {
      const previous = this.read(id);
      if ((previous?.revision ?? 0) !== parsed.revision) throw new NativeExecutionError("native_journal_revision_conflict", true);
      parsed.revision++;
      const serialized = JSON.stringify(parsed) + "\n";
      if (Buffer.byteLength(serialized) > MAX_NATIVE_JOURNAL_BYTES) throw new NativeExecutionError("native_journal_capacity_exceeded");
      const fd = openSync(temp, "wx", 0o600);
      try { writeFileSync(fd, serialized); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, this.path(id));
      if (process.platform !== "win32") {
        const dir = openSync(this.directory, "r");
        try { fsyncSync(dir); } finally { closeSync(dir); }
      }
      return parsed.revision;
    } finally { rmSync(temp, { force: true }); rmdirSync(lock); }
  }
}

export class NativeExecutionError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable = false) { super(code); this.code = code; this.retryable = retryable; }
}
const terminal = (task: Task) => ["finished", "failed", "interrupted"].includes(task.state);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Offline-tested adapter for the proposed execution port; no production port is supplied. */
export class RelayAgentRuntime implements AgentRuntime {
  readonly kind = "relay";
  readonly supportsConversationReset = false;
  private readonly client: RelayNativeClient;
  private readonly port: NativeExecutionPort;
  private readonly store: NativeExecutionStore;
  private readonly pollMs: number;
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(client: RelayNativeClient, port: NativeExecutionPort, store: NativeExecutionStore, pollMs = 1000) {
    if (port.contract !== "flotilla-native-execution-proposal-v1") throw new NativeExecutionError("native_execution_contract_unavailable");
    if (!Number.isFinite(pollMs) || pollMs < 1) throw new NativeExecutionError("native_invalid_poll_interval");
    this.client = client; this.port = port; this.store = store; this.pollMs = pollMs;
  }
  private async serial<T>(worker: string, fn: () => Promise<T>): Promise<T> {
    const task = (this.pending.get(worker) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.pending.set(worker, task);
    try { return await task; } finally { if (this.pending.get(worker) === task) this.pending.delete(worker); }
  }
  private state(worker: string) {
    const state = this.store.read(worker);
    if (!state) throw new NativeExecutionError("native_worker_not_bound");
    this.checkAuthority(state.authority);
    return structuredClone(state);
  }
  private checkAuthority(expected = this.client.currentAuthority()) {
    if (this.client.currentAuthority() !== expected || this.port.authorityId() !== expected) throw new NativeExecutionError("native_execution_authority_mismatch");
  }
  private save(state: NativeWorkerState) { state.revision = this.store.write(state.target.sandboxId, state); }
  private checkRefusal(raw: unknown) {
    const refusal = nativeExecutionRefusalSchema.safeParse(raw);
    if (refusal.success) throw new NativeExecutionError(`native_${refusal.data.state}_${refusal.data.reason}`);
  }
  private async verify(target: NativeTarget) {
    this.checkAuthority();
    let raw: unknown;
    try { raw = await this.port.verifyTarget(target); }
    catch { throw new NativeExecutionError("native_target_verification_unavailable", true); }
    this.checkAuthority();
    this.checkRefusal(raw);
    const observed = nativeTargetSchema.safeParse(raw);
    if (!observed.success || !same(observed.data, target)) throw new NativeExecutionError("native_target_or_profile_changed");
  }
  async bindWorker(input: NativeTarget): Promise<void> {
    const target = nativeTargetSchema.parse(input);
    return this.serial(target.sandboxId, async () => {
      await this.verify(target);
      const previous = this.store.read(target.sandboxId);
      if (previous) {
        this.checkAuthority(previous.authority);
        if (!same(previous.target, target) || previous.released) throw new NativeExecutionError("native_worker_already_bound");
        return;
      }
      this.save({ revision: 0, target, authority: this.client.currentAuthority(), launchKey: `flotilla-${randomUUID()}`, conversationId: `relay-${randomUUID()}`, tasks: [], released: false });
    });
  }
  isIdleError(_error: unknown) { return false; }
  isTransientError(error: unknown) { return error instanceof NativeExecutionError && error.retryable; }
  async steer(_worker: string, _text: string, _conversation?: string): Promise<never> {
    throw new NativeExecutionError("native_mid_turn_steering_unsupported_use_queued_input");
  }
  private run(state: NativeWorkerState, task: Task): PromptRun {
    return { promptId: task.id, conversationId: state.conversationId, status: state.released && !terminal(task) ? "unknown" : task.state,
      done: terminal(task) && !task.more };
  }
  private task(state: NativeWorkerState, id: string) {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) throw new NativeExecutionError("native_task_not_owned");
    return task;
  }
  private async submit(state: NativeWorkerState, task: Task) {
    if (state.released) throw new NativeExecutionError("native_worker_released");
    await this.verify(state.target);
    const first = state.tasks[0];
    const receipt = await this.client.launch({ name: state.target.name, cli: state.target.harness,
      target_node: state.target.nodeId, worker_cwd: state.target.directory, task: first.text,
      idempotency_key: state.launchKey });
    if (receipt.status === "failed" && !state.binding) {
      first.state = "failed"; first.errorCode = "native_launch_failed"; first.more = false; this.save(state); return;
    }
    if (!receipt.ready) return;
    if (!state.binding) {
      let raw: unknown;
      try { raw = await this.port.attach(state.target, receipt); }
      catch { throw new NativeExecutionError("native_spawn_binding_unavailable", true); }
      this.checkAuthority(state.authority);
      this.checkRefusal(raw);
      const parsed = nativeBindingSchema.safeParse(raw);
      if (!parsed.success || !same(parsed.data.target, state.target) || parsed.data.spawnId !== receipt.spawn_id) {
        throw new NativeExecutionError("native_spawn_binding_mismatch");
      }
      state.binding = parsed.data;
      first.inputId = parsed.data.initialInputId; first.state = "queued";
      this.save(state);
    }
    if (task !== first && !task.inputId) {
      let raw: unknown;
      try { raw = await this.port.send(state.binding!, task.text, task.id); }
      catch { throw new NativeExecutionError("native_input_outcome_unknown_retry_original_task", true); }
      this.checkAuthority(state.authority);
      this.checkRefusal(raw);
      const parsed = nativeInputReceiptSchema.safeParse(raw);
      if (!parsed.success || !same(parsed.data.binding, state.binding) || parsed.data.idempotencyKey !== task.id
        || state.tasks.some((other) => other !== task && other.inputId === parsed.data.inputId)) throw new NativeExecutionError("native_input_receipt_mismatch");
      task.inputId = parsed.data.inputId; task.state = "queued"; this.save(state);
    }
  }
  private async refresh(state: NativeWorkerState, task: Task, signal?: AbortSignal) {
    if (state.released || (terminal(task) && !task.more)) return;
    if (!task.inputId) await this.submit(state, task);
    if (!task.inputId || !state.binding) return;
    await this.verify(state.target);
    for (let page = 0; page < 100; page++) {
      if (signal?.aborted) return;
      let raw: unknown;
      try { raw = await this.port.read(state.binding, task.inputId, task.cursor, signal); }
      catch { throw new NativeExecutionError("native_observation_unavailable", true); }
      this.checkAuthority(state.authority);
      let bytes: number;
      try { bytes = Buffer.byteLength(JSON.stringify(raw) ?? ""); }
      catch { throw new NativeExecutionError("native_invalid_task_evidence"); }
      if (bytes > MAX_NATIVE_PAGE_BYTES) throw new NativeExecutionError("native_observation_page_too_large");
      this.checkRefusal(raw);
      const parsed = nativeTaskPageSchema.safeParse(raw);
      if (!parsed.success) throw new NativeExecutionError("native_invalid_task_evidence");
      const p = parsed.data;
      if (!same(p.binding, state.binding) || p.inputId !== task.inputId || p.after !== task.cursor
        || (task.turnId && p.turnId !== task.turnId) || (terminal(task) && p.state !== task.state)) {
        throw new NativeExecutionError("native_task_evidence_mismatch");
      }
      const events = new Map(task.events.map((event) => [event.id, event]));
      for (const event of p.events) {
        const old = events.get(event.id);
        if (old && !same(old, event)) throw new NativeExecutionError("native_event_replay_mismatch");
        events.set(event.id, event);
      }
      if (p.next === task.cursor && (events.size !== task.events.length || p.more)) throw new NativeExecutionError("native_cursor_did_not_advance");
      task.events = [...events.values()]; task.cursor = p.next; task.more = p.more;
      task.state = p.state; task.turnId = p.turnId ?? undefined; task.errorCode = p.terminal?.errorCode;
      this.save(state);
      if (!p.more) return;
    }
  }
  private async queue(worker: string, request: PromptRequest, allowBusy: boolean): Promise<PromptRun> {
    return this.serial(worker, async () => {
      const state = this.state(worker);
      if (state.released) throw new NativeExecutionError("native_worker_released");
      if (!state.binding && state.tasks[0]?.errorCode === "native_launch_failed") throw new NativeExecutionError("native_launch_failed_reconcile_before_new_work");
      if ((request.provider && request.provider !== state.target.harness)
        || (request.model && request.model !== state.target.model)
        || (request.reasoningEffort && request.reasoningEffort !== state.target.effort)
        || (request.conversationId && request.conversationId !== state.conversationId)
        || (request.new && state.tasks.length && !state.tasks.some((t) => t.state === "submitting" && t.text === request.prompt))) throw new NativeExecutionError("native_request_configuration_unsupported");
      if (!request.prompt.trim() || Buffer.byteLength(request.prompt) > 8192 || request.prompt.includes("\0")) throw new NativeExecutionError("native_invalid_task");
      await this.verify(state.target);
      const unknown = state.tasks.find((t) => t.state === "submitting");
      if (unknown) {
        if (unknown.text !== request.prompt) throw new NativeExecutionError("native_submission_unknown_retry_original_task");
        await this.submit(state, unknown); return this.run(state, unknown);
      }
      if (!allowBusy) {
        for (const task of state.tasks) if (!terminal(task) || task.more) await this.refresh(state, task);
        if (state.tasks.some((t) => !terminal(t) || t.more)) throw new NativeExecutionError("native_worker_busy_use_tell");
      }
      const task: Task = { id: randomUUID(), text: request.prompt, createdAt: Date.now(), state: "submitting", cursor: null, more: false, events: [] };
      state.tasks.push(task); this.save(state);
      await this.submit(state, task);
      return this.run(state, task);
    });
  }
  prompt(worker: string, request: PromptRequest) { return this.queue(worker, request, false); }
  async tell(worker: string, text: string, conversationId?: string): Promise<{ how: "queued" } & PromptRun> {
    const run = await this.queue(worker, { prompt: text, conversationId }, true);
    if (run.done && run.status === "failed") throw new NativeExecutionError("native_input_not_queued_launch_failed");
    return { how: "queued", ...run };
  }
  promptStatus(worker: string, prompt: string): Promise<PromptRun> {
    return this.serial(worker, async () => {
      const state = this.state(worker); const task = this.task(state, prompt);
      await this.refresh(state, task); return this.run(state, task);
    });
  }
  async taskResult(worker: string, prompt: string) {
    await this.promptStatus(worker, prompt);
    const task = this.task(this.state(worker), prompt);
    return { text: task.events.map((e) => e.text).filter(Boolean).join("\n\n"), ...(task.errorCode ? { error: task.errorCode } : {}) };
  }
  private normalized(state: NativeWorkerState, task: Task): AgentEvent[] {
    const run = this.run(state, task);
    return [
      { kind: "prompt", id: `${task.id}:prompt`, at: task.createdAt, taskId: task.id,
        conversationId: state.conversationId, text: task.text, status: task.more && terminal(task) ? "running" : task.state === "submitting" ? "queued" : run.status,
        ...(task.errorCode ? { error: task.errorCode } : {}) },
      ...task.events.map((event): AgentEvent => ({ kind: "response", id: event.id, at: event.at,
        conversationId: state.conversationId, text: event.text, tools: event.tools })),
      ...(run.done ? [{ kind: "done" as const, status: task.state, promptId: task.id, conversationId: state.conversationId }] : []),
    ];
  }
  async events(worker: string, conversation?: string): Promise<AgentEvent[]> {
    return this.serial(worker, async () => {
      const state = this.state(worker);
      if (conversation && conversation !== state.conversationId) throw new NativeExecutionError("native_conversation_not_owned");
      for (const task of state.tasks) await this.refresh(state, task);
      return state.tasks.flatMap((task) => this.normalized(state, task));
    });
  }
  async recentEvents(worker: string, conversation?: string, limit = 50) { return (await this.events(worker, conversation)).slice(-limit); }
  async latestPrompt(worker: string, conversation?: string) {
    return (await this.events(worker, conversation)).findLast((event): event is Extract<AgentEvent, { kind: "prompt" }> => event.kind === "prompt");
  }
  async conversations(worker: string) {
    await this.events(worker);
    const state = this.state(worker);
    return [{ id: state.conversationId, running: !state.released && state.tasks.some((task) => !this.run(state, task).done), prompts: state.tasks.length }];
  }
  async interrupt(worker: string, conversation?: string): Promise<void> {
    return this.serial(worker, async () => {
      const state = this.state(worker);
      if (conversation && conversation !== state.conversationId) throw new NativeExecutionError("native_conversation_not_owned");
      for (const task of state.tasks) await this.refresh(state, task);
      const active = state.tasks.filter((task) => task.state === "running");
      if (!active.length) return;
      if (active.length !== 1 || !state.binding || !active[0].inputId || !active[0].turnId) throw new NativeExecutionError("native_active_turn_ambiguous");
      const task = active[0];
      task.interrupt ??= { key: randomUUID(), turnId: task.turnId!, inputId: task.inputId!, accepted: false };
      if (task.interrupt.accepted) return;
      this.save(state);
      const intent = task.interrupt;
      let raw: unknown;
      try { raw = await this.port.interrupt(state.binding, intent.inputId, intent.turnId, intent.key); }
      catch { throw new NativeExecutionError("native_interrupt_outcome_unknown_retry_same_intent", true); }
      this.checkAuthority(state.authority);
      this.checkRefusal(raw);
      const parsed = nativeInterruptReceiptSchema.safeParse(raw);
      if (!parsed.success || !same(parsed.data.binding, state.binding) || parsed.data.turnId !== intent.turnId
        || parsed.data.inputId !== intent.inputId || parsed.data.idempotencyKey !== intent.key) throw new NativeExecutionError("native_interrupt_receipt_mismatch");
      if (parsed.data.state === "stale_turn" || parsed.data.state === "unsupported_harness") throw new NativeExecutionError(`native_interrupt_${parsed.data.state}`);
      if (parsed.data.state !== "accepted") throw new NativeExecutionError("native_interrupt_unconfirmed", true);
      intent.accepted = true; this.save(state);
    });
  }
  async release(worker: string): Promise<void> {
    return this.serial(worker, async () => {
      const state = this.state(worker);
      if (state.released) return;
      if (state.tasks.length) {
        const receipt = await this.client.release(state.launchKey);
        if (receipt.status !== "released") throw new NativeExecutionError("native_release_pending", true);
      }
      state.released = true; this.save(state);
    });
  }
  stream(worker: string, options: { promptId?: string; conversation?: string; cursor?: string; signal?: AbortSignal } = {}): AsyncGenerator<AgentEvent> {
    const abort = new AbortController();
    const stop = () => abort.abort();
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener("abort", stop, { once: true });
    const cleanup = () => options.signal?.removeEventListener("abort", stop);
    const inner = this.streamEvents(worker, { ...options, signal: abort.signal });
    return {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        try { const result = await inner.next(); if (result.done) cleanup(); return result; }
        catch (error) { cleanup(); throw error; }
      },
      async return(value) { stop(); cleanup(); return inner.return(value); },
      async throw(error) { stop(); cleanup(); return inner.throw(error); },
    };
  }
  private async *streamEvents(worker: string, options: { promptId?: string; conversation?: string; cursor?: string; signal?: AbortSignal }): AsyncGenerator<AgentEvent> {
    if (options.cursor) throw new NativeExecutionError("native_external_stream_cursor_unsupported");
    const seen = new Set<string>();
    while (!options.signal?.aborted) {
      try {
        const state = await this.serial(worker, async () => {
          const state = this.state(worker);
          if (options.conversation && options.conversation !== state.conversationId) throw new NativeExecutionError("native_conversation_not_owned");
          const tasks = options.promptId ? [this.task(state, options.promptId)] : state.tasks;
          for (const task of tasks) await this.refresh(state, task, options.signal);
          return { state, tasks };
        });
        if (options.signal?.aborted) return;
        for (const task of state.tasks) for (const event of this.normalized(state.state, task)) {
          const id = event.kind === "done" ? `${task.id}:done` : "id" in event ? `${task.id}:${event.id}` : undefined;
          if (id && !seen.has(id)) { seen.add(id); yield event; }
        }
        if (options.promptId && state.tasks.every((task) => this.run(state.state, task).done)) return;
      } catch (error) {
        if (options.signal?.aborted) return;
        if (!(error instanceof NativeExecutionError) || !error.retryable) throw error;
        yield { kind: "lost", message: "Native observation unavailable; task outcome is unchanged." };
      }
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, this.pollMs);
        options.signal?.addEventListener("abort", done, { once: true });
        if (options.signal?.aborted) done();
      });
    }
  }
}
