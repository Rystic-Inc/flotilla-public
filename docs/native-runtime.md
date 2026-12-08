# Native Relay integration foundation

This branch separates agent execution from Boat sandbox provisioning and adds
a native Relay lifecycle client. Boat remains the default runtime. There is no
`runtime: relay` setting yet: a native spawn receipt does not provide Flotilla's
task status, transcript stream or interrupt contract.

## Agent execution boundary

`src/runtime.ts` defines `AgentRuntime` and the existing `BoatAgentRuntime`.
Fleet sends prompts, follow-ups, task-status reads, history, streams and
interrupts through that boundary. The UI, check-ins and `fleet_wait_any` use
`Fleet.promptStatus`, without reaching into the Boat agent server directly.
Provisioning, shell commands, labels, networking and billing stay on Boat.

An alternative runtime can be injected as the fifth `Fleet` constructor
argument. It must implement the complete execution contract; its identifiers
are opaque and its task-completion evidence must come from the runtime.
Conversation reset is a Boat-specific capability. Runtime release must succeed
before Fleet deletes the containing sandbox.

## Native lifecycle client

`src/relay/native.ts` uses the existing MCP methods `spawn_relay_agent`,
`get_relay_spawn_status`, `send_relay_message` and `release_relay_agent`.
Supply an already authenticated and initialized SDK connection dedicated to
one coordinator:

```ts
const native = new RelayNativeClient({
  authorityId: () => transport.sessionId,
  callTool: (params) => client.callTool(params),
}, new FileRelayLaunchJournal(privateCoordinatorJournalDirectory));

const receipt = await native.launch({
  name: "worker", cli: "claude", target_node: exactNodeId,
  task: "Review the assigned change", worker_cwd: "/home/user/code",
  idempotency_key: persistedLaunchKey,
});
```

The caller owns the SDK connection and authentication. This client does not
join as another identity, enroll a machine, mint credentials or accept sender
overrides. It requests the `requester` approval profile; the target must
advertise support and Relay still enforces who may approve.

Each coordinator needs its own private journal directory. A launch request is
written before sending and its receipt is kept atomically in a 0600 file
(file and directory are synced on Unix). The journal contains task text; it
must stay in the trusted controller, outside worker sandboxes. It contains no
Relay authentication credential.

- A transport failure has an unknown outcome. Explicitly retry `launch` with
  the original input and idempotency key on the same MCP session.
- Once a spawn id is recorded, repeating `launch` reads status instead of
  launching another worker. Changed input under the same key is refused.
- A changed MCP session is refused. Restoring a journal under a new session is
  not launch recovery: reconcile the original server-side receipt first.
- `accepted` and `unknown` do not mean ready. Even `ready` does not mean the
  initial task was consumed: keep `spawn_task_unconfirmed` when returned.
- `send(launchKey, text, messageKey)` uses the current worker address and an
  explicit message idempotency key. Its receipt means accepted for delivery,
  not read, approval granted or task completed. After an uncertain send,
  retry the same text and message key on the same connection.
- `release` can return `releasing`. Only a later `released` receipt confirms
  release. This client does not delete a sandbox.
- Model/effort selectors, arbitrary credentials and unsupported launch options
  are refused rather than silently dropped. Only Claude and Codex are in this
  initial integration scope.

The lifecycle client does not itself implement `AgentRuntime`. The separate
`RelayAgentRuntime` in `src/relay/execution.ts` implements that interface against
the proposed `NativeExecutionPort`, tested with fakes. It keeps its own durable
task ids and requires provider input/turn correlation; a spawn id or message id
is never relabeled as a provider turn. There is no production port producer yet.
Follow-ups require the proposed binding-checked enqueue operation; the existing
name-based messaging method is insufficient for a service caller. Unsupported
harnesses or ended caller control are refused without changing task outcomes.
See [execution and bootstrap proposal](native-execution-contract.md).

## Remaining integration work

1. A supported VM-scoped bootstrap and ownership contract for the native core,
   including credential isolation from workers. Person-session enrollment is
   not a production substitute; tokens scoped to a node exist, but the full
   fresh-VM native-core setup is not available through this client.
2. Verified per-worker model/effort configuration; the native spawn contract
   currently has no per-invocation fields for those selectors.
3. A supported authenticated producer for the task-correlated execution port.
   The offline adapter now persists sandbox/spawn/session/task bindings,
   observation cursors, input ids and exact-turn interrupt intents. It refuses
   uncorrelated completion and keeps queued-input semantics distinct from
   steering. This remains unavailable as a production runtime setting.
4. Linux validation using Boat's provider proxy, including placeholder rotation
   after stop/resume and daemon recovery. Only then expose runtime selection.

## Local verification

```sh
npm run typecheck
npm test
node e2e/relay-runtime-preflight.ts
```

The preflight is read-only and prints presence flags and parsed CLI versions,
never raw credential values or command output. Run the same file inside a
Boat VM when access is available. Its success is not proof of secure
enrollment, authenticated model access, task execution or approval routing.
Tests use fake services and need no Boat or Relay credentials.
