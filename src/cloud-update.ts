// `flotilla cloud update [box]`: puts the merged flotilla on a home box and restarts its service, so the
// box runs what was merged without anyone copying code to it by hand. In order:
//   1. finds the home box (by name, or the one this machine's cloud block names) and refuses one not running;
//   2. on the box, clones flotilla's git address at the ref asked for (its default branch unless --ref)
//      into ~/.flotilla/next, installs its dependencies there, and checks that it runs. Nothing the
//      service uses is touched yet, so a failure here leaves the box as it was;
//   3. moves the running copy to ~/.flotilla/previous and the new one into its place (~/.flotilla/src,
//      where /usr/local/bin/flotilla points), names the box in its cloud.env (its pages are titled with
//      its name) when that does not yet, and restarts the service;
//   4. waits for the page to answer on the box with the new commit (`/api/version`). A turn the restart
//      cut short carries on by itself once the page is back (the page keeps its chat and resumes it);
//   5. if the page does not come back on the new commit, the previous copy goes back and the service is
//      restarted on it, and the command fails saying so.
import { CLOUD_NAME_ENV, CLOUD_SERVICE_NAME, CLOUD_SUPERVISOR_LOOP, LIVE_STATES, cloudNameLine } from "./cloud.ts";
import { listHomeBoxes, resolveHomeBox } from "./cloud-move.ts";
import { isSafeGitSource, ownSource, type Fleet } from "./fleet.ts";
import { REVISION_FILE } from "./version.ts";

const SYSTEMD = "command -v systemctl >/dev/null && systemctl list-units >/dev/null 2>&1";
// Without systemd, the supervisor loop and `flotilla ui` are found by their command lines, anchored so they
// do not match the shell running these scripts (as `flotilla cloud move` finds them).
const LOOP_PROC = "'^cloud-supervisor'";
const UI_PROC = "'^[^ ]*node [^ ]*flotilla ui --port'";
/** A git ref the box is asked to check out: a branch, a tag or a commit. */
const REF_RE = /^(?!-)[A-Za-z0-9._/-]{1,200}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export type UpdateStep = "plan" | "stage" | "switch" | "check" | "rollback";

/** The marker each step's script starts with, naming the step. */
const header = (step: UpdateStep) => `# flotilla cloud update: ${step}`;

/** Prints the commit the box runs now (its REVISION file, else its git HEAD), and with `ref` the commit the source has there. */
export function cloudUpdatePlanScript(source: string, ref?: string): string {
  return [
    header("plan"),
    "set -uo pipefail",
    `from=$(cat ~/.flotilla/src/${REVISION_FILE} 2>/dev/null || git -C ~/.flotilla/src rev-parse HEAD 2>/dev/null || true)`,
    `to=$(git ls-remote -- ${quote(source)} ${ref ? quote(ref) : "HEAD"} 2>/dev/null | head -1 | cut -f1)`,
    // A commit asked for by its id is not a ref ls-remote can find; it is the commit.
    ...(ref && /^[0-9a-f]{7,40}$/.test(ref) ? [`[ -n "$to" ] || to=${quote(ref)}`] : []),
    'printf \'FLOTILLA_UPDATE {"from":"%s","to":"%s"}\\n\' "$from" "$to"',
  ].join("\n");
}

/**
 * Clones the source at `ref` (its default branch when unset) into ~/.flotilla/next, installs its
 * dependencies, writes the commit into it, and checks that it runs. With the same commit as the running
 * copy and no `force`, it stages nothing. Prints `FLOTILLA_UPDATE {from, to, same}` last.
 */
