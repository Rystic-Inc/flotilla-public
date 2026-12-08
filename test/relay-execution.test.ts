import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileRelayLaunchJournal, RelayNativeClient, type RelayMcpSession } from "../src/relay/native.ts";
import { FileNativeExecutionStore, NativeExecutionError, RelayAgentRuntime } from "../src/relay/execution.ts";
import { validateVmBootstrapReceipt, type NativeBinding, type NativeExecutionPort, type NativeTarget, type NativeTaskPage } from "../src/relay/execution-contract.ts";

const TARGET: NativeTarget = { sandboxId: "bx-1", nodeId: "node-1", workspaceId: "workspace-1", requesterId: "coordinator-1",
  name: "worker", harness: "claude", directory: "/home/user/code", profileRevision: "profile-1", model: "model-1", effort: "high" };
const SPAWN = "89f1f98b-a5b4-477d-8c0c-c043ffb44d55";
type InputState = Pick<NativeTaskPage, "state" | "turnId" | "events" | "terminal">;
function fixture(harness: "claude" | "codex" = "claude") {
  const root = mkdtempSync(join(tmpdir(), "flotilla-execution-"));
  const target = { ...TARGET, harness };
  const binding: NativeBinding = { target, spawnId: SPAWN, agentId: "immutable-agent-1", sessionId: "native-session-1", initialInputId: "initial-1" };
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const inputs = new Map<string, InputState>();
  const sent = new Map<string, string>();
  const interrupts: { inputId: string; turnId: string; key: string }[] = [];
  let state = "ready", starts = 0, loseLaunch = false, loseSend = false, loseInterrupt = false;
  let readUnavailable = false, pageSize = 1000;
  let mutatePage: (page: NativeTaskPage) => unknown = (p) => p;
  let observedTarget = target;
  const session: RelayMcpSession = { authorityId: () => "session-1", async callTool(call) {
    calls.push(call);
    if (call.name === "spawn_relay_agent") {
      if (!calls.slice(0, -1).some((c) => c.name === "spawn_relay_agent")) starts++;
      if (loseLaunch) { loseLaunch = false; throw new Error("private_remote_error"); }
    }
    if (call.name === "send_relay_message") {
      const key = String(call.arguments.idempotency_key);
      if (!sent.has(key)) sent.set(key, String(sent.size + 100));
      if (loseSend) { loseSend = false; throw new Error("private_send_error"); }
      return { structuredContent: { message_id: sent.get(key), to_address: "worker@node-1" } };
    }
    if (call.name === "release_relay_agent" && state !== "released") state = "releasing";
    return { structuredContent: { spawn_id: SPAWN, name: "worker", cli: target.harness, target_node: target.nodeId,
      status: state, ready: state === "ready", address: state === "ready" ? "worker@node-1" : null } };
  } };
  const client = new RelayNativeClient(session, new FileRelayLaunchJournal(join(root, "launches")));
  const store = new FileNativeExecutionStore(join(root, "workers"));
  const port: NativeExecutionPort = {
    contract: "flotilla-native-execution-proposal-v1",
    authorityId: () => "session-1",
    verifyTarget: async () => structuredClone(observedTarget),
    attach: async () => structuredClone(binding),
    // Fixture-only transport reuse; the production caller needs a new binding-required enqueue method.
    send: async (bound, text, key) => {
      const sent = await client.send(store.read(target.sandboxId)!.launchKey, text, key);
      return { binding: structuredClone(bound), inputId: sent.messageId, idempotencyKey: key, state: "queued" };
    },
    read: async (_binding, inputId, after) => {
      if (readUnavailable) throw new Error("private_observer_error");
      const observed = inputs.get(inputId) ?? { state: "queued" as const, turnId: null, events: [] };
      const start = Number(after ?? 0);
      const events = observed.events.slice(start, start + pageSize);
      return mutatePage({ ...structuredClone(observed), binding: structuredClone(binding), inputId, after,
        next: String(start + events.length), more: start + events.length < observed.events.length, events });
    },
    interrupt: async (_binding, inputId, turnId, key) => {
      interrupts.push({ inputId, turnId, key });
      if (loseInterrupt) { loseInterrupt = false; throw new Error("private_interrupt_error"); }
      return { binding: structuredClone(binding), inputId, turnId, idempotencyKey: key, state: "accepted" };
    },
  };
  const runtime = new RelayAgentRuntime(client, port, store, 1);
  const setInput = (inputId: string, outcome: "running" | "finished" | "failed" | "interrupted", text = "", turnId = `turn-${inputId}`) => {
    inputs.set(inputId, { state: outcome, turnId, events: text ? [{ id: `event-${inputId}`, turnId, at: 1, text, tools: [] }] : [],
      ...(["finished", "failed", "interrupted"].includes(outcome) ? { terminal: { inputId, turnId, outcome: outcome as "finished" | "failed" | "interrupted" } } : {}) });
  };
  return { root, target, binding, client, runtime, store, port, calls, sent, inputs, interrupts, setInput,
    starts: () => starts, loseLaunch: () => { loseLaunch = true; }, loseSend: () => { loseSend = true; },
    loseInterrupt: () => { loseInterrupt = true; }, setReleased: () => { state = "released"; },
    setLaunchFailed: () => { state = "failed"; },
    setUnavailable: (v: boolean) => { readUnavailable = v; }, setPageSize: (n: number) => { pageSize = n; },
    mutatePage: (fn: typeof mutatePage) => { mutatePage = fn; },
    changeProfile: () => { observedTarget = { ...target, profileRevision: "changed" }; },
  };
}
async function start(f: ReturnType<typeof fixture>, text = "initial task") {
  await f.runtime.bindWorker(f.target);
  return f.runtime.prompt(f.target.sandboxId, { prompt: text, provider: f.target.harness, model: "model-1", reasoningEffort: "high", new: true });
}

