import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileRelayLaunchJournal, RelayNativeClient, RelayNativeError, type RelayLaunch, type RelayLaunchReceipt, type RelayMcpSession } from "../src/relay/native.ts";

const REQUEST: RelayLaunch = { name: "worker", cli: "claude", target_node: "node-1", task: "Review the assigned change",
  worker_cwd: "/home/user/code", idempotency_key: "launch-key-123" };
const ID = "d8ded61b-89dc-4c52-a6a7-d9eef1988245";
function fixture(directory = mkdtempSync(join(tmpdir(), "flotilla-native-journal-"))) {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  let authority: string | undefined = "mcp-session-1";
  let state: RelayLaunchReceipt["status"] = "accepted";
  let loseNext = false;
  let replace = false;
  let wrongRecipient = false;
  const journal = new FileRelayLaunchJournal(directory);
  const session: RelayMcpSession = {
    authorityId: () => authority,
    async callTool(call: { name: string; arguments: Record<string, unknown> }) {
      calls.push(call);
      assert.ok(journal.read(REQUEST.idempotency_key), "launch must be journaled before any network call");
      if (loseNext) { loseNext = false; throw new Error("PRIVATE_PROVIDER_ERROR_MUST_NOT_ESCAPE"); }
      if (call.name === "send_relay_message") return { structuredContent: { message_id: "123456789", to_address: wrongRecipient ? "other@node-1" : "worker@node-1" } };
      if (call.name === "release_relay_agent") state = "releasing";
      return { structuredContent: { spawn_id: replace ? "722bfa03-8698-4ae8-9bea-34a49eeedc4c" : ID,
        name: "worker", cli: "claude", target_node: "node-1", status: state, ready: state === "ready", address: state === "ready" ? "worker@node-1" : null } };
    },
  };
  return { directory, calls, journal, session, client: new RelayNativeClient(session, journal),
    setAuthority: (value: string | undefined) => { authority = value; },
    setState: (value: typeof state) => { state = value; },
    loseNext: () => { loseNext = true; }, replace: () => { replace = true; }, wrongRecipient: () => { wrongRecipient = true; } };
}

test("native launch uses the actual MCP contract, journals first, and does not claim an accepted spawn is ready", async () => {
  const f = fixture();
  const receipt = await f.client.launch(REQUEST);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.ready, false);
  assert.deepEqual(f.calls[0], { name: "spawn_relay_agent", arguments: { ...REQUEST, approval_profile: "requester" } });
  assert.equal(f.journal.read(REQUEST.idempotency_key)?.receipt?.spawn_id, ID);
  if (process.platform !== "win32") {
    assert.equal(statSync(join(f.directory, readdirSync(f.directory)[0])).mode & 0o777, 0o600);
  }
});

test("lost launch responses recover with the same request/key and do not leak provider errors", async () => {
  const f = fixture();
  f.loseNext();
  await assert.rejects(f.client.launch(REQUEST), (e: unknown) => e instanceof RelayNativeError
    && e.code === "relay_transport_outcome_unknown_reuse_key" && !e.message.includes("PRIVATE"));
  assert.equal(f.journal.read(REQUEST.idempotency_key)?.receipt, undefined);
  const restarted = new RelayNativeClient(f.session, new FileRelayLaunchJournal(f.directory));
  await restarted.launch(REQUEST);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0], f.calls[1]);
});

test("a saved receipt is recovered by status, never by launching another worker", async () => {
  const f = fixture();
  await f.client.launch(REQUEST);
  f.setState("ready");
  const restarted = new RelayNativeClient(f.session, new FileRelayLaunchJournal(f.directory));
  assert.equal((await restarted.launch(REQUEST)).ready, true);
  assert.deepEqual(f.calls.map((c) => c.name), ["spawn_relay_agent", "get_relay_spawn_status"]);
});

test("a changed request cannot reuse a launch key, including while its original answer is unknown", async () => {
  const f = fixture();
  f.loseNext();
  await assert.rejects(f.client.launch(REQUEST));
  await assert.rejects(f.client.launch({ ...REQUEST, task: "different work" }), /relay_launch_key_conflict/);
  assert.equal(f.calls.length, 1);
});

test("a reconnect or new coordinator session cannot silently recreate an earlier launch", async () => {
  const f = fixture();
  await f.client.launch(REQUEST);
  f.setAuthority("new-session");
  await assert.rejects(f.client.status(REQUEST.idempotency_key), /relay_session_changed/);
  const reconnected = new RelayNativeClient(f.session, f.journal);
  await assert.rejects(reconnected.launch(REQUEST), /relay_session_changed/);
  assert.equal(f.calls.length, 1);
});

test("concurrent requests with one launch key share its receipt", async () => {
  const f = fixture();
  await Promise.all([f.client.launch(REQUEST), f.client.launch(REQUEST)]);
  assert.equal(f.calls.filter((c) => c.name === "spawn_relay_agent").length, 1);
});