export function cloudUpdateStageScript(source: string, ref?: string, force = false): string {
  return [
    header("stage"),
    "set -euo pipefail",
    "mkdir -p ~/.flotilla",
    `from=$(cat ~/.flotilla/src/${REVISION_FILE} 2>/dev/null || git -C ~/.flotilla/src rev-parse HEAD 2>/dev/null || true)`,
    "rm -rf ~/.flotilla/next",
    `git clone --quiet -- ${quote(source)} ~/.flotilla/next`,
    "cd ~/.flotilla/next",
    ...(ref ? [`git checkout --quiet ${quote(ref)} 2>/dev/null || { git fetch --quiet origin ${quote(ref)} && git checkout --quiet FETCH_HEAD; }`] : []),
    "to=$(git rev-parse HEAD)",
    `if [ "$to" = "$from" ] && [ ${force ? "1" : "0"} = 0 ]; then`,
    "  cd ~ && rm -rf ~/.flotilla/next",
    '  printf \'FLOTILLA_UPDATE {"from":"%s","to":"%s","same":true}\\n\' "$from" "$to"',
    "  exit 0",
    "fi",
    "if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund --silent; else npm install --omit=dev --no-audit --no-fund --silent; fi",
    `printf '%s\\n' "$to" > ${REVISION_FILE}`,
    "chmod +x bin/flotilla.mjs",
    "node bin/flotilla.mjs help >/dev/null",
    'printf \'FLOTILLA_UPDATE {"from":"%s","to":"%s"}\\n\' "$from" "$to"',
  ].join("\n");
}

/** Restarts flotilla's service: with systemd, and waits until it is active; without, the supervisor loop starts the page again. */
function restartLines(): string[] {
  const S = CLOUD_SERVICE_NAME;
  return [
    `if ${SYSTEMD}; then`,
    `  sudo systemctl restart ${S}`,
    `  for _ in $(seq 1 30); do if systemctl is-active --quiet ${S}; then break; fi; sleep 1; done`,
    `  systemctl is-active --quiet ${S} || { systemctl status ${S} --no-pager 2>&1 | tail -n 15 >&2; exit 1; }`,
    "else",
    // The loop starts the page again once it ends; with no loop running, one is started.
    `  pkill -f ${UI_PROC} 2>/dev/null || true`,
    `  pgrep -f ${LOOP_PROC} >/dev/null 2>&1 || ${CLOUD_SUPERVISOR_LOOP}`,
    "fi",
  ];
}

/** Makes `flotilla` on the box's PATH the copy in ~/.flotilla/src, which the service runs. */
const linkLines = [
  'case "$(readlink -f "$(command -v flotilla 2>/dev/null)" 2>/dev/null)" in',
  '  "$HOME/.flotilla/src/"*) ;;',
  '  *) sudo ln -sf "$HOME/.flotilla/src/bin/flotilla.mjs" /usr/local/bin/flotilla ;;',
  "esac",
];

/**
 * Names the box in its cloud.env (`export FLOTILLA_CLOUD_NAME=<name>`), so the page the restart starts titles its
 * tabs with the box's name. A box set up before its pages were titled so has no such line; one that has another
 * name's has it replaced.
 */
function nameLines(name: string | undefined): string[] {
  const line = cloudNameLine(name);
  if (!line) return [];
  const env = "~/.config/flotilla/cloud.env";
  return [
    `if [ -f ${env} ] && ! grep -qsx ${quote(line)} ${env}; then`,
    `  sed -i '/^export ${CLOUD_NAME_ENV}=/d' ${env}`,
    `  if [ -n "$(tail -c1 ${env})" ]; then echo >> ${env}; fi`,
    `  printf '%s\\n' ${quote(line)} >> ${env}`,
    "fi",
  ];
}

/**
 * Puts the staged copy in place of the running one, keeping the running one as ~/.flotilla/previous, and restarts
 * the service; with the box's name, names the box in its cloud.env first.
 */
export function cloudUpdateSwitchScript(name?: string): string {
  return [
    header("switch"),
    "set -euo pipefail",
    '[ -f ~/.flotilla/next/bin/flotilla.mjs ] || { echo "nothing is staged in ~/.flotilla/next" >&2; exit 1; }',
    "rm -rf ~/.flotilla/previous",
    "if [ -e ~/.flotilla/src ]; then mv ~/.flotilla/src ~/.flotilla/previous; fi",
    "mv ~/.flotilla/next ~/.flotilla/src",
    ...linkLines,
    ...nameLines(name),
    ...restartLines(),
    "echo switched",
  ].join("\n");
}

