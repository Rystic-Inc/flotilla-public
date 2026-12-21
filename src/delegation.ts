import { createHash } from "node:crypto";
import { z } from "zod";

// Read only control metadata before a managed stop. Do not bring task text,
// file names, checks or model-written results back into the usage ledger.
export const handoffSummary = `python3 - <<'FLOTILLA_HANDOFFS'
import json, pathlib
p = pathlib.Path.home() / ".flotilla/handoffs.jsonl"
events = {}
if p.is_file() and not p.is_symlink():
    with p.open() as src:
        for line in src:
            row = json.loads(line)
            events[row["id"]] = {k: row[k] for k in ("id","at","state","thread","actualModel","requestedModel") if k in row}
print(json.dumps(list(events.values())[-100:]))
FLOTILLA_HANDOFFS`;

const handoff = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]{1,96}$/),
  at: z.number().int().nonnegative(),
  state: z.enum(["proposed", "reserved", "running", "blocked", "finish", "abort"]),
  thread: z.string().max(160).nullish(),
  actualModel: z.string().max(200).nullish(),
  requestedModel: z.string().max(200),
});
export const handoffs = z.array(handoff).max(100);
export type Handoff = z.infer<typeof handoff>;

type Mode = "shadow" | "active";

const worker = [
  "You are the only flotilla_worker for this handoff. Senior instructions about delegating never apply to you.",
  "Before editing, run the exact handoff verification command from your Senior. If it fails or is missing, stop and report.",
  "Implement only the agreed code and tests in the named files. Run the focused check and return changed files, results and uncertainty.",
  "Stop and return to the Senior for documentation, changed scope, a new diagnosis or sensitive work.",
  "Never delegate, launch boats, manually edit the handoff ledger, publish, push, open a PR or merge.",
].join(" ");

// The Senior and Worker share a checkout and permissions. This is a coordination
// protocol, not a security boundary. Hold a reservation until the Senior has
// confirmed the writer stopped, even across a crash between reserve and spawn.
const journal = String.raw`
import fcntl, hashlib, json, os, re, sys, time
from pathlib import Path

home = Path.home().resolve()
thread = os.getenv("CODEX_THREAD_ID")

def observed_model():
    if not thread or not re.fullmatch(r"[a-zA-Z0-9_-]+", thread):
        return None
    sessions = home / ".codex/sessions"
    for file in sessions.rglob("rollout-*-" + thread + ".jsonl"):
        model = None
        with file.open() as source:
            for line in source:
                record = json.loads(line)
                payload = record.get("payload") or {}
                if record.get("type") == "turn_context":
                    model = payload.get("model")
        if model:
            return model

args = sys.argv[1:]
action = args[0] if args else "status"
path = home / ".flotilla/handoffs.jsonl"
with open(path, "a+", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW, 0o600)) as log:
    fcntl.flock(log, fcntl.LOCK_EX)
    log.seek(0)
    history = [json.loads(line) for line in log]
    last = history[-1] if history else {}
    if action == "status":
        reservation = next((row for row in history if row["id"] == last["id"]), {})
        print(json.dumps({**reservation, **last}))
        sys.exit(0)
    if len(args) < 2 or not re.fullmatch(r"[A-Za-z0-9._-]{1,96}", args[1]):
        sys.exit("Need a stable step ID")
    step = args[1]
    pending = last.get("state") in ("reserved", "running", "blocked")
    event = dict(item=item, id=step, mode=mode, requestedModel=model, at=int(time.time()))

    if mode == "active" and action in ("reserve", "verify"):
        role = home / ".codex/agents/flotilla_worker.toml"
        if role.is_symlink() or not role.is_file() or hashlib.sha256(role.read_bytes()).hexdigest() != role_hash:
            sys.exit("Worker role missing or changed")
    if thread and any(row.get("thread") == thread for row in history):
        sys.exit("A Worker cannot delegate or release a handoff")
    if action == "reserve":
        if pending or any(row["id"] == step for row in history):
            sys.exit("Existing handoff: reconcile before doing any work")
        if len(args) < 5 or any(not arg.strip() for arg in args[2:]):
            sys.exit("Need a brief, check and owned files")
        for name in args[4:]:
            if re.search(r"(?i)(^|/)(docs?|documentation|readme|changelog|contributing|license)([./]|$)|\.(mdx?|rst|adoc|txt)$", name):
                sys.exit("Documentation stays with the Senior")
        event.update(brief=args[2], check=args[3], files=args[4:], parentThread=thread,
                     state="proposed" if mode == "shadow" else "reserved")
    elif mode != "active" or not pending or last["id"] != step or last["item"] != item:
        sys.exit("No matching reservation")
    elif action == "verify":
        if last["state"] != "reserved" or thread == last.get("parentThread"):
            sys.exit("Only the new Worker thread can verify once")
        actual = observed_model()
        event.update(thread=thread, actualModel=actual, state="running" if actual == model else "blocked")
    elif action in ("finish", "abort") and len(args) == 3 and args[2].strip():
        if action == "finish" and last["state"] != "running":
            sys.exit("Cannot finish an unverified handoff")
        event.update(state=action, result=args[2], thread=last.get("thread"), actualModel=last.get("actualModel"))
    else:
        sys.exit("Invalid handoff command")
    log.write(json.dumps(event) + "\n")
    log.flush()
    os.fsync(log.fileno())
    print(json.dumps(event))
    if event["state"] == "blocked":
        sys.exit("Worker model absent or different: stop and return to Senior")
`;