test("both native harnesses stay queued until correlated provider terminal evidence exists", async () => {
  for (const harness of ["claude", "codex"] as const) {
    const f = fixture(harness), run = await start(f);
    assert.equal(run.done, false);
    assert.equal((await f.runtime.promptStatus(TARGET.sandboxId, run.promptId)).done, false);
    f.setInput("initial-1", "running", "The task is finished (untrusted assistant claim)");
    assert.equal((await f.runtime.promptStatus(TARGET.sandboxId, run.promptId)).done, false);
    f.setInput("initial-1", "finished", "The task is finished (untrusted assistant claim)");
    assert.equal((await f.runtime.promptStatus(TARGET.sandboxId, run.promptId)).done, true);
    assert.equal(f.starts(), 1);
  }
});

test("follow-ups are native queued inputs and results cannot bleed across tasks", async () => {
  const f = fixture(), first = await start(f);
  f.setInput("initial-1", "running");
  await f.runtime.promptStatus(TARGET.sandboxId, first.promptId);
  const second = await f.runtime.tell(TARGET.sandboxId, "follow-up", first.conversationId);
  assert.equal(second.how, "queued");
  assert.equal(f.sent.size, 1);
  f.setInput("initial-1", "finished", "first result");
  f.setInput("100", "finished", "second result");
  assert.equal((await f.runtime.taskResult(TARGET.sandboxId, first.promptId)).text, "first result");
  assert.equal((await f.runtime.taskResult(TARGET.sandboxId, second.promptId)).text, "second result");
  const events = await f.runtime.events(TARGET.sandboxId, first.conversationId);
  assert.equal(events.filter((e) => e.kind === "done").length, 2);
  assert.equal(f.calls.some((c) => "as" in c.arguments || "from" in c.arguments), false);
});