/** Puts the previous copy back (the new one goes to ~/.flotilla/failed) and restarts the service on it. */
export function cloudUpdateRollbackScript(): string {
  return [
    header("rollback"),
    "set -euo pipefail",
    '[ -d ~/.flotilla/previous ] || { echo "there is no previous copy in ~/.flotilla/previous to go back to" >&2; exit 1; }',
    "rm -rf ~/.flotilla/failed",
    "if [ -e ~/.flotilla/src ]; then mv ~/.flotilla/src ~/.flotilla/failed; fi",
    "mv ~/.flotilla/previous ~/.flotilla/src",
    ...linkLines,
    ...restartLines(),
    "echo rolled-back",
  ].join("\n");
}

/**
 * Asks the page on the box itself (its own port, with its own access token) until it answers, and with
 * `want` until it runs that commit, for at most `seconds`. Prints `FLOTILLA_UPDATE {commit, busy}`:
 * the commit it runs (when it says) and the coordinators with a turn running.
 */
export function cloudUpdateCheckScript(want: string | undefined, seconds: number): string {
  const program = [
    'const fs=require("fs"),h=process.env.HOME,want=process.env.FLOTILLA_WANT||"",until=Date.now()+(Number(process.env.FLOTILLA_WAIT)||60)*1000;',
    'const read=(p)=>{try{return fs.readFileSync(h+p,"utf8")}catch{return ""}};',
    "const port=(/FLOTILLA_PORT=['\"]?(\\d+)/.exec(read(\"/.config/flotilla/cloud.env\"))||[])[1]||\"4517\";",
    'const tok=read("/.config/flotilla/secrets/cloud.auth").trim(),H=tok?{authorization:"Bearer "+tok}:{};',
    "const get=async(p)=>{const r=await fetch(`http://127.0.0.1:${port}${p}`,{headers:H,signal:AbortSignal.timeout(5000)});return r.ok?r.json():undefined};",
    "(async()=>{let last=\"the page did not answer\";for(;;){try{const c=await get(\"/api/coordinators\");",
    "if(c){const v=(await get(\"/api/version\").catch(()=>undefined))||{};const out={commit:v.commit||null,busy:(c.coordinators||[]).filter((x)=>x.busy).map((x)=>x.name)};",
    'if(!want||out.commit===want){console.log("FLOTILLA_UPDATE "+JSON.stringify(out));return}last="the page runs "+(out.commit||"a flotilla that does not say its commit")}}catch(e){last=String(e&&e.message||e)}',
    'if(Date.now()>until){console.log("FLOTILLA_UPDATE "+JSON.stringify({error:last}));process.exit(1)}await new Promise((r)=>setTimeout(r,1000))}})();',
  ].join("");
  const b64 = Buffer.from(program, "utf8").toString("base64");
  return [header("check"), `printf '%s' '${b64}' | base64 -d | FLOTILLA_WANT=${quote(want ?? "")} FLOTILLA_WAIT=${Math.max(1, Math.round(seconds))} node -`].join("\n");
}

/** The JSON a step printed after `FLOTILLA_UPDATE`, from its last such line. */
function stepJson<T>(out: string, what: string): T {
  const line = out.split("\n").reverse().find((l) => l.startsWith("FLOTILLA_UPDATE "));
  if (!line) throw new Error(`${what} printed nothing to read: ${tailOf(out)}`);
  return JSON.parse(line.slice("FLOTILLA_UPDATE ".length)) as T;
}

const tailOf = (s: string) => s.trim().split("\n").slice(-5).join(" | ").slice(-500) || "no output";

