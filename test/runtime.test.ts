import assert from "node:assert/strict";
import { test } from "node:test";
import { BoatClient, type AgentEvent, type PromptRun } from "../src/boat.ts";
import { defaultConfig } from "../src/config.ts";
import { Fleet } from "../src/fleet.ts";
import { BoatAgentRuntime, type AgentRuntime } from "../src/runtime.ts";
import { glanceFleet } from "../src/checkin.ts";
import { waitAny } from "../src/tools.ts";

function fixture() {
  const calls: string[] = [];
  const box = { id: "bx-1", name: "worker", state: "ready", labels: {
    flotilla: "1", "flotilla.name": "worker", "flotilla.harness": "claude", "flotilla.convo": "session-1",
  } };
  const boat = new BoatClient({ apiKey: "fake", fetch: (async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init.method ?? "GET"} ${path}`);
    const ok = (data: unknown) => new Response(JSON.stringify(data));
    if (path === "/api/v1/sandboxes") return ok({ sandboxes: [box], pageInfo: { hasMore: false } });
    if (path === "/api/v1/sandboxes/bx-1" && init.method === "PATCH") {
      Object.assign(box, JSON.parse(String(init.body))); return ok({});
    }
    if (path === "/api/v1/sandboxes/bx-1" && init.method === "DELETE") return ok({});
    throw new Error(`Agent operations leaked to Boat: ${path}`);
  }) as typeof fetch });
  const agentCalls: { method: string; worker: string; value?: unknown }[] = [];
  const run: PromptRun = { promptId: "task-1", conversationId: "session-1", status: "finished", done: true };
  const history: AgentEvent[] = [
    { kind: "prompt", id: "p", at: 1, taskId: "task-1", text: "task", status: "running" },
    { kind: "response", id: "r", at: 2, text: "Completed", tools: [] },
  ];
  let idle = false;
  let releaseFails = false;
  const runtime: AgentRuntime = {
    kind: "fixture", supportsConversationReset: false,
    prompt: async (worker, value) => { agentCalls.push({ method: "prompt", worker, value }); return run; },
    promptStatus: async (worker, value) => { agentCalls.push({ method: "status", worker, value }); return run; },
    steer: async (worker, value) => { agentCalls.push({ method: "steer", worker, value }); if (idle) throw new Error("fixture_idle"); },
    isIdleError: (error) => error instanceof Error && error.message === "fixture_idle",
    interrupt: async (worker) => { agentCalls.push({ method: "interrupt", worker }); },
    conversations: async () => [{ id: "session-1", running: false, prompts: 1 }],
    recentEvents: async () => history,
    latestPrompt: async () => history[0] as Extract<AgentEvent, { kind: "prompt" }>,
    events: async () => history,
    stream: async function* () { yield* history; },
    release: async (worker) => { agentCalls.push({ method: "release", worker }); if (releaseFails) throw new Error("release_unconfirmed"); },
  };
  const fleet = new Fleet(defaultConfig(), boat, {}, undefined, runtime);
  return { fleet, boat, runtime, calls, agentCalls, run, box, history,
    setIdle: () => { idle = true; }, failRelease: () => { releaseFails = true; } };
}

test("Fleet keeps Boat provisioning while prompts, messages, history and streams use the injected runtime", async () => {
  const f = fixture();
  await f.fleet.prompt("worker", "first");
  await f.fleet.tell("worker", "follow-up");
  f.setIdle();
  assert.equal((await f.fleet.tell("worker", "next turn")).how, "prompted");
  assert.equal((await f.fleet.promptStatus("worker", "task-1")).done, true);
  await f.fleet.interrupt("worker");
  assert.equal(await f.fleet.lastResponse("worker"), "Completed");
  const events = [];
  for await (const event of f.fleet.events("worker")) events.push(event);
  assert.equal(events.length, 2);
  assert.deepEqual(f.agentCalls.map((c) => c.method), ["prompt", "steer", "steer", "prompt", "status", "interrupt"]);
  assert.ok(f.agentCalls.every((c) => c.worker === "bx-1"));
  assert.ok(f.calls.every((call) => /sandboxes(?:\/bx-1)?$/u.test(call)));
});

test("wait and check-in status reads use the runtime task receipt", async () => {
  const f = fixture();
  const result = await f.fleet.wait("worker", "task-1", 100);
  assert.deepEqual(result, { status: "finished", text: "Completed" });
  await glanceFleet(f.fleet);
  const waited = await waitAny(f.fleet, ["worker"], { timeoutMs: 100 });
  assert.ok(waited.ended.some((r) => r.name === "worker") || waited.not_running.some((r) => r.name === "worker"));
  assert.ok(f.agentCalls.some((c) => c.method === "status"));
});

test("runtime cleanup must be confirmed before deleting its sandbox", async () => {
  const f = fixture();
  f.failRelease();
  await assert.rejects(f.fleet.stop("worker"), /release_unconfirmed/);
  assert.equal(f.calls.some((c) => c.startsWith("DELETE")), false);
});

test("a non-Boat runtime never runs Boat's Operation-aborted conversation reset", async () => {
  const f = fixture();
  Object.assign(f.history[0], { status: "failed", error: "Operation aborted" });
  assert.equal((await f.fleet.turnState("worker")).stuck, false);
  await f.fleet.prompt("worker", "resume");
  assert.equal(f.agentCalls.some((c) => c.method === "interrupt"), false);
});

test("Boat remains the default runtime and retains its idle-error behavior", () => {
  const f = fixture();
  const fleet = new Fleet(defaultConfig(), f.boat, {});
  assert.ok(fleet.runtime instanceof BoatAgentRuntime);
  assert.equal(fleet.runtime.kind, "boat");
  assert.equal(fleet.runtime.isIdleError(new Error("fixture_idle")), false);
});

test("pollers can reuse a known worker without adding sandbox-list requests", async () => {
  const f = fixture();
  await f.fleet.promptStatus({ id: "bx-1", name: "worker" }, "task-1");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.agentCalls, [{ method: "status", worker: "bx-1", value: "task-1" }]);
});

test("Fleet wait returns the requested task result even after a later response exists", async () => {
  const f = fixture();
  f.history.push({ kind: "response", id: "later", at: 10, text: "a different task result", tools: [] });
  f.runtime.taskResult = async (_worker, task) => ({ text: `${task} result` });
  assert.deepEqual(await f.fleet.wait("worker", "task-1", 100), { status: "finished", text: "task-1 result" });
});

test("ending a wait preserves the requested task's partial result", async () => {
  const f = fixture();
  f.run.done = false; f.run.status = "running";
  f.runtime.taskResult = async () => ({ text: "this task's partial result" });
  const abort = new AbortController(); abort.abort();
  assert.deepEqual(await f.fleet.wait("worker", "task-1", 100, abort.signal), { status: "still running", text: "this task's partial result" });
});

test("queued native input bypasses steering and keeps its enqueue semantics", async () => {
  const f = fixture();
  f.runtime.tell = async () => ({ how: "queued", ...f.run, status: "queued", done: false });
  const told = await f.fleet.tell("worker", "follow-up");
  assert.equal(told.how, "queued");
  assert.equal(f.agentCalls.some((call) => call.method === "steer"), false);
});