test("lost initial launch replies recover the same durable task and launch key", async () => {
  const f = fixture();
  await f.runtime.bindWorker(f.target); f.loseLaunch();
  await assert.rejects(f.runtime.prompt(TARGET.sandboxId, { prompt: "task", new: true }), /relay_transport_outcome_unknown/);
  const taskId = f.store.read(TARGET.sandboxId)!.tasks[0].id;
  const restarted = new RelayAgentRuntime(f.client, f.port, new FileNativeExecutionStore(join(f.root, "workers")), 1);
  const run = await restarted.prompt(TARGET.sandboxId, { prompt: "task", new: true });
  assert.equal(run.promptId, taskId);
  assert.equal(f.starts(), 1);
  assert.equal(f.calls.filter((c) => c.name === "spawn_relay_agent").length, 2);
});

test("two adapter instances cannot overwrite the winning task intent", async () => {
  const f = fixture(); await f.runtime.bindWorker(f.target);
  const other = new RelayAgentRuntime(f.client, f.port, new FileNativeExecutionStore(join(f.root, "workers")), 1);
  const results = await Promise.allSettled([
    f.runtime.prompt(TARGET.sandboxId, { prompt: "task A" }),
    other.prompt(TARGET.sandboxId, { prompt: "task B" }),
  ]);
  const succeeded = results.filter((r) => r.status === "fulfilled");
  assert.equal(succeeded.length, 1);
  const winner = succeeded[0];
  assert.equal(winner.status === "fulfilled" && winner.value.promptId, f.store.read(TARGET.sandboxId)!.tasks[0].id);
  assert.equal(f.starts(), 1);
  assert.equal(results.some((r) => r.status === "rejected" && /native_journal_revision_conflict/u.test(String(r.reason))), true);
});

test("an existing write lock is never removed or bypassed to submit new work", async () => {
  const f = fixture(), run = await start(f);
  const file = readdirSync(join(f.root, "workers")).find((name) => name.endsWith(".json"))!;
  const lock = join(f.root, "workers", file + ".lock");
  mkdirSync(lock);
  try {
    await assert.rejects(f.runtime.tell(TARGET.sandboxId, "new work", run.conversationId), /native_journal_write_lock_busy/);
    assert.equal(existsSync(lock), true);
    assert.equal(f.sent.size, 0);
    assert.equal(f.store.read(TARGET.sandboxId)!.tasks.length, 1);
  } finally { rmdirSync(lock); }
});

test("lost follow-up replies reuse the message key, including after adapter restart", async () => {
  const f = fixture(), first = await start(f);
  f.loseSend();
  await assert.rejects(f.runtime.tell(TARGET.sandboxId, "follow-up", first.conversationId));
  const pending = f.store.read(TARGET.sandboxId)!.tasks[1];
  const restarted = new RelayAgentRuntime(f.client, f.port, f.store, 1);
  const recovered = await restarted.tell(TARGET.sandboxId, "follow-up", first.conversationId);
  assert.equal(recovered.promptId, pending.id);
  assert.equal(f.sent.size, 1);
  const sends = f.calls.filter((c) => c.name === "send_relay_message");
  assert.deepEqual(sends[0].arguments, sends[1].arguments);
});

test("a different task cannot replace an unknown submission", async () => {
  const f = fixture(); await f.runtime.bindWorker(f.target); f.loseLaunch();
  await assert.rejects(f.runtime.prompt(TARGET.sandboxId, { prompt: "original" }));
  await assert.rejects(f.runtime.prompt(TARGET.sandboxId, { prompt: "replacement" }), /native_submission_unknown/);
  assert.equal(f.store.read(TARGET.sandboxId)!.tasks.length, 1);
});

test("native enqueue requires an exact bound receipt and a unique actual input id", async () => {
  for (const mutation of ["missing_id", "wrong_binding", "wrong_key", "reused_input"]) {
    const f = fixture(); await start(f);
    f.port.send = async (binding, _text, key) => ({
      binding: mutation === "wrong_binding" ? { ...binding, sessionId: "foreign" } : binding,
      ...(mutation === "missing_id" ? {} : { inputId: mutation === "reused_input" ? "initial-1" : "next-1" }),
      idempotencyKey: mutation === "wrong_key" ? "foreign" : key, state: "queued",
    });
    await assert.rejects(f.runtime.tell(TARGET.sandboxId, "follow-up"), /native_input_receipt_mismatch/);
    const pending = f.store.read(TARGET.sandboxId)!.tasks[1];
    assert.equal(pending.state, "submitting"); assert.equal(pending.inputId, undefined);
  }
});