export interface CloudUpdateOptions {
  /** The branch, tag or commit to put on the box; the source's default branch when unset. */
  ref?: string;
  /** Flotilla's git address; the config's boat.source, else this checkout's origin, when unset. */
  source?: string;
  /** Says what it would do and changes nothing. */
  dryRun?: boolean;
  /** Installs and restarts even when the box already runs that commit. */
  force?: boolean;
  log?: (line: string) => void;
  /** How long the page has to come back after the restart (default 120 s). */
  healthSeconds?: number;
  /** Which git addresses may be cloned; tests let a local path through. */
  acceptSource?: (source: string) => boolean;
}

export interface CloudUpdateResult {
  box: { name: string; sandboxId: string };
  source: string;
  ref: string;
  /** The commit the box ran before, when it said. */
  from?: string;
  /** The commit it runs after (for a dry run, the commit it would run, when the source said). */
  to?: string;
  action: "updated" | "unchanged" | "planned";
  /** Coordinators that had a turn running before the restart, and those running one once the page was back (carried on). */
  busy?: { before: string[]; after: string[] };
  warnings: string[];
}

/** The lines `flotilla cloud update` prints about what it did. */
export function cloudUpdateReport(r: CloudUpdateResult): string[] {
  const short = (c?: string) => (c ? c.slice(0, 12) : "an unknown commit");
  const head =
    r.action === "planned"
      ? `would update home box ${r.box.name} (${r.box.sandboxId}) from ${short(r.from)} to ${short(r.to)} (${r.source} ${r.ref}); nothing was changed`
      : r.action === "unchanged"
        ? `home box ${r.box.name} (${r.box.sandboxId}) already runs ${short(r.to)} (${r.source} ${r.ref}); nothing to do (--force installs it again)`
        : `updated home box ${r.box.name} (${r.box.sandboxId}) from ${short(r.from)} to ${short(r.to)} (${r.source} ${r.ref})`;
  const lines = [head];
  if (r.busy && r.action === "updated") {
    const { before, after } = r.busy;
    lines.push(
      before.length
        ? `  turns:    ${before.join(", ")} ${before.length === 1 ? "was" : "were"} working at the restart; ${after.length ? `${after.join(", ")} carried on once the page was back` : "their turns carried on and have ended"}`
        : "  turns:    no coordinator was working at the restart",
    );
    lines.push("  previous: kept on the box in ~/.flotilla/previous");
  }
  return lines;
}

