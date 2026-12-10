# Integration notes

Technical details on how Flotilla integrates with Boat, Gemini harnesses, Agent
Relay, the Claude Agent SDK, and per-agent usage logs.

## Boat

- **Per-boat credentials.** `POST /sandboxes` with `noEnv: true` and `env`
  creates a sandbox whose only credentials are those variables, and
  `POST /sandboxes/{id}/prompt` runs the harness with them. This lets Flotilla
  give each boat its own account without Boat's credential profiles, which
  require an `account.admin` key.
- **The AI proxy belongs to an account.** Boat swaps a credential profile's
  keys for placeholders only when the proxy is on for the profile's owner
  (`owner.aiProxyEnabled` in `GET /credential-profiles`). The account
  `/ai-proxy` answers for is the one the key acts for, which a personal key in
  an organization may not share with the profiles it makes. That mismatch
  fails launches with `ai_proxy_off`. `X-Boat-Org: <id>` puts one call in
  another account's scope, as `boat --org` does. Flotilla turns the proxy on
  for the profile's owner and reads the owner back to confirm it.
- **Refusals do not always name the permission.** A scoped key's
  `403 api_key_action_forbidden` for `resume` or `api-keys` creation and
  rotation says only that the action is not allowed. Flotilla maps each call
  to the action it needs (`account.admin`, `environment.write`,
  `network.write`, `sandbox.create`, `sandbox.update`, `agent.prompt`, `exec`,
  …) and names it, and the kind of key that holds it, in the error. An
  organization key's `api_key_org_forbidden` is told apart: no organization key
  has `account.admin`.
- **Prompt, steer, events.** A prompt returns a `promptId` and a
  `conversationId`. `POST …/steer` adds a message to a running turn and returns
  `409 no_running_turn` when no turn is running. `GET …/events` lists a
  conversation's events with tool calls; `GET …/events/stream` streams the same
  events as NDJSON.
- **Steer echoes.** Boat records a mid-turn steer as a `steer` event and then
  emits a `prompt` event whose text is its own preamble plus the same message.
  Flotilla shows the `steer` and drops the duplicate `prompt`; a rewritten
  prompt with no matching `steer`, or one whose turn failed, is shown with the
  preamble stripped.
  That rewritten `prompt` is the turn's own prompt event (same `taskId`), so it
  carries the turn's status, and once a turn has continued a steer it may be
  the only one left. Check-ins and the boats list read status from the events
  with these echoes kept. Without them, a turn whose last event is a dropped
  steer reads as running forever.
- **Steers at a turn's end.** The Claude Code agent server accepts a steer for
  about 2 s after a turn's result, while it closes the CLI. Such a steer is
  lost, and it aborts the adapter's shared `AbortController`, so every later
  turn on that conversation fails "Operation aborted" within about 2 s until
  `POST …/interrupt`. Steers left after three continuation rounds are also
  dropped. `GET …/conversations` says whether a turn is running, and
  `GET …/events?sort=desc&limit=N` reads a conversation's newest events.
  A cloud coordinator's turns run on the same server: the page puts its own
  messages into one at most every ten seconds, and a turn that ends
  "Operation aborted" is interrupted and prompted again, once, with what it
  had not answered.
  Measurements and repro: [upstream/agent-server-steer-races.md](upstream/agent-server-steer-races.md).
- **A stream that fails is not a turn that failed.** `GET …/events/stream` can
  end a running turn's stream with `{"type":"error","error":"stream_failed"}`,
  often while other reads answer `500 Internal Server Error` for a few seconds.
  The turn runs on. Reopening the stream with its last `cursor` carries on
  from there, and `GET …/prompts/{id}` says whether the turn ended meanwhile.
  Flotilla reopens it with a growing pause, asks a failed GET twice more, and
  reports a turn as failed only on the prompt's own status.
- **Delete confirmation.** `DELETE /sandboxes/{id}` returns
  `409 delete_confirmation_required` unless the `X-Ascii-Confirm-Delete: <id>`
  header is set.
- **Labels replace rather than merge.** `PATCH /sandboxes/{id}` with `labels`
  replaces the full label map. Flotilla stores a boat's name, harness, model,
  accounts, coordinator, and conversation id in labels so there is no local
  fleet state to drift.
- **Public model catalog.** `GET https://boat.dev/api/provider-models` requires
  no authentication and returns, per harness, each model's id, label, supported
  effort levels, and compatible credential kinds (`anthropic-api-key`,
  `claude-subscription`, `gemini-api-key`, and so on). Flotilla caches this
  catalog locally and matches accounts to models by the environment variables
  each account provides.
- **Sandbox environment.** Standard Boat sandboxes include git, gh, Docker with
  Compose, Node, Python, uv, Go, Rust, Java, Chrome, and passwordless sudo.
  `small` is 2 vCPU / 4 GB; `large` is 8 vCPU / 16 GB. `gh` and the Boat CLI
  start signed out, and a sandbox's own `ASCII_TOKEN` cannot list or create
  sandboxes.
- **Saved snapshots as pack images.** `POST /saved-snapshots` freezes a builder
  sandbox (with repositories cloned and dependencies prepared), and
  `POST /sandboxes` with `from`, `noEnv: true`, `env`, `files`, and
  `snapshots: false` starts new boats from that disk image with only the new
  boat's environment.
- **Command history retention.** Boat retains command text and output for seven
  days, so Flotilla never passes secrets on a command line. Tokens reach a boat
  through environment variables, or for the image builder via a temporary file
  that is read once and immediately removed.
- **GitHub on a boat.** With `GH_TOKEN` in the boat's environment and
  `gh auth setup-git`, `gh`, `git clone`, and `git push` over HTTPS work
  without writing credentials to disk.