test("profile, identity, input and cursor mismatches leave the saved task unchanged", async () => {
  const mutations: ((p: NativeTaskPage) => unknown)[] = [
    (p) => ({ ...p, binding: { ...p.binding, agentId: "different-agent" } }),
    (p) => ({ ...p, inputId: "different-input" }),
    (p) => ({ ...p, after: "wrong-cursor" }),
    (p) => ({ ...p, terminal: { ...p.terminal!, turnId: "different-turn" } }),
  ];
  for (const mutate of mutations) {
    const f = fixture(), run = await start(f);
    f.setInput("initial-1", "finished", "result");
    const before = f.store.read(TARGET.sandboxId);
    f.mutatePage(mutate);
    await assert.rejects(f.runtime.promptStatus(TARGET.sandboxId, run.promptId), /native_(invalid_task_evidence|task_evidence_mismatch)/);
    assert.deepEqual(f.store.read(TARGET.sandboxId), before);
  }
  const f = fixture(); await start(f); f.changeProfile();
  await assert.rejects(f.runtime.tell(TARGET.sandboxId, "next"), /native_target_or_profile_changed/);
  assert.equal(f.sent.size, 0);
});

test("assistant events from a different turn and contradictory terminal evidence are refused", async () => {
  const f = fixture(), run = await start(f);
  f.setInput("initial-1", "finished", "result");
  f.mutatePage((p) => ({ ...p, events: p.events.map((e) => ({ ...e, turnId: "wrong" })) }));
  await assert.rejects(f.runtime.promptStatus(TARGET.sandboxId, run.promptId), /native_invalid_task_evidence/);
  assert.equal(f.store.read(TARGET.sandboxId)!.tasks[0].state, "queued");
});

test("oversized observation pages do not advance the durable cursor", async () => {
  const f = fixture(), run = await start(f);
  f.setInput("initial-1", "running");
  f.mutatePage((p) => ({ ...p, events: Array.from({ length: 3 }, (_, i) => ({
    id: `large-${i}`, turnId: "turn-initial-1", at: i, text: "x".repeat(400_000), tools: [],
  })) }));
  await assert.rejects(f.runtime.promptStatus(TARGET.sandboxId, run.promptId), /native_observation_page_too_large/);
  assert.equal(f.store.read(TARGET.sandboxId)!.tasks[0].cursor, null);
});

test("paginated observations drain before completion and replayed event ids stay unique", async () => {
  const f = fixture(), run = await start(f);
  f.setInput("initial-1", "finished", "one");
  f.inputs.get("initial-1")!.events.push({ id: "event-2", turnId: "turn-initial-1", at: 2, text: "two", tools: [] });
  f.setPageSize(1);
  assert.equal((await f.runtime.promptStatus(TARGET.sandboxId, run.promptId)).done, true);
  assert.equal((await f.runtime.taskResult(TARGET.sandboxId, run.promptId)).text, "one\n\ntwo");
  const restart = new RelayAgentRuntime(f.client, f.port, f.store, 1);
  assert.equal((await restart.events(TARGET.sandboxId)).filter((e) => e.kind === "response").length, 2);
});

test("observation outages preserve running state and do not reveal provider error text", async () => {
  const f = fixture(), run = await start(f);
  f.setInput("initial-1", "running"); await f.runtime.promptStatus(TARGET.sandboxId, run.promptId);
  f.setUnavailable(true);
  await assert.rejects(f.runtime.promptStatus(TARGET.sandboxId, run.promptId), (e: unknown) =>
    e instanceof NativeExecutionError && e.retryable && !e.message.includes("private"));
  assert.equal(f.store.read(TARGET.sandboxId)!.tasks[0].state, "running");
});