function files(mode: Mode, model: string, effort: string, item: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model) || !/^[a-z]+$/.test(effort)) throw new Error("Invalid Codex Worker model or effort");
  const role = [
    'name = "flotilla_worker"',
    'description = "Only for one reserved Flotilla code and test handoff from a Senior."',
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    `developer_instructions = ${JSON.stringify(worker)}`,
    "",
  ].join("\n");
  const roleHash = createHash("sha256").update(role).digest("hex");
  const helper = `mode, model, item, role_hash = ${JSON.stringify([mode, model, item, roleHash])}\n${journal}`;
  const id = createHash("sha256").update(helper).digest("hex").slice(0, 16);
  return { role, helper, name: `handoff-${id}.py` };
}

/** Install on a new Senior boat before the first prompt. A conflict disables
 * handoffs rather than overwriting a role supplied by an image or pack. */
export function delegationScript(model: string, effort = "xhigh", mode: Mode = "active", item = ""): string {
  const { role, helper, name } = files(mode, model, effort, item);
  return String.raw`python3 - <<'FLOTILLA_DELEGATION'
import os, sys, tempfile, tomllib
from pathlib import Path

home = Path.home().resolve()
def install(path, content):
    if path.parent.resolve() != path.parent or path.is_symlink():
        sys.exit("Refusing symlink in Flotilla handoff setup")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent) as tmp:
        tmp.write(content.encode())
        tmp.flush()
        try:
            os.link(tmp.name, path)
        except FileExistsError:
            if not path.is_file() or path.read_bytes() != content.encode():
                sys.exit("Conflicting " + path.name)

${mode === "active" ? String.raw`codex = home / ".codex"
config = codex / "config.toml"
settings = tomllib.loads(config.read_text()) if config.exists() else {}
agents = settings.get("agents", {})
if agents.get("enabled") is False or settings.get("features", {}).get("multi_agent") is False:
    sys.exit("Codex subagents disabled")
role = codex / "agents/flotilla_worker.toml"
if "flotilla_worker" in agents or any(
    p != role and tomllib.loads(p.read_text()).get("name") == "flotilla_worker"
    for p in role.parent.glob("*.toml")
):
    sys.exit("Conflicting flotilla_worker role")
install(role, ${JSON.stringify(role)})` : ""}
install(home / ".flotilla/${name}", ${JSON.stringify(helper)})
FLOTILLA_DELEGATION`;
}

export function delegationRules(mode: Mode, model: string, effort = "xhigh", item = ""): string {
  const { name } = files(mode, model, effort, item);
  const command = `python3 ~/.flotilla/${name}`;
  return [
    "Senior only. Keep diagnosis, documentation (even small edits), sensitive work, unresolved decisions, broad or overlapping changes and trivial edits yourself.",
    "After diagnosis identify a meaningful, low-risk code/test step with agreed approach and exclusions, exact owned files and a falsifiable check. Workers inherit your permissions.",
    `Use H = \`${command}\`. First run H status, including on restart. Reconcile previous work and live threads before edits or retries. Never reuse a step ID or reassign files while a writer may be active.`,
    `Run H reserve STEP 'short brief and exclusions' 'focused check' FILE ... with a stable ID and no secrets. On missing support or setup failure, report why and work locally once safe. Never launch another boat for this.`,
    mode === "shadow"
      ? `Shadow only. Record the proposed ${model} handoff, never spawn a Worker or other subagent. Do the work yourself.`
      : [
          `Delegate eligible steps by default only if the named role is listed and H reserve just returned reserved. Spawn one native flotilla_worker (${model}, ${effort}) in a fresh thread with that compact brief and the command \`${command} verify STEP\` to run before editing. No substitute role or further delegation.`,
          "Wait or work independently. Check H status for the actual thread and model. If unavailable, wrong or blocked, stop it. Allow one correction on the same thread for a localized failure only.",
          "After confirming the writer stopped, review the diff, run integration checks and record H finish STEP 'result' or H abort STEP 'reason' on failure and take over locally. You own the branch, PR and final report. Include handoff ID and outcome.",
        ].join(" "),
  ].join("\n");
}
