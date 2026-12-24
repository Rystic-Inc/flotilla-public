<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/ui/logo/lockup-reversed.svg">
    <img src="src/ui/logo/lockup.svg" alt="Flotilla" height="48">
  </picture>
</h1>

<p>
  <img src="docs/screenshots/04-board.png" alt="The Flotilla board: seven boats grouped under two coordinators, Harbor and Beacon, each with its status (working, done, on you, failed) and what its agent said last, next to Harbor's chat">
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/18-tree.png" alt="The work tree: two goals, each coordinator's work items by state, branch, run and pull request, and a list of the three things that need you"></td>
    <td width="50%"><img src="docs/screenshots/17-setup.png" alt="Setup: Boat connected, three AI model accounts ready, a $10 daily spending limit, model keys kept out of boats, and the setup check"></td>
  </tr>
  <tr>
    <td align="center">The work tree (<code>/tree</code>)</td>
    <td align="center">Setup</td>
  </tr>
</table>

<sub>The board (top), the work tree and setup, shown with a made-up demo fleet.</sub>

Run a fleet of coding agents in cloud sandboxes from your laptop. A coordinator
launches [Boat](https://boat.dev) sandboxes ("boats"), each running one coding
agent (Claude Code, Codex, or Gemini through Antigravity or pi). You pick the model and the
account each boat uses. Boats message each other and the coordinator through a
built-in mailbox (or optionally [Agent Relay](https://github.com/agentworkforce/relay)),
and a local web page shows what every boat is doing next to a chat with each
coordinator you run.

```
  browser UI ── coordinator (Claude, on the Agent SDK) ─┐
                                                        ├─ fleet tools ── Boat API ── boats
  any MCP client (Claude Code, Codex, …) ── flotilla mcp ┘                          │
                                                                                    │
  mailbox / relay bridge ◄── Boat outbox (or Agent Relay) ◄── `relay.py` on boats ◄─┘
```

## Quick start

Needs **Node.js 22.18 or newer** and a [Boat](https://boat.dev) account. No config files to edit by hand.

```bash
npx @rystic/flotilla
```

That opens Flotilla in your browser (`http://127.0.0.1:4517`) and walks you through three quick steps:

1. **Connect Boat** — create an API key in the [Boat dashboard](https://boat.dev/dashboard) (or run `boat api-key create`) and paste it into the page. Flotilla checks the key and saves it in your OS secret store (macOS Keychain, Linux Secret Service, Windows DPAPI, or a `0600` file).
2. **Connect one AI model** — paste one API key (Anthropic, OpenAI, or Google Gemini), add a Claude subscription token, or click **Use Boat profile** if you already have model credentials saved in Boat.
3. **Pick a daily spending limit** — choose a daily dollar warning limit (for example `$10 / day`) so Flotilla warns you before launching past it.

When all checks are green, click **Start your first task** and pick one of the built-in starter tasks (such as *"Make the tests pass in a sample project"* or *"Build a Stripe checkout and test it against simulated Stripe"*) — or type your own task. You can reopen **Setup** in the top bar at any time to see the live setup check, change your spending limit, or add another model.

Prefer the terminal or running from a local checkout?

```bash
npm install
node bin/flotilla.mjs             # opens the page (same as `npx @rystic/flotilla`)
node bin/flotilla.mjs install     # optional: links `flotilla` onto your PATH
flotilla setup                    # guided terminal setup (Boat key, one model, limit)
flotilla doctor                   # prints the same setup check in your terminal
```

Nothing else needs setting up first: boats can already message each other and the coordinator through the built-in mailbox. Two optional extras once you are running: `flotilla slack setup` lets the coordinator message you on Slack when a boat needs a person, and `flotilla relay up` connects the fleet to Agent Relay.

In the page, **+ New boat** opens the launch form: say what the boat should do,
pick an agent, a model and an account, then Launch. The model menu lists what
your accounts can run on that agent, and the account menu lists the accounts
that can run that model. The boat shows in the boats list at once as Starting;
a launch that fails stays in the list as Failed with the reason, whether you or
a coordinator asked for it. From a terminal, give any part and the rest
follows:

```bash
flotilla launch --model neon --task "…" --wait      # Gemini 4 Neon: the Antigravity agent, your Google account
flotilla launch api --agent claude --account claude-plan --task "Clone … and make the tests pass."
flotilla tell api "Skip the flaky suite."            # into the running turn, or a new one
flotilla read api                                    # what the agent has done
flotilla extend api --hours 3                        # it now ends 3 hours from now (default 1 hour)
flotilla stop api
flotilla models                                      # what each agent can run on your accounts
```

A model that does not fit the agent, or an account that cannot run the model,
is refused before a boat is made, with what would work instead.

As tools for an agent you already use (this is what the page's coordinator calls):

```json
{ "mcpServers": { "flotilla": { "command": "flotilla", "args": ["mcp"] } } }
```

## Run it in the cloud

Keep the coordinator, web page, mailbox bridge, usage ledger, and Slack check-ins running even when your laptop is asleep: `flotilla cloud up` launches (or resumes) a long-lived Boat "home" sandbox under a systemd supervisor, protected by a scoped Boat key, Boat's AI proxy, and a random auth token kept in your local secret store. Run `flotilla cloud open` for your browser URL (or `--forward` for an SSH tunnel), `flotilla cloud status` to check health, and `flotilla cloud down` to stop it while preserving state on its Boat disk snapshot (`--delete` removes it permanently). Pass `--remote` on CLI commands (`flotilla --remote ls`, `launch`, `tell`, `prompt`, `stop`, `work`) or run `flotilla cloud use remote` to target the cloud instance by default. While a home boat is configured, `flotilla up`, `flotilla ui` and `flotilla launch` refuse to start a second page, coordinator or boat on your machine and say how to reach the home boat instead (`flotilla up --remote` opens its page), and bare `flotilla` prints the home boat's status, its coordinators and what to run next; pass `--local` to start locally anyway.

From your machine, with the home boat as the default (`flotilla cloud use remote`), these go through the home boat's page, with no `curl` and no admin key:

```bash
flotilla work ls                               # the home boat's work items (--local: this machine's)
flotilla work set w1a2b3c --state you --note "waiting on legal"
flotilla work attach my-hand-boat w1a2b3c      # put a boat launched by hand on an item
flotilla stop my-boat                          # the home boat deletes the boat it launched
flotilla ask Checkout "Is the refund PR merged?"   # write to a coordinator (id or name); prints the reply, ends with the turn
flotilla chat Checkout                         # its last turns; follows a running one to its end
flotilla cloud open --tree                     # the work tree, signed in
flotilla cloud open --read-only                # a link that can only view the tree: one to paste in Slack
```

Boat lets only the key that made a boat delete it. A home boat's scoped key that `cloud up` replaces (when it is about to expire) stays on the home boat in `~/.config/flotilla/secrets/boat-keys/`, so the boats it made are still deleted with it, and `cloud down --delete` revokes it with the box.

Each home boat's tokens are kept in your secret store under its own name (`cloud-<name>`), so `flotilla cloud up <another name>` makes a second box without touching the first one's tokens; it never reuses the box saved under another name. This machine then points at the new box and keeps the first one's settings: `flotilla cloud use <name>` points back (nothing on either box changes), and `flotilla cloud down --delete` on the new box points back at the one before it.

The read-only link carries a token made from the access token (so the page needs no new secret, and a new access token makes a new link). It signs a browser in to `/tree`, `/api/tree` and its stream only; every other page and API call answers 403. The access-token link from `flotilla cloud open` stays a full-control password.

Boats the home box launches start as ready as boats launched from your machine. Every `flotilla cloud up` (new box or existing) carries to it, from this machine's config:

- your packs: a pack the box lacks is added; a pack it has keeps its own settings and takes this machine's accounts and extra network hosts (`networkAllow`) for it as well. The default pack goes too, when the box has none. So a coordinator's `fleet_launch` with no `accounts` gets the model's account plus the pack's GitHub, Linear and other service accounts, and the pack's repositories.
- your service accounts (GitHub, Linear, Sentry, custom variables) with their secrets, in `0600` files on the box.
- the person who starts its boats and coordinators (`person`, or your `git config user.email` when the box records no one), so they show who started them instead of `unknown`.
- a scoped Boat key that may also set each boat's network (`network.write`), so every boat the box launches gets its own allow-list: flotilla's built-in hosts, its pack's `networkAllow`, its accounts' hosts (`api.linear.app` for Linear). A box made before this gets the new key on its next `cloud up`. If Boat refuses to set a boat's network, the launch stops and says why. A box whose key cannot set networks still launches, and each launch says the boat runs with what its Boat environment allows and which hosts that may lack.

To move to another home box, run `flotilla cloud move <from> <to>`, naming each box as `flotilla cloud up` named it (or by its sandbox id). Add `--dry-run` first to see the plan without changing anything. Both boxes must be running. The move:

1. stops flotilla on `<from>` and keeps it from starting at boot, then stops it on `<to>` while the state goes in. In-flight coordinator turns end, as on any restart.
2. sends `<from>`'s coordinators, work items, coordinator conversations and usage ledger straight to `<to>` (the ledger is kept there as `usage-<from>.json`). A coordinator or work item whose id `<to>` already uses gets a new id, and one whose name `<to>` already uses becomes "<name> 2". One that `<to>` already holds (the same id, created at the same time, for example after a move by hand) is left as `<to>` has it.
3. labels the moved coordinators' and items' boats with `<to>`'s install id (`flotilla.home`), keeping every other label, so `<to>` lists them and `<from>` no longer does. A boat that launches boats gets `<to>`'s id in its own config too.
4. moves `<from>`'s copy aside to `~/.config/flotilla/moved/` on that box, so the coordinators run in one place only, and starts flotilla on `<to>`.

With the state goes what the moved coordinators' boats need from `<from>`'s config: its packs (a pack `<to>` lacks is added; one it has takes `<from>`'s accounts and hosts as well), the accounts those packs name with their secret files (only accounts `<to>` lacks; its own stay as they are), the default pack and the person when `<to>` has none. A pack account that `<from>` cannot hand over (one not kept in a secret file there) is left off and the report says so: run `flotilla cloud up` for `<to>` from a machine that has it.

The command refuses when either box is unknown or both are the same box. If anything fails before `<to>` has taken the state in, `<to>` is left as it was and both services go back to how they were. If it is not known whether `<to>` took the state in (the connection broke at that moment), flotilla stays stopped on both boxes and the command says so: run the same move again. Running it again is safe at any point, because `<to>` keeps a record of what it took in (`~/.config/flotilla/moved-in.json`) and adds nothing twice; a second run also relabels boats Boat refused the first time and finishes moving `<from>`'s copy aside. The report lists what moved, and the boats of `<from>` that work for nothing that moved, which stay with `<from>`.

To put merged flotilla code on a home box, run `flotilla cloud update [name]` (the configured box when no name is given). Add `--dry-run` first to see which commit it runs and which it would get. The box must be running. The update:

1. clones flotilla's git address (`--source`, else `boat.source` in the config, else this checkout's `origin`) at `--ref` (a branch, tag or commit; the default branch when unset) into `~/.flotilla/next` on the box. It installs the dependencies there and checks that the CLI runs. The running copy is not touched, so a failure here leaves the box as it was. When the box already runs that commit, nothing more happens (`--force` installs it again).
2. moves the running copy to `~/.flotilla/previous`, puts the new one in its place (`~/.flotilla/src`, where `flotilla` on the box points), and restarts the service.
3. waits up to two minutes for the page on the box to answer on the new commit (`GET /api/version`). If it does not, the previous copy goes back, the service restarts on it, and the command fails saying so. The new copy is kept in `~/.flotilla/failed` to look at.

No turn is lost. On the way down, the page keeps every chat as it stands. When it is back, a coordinator whose turn the restart cut short carries on by itself (see [Coordinators](#coordinators)). The report names the coordinators that were working at the restart.

## Accounts and models

An **account** is one key or one subscription. A boat is created with none of
your Boat account's stored secrets and receives only the account it is launched
with, so two boats can run on two accounts of one vendor at the same time.

```bash
flotilla account                  # your accounts and whether each is ready
flotilla account add              # asks the kind, a name, and the key (typing is hidden)
flotilla account test             # asks each vendor whether it accepts the key, where that is free
flotilla account rm <name>
```

`account add` knows model keys (Anthropic, OpenAI, Gemini, …), Claude
subscriptions, and common service credentials (GitHub, Linear, Sentry, Vercel);
anything else is "a variable of your choice". The page's **Accounts** button
does the same. Without a terminal to ask in, name everything: `printf '%s'
"$OPENAI_API_KEY" | flotilla account add work-openai --kind openai`, or point
at a secret that already lives somewhere with `--from-env`, `--from-file` or
`--from-command`.

A secret you hand over is kept in your OS secret store (macOS login keychain,
Linux Secret Service via `secret-tool`, or Windows DPAPI), falling back to a
file only you can read when no keyring is available. The config,
`~/.config/flotilla/config.json`, never holds one; it holds:

- **`accounts`**: a name, the variables a boat gets, and where each secret is.
- **`agents`**: optional presets of harness + model + accounts, for `--agent <preset>`.
- **`packs`**: house rules, files and a setup script every boat of a kind starts with.
- **`defaults`**: per harness, the model a boat gets when none is named and the
  effort it gets when the model takes it. Out of the box Claude Code starts on
  Opus 5.5 and Codex on GPT-6.3 Astra, both at `xhigh`:
  `"defaults": { "claude": { "model": "opus-5-5", "effort": "xhigh" } }`.
  The page offers these first, and what you pick or pass wins.
- **`turnEndCompactTokens`**: when a Codex turn finishes, compact if the
  conversation has reached this many tokens.
- **`hardCompactTokens`**: compact even in the middle of a Codex turn at
  this limit. Also sets Claude Code's auto-compact window.

Which models exist, and which kind of account each needs, comes from Boat's
live list (`https://boat.dev/api/provider-models`), saved on this machine for
when Boat cannot be reached. A model Boat does not list can still be named in
full with `--harness`.

A Claude subscription is an account holding a token from `claude setup-token`.
It runs Claude Code boats. Give it the Claude Code config directory signed in
to the same plan to see the plan's limits (see Usage and limits). A Google AI
Pro or Ultra plan works only by signing in on the boat itself: choose "no
account" for an Antigravity boat, then follow `flotilla signin <name>`.

### Compaction

New Codex boats and cloud coordinators default to **199,000 tokens at
turn end** and a **255,000-token hard limit**; Claude Code keeps its
**400,000-token window**. In a six-boat test the Codex limits cut costs
by 22% without reducing work quality, and the hard limit leaves room
below the double-rate threshold of 272,000 input tokens per request.

On `gpt-6.3-astra` and `gpt-6.2-sol`, Codex uses a window of 828,400 tokens.
Flotilla rounds `turnEndCompactTokens` to the nearest whole percent
(1–100): 199,000 is 24% (198,816 tokens) and 400,000 is 48%.
It skips the turn-end setting on models whose window it doesn't know.
The hard limit can trigger first.
Both settings go in [Codex's managed configuration](https://developers.openai.com/codex/enterprise/managed-configuration)
(`/etc/codex/managed_config.toml`) so Boat's command-line flags cannot
override them at startup. Before the first prompt, Flotilla retries a
broken connection or server error once. Setup failures warn but don't
stop the launch.

[Claude Code](https://code.claude.com/docs/en/model-config) has one
auto-compact window, not a separate turn-end trigger. Flotilla sets
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` from **`hardCompactTokens`** only.
Use at least 100,000 tokens; Claude reserves some of that window and can
compact earlier. As before, Flotilla requests a one-hour prompt cache for
Claude and its subagents, and the local coordinator keeps any environment
overrides. Set either limit to `0` to skip writing it; on Claude,
`hardCompactTokens: 0` also skips both one-hour cache settings.

For existing configs, **`autoCompactTokens`** keeps the old Codex
turn-end percentage (based on 1,050,000 tokens: 400,000 gives 38% and
300,000 gives 29%) and sets the hard limit or Claude window directly.
Each new key takes precedence independently; legacy `0` still skips both
limits and Claude's cache settings unless overridden.

Override either setting for one launch in **New boat → More options** or
from the terminal. For a running Codex boat, change one or both limits
between turns (positive token counts only; omitted limits stay as they are):

```sh
flotilla launch api --agent codex --turn-end-compact-tokens 150000 --hard-compact-tokens 220000
flotilla compaction api --hard-compact-tokens 250000
```

Both commands accept `--remote`. The MCP tools `fleet_launch`,
`fleet_launch_many` (per boat) and `fleet_compaction` take
`turn_end_compact_tokens` and `hard_compact_tokens`. Changing the config
alone never updates a running boat. The live command checks that the boat
is idle before writing and again before stopping its Codex app-server.
If the server shows activity during the edit, the limits may already be
saved but the restart is refused: retry when idle. After a successful
update, the next prompt starts the server with the new limits and
continues the conversation.

### Service credentials (Linear, …)

Flotilla keeps non-model service credentials (such as **Linear**, **GitHub**,
**Sentry**, **Vercel**, or any custom `--env VAR`) in your OS secret store and
**never attaches them to a boat unless you explicitly opt in** on a launch or a
starter workspace (`pack`). When a boat does receive a built-in service account,
Flotilla automatically adds the outbound hostnames that service needs (for
example `api.linear.app` for Linear) to **that boat's** network allow-list —
boats launched without the account get neither the secret nor the host.

**Secure default (grant Linear to one boat only):**

```bash
# 1. Create a least-privilege personal API key in Linear:
#    Settings → Security & access → Personal API keys
#    Save it in your OS secret store (not in config.json):
flotilla account add linear --kind linear

# 2. Launch one boat with Linear (keeps your default model account and auto-allows api.linear.app):
flotilla launch triage --agent claude --account linear --task "Triage open Linear issues."
```

A coordinator calling the `fleet_launch` MCP tool can do the same for a single
boat by passing `accounts: ["linear"]` (and optional `network_allow: [...]` for
extra hosts).

**Convenient setup (give Linear to every boat):**

Attach the account to your default starter workspace (`pack`) so every new boat
inherits it (boats launched with `--pack none` still stay blank):

```bash
flotilla account add linear --kind linear
flotilla pack add default --account linear --default
```

If you already have a default pack (for example `work`), include `linear` in
`packs.work.accounts` in `~/.config/flotilla/config.json`, check **linear** in
the page's **Starter workspaces** dialog, or update the pack with
`flotilla pack add work --account <existing> --account linear --replace`.

Run `flotilla account` or `flotilla doctor` at any time to see which boats or
packs receive each service account and which outbound hosts it unlocks. For a
custom service variable (`flotilla account add myapi --env MY_API_KEY`), declare
the host it needs via `--allow-host api.example.com`, `packs.<name>.networkAllow`,
`boat.networkAllow`, or top-level `networkAllow` (up to 100 entries total).
Strict `boat.launchMode` remains the default, so service keys are never copied
into a `canLaunch` boat to forward onward, and pack `envFiles` remain off by
default. The one exception is a GitHub token GitHub itself says is limited to
the pack's repositories (see `canLaunch` below).

## Boat types and routing

Open **Settings → Boat types** to choose an agent preset, model, effort and optional existing account for each type. **New boat → Preview** shows the model, account and reason without starting a sandbox. Machine size still uses `--type`. Custom launches keep their existing selectors. Routing and Senior delegation both start **Off**.

| Type | Default model | Assignment |
| --- | --- | --- |
| Senior | GPT-6.3 Astra | Documentation (including small edits), mixed code and docs, diagnosis, integration and work with missing details |
| Worker | GPT-6.2 Sol | Low-risk implementation or a routine run with an agreed approach, owned scope, a check, no documentation edits and no open decisions |
| Scientist | Claude Fable 5.2 | Substantive planning or deep research, with no quota |

The coordinator assesses the deliverable when it records a work item. Flotilla applies deterministic rules without another model call. A raw task with no assessment defaults to Senior in Auto. Explicit model and repository instructions should be passed as custom selections. Automatic routing never interprets model requests embedded in task text.

```sh
flotilla launch docs --boat-type senior --task "Update the migration guide"
flotilla launch design --boat-type scientist --task "Compare the proposed storage architectures"
flotilla launch patch --boat-type auto --assessment assessment.json --task "Implement the agreed parser change"
flotilla routing replay --input cases.json --json
flotilla routing report
```

See [routing, delegation and evaluation](docs/boat-types.md) for the settings, rollout modes, assessment format and offline tools. Launch commands create billable sandboxes. Replay and report read local data only.

## What a boat starts with

A new boat is Boat's `large` size (8 vCPU, 16 GB) unless `--type`, the page's
**New boat → More options**, or `boat.type` in the config says otherwise. Larger sizes use Boat
time faster.

Every worker boat's rules and first prompt tell it to do useful work while a
process runs. If there is none, it waits with one blocking command (or Monitor
in Claude Code), not by polling every few seconds. Codex sets the shell tool's
`yield_time_ms` to cover the wait. The wait ends when the process finishes,
reports a failure (the first gate to fail counts), or goes quiet for a stretch.
After 25 minutes the boat looks once and blocks again if it still needs to.

A **starter workspace** (called a `pack` in the config and CLI) is what every
boat of a kind starts with: repositories to clone, setup commands, non-secret
environment variables, and optional extra accounts. On a fresh install there are
no starter workspaces, so new boats start as a blank machine (**None (blank
machine)** in **New boat → More options**, or `--pack none` from the CLI).

Create a starter workspace from the page (**New boat → More options → Create
starter workspace**, or **Manage** once you have one) or from the CLI:

```sh
flotilla pack add work \
  --repo my-org/api --repo my-org/site \
  --dir code \
  --setup "cd ~/code/site && npm ci" \
  --env NODE_ENV=development \
  --account github \
  --default
```

Manage starter workspaces from the terminal with:

- `flotilla pack [ls]` — list starter workspaces and their image status
- `flotilla pack add <name> [...]` — create one (add `--replace` to update an existing one)
- `flotilla pack default [<name>|none]` — set or clear the default for new boats
- `flotilla pack rm <name>` — remove one
- `flotilla pack build <name>` — pre-build its snapshot image

The pack named by `defaultPack` goes on every new boat; `--pack <name>` picks
another and `--pack none` launches a blank machine. In `~/.config/flotilla/config.json`:

```json
"packs": {
  "work": {
    "accounts": ["github"],
    "repos": ["my-org/api", "my-org/site"],
    "dir": "code",
    "setup": "cd ~/code/site && npm ci",
    "env": { "NODE_ENV": "development" },
    "prepare": "cd ~/code/site && npm ci",
    "rules": "Push to a branch and open a pull request; never push to main."
  }
},
"defaultPack": "work"
```

- **`accounts`** are added to whatever account the boat is launched with.
  `flotilla account add github --kind github` asks for a fine-grained GitHub
  token scoped to the repositories boats should touch. If you want boats to act
  on GitHub with your `gh` CLI login instead, pass
  `--from-command "gh auth token"` explicitly — that token can do everything
  your login can. `flotilla account test` and `flotilla doctor` show a classic
  token's scopes and warn when they include `admin:*`, `delete_repo` or
  similar. To give boats their own narrower token without touching your `gh`
  login, add it as a second account (`flotilla account add github-boats --kind
  github`) and name that one in the pack's `accounts`.
- **`env`** sets non-secret environment variables (`KEY=value`) on every boat of
  the starter workspace (never overriding account credentials or per-launch env).
  Keep API keys and tokens in **Accounts**, not in `env`.
- **`envFiles`** are files of `NAME=value` lines on this machine. Sending a
  whole file of keys to a boat is **off by default**: `envFiles` are ignored
  with a warning unless you opt in explicitly with `"allowEnvFiles": true` on
  the pack or `--allow-env-files` on a launch (which also emits a warning).
  When enabled, they travel as a file the boat's shells read, never overriding
  the boat's own accounts (including proxied model keys) and dropping API keys
  that compete with a subscription the boat was launched on.
- **`alwaysSend`** names the variables in `envFiles` that every boat of the
  pack gets with no opt-in, for example `"alwaysSend": ["STORE_*"]` (`PREFIX_*`
  matches by prefix). Use it for the few keys all of the pack's work needs,
  and leave the rest of the file behind the opt-in. Each launch says in a
  warning how many were sent. A cloud coordinator's boat holds a copy of just
  these, so the boats it launches get them too.
- **`forwardEnvFiles`** lets a **cloud coordinator** send `envFiles` too. A
  cloud coordinator launches boats from its own sandbox, which holds none of
  your files, so without this a boat it launches never gets the pack's keys,
  whatever the launch asks for. With `"forwardEnvFiles": true` on the pack, the
  coordinator's boat holds a copy of the pack's whole `envFiles` (reported as a
  warning when the coordinator starts) and sends them on the same terms as
  your machine does: to every boat when the pack sets `allowEnvFiles`,
  otherwise only to a launch that opts in. It is **off by default**, and only
  a coordinator's boat ever holds the copy.
- **`repos`** are cloned under `dir` and fast-forwarded at every launch, before
  the first task is sent.
- **`setup`** is a script run on every boat; **`prepare`** runs once, when the
  image is built. **`rules`** and **`files`** are written to the boat.

- **`canLaunch`** lets the pack's boats launch boats of their own. Each such
  boat gets flotilla, a config, and a **launch-scoped Boat API key** (limited
  to creating, reading, prompting, running commands on, and deleting only its
  own sandboxes, expiring with the boat and revoked when the boat stops) — and
  **no other secrets**. Its children's model keys also come through Boat's AI
  credentials proxy via Boat environments prepared by your machine. A boat
  launched by a boat records which boat launched it and is named under your
  prefix, so it is part of your fleet: `flotilla ls`, the page and the usage
  report show it under its parent. Two limits apply: `boat.maxDepth` (default
  2: boats you launch may launch boats, and those may not) and `boat.maxBoats`
  (default 16 in the fleet at once). A boat that stops a boat it launched keeps
  that boat's last usage reading to itself; your machine has what it read
  before.

  Its children need GitHub to clone and open pull requests. When the pack
  names a GitHub account whose token GitHub says reaches nothing beyond the
  pack's `repos` (a fine-grained token with only those repositories selected,
  or a GitHub App installation token), the launching boat holds that token for
  its children, and each child signs in with it. A classic token or a `gh`
  login reaches every repository you can, so it stays on your machine and the
  launch warns that the children get no GitHub login. The launching boat
  installs flotilla from its git address (`boat.source`, else this checkout's
  origin) at the commit you run. If the address does not have that commit (you
  have not pushed it), the launch fails and says so, before any key or boat is
  made, rather than letting the boat run a different flotilla.

`flotilla pack build work` makes the pack's **image**: a builder boat clones
the repositories, runs `prepare`, and is saved as a Boat snapshot that new
boats start from, so a launch only has to pull what changed. The builder holds
no key in its environment and the build refuses to save an image that kept a
credential. Rebuild when dependencies drift; without an image the pack still
works, and clones at launch. `flotilla pack` shows each pack and its image.

## Sharing a Boat account

By default `boat.namePrefix` is empty. Teammates sharing one Boat account or key can each set a prefix
with `flotilla init --prefix <name>-` (or `boat.namePrefix` in the config) so
each sees, reads and stops only their own boats.

Each install also lists only the boats it launched. The first time flotilla reads
its config it writes an install id there (`home`), and every boat it launches,
and every boat those boats launch, carries that id in its `flotilla.home`
label. `flotilla ls`, `flotilla tree`, the page, `/tree` and coordinator
check-ins are built only from boats with this install's id. So two home boxes on
one Boat account, or a laptop and a cloud home box (`flotilla cloud up` gives the
home box its own id), never list each other's boats, even with the same prefix.
Boats launched before the label existed get it on startup (the page's service, or
any `flotilla` command on your machine), but only when this install's own records
claim them: the boat works for a coordinator this install keeps, it is that
coordinator's cloud boat, its sandbox id is a launch in this install's audit log,
or it was launched by such a boat. No other boat is labelled, and an unlabelled
boat no install claims is listed nowhere. It runs until its TTL ends.
`flotilla cloud move <from> <to>` hands one home box's coordinators, work items
and their boats to another (see "Run it in the cloud").

Every boat and coordinator also records who started it: the config's `person`
(for example your email), or `git config user.email` when that is unset. A boat
carries it in its `flotilla.by` label, a coordinator in its record. `flotilla ls`
shows it in a `by` column, and the tree shows it under each coordinator and beside
each boat row. Boats and coordinators from before this show `unknown`. A home box
records the person `flotilla cloud up` carries to it.

### Boats stay on while their work item is in progress

A boat stops when its TTL ends (`--ttl`, `boat.ttlSeconds`, two hours by default).
While its work item is in progress (a turn running on it), the page (on your
machine or a home box) keeps it on: when less than 20 minutes are left, its end
moves to an hour from then, up to `boat.maxLifetimeSeconds` after it started
(12 hours by default; `0` turns this off). The page's log says each time. A boat
whose item waits on you, is finished or has not started keeps the end it has.

To give a boat more time by hand, `flotilla extend <name> [--hours <n> | --minutes <n>]`
moves its end to that long from now (an hour by default) and prints the new end.
It keeps to the same `boat.maxLifetimeSeconds` ceiling and says when that cut the
time asked for; a boat already at its ceiling is refused. With `--remote` (or
`flotilla cloud use remote`) the home boat extends it.

The config holds no secrets, only where each one is, so a team can pass one
around. What stays local is the prefix, anything kept in a machine's secret
store, and a Claude login's config directory.

> **Warning: `config.json` is code, not just settings.** A `fromCommand`
> secret runs on your machine, and a pack's `setup` and `prepare` run in boats
> that hold your credentials. Only use a config file you would run as a script.

## The relay

Out of the box, every boat gets `~/.flotilla/relay.py` and house rules backed by
a built-in mailbox over Boat: a boat writes each message to `~/.flotilla/outbox/`,
and the bridge in `flotilla ui` (or `flotilla relay bridge`) picks it up every
couple of seconds and hands it to the recipient boat or coordinator. Nothing
extra needs setting up, and no relay key is placed on any boat.

Turn on [Agent Relay](https://github.com/agentworkforce/relay) with
`flotilla relay up` when you need agents across several laptops or outside Boat
to talk in the same fleet, or when a team wants a shared hosted workspace it can
watch together. For a single fleet of Boat sandboxes on one machine, leave it
off and use the built-in mailbox.

With `flotilla relay up`, flotilla creates a workspace on Agent Relay's hosted
messaging service and registers a `coordinator` identity; every boat launched
after that joins it through the same `relay.py` script and bridge (run one
bridge at a time). `flotilla relay down` returns new boats to the built-in
mailbox.

The workspace key stays where `flotilla relay up` was run (your machine, or
your cloud home box). A boat that launches boats is told where the relay is and
nothing more, so the boats it launches join through the bridge: it registers
each one as it would a boat launched from your machine and puts the boat's
token in its `~/.flotilla/relay-token`, and `relay.py` waits up to a minute for
that token. A boat's boat that would take the coordinator's name, the name of
another boat in the fleet, or a name held by an agent your install did not
register stays off the relay, and its coordinator is told.

The bridge steers a boat as seldom as it can. Messages for one boat that arrive
together go into its running turn as one message, and a boat is steered at
most once every ten seconds. What arrives in between waits and goes with the
next. Boat's agent server can drop a message that lands just as a turn ends,
and on Claude Code it can then fail every later turn on that conversation with
"Operation aborted" ([details](docs/upstream/agent-server-steer-races.md)). So
the bridge watches each turn it steered into until it ends. If the agent never
answered a message, or the turn was cut off, the bridge resets the conversation
with an interrupt and sends the messages again as a new turn. The boat's
coordinator is told when that happens. Any prompt to a conversation stuck this
way also resets it first and tells the agent that its last turn was cut off.

So that two agents cannot loop, the bridge hands one boat at most 20 relay
messages in ten minutes. Past that, messages for it wait, in order, and go out
as older ones age out of the ten minutes. The sender is told its message waits,
and the boat's coordinator is told that two agents may be looping. At most 20
messages wait for one boat. Past that, a message is refused, and both the
sender and the coordinator are told; the coordinator can still read it with
`relay_messages`. Stopping the bridge hands over whatever is still waiting.

With Agent Relay, a message the bridge has read but not yet got to its boat is
saved in `~/.config/flotilla/relay.json` in the same write as the bridge's place
in the relay's log, so a restart picks it up again. When Boat fails a delivery in
a way that can clear (a server error, a rate limit, a broken connection), the
bridge tries again, backing off, for up to 30 minutes. After that it gives up and
tells the boat's coordinator. Before sending again, the bridge checks the boat's
recent messages: a send that failed may still have reached the boat. Each message
is delivered to a boat once, by its message ID, across retries and restarts.

A cloud coordinator's turns run on the same agent server, so the page treats it
the same way. It puts its own messages (relay messages and news of the boats)
into the coordinator's running turn at most once every ten seconds; a message
you type still goes in at once. When the coordinator's turn is cut off, the
page resets the conversation and sends again what the turn had not answered:
the message that started it if nothing came back, and what was put into it in
the last thirty seconds. The chat says so. If that turn is cut off too, the
chat shows the error.

Losing the live view of a turn is not the turn failing. When Boat fails or
closes the stream of a turn's events, or the connection to it breaks, Flotilla
reopens the stream where it left off, after one second and then less often, up
to every half minute, for as long as the turn runs. A cloud coordinator's chat
says once that the view dropped, and the turn carries on in its boat. If the
turn ended meanwhile, the chat shows the last message the stream missed. A read
of the Boat API that fails with a 5xx or a broken connection is tried twice
more, and a prompt a cloud coordinator's boat could not be given is given again
up to three times, unless the boat shows it already took it.

## Rystic simulators (optional)

Turn on [Rystic](https://www.rystic.ai) simulators with `flotilla rystic on` (or
the toggle in **Accounts**) using your own Rystic API key (`RYSTIC_TOKEN`, from
`https://www.rystic.ai/account/api-keys`) when you want boats to run local
stand-ins for third-party APIs like Stripe or Slack without real vendor keys;
simulator usage is billed directly by Rystic. Leave it off (the default, or
return to it with `flotilla rystic off`) when you do not need simulators, and no
Rystic UI, network hosts, or boat setup are added.

## Coordinators

A coordinator is a Claude agent whose only tools are the fleet's and the
relay's. Besides the page, `flotilla ask <coordinator> "…"` writes to one from a terminal
and prints its reply until the turn ends, and `flotilla chat <coordinator>` reads its
chat. `flotilla coordinator new` makes one from a terminal and prints its id,
its name and the `flotilla ask` to give it its goal: local by default (it runs in
the page's own process), or `--mode cloud` with `--model`, `--effort`, `--type`,
`--ttl` and `--account` for one on its own boat; `flotilla coordinator ls` lists
them and shows how to restart an ended cloud coordinator. `--json` prints
the coordinator or list as the page has it. All of these use the home
boat's page when one is configured, else this machine's. The page runs as many as you like side by side, and each
has its own conversation, its own account and its own boats. The switcher at the
top of the coordinator column names the open one, its state and its boats, and
lists the others to pick from (**⌘K**, or **Ctrl+K** off macOS, opens it to find
one by name or goal); retired coordinators stay out of the list until **Show
retired**. **+ New ▾** opens the menu to start either a **Local coordinator**
(runs in this process on your machine) or a **Cloud coordinator** (runs in its
own Boat sandbox); it takes its name from your first message to it (double-click
it in the list to rename it), and its **×** in the list closes it. Drag the
column's left edge to widen it, or the Boats column's right edge to widen that
one; a double-click on an edge puts it back.

A restart of the page (`flotilla cloud update`, a crash, a stop and start) does
not lose a turn that was running. On the way down, the page keeps each chat as it
stands. When it is back, the coordinator carries on by itself, and the chat says
so. A local coordinator resumes its saved conversation with a `[resume]` message.
That turn is of the same kind as the one that was cut: a check-in carried on still
does not launch. If the conversation could not be carried over, the message is
given again. If a cloud coordinator's sandbox still exists, the page follows
its turn to the end and shows only what the chat has not shown. A turn cut short by two
restarts in a row is left for you.

### Cloud coordinators

Click **+ New ▾ → Cloud coordinator** to run an individual coordinator inside a
dedicated cloud Boat sandbox (`coord-<id>`) instead of on your local machine —
handy when you want to run a coordinator on a non-Claude harness/model (such as
Codex or Gemini), keep coordinator turns off your laptop, or isolate one
coordinator's session in the cloud without moving the whole UI server (unlike
`flotilla cloud up`, which hosts the entire web UI and all coordinators on one
long-lived home boat).

- **How it works:** Flotilla launches a blank Boat sandbox (`pack: none`, labeled
  `flotilla.role=coordinator`) with the same coordinator instructions, bundles
  `flotilla` onto the boat, registers `flotilla mcp` for its agent harness, and
  sets `FLOTILLA_COORDINATOR=<id>` and `FLOTILLA_DEPTH=0`. Its chat streams in
  the Coordinator pane just like a local coordinator's (including mid-turn
  steering, check-ins, and relay wakes), and every worker boat it launches is
  tagged with its coordinator id as its own. Closing the tab (**×**) stops its
  cloud boat and releases any worker boats it launched.
- **Defaults:** Claude (with its default model, or the first runnable harness if
  no Anthropic account is configured), machine size `small` (2 vCPU, 4 GB), and
  an initial lifetime of `240` minutes (4 hours). All are editable in the **+ New ▾**
  menu or via `POST /api/coordinators` with `mode: "cloud"`.
- **Keeping it on:** When time left falls below two hours or half the lifetime,
  whichever is shorter, the page renews the sandbox for its configured
  lifetime from now if it has a live worker, an unfinished work item, or
  an open or snoozed queue item. This can go past
  `boat.maxLifetimeSeconds`. The page leaves an empty or retired coordinator
  to expire. Set `coordinator.keepCloudAlive` to `false` to turn off renewal.
  Turning off check-ins alone does not turn off renewal or expiry detection.
- **When it ends:** The page checks a missing or inactive sandbox by id.
  A 404, `deleted` or `archived` means **ended**. The chat, page and
  `flotilla coordinator ls` show the restart command. The JSON includes
  `cloud.endedAt`. While a sandbox is coming up, the page leaves its turn
  alone and restart asks you to wait. Other non-running states (including `stopped`,
  `failed` and `error`) mean the sandbox still exists: resume or remove it
  first. For ended or inactive sandboxes, check-ins stop and boat messages cannot wake
  the coordinator. The page checks again on each look and before a restart.
  If the same sandbox is running again, its conversation continues.
- **Restart in place:** `flotilla coordinator restart <id or name> [--account <a>]... [--ttl <minutes>] [--wait] [--json]`
  starts a fresh sandbox with the same name, harness, model, effort and size.
  The coordinator keeps its id, boats, work items, open queue, chat history and
  pause, but the new agent has no memory of the earlier conversation. Give it
  any context it needs. The saved accounts and lifetime apply unless you
  supply replacements. If the full list is not saved, give **every** account
  with a separate `--account`. The page checks account names before it
  starts a launch. The command returns while the sandbox starts; the chat
  reports readiness or failure. `--wait` follows the coordinator's status
  until the launch finishes, without holding the launch request open.
  The API is `POST /api/coordinators/<id>/restart` with optional `accounts`
  (a list), `ttl_minutes` (1–1440) and `sync` (true to wait on that request).
  Restart never replaces the saved sandbox while it is live or interrupts
  a launch or turn.
- **Interrupted restart:** If the page stops before it saves the new sandbox
  id, run restart again. Boat can report a sandbox as ready before setup
  finishes. Restart removes the leftover and runs setup from scratch only
  if its name, coordinator role and `flotilla.coordinatorIdentity` label match.
  A missing or different identity, or a failed removal, blocks the launch.
- **Security trade-off:** Because a cloud coordinator launches worker boats from
  inside a sandbox, it runs with open outbound networking to reach the Boat API
  and uses permissive key fallback when Boat's AI proxy or launch-scoped keys
  are unavailable — meaning it holds **copies of your Boat API key and account
  keys** for the boat's lifetime. Prefer a local coordinator (or Boat's AI proxy
  + scoped keys) when you do not want keys inside a sandbox.
- **Keys in a pack's env file:** a cloud coordinator's boat holds a copy of
  the variables a pack's `alwaysSend` names, and sends those to every boat it
  launches on that pack. It cannot send the rest of a pack's `envFiles` unless
  the pack sets `"forwardEnvFiles": true`, which puts a copy of the whole
  files on the coordinator's boat. Without it the coordinator is told so in
  its instructions, and a launch that asks for the whole file returns a
  warning that says what was left behind. A local coordinator reads the files
  from your machine and needs neither copy.

Every boat records the coordinator it works for in its `flotilla.coordinator`
label, and the boats list groups boats under their coordinator. A boat a boat
launched works for its launcher's coordinator. Under **No coordinator** are
boats launched from the form or a terminal, boats from before coordinators were
told apart, and the boats of a coordinator that was closed. The menu under a
selected boat's message box moves it, with the boats it launched, to another
coordinator or to none, and **New boat → More options** can start a boat for one.

A coordinator steers only its own boats and those with no coordinator:
`fleet_tell`, `fleet_prompt`, `fleet_interrupt`, `fleet_exec`, `fleet_stop` and
`relay_send` refuse another coordinator's boat, which it may still read.
`fleet_list` shows it its own boats and those with none, or every boat with
`all: true`. You, from the page or a terminal, can act on any boat.

A boat's feed on the page names who sent each message to its agent, in the
message's black strip: **You** (from the page or a terminal), a coordinator
by its name (**Coordinator Helm**), the boat whose relay message it carries, or
**Flotilla** for its own notes; a steer adds "· told mid-turn". Boat does not record a sender, so
Flotilla notes it where it sends the message, in
`~/.config/flotilla/senders/` (a prompt by its id, a steer by a hash of its
text, never the text; `FLOTILLA_SENDERS` moves it). A message with no note,
from before this or sent from another machine, shows "task" or "told
mid-turn" as before.

Each coordinator sets its own **goal** from its first task, with no one asked:
what will exist when the work is done, named as its end state in 60 characters
or fewer ("Checkout shipped"). It calls `goal_set` before its first launch (its
`fleet_launch` is refused until it has one, on the page or in a cloud
coordinator's sandbox), sets it again when the scope changes, and marks it met
once it has checked. A line `Outcome: <#> <text>` in your message (the outcome
is a number, as `#3`) sets the goal from that text when it fits, and otherwise
the coordinator shortens it. The goal shows beside the
coordinator's name on the page and in `/api/coordinators`, and is kept with its
conversation.

Outside the page, `FLOTILLA_COORDINATOR=<id>` names the coordinator, with the
same rules, for `flotilla mcp` and for `flotilla launch` (or pass
`--coordinator <id>`). `flotilla ls` shows each boat's coordinator and who
started it, and `flotilla ls --coordinator <id>` only that coordinator's boats.

A coordinator runs on an **Anthropic API key by default** (`ANTHROPIC_API_KEY`).
Running it on a Claude subscription login stays possible by selecting an account
that names the Claude Code config directory on this machine — note that the
vendor's terms of service apply when using a subscription login outside the
vendor's own interactive app:

```json
"accounts": {
  "claude-plan": {
    "vendor": "anthropic",
    "env": { "CLAUDE_CODE_OAUTH_TOKEN": { "fromCommand": "…" } },
    "claudeConfigDir": "~/.claude"
  }
},
"coordinator": { "account": "claude-plan", "model": "claude-opus-5-5" }
```

The menu beside the Coordinator title switches the open coordinator between
those accounts and starts it on a new conversation. New coordinators start on
the account last chosen, which is saved to the config as `coordinator.account`.

Each coordinator's conversation is kept in
`~/.config/flotilla/coordinators/<id>.json`, so stopping and starting the page
carries every one on: each remembers its conversation and its chat is shown
again. A turn that was running when the page stopped is cut short. The one
conversation an older flotilla kept in `~/.config/flotilla/coordinator.json`
becomes a coordinator named "Coordinator" the first time the page starts, and
the boats that had no coordinator then become its boats, as they were in effect.

You can write to the coordinator while it is working. The message joins the
turn that is running: the coordinator reads it after the tool call it is on,
and a wait it is in ends early for it. A message that arrives as a turn ends
runs as the next turn. One wait lasts at most 10 minutes, so a coordinator
waiting on one boat still looks over the others; `fleet_wait_any` waits for
whichever of its boats finishes first.

A relay message a boat sends to `coordinator` reaches the coordinator that boat
works for: in the turn it is running, the same way as your messages, or in a
turn of its own, so an agent can ask a question while nobody is typing. A
message from a boat with no coordinator goes to the one you last wrote to.
Messages that arrive together are handed over together, and after 12 handovers
in ten minutes a coordinator pauses until you send it a message, so two agents
cannot loop.

### Check-ins

While `flotilla ui` runs, each coordinator looks over its own boats every 10
minutes; boats with no coordinator get no check-ins. Deciding whether a look is
needed is mechanical and costs nothing: a check-in turn runs only when one of
the coordinator's boats did something, finished, failed, or went quiet mid-turn
since the last one, and it names those boats. The coordinator reads
them, helps where it can, and messages you on Slack if a person is needed. It
does not launch or stop boats on a check-in. A check-in that comes due while the
coordinator is busy runs when it is free.

News that cannot wait is not left for the next check-in. Every minute the page
looks at boats with a turn running, and when one finishes, fails, needs you, or
has been quiet mid-turn for the check-in interval, its coordinator hears at
once: in the turn it is running (a wait it is in ends early), or in a turn of
its own when it is free. News starts or joins turns nobody started at most 6
times in ten minutes. A turn the coordinator saw end through its own wait is
not reported again.

Set `coordinator.checkInMinutes` to change the check-in interval, or to `0` to
turn check-ins off, and `coordinator.watchSeconds` (default 60) to change how
often boats are looked at in between, or to `0` to leave news to check-ins.
When Boat cannot be reached, the page logs it once, tries again every 30
seconds, and logs once more when Boat answers.

### Slack

```bash
flotilla slack setup        # makes a Slack app, finds you by email, sends a test message
flotilla slack test
flotilla slack off
```

`setup` opens Slack's "create an app" page with flotilla's app already filled in
(a bot that can send you direct messages). Pick your workspace, create it,
press Install, and paste the Bot User OAuth Token when asked. Flotilla finds you
by your email in Slack (it offers your git email), keeps the token in your
secret store and writes `slack` in the config. If the page is running, restart it.

Each coordinator then has a `notify_person` tool and is told to use it when a
boat needs a human: a decision or approval, a credential or sign-in, a boat
stuck or failing that it cannot fix, or work you asked to hear about. The page
also messages you itself when relay messages pause a coordinator and when a
turn nobody started (a relay message or a check-in) fails. Every message starts
with the name of the coordinator it is about. Repeats within an
hour are dropped and at most six messages go out an hour. Other ways to set it
up: `--channel <id>` posts in a channel instead, `--user <member id>` skips the
email lookup, `--webhook` uses an incoming webhook instead of an app, and
`--from-env`/`--from-command` name a token you keep elsewhere. Without a
terminal, pipe the token in: `printf '%s' "$SLACK_BOT_TOKEN" | flotilla slack setup --email you@work.com`.

Each person sets this up for themselves, since the messages go to them. One
workspace can share one app: whoever made it can hand out its bot token, and
each person runs `setup` with it.

## Work items

Boats are deleted when they stop, so flotilla keeps the work itself in
`~/.config/flotilla/work.json` (on the home boat under `flotilla cloud`). An
item is one piece of work and a boat is a run on it. Each item has a title, a group (the
branch of the plan it sits on), its coordinator and goal, the boats that ran
on it, its git branch and pull request, notes, and a history of its states:

- **left**: planned, no boat has started it
- **now**: a boat on it is running a turn (a boat still being set up leaves
  the item as it was)
- **waiting**: it stopped and nothing asks for you: its boats ended with no
  pull request, or its open pull request has a failing check. Its coordinator
  moves it on. An item can name the items it waits for (`after` in `work_add`
  and `work_update`), and then says so. On an item no coordinator has, the
  same is **you**
- **you**: it waits on you: a boat needs you (or the coordinator's
  `notify_person` named it), a boat failed, its pull request is open for
  review, or its pull requests were all closed without merging (redo it, or
  set it done to drop it)
- **done**: none of its pull requests is open and one was merged

An item keeps every pull request its boats opened. The newest open one decides its state, and while any is open the item is not done.

A coordinator records its plan with `work_add` before it launches, and names
the item in `fleet_launch` (a launch with none gets an item named after the
boat). The boat carries it in its `flotilla.item` label, and a boat it launches
carries the same one. While the page runs, items move on their own every 15
seconds from what Boat and GitHub show. GitHub is read with `GH_TOKEN`,
`GITHUB_TOKEN`, a github account, or your `gh` login. A boat's branches, and the pull request from each (a boat may push
several and leave the earlier ones; a pull request counts only when its head
commit was made in the boat, so a branch name another boat or run also used
does not cross over), are read from the boat before `flotilla stop` deletes it, when a turn ends, and every five
minutes, and they stay on the item after the boat is gone.

The page wakes an item's coordinator, with no one asking, when something happens on one of the item's pull requests:

- it merged, or was closed without merging;
- its checks fail. This is told once per head commit, and it waits while a boat of the item has a turn running, since that boat may be fixing them;
- it has a new review. A reply its author made to a review comment does not count.

The news arrives as a `[pull request]` message naming the item, the pull request and the boats on it. It goes into the turn the coordinator is running, or starts a turn of its own when the coordinator is free. Unlike a check-in, that turn may launch boats: a merge is the moment to start what it unblocks, and a failing check or review on an item whose boat is gone needs a new one. News that has not reached the coordinator when the page stops is kept and delivered after the restart.

A boat launched on an item that has an open pull request is put on that pull request. Its rules and its first prompt tell it to check out the pull request's branch, read its comments and checks, push to the same branch, answer the review comments it dealt with, and open no other pull request. `pull_request` in `fleet_launch` names one (by URL or number). A pull request named by URL that the item does not have yet joins the item. `pull_request: "new"` starts the item over on a new branch. A merged or closed pull request is refused. `fleet_launch_many` launches up to 8 boats in one call, side by side. Each entry takes what `fleet_launch` takes, and one that fails does not stop the rest.

A coordinator changes only its own items (`work_update`). You can change any
item: on the page through `/api/work`, or from a terminal. A state you set
stays until Boat or GitHub show something new. A turn running, or a pull
request's state, overrides it at the next look:

```bash
flotilla work                                  # every item, its state, boats and pull request
flotilla work add "Checkout page" --group Checkout
flotilla work set w1a2b3c --state done --note "no PR needed"
flotilla launch api --agent claude --item w1a2b3c --task "…"
flotilla work attach api w1a2b3c               # a boat launched without --item goes on it afterwards
```

With a home boat, add `--remote` (or run `flotilla cloud use remote`) and these read and change the home boat's items instead of this machine's.

### Send CI results to the boat (opt-in)

By default only the coordinator gets pull request news. Keep the page running
with a GitHub login that can read the repository, checks and Actions logs.
Choose a coordinator **id** from `flotilla coordinator ls` or a boat's name
without the account prefix. The page saves the setting for new launches:

```sh
flotilla options --push-ci on --coordinator ab12
flotilla options --push-ci on --boat lane
flotilla options                               # push_ci lists both selectors
flotilla options --push-ci off --coordinator ab12
flotilla options --push-ci off --boat lane
```

Either selector is enough. Use `--remote` for the home box or `--local` for the
page on this machine. No restart is needed. Use the same version of Flotilla
for the page and launchers. Launch through the running page (including
`--remote launch`) or the local CLI, which checks the page first. A selector
alone does not prove delivery is available. Launchers that cannot verify the
page, including a cloud coordinator's own launcher and standalone MCP, warn
and leave CI delivery **off**. Those workers keep the repository's CI rules.

The worker's `flotilla.pushCi` label records whether it got the rule at launch.
**Running workers keep that choice** in both directions, even across page
restarts. The page warns if its settings differ.

A worker pushes, opens its PR and ends its turn instead of polling for checks.
No registration command is needed. For a `--task` boat without a local work
item, the tracker keeps a private record until the sandbox is gone. It never
joins the plan. Reading a PR link, fetching a branch or reusing a name does
not make the boat the owner: the tracker checks the branch and commits made
in that sandbox.

Boat cards show PRs whose repository, branch and head commit match that
sandbox's recorded work. They also recognize direct PR creation results
from the GitHub CLI and GitHub tools, including on boats whose coordinator
keeps the work item elsewhere. Search results, comments and links in chat
can prompt a branch check but do not earn a badge or a CI warning.

On the usual work pass the page combines a boat's news into one message. The
mailbox or relay bridge steers a running turn or starts a new one, and watches
for a dropped steer. The boat fixes a required failure immediately. For Actions
it gets the job and run ids and up to 40 lines of the failed step, when available.
For an unrelated failure it ends its turn until told the run finished, then uses
`gh run rerun <run-id> --failed`, never an empty commit. A failed retry is news
again. `PASSING` means CI only, not approval. A green PR blocked on review or
merge permissions still passes CI and the coordinator gets a request for a
person on non-drafts. Required checks from both classic protection and the
base branch's active rulesets must register before a pass. If the page cannot
identify every required check (for example, a required workflow does not list
its jobs), every suite must have a registered job, even on drafts and PRs with
conflicts. A blocked PR then also needs a review decision explaining the block.
On a review notification the boat reads the threads and follows the repository's
rules for comments and conflicts.

The page warns once at 30 minutes of actual running time, not time queued.
After 45 minutes without a result or without tracking a PR an idle boat
created, it alerts the boat and coordinator. The coordinator still gets reviews
and PR endings, work needing a person, failed delivery and failures or slow
checks still outstanding ten minutes after delivery. On a failing head the
ten-minute alert waits while a run is in progress, not for a queued job in
another suite. A run-finished notice gives the worker ten minutes to retry.
If the richer GitHub query fails, retries back off to 15 minutes while REST
checks and coordinator notifications continue.
The page logs deliveries as `work items: CI`; log tails do not go in work.json.

### The work tree

The tree draws the whole fleet in black and white: you, each goal, the coordinators that
serve it (one goal box for all of them; a coordinator with no goal hangs straight off you),
the states (Done, Now, Waiting, On you, Left), the branches of its plan, each item and its pull request.
Who started each coordinator is written under its box, and who started each row's boat is in
a last column, "Started by" (`unknown` for ones from before that was recorded).
Running work has moving dashes, what waits on you is black with a ring, and a box that
changed flashes. The rules for every box are in
[`docs/work-tree/DISPLAY-RULES.md`](docs/work-tree/DISPLAY-RULES.md).

- `/tree` on the page is live: it updates within seconds of a change, and after a restart
  of the server. `flotilla cloud open --tree` opens it on the cloud page, and
  `flotilla cloud open --read-only` prints a link that can only view it.
- `GET /api/tree` (and `flotilla tree --json`) gives the rows as JSON.
- `flotilla tree --html > tree.html` writes the same page with the tree in it. It opens
  with no server, shows finished work, and ends with the tree as plain text.
- `flotilla tree` prints that text. Add `--remote` to read the cloud page's tree.
- `flotilla retire <coordinator>...` leaves finished coordinators, their work items and
  their boats off the tree; the counts say how many are hidden. Nothing is deleted:
  `flotilla coordinator ls` still lists them, and `flotilla unretire <coordinator>` draws them again.
  A retired cloud coordinator's sandbox no longer renews automatically.

Secrets are redacted in all of them, as everywhere in flotilla.

## Usage and limits

The page's **Usage** tab and `flotilla usage [--days <n>] [--json]` show, per
account and per boat, the requests and tokens used and an estimated cost, for
today, the last 7 or 30 days, or everything on record. The header carries
today's figure.

- **Tokens** come from Boat's AI proxy meters where available, otherwise
  from the records each agent keeps on its own boat (Claude Code, Codex,
  Antigravity and pi are read). A boat's records die with it, so
  flotilla reads every live boat while the Usage tab or header is on screen,
  every five minutes for as long as `flotilla ui` runs, and once more just
  before a boat is stopped. The readings are kept
  in `~/.config/flotilla/usage.json`. A boat that expires on its own loses what
  it used since its last reading. Each coordinator's own turns are counted
  too, in a row under its name, and each boat's row names its coordinator.
- **Dollars are an estimate**: tokens times the list prices in
  `src/usage/prices.ts`, dated there. Set `prices` in the config to add a model
  or correct one, in dollars per million tokens. Your vendor's invoice is the
  real figure; flotilla sees only what its own boats used. The model estimate
  per boat and in total separates input, cache writes, cache reads and output.
  In `--json`, `costBreakdown` is in dollars; the lifetime amounts are included
  in `cacheWrite`, not additional charges. The model total includes plans;
  machine time and Boat proxy fees are separate.
- **Claude Code** writes cost 1.25× the model's input price for five minutes
  and 2× for one hour. Flotilla uses the recorded lifetimes, not the requested
  TTL. Writes without a lifetime (including proxy meters and local coordinator
  turns) use the five-minute rate and mark the affected totals **lower bound**.
  Haiku 5.5 estimates are also lower bounds: the reader does not keep per-request
  Claude prompt sizes, so it uses the rate for prompts up to 100,000 tokens.
  The `fable` alias means Claude Fable 5.2.
- **Codex** transcripts separate requests above 272,000 input tokens (including
  cached tokens) from those at or below it. GPT-6.3 Astra and GPT-6.2 Sol use
  the corresponding Standard rate for the whole request, including output.
  Writes use the default 30-minute rate. The ledger keeps one row per model
  and harness, with long requests as a subset, so an older reader sees the
  same running totals. Older records and daily proxy meters lack per-request
  sizes: affected estimates use short rates and are marked **lower bound**.
  An override may supply `cacheWrite1h` or a `long` rate table
  (`input`, `cacheRead`, `cacheWrite`, `output`); without these it stays flat.
- **Plan limits** are shown for an account with `claudeConfigDir`: how much of
  the plan's 5-hour and 7-day windows is used, when each resets, and any extra
  usage billed beyond the plan. They are the plan's own figures, so they
  include everything else you do on that plan. Tokens on a plan are shown with
  what they would have cost at list price, and are kept out of the billed total.
  Mark a subscription with no login on this machine `"plan": true` for the same
  treatment without the limits.

## Safety

- **`config.json` can run code.** A `fromCommand` secret runs through the
  shell on your machine, and a pack's `setup` and `prepare` run in boats with
  your credentials, so a config from someone else can run anything you can.
  Only use a config file you would run as a script.
- **No real model keys in boats by default.** Model API keys (Anthropic,
  OpenAI, OpenRouter, Mistral, xAI, DeepSeek, and other Boat-proxied providers)
  go through Boat's AI credentials proxy: Flotilla stores each account's key in
  a Boat credential profile attached to a `safeForThirdParties` environment with
  `proxyAiCredentials` enabled, so the boat receives only short-lived
  placeholders and Boat swaps in the real key per request. Configuring the proxy
  needs a Boat admin API key (`account.admin` and `environment.write`).
  **Cost:** Boat charges **$1/day plus $1 per 1,000 proxied requests** for the
  AI proxy (on top of your model provider's token bill). To pass keys directly
  instead, choose **Give boats my keys** under **Model keys in boats** in the
  page's Setup screen, or set `"aiProxy": false` under `"boat"`. Boat's
  proxy does not yet support Google Gemini API keys; launching with a Gemini
  API key passes it directly with a warning.
- **Only the accounts a boat was launched with.** Boats do not inherit your
  Boat account's stored secrets, and pack `envFiles` ("every key in a file")
  are off by default (`allowEnvFiles: true` or `--allow-env-files` opts in with
  a warning). A pack's `alwaysSend` list is the one exception you write
  yourself: the variables it names go to every boat of the pack. A boat that
  launches boats holds no env-file keys to pass on, except a cloud
  coordinator's boat: it holds a copy of the `alwaysSend` variables, and of the
  whole `envFiles` of a pack that sets `forwardEnvFiles: true`, so anyone who
  can read that boat can read those keys.
- **Boats that launch boats hold only a launch-scoped Boat key.** A `canLaunch`
  boat receives an expiring Boat key scoped to creating, reading, updating,
  prompting, exec'ing, and deleting only sandboxes it created (never admin,
  billing, or network policy changes), revoked when the boat stops, and zero
  account secrets, apart from a GitHub token limited to its pack's repositories
  (see `canLaunch` above). A cloud home box's own key has those actions plus
  `network.write`, so it can give each boat it launches its own allow-list; it
  is never admin, and the boats it lets launch boats get the launch-scoped key
  above, without `network.write`. Its child boats also get their model keys through
  Boat's AI proxy environments. Flotilla turns the proxy on for the account
  that owns the credential profile it uses, which need not be the account
  your key acts for (a personal key in an organization), and fails saying
  which account when it cannot. When the AI proxy is off, or your Boat key
  cannot create launch keys (an organization key cannot), a `canLaunch` boat
  starts as a plain boat with a warning instead, so no real key is copied into
  it to pass on. Every Boat refusal flotilla reports names the permission it
  needed (such as `account.admin` or `sandbox.update`) and the kind of key that
  has it.
  This strict behaviour is the default. Setting `"launchMode": "permissive"`
  under `"boat"` makes Flotilla copy your Boat key and model keys into such a
  boat instead, whenever the strict way is out of reach, so anyone who can read
  that boat can use them. Flotilla does not recommend it and does not offer it
  in the page. When you choose it, coordinators are told it is your choice and
  do not argue with it.
- **No snapshots after stop.** Boats are created with `snapshots: false` and
  deleted rather than stopped. Give them short lifetimes (`--ttl`, default two
  hours). Because of this, never stop a boat to hold its work
  (`flotilla stop`, or `boat stop` with the Boat CLI): its disk and its
  agent's conversation are erased, and it cannot be resumed. To hold work
  without losing it, pause its coordinator: `flotilla pause <coordinator>`
  interrupts the running turns, lets only your own messages reach the
  coordinator, and keeps its boats on (past `boat.maxLifetimeSeconds`, and
  costing machine time) until `flotilla resume <coordinator>`.
- **Local UI protection.** The page and its API listen on loopback and refuse
  cross-site requests or requests without the page's own `x-flotilla: 1`
  header, since a launch spends money.
- **Secrets are redacted from logs and from what coordinators read.** Every
  secret Flotilla reads (the Boat key, launch-scoped keys, account keys, and
  the variables of a config's or pack's env files whose names say they are
  secrets, such as `*_TOKEN`, `*_KEY`, `*_PASSWORD`) is replaced by
  `[redacted:NAME]` in the page's log, in tool results, relay messages and
  check-in news a coordinator reads (so in its saved conversation too), and
  well-known token shapes (GitHub, Anthropic, OpenAI, Slack, AWS access key
  ids, Linear, Google API keys, private key blocks) by `[redacted]`. What you
  run yourself at the terminal (`flotilla exec`, `flotilla read`) is shown as
  it is.
- **An audit log of every change.** Every call Flotilla makes to Boat that
  changes something (a launch, prompt, steer, interrupt, command, network
  change, stop or delete, a Boat key minted or revoked, a proxy profile or
  environment changed) is appended as one JSON line to
  `~/.config/flotilla/audit/audit-YYYY-MM.jsonl` (`0600`): when, the OS user,
  who asked (`page`, `coordinator:<id>`, `relay`, `cli:<command>`, or
  `flotilla-up` for the page's own process), the boat, and what was sent. A
  launch's entry has its agent, model, pack, accounts, coordinator, parent,
  TTL, size and network mode, and the **names** of the variables and env-file
  keys the boat got, never their values; prompts and commands are redacted and
  clipped. Flotilla's own read-only polling (setup steps, usage, the mailbox)
  is not recorded. Each line carries the hash of the line before it, so an
  edited or deleted entry shows: `flotilla audit` says where the log is and
  whether each month's chain is intact. Months are removed 400 days after they
  end (`FLOTILLA_AUDIT_RETENTION_DAYS`; `FLOTILLA_AUDIT_DIR` moves the log).
  A boat that launches boats, and a cloud coordinator, keep their own log on
  their boat, which goes when the boat stops; your machine's log still has
  their launch and everything you or a local coordinator sent them.
- **Relay vs coordinator authority.** A relay message is another agent's words.
  Boats are told to treat `[relay]` prompts as a colleague's request, not their
  operator's. What the coordinator sends a boat is the operator's word and goes
  from your machine to the boat directly, never over the relay. With the default
  built-in mailbox, no boat holds a relay key and the host sets the sender from
  the boat it polled. With `flotilla relay up`, each boat holds only its own
  agent token: no boat in the fleet, not even one that launches boats, holds
  the workspace key or the coordinator's token. The bridge registers a boat's
  boats, never under the coordinator's name, a live boat's, or one another
  agent holds, so no boat can take over the coordinator's identity or another
  agent's.

### What a boat can and cannot reach

New boats start with an **outbound network allow-list** enforced on the Boat
host outside the sandbox (requires a Boat key with `network.write`). Domain
entries permit HTTPS (TCP 443) and HTTP (TCP 80) only; DNS inside the boat
resolves only allowed names.

**A default boat can reach:**

- **Boat services** (handled by Boat automatically): the AI credentials proxy
  and sandbox lifecycle services.
- **Model APIs:** `api.anthropic.com`, `api.openai.com`, `chatgpt.com`,
  `generativelanguage.googleapis.com`, `antigravity.google`, `openrouter.ai`,
  `api.x.ai`, `api.mistral.ai`, `api.deepseek.com`.
- **GitHub:** `github.com`, `api.github.com`, `*.githubusercontent.com`
  (git over HTTPS, `gh`, and release downloads).
- **Package registries and OS mirrors:** `*.npmjs.org`, `pypi.org`,
  `files.pythonhosted.org`, `proxy.golang.org`, `sum.golang.org`, `crates.io`,
  `static.crates.io`, `index.crates.io`, Docker Hub (`registry-1.docker.io`,
  `auth.docker.io`, `production.cloudfront.docker.com`), `ghcr.io`,
  `archive.ubuntu.com`, `security.ubuntu.com`, `deb.debian.org`.
- **Service credentials** (only on boats launched with that account): the
  outbound hosts declared by the credential kind — for example `api.linear.app`
  for `linear`, `sentry.io` and `*.sentry.io` for `sentry`, and `api.vercel.com`
  for `vercel`.
- **Agent Relay** (only when `flotilla relay up` is enabled): the configured
  relay host.
- **Rystic simulators** (only when `flotilla rystic on` is enabled and the boat
  is launched with `--sim`): local simulators on loopback inside the boat, plus
  `lease.rystic.ai`, `www.rystic.ai`, `release-assets.githubusercontent.com`
  (and `registry.rystic.ai` when using the Docker runner). Because Boat's custom
  API proxy binds one host per secret while `rystic` sends `RYSTIC_TOKEN` to
  both `www.rystic.ai` and `lease.rystic.ai`, your Rystic API key is passed
  directly to boats launched with simulators (with a warning) and is never
  placed on boats launched without them. Such a boat's shells send HTTPS
  through the Rystic gateway, which refuses any host a Rystic simulator claims
  unless that simulator runs. So the boat's `NO_PROXY` names the hosts it reaches
  for real (its allow-list: the built-in list above, GitHub included, and its
  accounts', harness and allowed hosts) minus any host a chosen simulator claims,
  as the boat's CLI lists them (`rystic describe --shipyard`, regional hosts
  included). The launch warns when it cannot read a simulator's claims, and,
  by flotilla's own shorter list of each simulator's hosts, when a chosen
  simulator claims one of the boat's own hosts: choosing the GitHub simulator
  sends the boat's own `git` and `gh` to it.

**A default boat cannot reach:**

- Any other website, API, webhook, paste site, or arbitrary internet host.
- Non-HTTP/HTTPS ports (including outbound SSH on port 22 or raw TCP/UDP) to
  domain entries.
- Private IP ranges or cloud metadata addresses outside the sandbox.

A boat given an account also gets the hosts that account's service answers on,
such as `api.linear.app` for a Linear API key (`flotilla account add linear`).
Set `hosts` on an account in the config to name its hosts yourself.
To add extra hosts, set `networkAllow`, `boat.networkAllow` (or
`boat.network.allow`), or `packs.<name>.networkAllow` (or
`packs.<name>.network.allow`) in the config (`flotilla pack add <name> --allow-host <host>`,
or the page's **Starter workspaces** dialog, for a pack), or pass `--allow-host <host>` /
MCP `network_allow` per launch (up to 100 entries total). Every boat launched with a
pack gets its hosts, from your machine or a home box. To give
a boat unrestricted outbound internet on purpose, choose **open** in the page's
**New boat → More options → Network** menu, click **Open network** on a running boat, or pass
`--network open` / `flotilla network <name> open`. Note that Boat binds
allow-listed sandboxes to their own sandbox ID (`403 sandbox_bound`), so a
`canLaunch` boat uses open outbound networking unless you explicitly override
it, while the child boats it launches still inherit the allow-list.

## Status

Early. Verified end to end with Claude Code and Codex boats; see
[docs/FINDINGS.md](docs/FINDINGS.md) for integration notes on Boat, Gemini,
Agent Relay, the Claude Agent SDK, and usage tracking.

```bash
npm test          # node --test, against in-memory Boat and Relay fakes
npm run typecheck
```