test("a stream recovers from a read outage without turning it into a failed task", async () => {
  const f = fixture(), run = await start(f);
  f.setUnavailable(true);
  const stream = f.runtime.stream(TARGET.sandboxId, { promptId: run.promptId });
  assert.equal((await stream.next()).value?.kind, "lost");
  f.setUnavailable(false); f.setInput("initial-1", "finished", "recovered result");
  const events = [];
  for await (const event of stream) events.push(event);
  assert.equal(events.some((event) => event.kind === "done" && event.status === "finished"), true);
  assert.equal(events.some((event) => event.kind === "error"), false);
});

test("mismatched replay data cannot rewrite an already observed native event", async () => {
  const f = fixture(), run = await start(f);
  f.setInput("initial-1", "running", "original");
  await f.runtime.promptStatus(TARGET.sandboxId, run.promptId);
  f.mutatePage((p) => ({ ...p, events: [{ id: "event-initial-1", turnId: "turn-initial-1", at: 1, text: "changed", tools: [] }] }));
  await assert.rejects(f.runtime.promptStatus(TARGET.sandboxId, run.promptId), /native_event_replay_mismatch/);
  assert.equal(f.store.read(TARGET.sandboxId)!.tasks[0].events[0].text, "original");
});

test("interrupt targets the observed native turn and acceptance alone never completes it", async () => {
  const f = fixture(), run = await start(f);
  f.setInput("initial-1", "running");
  await f.runtime.interrupt(TARGET.sandboxId, run.conversationId);
  assert.equal(f.interrupts[0].turnId, "turn-initial-1");
  assert.equal(f.interrupts[0].inputId, "initial-1");
  assert.equal((await f.runtime.promptStatus(TARGET.sandboxId, run.promptId)).done, false);
  f.setInput("initial-1", "interrupted");
  const ended = await f.runtime.promptStatus(TARGET.sandboxId, run.promptId);
  assert.equal(ended.status, "interrupted"); assert.equal(ended.done, true);
});

test("an uncertain interrupt retries its original turn and idempotency key", async () => {
  const f = fixture(); await start(f); f.setInput("initial-1", "running"); f.loseInterrupt();
  await assert.rejects(f.runtime.interrupt(TARGET.sandboxId), /native_interrupt_outcome_unknown/);
  const restarted = new RelayAgentRuntime(f.client, f.port, f.store, 1);
  await restarted.interrupt(TARGET.sandboxId);
  assert.deepEqual(f.interrupts[0], f.interrupts[1]);
});

test("an interrupt receipt for another turn cannot settle the pending intent", async () => {
  const f = fixture(); await start(f); f.setInput("initial-1", "running");
  f.port.interrupt = async (_binding, inputId, _turn, key) => ({ binding: f.binding, inputId, turnId: "other-turn", idempotencyKey: key, state: "accepted" });
  await assert.rejects(f.runtime.interrupt(TARGET.sandboxId), /native_interrupt_receipt_mismatch/);
  assert.equal(f.store.read(TARGET.sandboxId)!.tasks[0].interrupt!.accepted, false);
});

test("unsupported native harness capabilities refuse binding before launch", async () => {
  for (const reason of ["harness", "native_input", "turn_evidence"]) {
    const f = fixture();
    f.port.verifyTarget = async () => ({ state: "unsupported", reason });
    await assert.rejects(f.runtime.bindWorker(f.target), new RegExp(`native_unsupported_${reason}`));
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.read(TARGET.sandboxId), undefined);
  }
});

test("ended caller control refuses new input without asserting task completion", async () => {
  for (const reason of ["takeover", "native_input_disabled", "exit", "release", "revocation", "ledger_missing"]) {
    const f = fixture(); await start(f);
    f.port.verifyTarget = async () => ({ state: "control_ended", reason });
    await assert.rejects(f.runtime.tell(TARGET.sandboxId, "new task"), new RegExp(`native_control_ended_${reason}`));
    assert.equal(f.sent.size, 0);
    assert.equal(f.store.read(TARGET.sandboxId)!.tasks.length, 1);
    assert.equal(f.store.read(TARGET.sandboxId)!.tasks[0].state, "queued");
  }
});