- **Antigravity CLI setup.** When launching on the `antigravity` harness,
  Flotilla ensures the `agy` CLI is installed in `~/.local/bin` and linked into
  `/usr/local/bin` before sending the first prompt.

## Gemini

- **pi routing.** `provider: pi` routes Google models using `google:<model>`
  ids with `GEMINI_API_KEY`. Passing a bare model id without the `google:`
  prefix falls back to pi's default provider and fails with a missing Anthropic
  API key error.
- **Billing quota.** `gemini-4-neon` returns `429` on free-tier Gemini keys
  whose Neon quota is zero; billing must be enabled on the key's Google Cloud
  project.
- **Recovery after a failed pi turn.** Start a fresh conversation (`--fresh`)
  after a failed pi turn; reusing the failed conversation can return "Agent is
  already processing".
- **Antigravity.** `provider: antigravity` runs with `GEMINI_API_KEY` (its tool
  calls populate `input.description` rather than `input.command`). Without an
  API key, interactive Google sign-in on a single sandbox is available via
  `flotilla signin <name>`, subject to Google's terms for consumer plans.

## Agent Relay

- **Hosted workspaces.** `POST /v1/workspaces` on `armadillo.agentrelay.com`
  creates a workspace without a separate login and returns a workspace key.
  Flotilla polls `GET /v1/workspace/events?since=<seq>` because the hosted
  endpoint does not serve WebSockets (`501`).
- **Bridge delivery.** Agent Relay cannot inject messages directly into Boat's
  agent processes (`claude --input-format stream-json`, `codex app-server`), so
  Flotilla's bridge polls the event log, resolves `dm.received` recipients via
  `GET /v1/dm/conversations/all`, and delivers to the recipient boat via
  `steer` or a new prompt. Messages for one boat are coalesced and spaced, and
  a steered turn is watched until it ends (see "Steers at a turn's end").
- **Scoped agent tokens.** Each boat's token can send DMs (`POST /v1/dm`), read
  its inbox, and query presence (`GET /v1/agents/presence`); workspace-level
  endpoints require the workspace key.
- **Resilient launches.** If the hosted relay is temporarily unreachable during
  a boat launch, Flotilla retries three times and then launches the boat
  without relay attached, returning a warning.
- **Agent names and ownership.** An agent name is unique in a workspace
  (compared case-insensitively), `POST /v1/agents` answers a taken name with
  `agent_already_exists`, and `DELETE /v1/agents/<name>` deletes by name. So
  that a name collision never removes another participant's identity, Flotilla
  keeps the immutable agent `id` returned at registration
  (`~/.config/flotilla/relay-agents.json`, per workspace) and replaces or
  removes an agent only through `POST /v1/agents/release-exact` with that id
  as `expected_agent_id`. The relay matches the exact name and id and releases
  the agent in one atomic step. An agent that took the name in between has
  another id, so it is left untouched and the relay answers
  `409 agent_identity_mismatch`. Flotilla never sends `DELETE /v1/agents/<name>`.
  The release needs an `Idempotency-Key`. Flotilla derives the key from the
  name and id, so a retry after a lost answer replays the first outcome instead
  of releasing again. With `delete_agent: true`, an agent no live host holds
  (every boat's, since boats use only REST) is released at once: its token is
  revoked and its name freed. Any other collision is refused, and the boat
  launches without the relay and says so. The `coordinator` name is reserved:
  no boat can register, remove or release it.
- **Registration stays with the workspace key.** Registering an agent needs the
  workspace key, which also removes any agent by name and reads every message
  in the workspace (`GET /v1/workspace/events`). So a boat that launches boats
  holds no relay key: its `relay.json` says only where the relay is, it labels
  the boats it launches `flotilla.relay=join`, and the bridge where the key is
  registers each of them and uploads its token to `~/.flotilla/relay-token`.
- **Prompt isolation.** Delivery text and house rules mark `[relay]` messages
  as colleague messages rather than operator instructions so a mid-task message
  does not derail an agent's primary task.

## Claude Agent SDK

- **Coordinator sandbox.** Flotilla runs each coordinator via `query()` with
  `tools: []`, an in-process MCP server exposing only the fleet and relay
  tools, `permissionMode: "dontAsk"`, and `settingSources: []`.
- **Plan limits.** For accounts configured with a local `claudeConfigDir`,
  Flotilla reads subscription utilization windows through the SDK's
  experimental usage endpoint without making a model call. Because the API is
  experimental, fields are parsed defensively and failures degrade gracefully.
- **Token accounting.** Result messages report cumulative `modelUsage` totals
  for resumed sessions, so Flotilla records the per-turn delta (`growth`)
  between consecutive turns.

## Usage records on a boat

When a boat brings its own API keys, Flotilla reads token counts directly from
each agent's local logs on the sandbox before it stops (and periodically while
the UI is open):

- **Claude Code**: `~/.claude/projects/**/*.jsonl`, `message.usage` on
  assistant entries, deduplicated by `message.id`.
- **Codex**: `~/.codex/sessions/**/rollout-*.jsonl`, `token_usage_record`
  entries (`input_tokens` includes cached tokens; model comes from the
  preceding `turn_context`).
- **Antigravity**:
  `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl`,
  `PLANNER_RESPONSE` entries (model name strips any trailing effort suffix).
- **pi**: `~/.pi/agent/sessions/**/*.jsonl`, `message.usage` (`input`,
  `output`, `cacheRead`, `cacheWrite`).

Because model vendors do not report spend per key over plain API keys, dollar
totals are estimated from token counts and the list prices in
`src/usage/prices.ts` (overridable via `prices` in the config).
