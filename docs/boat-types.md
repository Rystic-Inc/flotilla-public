# Boat types

**Settings → Boat types** controls new assignments. Existing boats keep their launch settings. A typed launch uses the selected agent preset, effort and authorized account. Service accounts and pack restrictions still apply. Check availability in Settings. Missing accounts do not grant access to another account. Configure the types in the UI or use this example in the launcher's existing config.

```json
{
  "boatTypes": {
    "senior": { "agent": "codex", "model": "gpt-6.3-astra", "effort": "xhigh" },
    "worker": { "agent": "codex", "model": "gpt-6.2-sol", "effort": "xhigh" },
    "scientist": { "agent": "claude", "model": "claude-fable-5-2", "effort": "xhigh" }
  },
  "routing": {
    "mode": "shadow",
    "workerTrialPercent": 50,
    "seniorDelegation": { "mode": "off", "maxConcurrentWorkers": 1 }
  }
}
```

Type settings merge independently. A row can specify an existing model `account` by name. An alternative model can omit effort to use the normal preset or harness behavior. Running cloud coordinators need a version that supports routing. Save settings on the page that manages the fleet. New homes and launchers inherit the policy, and saving on the page sends the settings to active cloud coordinators. Retry any missed updates. A disconnected coordinator keeps its last copy.

## Choosing a route

| Routing mode | Launch behavior |
| --- | --- |
| Off | Default. Use ordinary custom selectors or an explicit named type. No automatic delegation. |
| Shadow | Pass the usual selectors and an assessment. Record the suggestion while retaining the original launch. No automatic delegation. |
| Trial | Split eligible Worker assignments between Worker and Senior by a stable hash. Other automatic assignments use their suggested type. |
| Auto | Use the suggested type on every eligible launch. |

Use `--boat-type` in the CLI, `boat_type` in `fleet_launch` and each `fleet_launch_many` entry, and `boatType` on the page API. Valid values are `worker`, `senior`, `scientist` and `auto`. Keep machine sizing in `type`. Choose either a named type or custom agent, model, harness and effort. In Trial or Auto omit all custom selectors for automatic decisions. Explicit selectors preserve model pins. A coordinator sandbox itself stays on its configured model. An unavailable automatic choice falls back to an authorized Senior when possible. An unavailable explicit type fails before provisioning.

For a manual automatic launch supply `--assessment assessment.json`. Coordinators supply the same object on `work_add` or a launch without a recorded item. This example describes a bounded implementation task.

```json
{
  "deliverable": "implementation",
  "documentation": false,
  "approach": "Use the existing argument parser and reject an empty value",
  "scope": "Parser and its unit tests",
  "check": "Run the parser suite including an empty argument case",
  "risk": "low",
  "openDecision": false
}
```

Use `implementation`, `run`, `documentation`, `plan`, `deep_research` or `other` for the deliverable. Mark `documentation` true if the task includes writing docs. A Senior retains those edits even when the implementation is delegated. Reading reference material alone does not require documentation ownership. Ordinary planning during implementation stays with the owner. Scientists handle substantive planning and evidence synthesis without any quota. A Worker must meet every condition in the example, including an explicit low risk and closed decisions. Otherwise the coordinator should leave uncertainty with a Senior.

The work tree shows suggestions and the chosen route. The work store records the original assignment before provisioning and attaches sandbox IDs to attempts. Reuse the same item for a follow-up. After a changed diagnosis, expanded scope, new documentation requirements or a second failed check, stop the previous writer, preserve the patch and failing command, and pass `escalate: true` on the same item (`--item <id> --escalate` in the CLI). A new Senior continues the PR when launched via the coordinator's tools. Infrastructure trouble alone does not call for escalation.

## Senior delegation

**Senior delegation defaults to Off**, even when routing is set to Trial or Auto. Leave `routing.seniorDelegation.mode` set to `"off"` to route whole assignments without provisioning a Worker role on Senior boats.

In Trial or Auto routing, choose the separate Senior delegation mode. Shadow asks a Senior to log proposed handoffs and do the implementation locally. Trial splits Seniors 50/50 by item independently of the standalone trial. Auto asks the Senior to delegate each eligible step. Standalone Worker controls, Worker recoveries, documentation-only jobs and custom model pins are excluded. For an ad hoc launch without a work item, Flotilla uses the initial boat name for allocation.

An eligible Senior gets one native Codex role, `flotilla_worker`, using the Worker model and effort. This requires Codex on both sides, a usable account on the Senior, and a harness that supports custom agents. The child inherits its parent's permissions. File ownership and a single active writer are coordination rules. Use a separate environment for work needing different permissions. No child sandbox is started by delegation.

The Senior names the scope, exclusions, check and files. The boat-local helper reserves the handoff, checks the child thread's recorded model before edits, and keeps state in `~/.flotilla/handoffs.jsonl`. The Senior reviews the diff, owns the final PR, and may request one correction before taking over. A missing role, incompatible account or failed verification directs the Senior to work locally. This protocol relies on the agents following instructions. Reconcile reservations before resuming a task. The journal lives on the disposable boat. Usage includes identified native requests in the parent sandbox, with response IDs deduplicated across transcripts where available.

Before a managed stop with the usage tracker running, Flotilla attempts to save the last state for up to 100 handoffs in the usage ledger. It keeps IDs, time, thread, state and model names. Abrupt expiry or an unreadable journal can leave the summary missing. Use `routing report --json` to inspect it.

## Replay and measurement

```sh
flotilla routing replay --home ~/.config/flotilla --json
flotilla routing replay --home ~/.config/flotilla --briefs > private-briefs.json
flotilla routing replay --annotations annotations.json --json
flotilla routing replay --input cases.json --json
flotilla routing report --json
```

Replay reads the first nonempty launch task per work item, falling back to coordinator and boat name. It reports omissions, duplicate launches, routing reasons and counts. The default export uses digests. **Keep the optional `--briefs` output private.** It contains the original task text. The tool never executes a task or calls a model. It uses the original assessment where available. Unassessed automatic work defaults to Senior. Existing explicit selections count separately.

For old launches, give a reviewer only the original brief and contemporaneous constraints. Supply an annotations object keyed by the digest in the export, with a value such as `{"assessment":{"deliverable":"documentation"},"manual":false}`. Use `manual: false` to replace a historical operational selector with a hypothetical automatic decision. Preserve actual user overrides with `manual: true`. A standalone input file is an array of the same objects with an added unique `id` field. An independent `expected` type enables agreement and missed or unsafe Worker counts. Labels derived from the rule itself cannot measure accuracy.

Report reads the local work and usage stores, optionally from `--home`. It groups model list-price estimates by original trial assignment, including metered retries and failed attempts. It never adds proxy billing on top of token estimates. The denominator counts items with a merged PR and no open PR. Missing observations, incomplete pricing or absent merges suppress the per-merge figure. Use the matching work and usage stores from one launcher. Review orphaned launches, non-PR work, coordinator costs, quality, regressions and latency separately. A replay alone cannot measure counterfactual model success or realized savings.