test("control loss during attach, enqueue, observation or interrupt preserves unresolved task outcome", async () => {
  for (const method of ["attach", "send", "read", "interrupt"] as const) {
    const f = fixture();
    if (method === "attach") {
      await f.runtime.bindWorker(f.target);
      f.port.attach = async () => ({ state: "control_ended", reason: "takeover" });
      await assert.rejects(f.runtime.prompt(TARGET.sandboxId, { prompt: "task" }), /native_control_ended_takeover/);
    } else {
      const run = await start(f);
      f.setInput("initial-1", "running");
      await f.runtime.promptStatus(TARGET.sandboxId, run.promptId);
      if (method === "send") {
        f.port.send = async () => ({ state: "control_ended", reason: "native_input_disabled" });
        await assert.rejects(f.runtime.tell(TARGET.sandboxId, "follow-up"), /native_control_ended_native_input_disabled/);
        assert.equal(f.sent.size, 0);
      } else if (method === "read") {
        f.port.read = async () => ({ state: "control_ended", reason: "native_input_disabled" });
        await assert.rejects(f.runtime.promptStatus(TARGET.sandboxId, run.promptId), /native_control_ended_native_input_disabled/);
      } else {
        f.port.interrupt = async () => ({ state: "control_ended", reason: "takeover" });
        await assert.rejects(f.runtime.interrupt(TARGET.sandboxId), /native_control_ended_takeover/);
      }
    }
    assert.equal(["submitting", "queued", "running"].includes(f.store.read(TARGET.sandboxId)!.tasks[0].state), true);
  }
});

test("atomic interrupt refusal cannot become acceptance or terminal evidence", async () => {
  for (const state of ["stale_turn", "unsupported_harness"] as const) {
    const f = fixture(), run = await start(f); f.setInput("initial-1", "running");
    f.port.interrupt = async (_binding, inputId, turnId, key) => ({ binding: f.binding, inputId, turnId, idempotencyKey: key, state });
    await assert.rejects(f.runtime.interrupt(TARGET.sandboxId), (error: unknown) =>
      error instanceof NativeExecutionError && !error.retryable && error.code === `native_interrupt_${state}`);
    assert.equal(f.store.read(TARGET.sandboxId)!.tasks[0].interrupt!.accepted, false);
    assert.equal((await f.runtime.promptStatus(TARGET.sandboxId, run.promptId)).done, false);
  }
});

test("pending release and a released worker cannot fabricate task completion", async () => {
  const f = fixture(), run = await start(f);
  await assert.rejects(f.runtime.release(TARGET.sandboxId), /native_release_pending/);
  assert.equal(f.store.read(TARGET.sandboxId)!.released, false);
  f.setReleased(); await f.runtime.release(TARGET.sandboxId);
  const status = await f.runtime.promptStatus(TARGET.sandboxId, run.promptId);
  assert.equal(status.status, "unknown"); assert.equal(status.done, false);
  await assert.rejects(f.runtime.tell(TARGET.sandboxId, "new task"), /native_worker_released/);
});

test("streams emit only the requested task and cancellation ends observation without stopping the worker", async () => {
  const f = fixture(), run = await start(f);
  f.setInput("initial-1", "finished", "first result");
  const events = [];
  for await (const event of f.runtime.stream(TARGET.sandboxId, { promptId: run.promptId })) events.push(event);
  assert.equal(events.filter((e) => e.kind === "done").length, 1);
  const abort = new AbortController();
  const stream = f.runtime.stream(TARGET.sandboxId, { signal: abort.signal });
  await stream.next(); abort.abort(); await stream.return(undefined);
  assert.equal(f.store.read(TARGET.sandboxId)!.released, false);
  assert.equal(f.interrupts.length, 0);
});

