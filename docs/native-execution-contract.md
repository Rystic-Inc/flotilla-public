# Native execution and VM bootstrap proposal

Status: **proposed, offline-tested only**. `src/relay/execution-contract.ts`
is a Flotilla-side interface, not a published Agent Relay RPC API. No HTTP
endpoint names or existing Desktop method names are assigned to this proposal.
The native runtime is not selectable through Flotilla configuration yet.

The existing service-caller contract supports spawn lifecycle and per-task
result inboxes. Existing transcript browsing does not prove which native input
started a turn or whether that turn ended. A colleague's final DM is useful
output, but is not provider terminal evidence.

A contract-fit review against Relay Desktop main and relay-node pin `5a49443`
found no existing producer: service callers can reach only their spawn/caller
methods; transcript, send and takeover methods are name-based. The spawn
ledger lacks session/initial-input ids and retains only the newest 1000
entries. Transcript byte offsets/cache pages are not stable event cursors.
Turn identity and input-to-turn evidence are not exposed; Codex's internal
recovery turn id does not establish a public contract. This review is design
feedback, not upstream approval, an owner assignment or scheduled work.

## Ownership and implementation boundary

- The Desktop **service-caller runtime owner** owns the proposed observation
  and exact-turn control producer in `desktop-core`. It requires a design
  review before implementation. No owner assignment or shipped capability is
  implied by this document.
- Relay Core owns provider adapters, harness-neutral lifecycle evidence and
  atomic expected-turn interruption. It has no service-caller concept.
- Control/Desktop's credential and identity owners own VM-scoped bootstrap,
  ownership, requester binding, expiry and revocation.
- Flotilla owns the controller-side adapter, private task journal and mapping
  between a Boat sandbox and its native spawn/session/task identities.

All service boundaries must use reviewed public contracts. The Flotilla code
imports no source from sibling repositories. Until a supported producer exists,
the port is exercised with fake services only.

## Execution port

`NativeExecutionPort` has five logical operations:

| Operation | Evidence required |
| --- | --- |
| `verifyTarget` | Exact sandbox, node, workspace, immutable requester, harness, working directory and preconfigured model/effort profile revision. |
| `attach` | Server-side ownership ledger resolving the recorded spawn id to immutable worker agent id, native session id and the initial native input id. |
| `send` | Binding-required native input enqueue with ownership/generation and capability checks at delivery, a stable command key and a mandatory actual input message id. |
| `read` | Input-scoped snapshot and event page for that exact worker/session, including native turn id and provider terminal evidence when present. |
| `interrupt` | An expected-turn guard on that worker/session/input, with a stable idempotency key and an explicit acceptance receipt. |

The port and lifecycle MCP client must prove the same initialized coordinator
authority before work starts. `authorityId()` is an authenticated controller-side
binding to that connection; an echo from a worker or a caller-supplied agent
name is not proof. Production negotiation must establish it from verified
immutable requester identity and the launch ledger. It must never expose the
controller's MCP session handle or credentials to the worker.

Desktop must independently enforce ledger ownership and caller generation on
every operation; current `spawn.status` has no core-side ownership check.
The ledger must record session and first-input ids and never evict active
entries. Missing entries fail closed. Takeover transfers the process to the
person and ends caller ownership; exit, release and revocation also end it.
Bindings cannot be reused after these transitions or silently recovered by
name. Passing an agent id does not authorize access. Current Desktop
`agents.transcript` browsing alone does not satisfy this port.

Every port operation can return `{state: "unsupported", reason}` for harness,
native-input or turn-evidence limitations, or `{state: "control_ended", reason}`
for takeover, disabled native input, exit, release, revocation or missing
ownership ledger. These are non-retryable control errors, not task outcomes.
The person switching off **Native input from the spawning agent** invalidates
that control binding immediately, including in-flight exact-turn commands.
Switching it on again requires a separately authorized binding reconciliation.
The adapter never falls back to text matching or process-wide takeover.

Capabilities must be checked per harness. Claude currently lacks the required
turn id and would need core-assigned ids and lifecycle evidence; text matching
does not qualify. Codex's internal turn id is insufficient without the public
correlation contract. Muse lacks native input and is outside this adapter's
scope. Fake Claude/Codex tests demonstrate proposed behavior, not support in
the current core.

### Input and task correlation

Flotilla journals its own task id before sending input. That id is not called a
provider turn id. Initial input is resolved through `attach`; later input is
bound to the actual input message id returned by the proposed binding-required
enqueue operation. The existing name-based `messages.send` and its optional
message id do not satisfy it for service callers. The low-level lifecycle
client remains useful independently, but the runtime must not bypass this
producer to send follow-ups. Queued input does not mean the provider has
started a turn.

Each snapshot binds the input to a native turn. A terminal snapshot includes
`{inputId, turnId, outcome, errorCode?}` derived from provider lifecycle events.
Assistant text, tool results, relay reports, stream closure, timeout and release
acceptance cannot create it. A worker released without such evidence has an
unknown task outcome, never an inferred success.

Native input may wait until the current turn ends. Flotilla reports it as
`queued as native input`, not as mid-turn steering. Explicit steering remains
unsupported. An interrupt receipt means accepted, not interrupted: only a later
provider snapshot confirms termination. Multiple observed active turns are
refused as ambiguous rather than choosing one.