test("unsupported model/effort and caller credentials are refused before launching", async () => {
  for (const extra of [{ model: "model-1" }, { effort: "high" }, { caller_secret: "secret" }, { approval_profile: "full_access" }]) {
    const f = fixture();
    await assert.rejects(f.client.launch({ ...REQUEST, ...extra } as RelayLaunch), /relay_invalid_or_unsupported_launch_options/);
    assert.equal(f.calls.length, 0);
  }
});

test("follow-ups use the exact worker address and current connection identity, with explicit enqueue semantics", async () => {
  const f = fixture();
  await f.client.launch(REQUEST);
  await assert.rejects(f.client.send(REQUEST.idempotency_key, "next step", "message-1"), /relay_worker_not_ready/);
  f.setState("ready");
  const receipt = await f.client.send(REQUEST.idempotency_key, "next step", "message-1");
  assert.deepEqual(receipt, { messageId: "123456789", accepted: true, readConfirmed: false });
  assert.deepEqual(f.calls.at(-1), { name: "send_relay_message", arguments: { to: "worker@node-1", text: "next step", idempotency_key: "message-1" } });
});

test("a receipt for a different launch or message recipient is not trusted", async () => {
  const f = fixture();
  await f.client.launch(REQUEST);
  f.setState("ready");
  f.wrongRecipient();
  await assert.rejects(f.client.send(REQUEST.idempotency_key, "next", "message-1"), /relay_message_outcome_unconfirmed/);
  f.replace();
  await assert.rejects(f.client.status(REQUEST.idempotency_key), /relay_launch_receipt_mismatch/);
  assert.equal(f.journal.read(REQUEST.idempotency_key)?.receipt?.spawn_id, ID);
});

test("release stays pending until the original launch is explicitly reported released", async () => {
  const f = fixture();
  await f.client.launch(REQUEST);
  f.setState("ready");
  assert.equal((await f.client.release(REQUEST.idempotency_key)).status, "releasing");
  assert.deepEqual(f.calls.at(-1), { name: "release_relay_agent", arguments: { spawn_id: ID } });
  f.setState("released");
  assert.equal((await f.client.status(REQUEST.idempotency_key)).status, "released");
});

test("unknown and failed launch states never dispatch a follow-up", async () => {
  for (const state of ["unknown", "failed"] as const) {
    const f = fixture();
    f.setState(state);
    await f.client.launch(REQUEST);
    await assert.rejects(f.client.send(REQUEST.idempotency_key, "next", "message-1"), /relay_worker_not_ready/);
    assert.equal(f.calls.some((c) => c.name === "send_relay_message"), false);
  }
});

test("missing initialized sessions and unknown receipts are refused", async () => {
  const f = fixture();
  await assert.rejects(f.client.release("not-a-launch"), /relay_launch_not_recorded/);
  f.setAuthority(undefined);
  assert.throws(() => new RelayNativeClient(f.session, f.journal), /relay_initialized_session_required/);
});

test("a failed local journal write prevents any remote launch", async () => {
  const f = fixture();
  const client = new RelayNativeClient(f.session, { read: () => undefined, write: () => { throw new Error("disk_unavailable"); } });
  await assert.rejects(client.launch(REQUEST), /disk_unavailable/);
  assert.equal(f.calls.length, 0);
});

test("structured failed receipts are retained, while raw errors are not exposed", async () => {
  const f = fixture();
  f.session.callTool = async () => ({ isError: true, structuredContent: {
    spawn_id: ID, name: "worker", cli: "claude", target_node: "node-1", status: "failed", ready: false, address: null,
    error: { message: "PRIVATE_PROVIDER_DETAIL" },
  } });
  const receipt = await f.client.launch(REQUEST);
  assert.equal(receipt.status, "failed");
  assert.equal(JSON.stringify(receipt).includes("PRIVATE"), false);
  assert.equal(f.journal.read(REQUEST.idempotency_key)?.receipt?.spawn_id, ID);
});

test("text-only MCP receipts preserve unconfirmed-task warnings", async () => {
  const f = fixture();
  f.session.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({
    spawn_id: ID, name: "worker", cli: "claude", target_node: "node-1", status: "ready", ready: true,
    address: "worker@node-1", warning: "spawn_task_unconfirmed",
  }) }] });
  const receipt = await f.client.launch(REQUEST);
  assert.equal(receipt.warning, "spawn_task_unconfirmed");
});

test("malformed and contradictory readiness receipts do not become saved launches", async () => {
  for (const response of [{ content: [{ type: "text", text: "PRIVATE_INVALID_JSON" }] },
    { structuredContent: { spawn_id: ID, name: "worker", cli: "claude", target_node: "node-1", status: "accepted", ready: true, address: "worker@node-1" } }]) {
    const f = fixture();
    f.session.callTool = async () => response;
    await assert.rejects(f.client.launch(REQUEST), (e: unknown) => e instanceof RelayNativeError && !e.message.includes("PRIVATE"));
    assert.equal(f.journal.read(REQUEST.idempotency_key)?.receipt, undefined);
  }
});