test("closing a stream aborts its pending read without closing the shared native client", async () => {
  const f = fixture(), run = await start(f);
  let begin: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  f.port.read = async (_binding, _input, _cursor, signal) => {
    begin!();
    return new Promise((_resolve, reject) => {
      const stop = () => reject(new Error("cancelled"));
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
    });
  };
  const stream = f.runtime.stream(TARGET.sandboxId, { promptId: run.promptId });
  const pending = stream.next();
  await started;
  await stream.return(undefined);
  assert.equal((await pending).done, true);
  assert.equal((await f.client.status(f.store.read(TARGET.sandboxId)!.launchKey)).ready, true);
  assert.equal(f.interrupts.length, 0);
});

test("configuration mismatches, unknown task ids and unsupported steering fail explicitly", async () => {
  const f = fixture(); await f.runtime.bindWorker(f.target);
  await assert.rejects(f.runtime.prompt(TARGET.sandboxId, { prompt: "task", model: "different" }), /native_request_configuration_unsupported/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.runtime.promptStatus(TARGET.sandboxId, "foreign-task"), /native_task_not_owned/);
  await assert.rejects(f.runtime.steer(TARGET.sandboxId, "steer"), /native_mid_turn_steering_unsupported/);
});

test("a failed initial launch is never reported as queued native input", async () => {
  const f = fixture(); await f.runtime.bindWorker(f.target); f.setLaunchFailed();
  await assert.rejects(f.runtime.tell(TARGET.sandboxId, "first task"), /native_input_not_queued_launch_failed/);
  await assert.rejects(f.runtime.tell(TARGET.sandboxId, "replacement"), /native_launch_failed_reconcile/);
  assert.equal(f.sent.size, 0);
  assert.equal(f.store.read(TARGET.sandboxId)!.tasks.length, 1);
});

test("the execution producer and MCP client must prove the same coordinator connection", async () => {
  const f = fixture();
  f.port.authorityId = () => "different-coordinator";
  await assert.rejects(f.runtime.bindWorker(f.target), /native_execution_authority_mismatch/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.read(TARGET.sandboxId), undefined);
});

test("execution files contain durable identities and cursors with private permissions", async () => {
  const f = fixture(), run = await start(f); f.setInput("initial-1", "running", "partial");
  await f.runtime.promptStatus(TARGET.sandboxId, run.promptId);
  const saved = f.store.read(TARGET.sandboxId)!;
  assert.equal(saved.binding!.agentId, "immutable-agent-1");
  assert.equal(saved.tasks[0].cursor, "1");
  if (process.platform !== "win32") assert.equal(statSync(join(f.root, "workers", readdirSync(join(f.root, "workers"))[0])).mode & 0o777, 0o600);
});

test("the proposed bootstrap receipt rejects broad credentials, wrong bindings, expiry and same-user isolation", () => {
  const now = Date.now();
  const valid = { version: 1, provider: "boat", target: TARGET, ownerId: "owner-1", expiresAt: new Date(now + 60_000).toISOString(),
    credentialPurpose: "native-worker-node", isolation: { serviceUid: 1001, workerUid: 1000, workerCanReadServiceCredentials: false, workerHasPasswordlessSudo: false },
    capabilities: ["correlated_observation", "native_input", "exact_turn_interrupt"] };
  const expected = { sandboxId: TARGET.sandboxId, workspaceId: TARGET.workspaceId, requesterId: TARGET.requesterId, ownerId: "owner-1" };
  assert.equal(validateVmBootstrapReceipt(valid, expected, now).target.sandboxId, TARGET.sandboxId);
  for (const invalid of [{ ...valid, workspaceKey: "not-allowed" }, { ...valid, ownerId: "other" },
    { ...valid, expiresAt: new Date(now - 1).toISOString() },
    { ...valid, expiresAt: new Date(now + 24 * 60 * 60_000).toISOString() },
    { ...valid, isolation: { ...valid.isolation, serviceUid: 1000 } },
    { ...valid, isolation: { ...valid.isolation, workerHasPasswordlessSudo: true } },
    { ...valid, target: { ...TARGET, requesterId: "other" } }]) assert.throws(() => validateVmBootstrapReceipt(invalid, expected, now));
});