The core must compare `expected_turn_id` and issue the interrupt as **one
action under the input delivery lock**. A separate status check races the next
queued input starting at idle. The proposed command returns `accepted`,
`stale_turn` or `unsupported_harness`; transport uncertainty remains `unknown`.
Only `accepted` settles acceptance, and none proves termination. Current
recovery reporting `Interrupted` after a failed/timed-out send cannot be used
as terminal evidence for this port. Process-wide `agents.take_over` is not a
turn interrupt.

### Observation and recovery

- `read` is input-scoped and returns the exact immutable binding, input id,
  native turn id, `after`, `next`, `more`, and canonical assistant/tool entries.
  Tool values are untrusted display data and never permission evidence.
- Cursors are opaque and session/input scoped. The producer validates them;
  the adapter also checks `after` against its journal. IDs remain stable on
  replay. A reused event id with different content is an error.
- Snapshots describe the current provider state, even while earlier text pages
  are being drained. Completion is exposed only after all pages are drained.
- Running state never regresses to queued; a known turn cannot silently change.
  An observation outage leaves task outcome unchanged and can be retried.
- Reads have bounded deadlines and accept cancellation. Closing one iterator
  cancels its pending read and leaves the worker, coordinator identity and
  other tasks connected. No automatic interrupt or release follows cancellation.
- Interrupt retries preserve the original input, expected turn and command key.
  A new current turn must never receive an earlier interrupt.
- A changed coordinator connection is not automatic recovery. Reconcile the
  existing launch under a supported authority-restoration flow first.

The private execution journal stores bindings, task text, input/turn ids,
cursors, canonical entries and interrupt intents. It stays on the trusted
controller in 0600 files. Observation pages are bounded to 1 MiB and each worker
journal to 16 MiB. A capacity failure refuses the update or new task; it never
evicts unfinished work or advances a cursor without the events. Retention and
explicit archival still need review before exposing runtime selection.

Updates compare-and-swap a revision while holding a short per-worker filesystem
write lock. Concurrent adapters cannot overwrite an earlier task intent or
cursor. A lock left by a crash is refused, not guessed stale: an operator must
confirm there is no writer before clearing it and reconciling the journal.
There is no automatic PID-based takeover in this proposal.

## VM bootstrap contract

A trusted provisioning controller needs a reviewed capability to create a
bounded node identity for **one exact Boat sandbox**. The server derives the
workspace, owner and immutable requester from authenticated authority; a worker
cannot choose them by claiming to act for someone.

The proposed public provisioning receipt contains:

- The exact `NativeTarget`, a human owner id and an expiry no more than one hour
  ahead at validation time.
- Purpose `native-worker-node`, with no embedded credential or person session.
- A complete capability set for correlated observation, native input and exact
  turn interruption.
- Controller-verified Linux isolation: distinct non-root service and worker
  UIDs, no service-credential reads by the worker, and no passwordless sudo for
  the worker.

`validateVmBootstrapReceipt` checks structure, expected bindings and expiry.
**It does not authenticate the issuer or prove Linux isolation.** A production
provisioner must verify those properties independently; JSON returned by an
agent or worker shell is not an attestation. The fixture receipt is only a
contract test. This proposal does not mint credentials or change OS users.

The credential itself needs a separate private delivery path to the isolated
service account. It must be short-lived and bound to this VM/node, workspace,
allowed harnesses, resource limits and requester relationship. It must not
grant workspace administration, person-session refresh, arbitrary identity
registration, or authority over another node. Scope and expiry must be checked
server-side on every call. A node credential alone is not permission to approve
a child's tools: owner/requester approval authority is independently verified.

The existing per-user native core does not provide this privilege split.
Production work therefore needs a reviewed process-launch/peer-authentication
design as well as issuance endpoints. Passing today's desktop enrollment key
to a VM, copying a workspace key, or merely unsetting credential environment
variables does not meet this contract.

A VM stop/release/expiry must revoke the node's capabilities and settle cleanup
without reusing names as identity. Stop/resume also needs fresh Boat provider
proxy placeholders delivered to the service and harness; a resumed daemon's old
environment is insufficient. Model/effort selections need a verified worker
profile because the current native spawn call has no per-invocation selectors.

## Before production selection

1. Complete a Desktop design round and a Relay Core change for harness-neutral
   lifecycle events `{session_id, input_message_id, turn_id, state, outcome,
   seq}`. Core assigns a Claude turn id at stdin delivery and emits reliable
   lifecycle outcomes; caller authority stays outside core. Implement atomic
   compare-and-interrupt under the delivery lock. Update both Desktop Cargo
   pins/lockfiles and run `scripts/generate-contract.sh` for the public change.
2. Implement the Desktop producer behind a trait with service-caller fixture
   fakes: durable active ownership bindings, checks on every method and
   binding-required enqueue and sequence-based cursors scoped to session/input.
   Refuse revoked/taken-over
   bindings and unsupported harnesses. Review and implement VM bootstrap and
   process isolation in Control/Desktop, never in the messaging core.
3. Validate against live Claude and Codex on Boat: task input, follow-ups,
   approvals, output, failure, reconnect, interrupt, release and stop/resume.
4. Persist runtime selection/bindings, avoid attaching the old mailbox bridge to
   native workers, and expose an opt-in setting only after these gates pass.

Tests in `test/relay-execution.test.ts` exercise the controller state machine
against fake MCP and execution producers. They do not establish that any of the
proposed upstream capabilities are deployed.