/** Puts the merged flotilla on a home box and restarts its service on it; see the top of this file. */
export async function cloudUpdate(fleet: Fleet, boxRef: string | undefined, opts: CloudUpdateOptions = {}): Promise<CloudUpdateResult> {
  const log = opts.log ?? (() => {});
  const config = fleet.config;
  const warnings: string[] = [];
  const name = boxRef ?? config.cloud?.sandboxId ?? config.cloud?.name;
  if (!name) throw new Error("no home box is configured here: name one (`flotilla cloud update <name>`), or run `flotilla cloud up` first");
  const box = resolveHomeBox(await listHomeBoxes(fleet), name, config.boat.namePrefix);
  const id = box.sandbox.id;
  if (!LIVE_STATES.has(box.sandbox.state)) {
    throw new Error(`home box ${box.name} (${id}) is ${box.sandbox.state}; it must be running to update it (resume it with \`flotilla cloud up\` or \`boat resume ${id}\`)`);
  }
  const source = opts.source ?? config.boat.source ?? ownSource().source;
  if (!source) throw new Error("no git address to take flotilla from: pass --source <https git url>, or set boat.source in the config");
  if (!(opts.acceptSource ?? isSafeGitSource)(source)) throw new Error(`flotilla's git address ${JSON.stringify(source)} must be an https:// or git@host:path address`);
  if (opts.ref !== undefined && !REF_RE.test(opts.ref)) throw new Error(`--ref ${JSON.stringify(opts.ref)} must be a branch, tag or commit name`);
  const ref = opts.ref ?? "its default branch";
  const result = (r: Partial<CloudUpdateResult> & Pick<CloudUpdateResult, "action">): CloudUpdateResult => ({ box: { name: box.name, sandboxId: id }, source, ref, ...r, warnings });

  const exec = async (script: string, seconds: number) => fleet.boat.exec(id, script, seconds);

  if (opts.dryRun) {
    const r = await exec(cloudUpdatePlanScript(source, opts.ref), 60);
    const plan = stepJson<{ from: string; to: string }>(r.stdout, `reading what ${box.name} runs`);
    if (!plan.to) warnings.push(`${source} did not say which commit ${ref} is (the box may not reach it)`);
    return result({ action: "planned", ...(plan.from ? { from: plan.from } : {}), ...(plan.to ? { to: plan.to } : {}) });
  }

  log(`Installing flotilla ${ref} from ${source} on ${box.name} (${id}) beside the running copy...`);
  const staged = await fleet.runScript(id, cloudUpdateStageScript(source, opts.ref, opts.force), 900);
  if (staged.exitCode !== 0) throw new Error(`could not install flotilla ${ref} on ${box.name}; the running copy is untouched: ${tailOf(staged.tail)}`);
  const stage = stepJson<{ from: string; to: string; same?: boolean }>(staged.tail, `installing on ${box.name}`);
  if (!COMMIT_RE.test(stage.to)) throw new Error(`installing on ${box.name} did not say which commit it installed: ${tailOf(staged.tail)}`);
  if (stage.same) return result({ action: "unchanged", from: stage.from, to: stage.to });

  // Which coordinators are mid-turn now, to say after the restart which carried on.
  const before = await exec(cloudUpdateCheckScript(undefined, 10), 60).then(
    (r) => stepJson<{ busy?: string[] }>(r.stdout, "asking the page").busy ?? [],
    (e) => (warnings.push(`could not ask the page which coordinators were working before the restart: ${(e as Error).message}`), [] as string[]),
  );
  log(`Restarting flotilla on ${box.name} on ${stage.to.slice(0, 12)}${before.length ? `; ${before.join(", ")} ${before.length === 1 ? "is" : "are"} mid-turn and carry on once it is back` : ""}...`);
  const switched = await exec(cloudUpdateSwitchScript(box.name), 120);
  const seconds = opts.healthSeconds ?? 120;
  let failure: string | undefined;
  let after: string[] = [];
  if (switched.exitCode !== 0) failure = `the restart failed: ${tailOf(switched.stderr || switched.stdout)}`;
  else {
    log(`Waiting for the page on ${box.name} to come back on ${stage.to.slice(0, 12)}...`);
    const checked = await exec(cloudUpdateCheckScript(stage.to, seconds), seconds + 60);
    const got = (() => {
      try {
        return stepJson<{ commit?: string | null; busy?: string[]; error?: string }>(checked.stdout, "asking the page");
      } catch (e) {
        return { error: (e as Error).message };
      }
    })();
    if (checked.exitCode !== 0 || got.error) failure = `the page did not come back on ${stage.to.slice(0, 12)} within ${seconds}s (${got.error ?? tailOf(checked.stderr || checked.stdout)})`;
    else after = got.busy ?? [];
  }
  if (failure) {
    log(`${failure}; going back to ${stage.from ? stage.from.slice(0, 12) : "the previous copy"}...`);
    const back = await exec(cloudUpdateRollbackScript(), 120).catch((e) => ({ exitCode: -1, stdout: "", stderr: (e as Error).message }));
    if (back.exitCode !== 0) {
      throw new Error(`${failure}, and going back failed too (${tailOf(back.stderr || back.stdout)}); the previous copy is in ~/.flotilla/previous on ${box.name}: \`boat ssh ${id}\` and look at \`systemctl status ${CLOUD_SERVICE_NAME}\``);
    }
    throw new Error(`${failure}; ${box.name} went back to ${stage.from ? stage.from.slice(0, 12) : "the previous copy"} and runs it again (the new copy is kept in ~/.flotilla/failed)`);
  }
  return result({ action: "updated", ...(stage.from ? { from: stage.from } : {}), to: stage.to, busy: { before, after } });
}
