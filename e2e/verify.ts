#!/usr/bin/env node
// End-to-end tree check: `npm run verify:e2e -- --run <name> --repo <owner/name>`.
// Drives flotilla on real Boat, records GitHub and Boat as the truth, snapshots
// /api/tree, checks one against the other and writes one HTML proof report.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { accuracy, judgeKeys, keyScan, parseReply, scanSalt, scoreReadability, timing, verdict, type KeyScan } from "./lib/checks.ts";
import { createBaseBranch, ensureSampleRepo, EventLog, exportTreeHtml, FlotillaServer, ghDecoyPr, ghDraft, ghLabel, ghPr, ghReview, ghStatus, githubFile, judgeUnpushed, launchAtUnpushedCommit, linearTitle, REPO_ROOT, runConfig, sleep } from "./lib/driver.ts";
import { DEFAULT_ENV_FILE, loadEnvFile, scrub } from "./lib/env.ts";
import { askReadability } from "./lib/readability.ts";
import { startRecording } from "./lib/record.ts";
import { renderReport, summaryLine } from "./lib/report.ts";
import { READY_ALLOWED_HOST, READY_BLOCKED_HOST, RUNS, type ReadyFacts, type RunContext } from "./lib/runs.ts";
import { startSnapshotter } from "./lib/snapshot.ts";
import { boatDelete, boatExec, boatMachineUsd, boatRevokeKey, GONE, isAlive, readBoat, readBoatRetrying, readGitHub, readTruth, startRecorder, type BoatOpts, type RecorderOpts } from "./lib/truth.ts";
import type { ReadabilityAnswer, RunCheck, RunResult, Spend, TruthReading, TruthSandbox } from "./lib/types.ts";

const HELP = `npm run verify:e2e -- --run <${Object.keys(RUNS).join("|")}> --repo <owner/name> [options]

  --run <name>              which run (see e2e/README.md)
  --repo <owner/name>       sample repo (required; created if missing)
  --out <dir>               where runs are written (default e2e-runs/)
  --port <n>                port for the run's flotilla page (default: a free one from 45170)
  --worker-model <id>       model for boats (default haiku-5-5)
  --coordinator-model <id>  model for the coordinator (default claude-haiku-5-5)
  --readability-model <id>  model for the readability agent (default claude-haiku-5-5)
  --max-usd <n>             end the run when flotilla's model estimate passes this (default 10)
  --env-file <path>         NAME=value keys (default ~/.config/flotilla/e2e.env)
  --network <open|allow>    boats' outbound network (default open: flotilla's allow-list needs a
                            Boat key with network.write, which the run's key may not have)
  --ai-proxy <on|off>       route boats' model keys through Boat's AI proxy and let flotilla mint
                            launch-scoped keys (default off: needs a personal Boat admin key; an
                            organization key cannot configure the proxy). The delegation run is
                            strict and needs it, and E2E_BOAT_GITHUB_TOKEN too
  --linear-issue <id>       the Linear issue the ready run's boat reads (default E2E_LINEAR_ISSUE); the
                            ready run also needs LINEAR_API_KEY, which its boats get through the pack
  --no-record               skip the screen recording
  --cleanup <prefix>        only delete every Boat sandbox whose name starts with <prefix>, then exit
  --rerender <dir>          only rebuild report.html from <dir>/result.json, then exit
  --recheck <dir>           re-score a finished run's recorded data with the current checks (no Boat,
                            no spend), rewrite its result.json and report.html, then exit

Needs BOAT_E2E_API_KEY or BOAT_API_KEY, ANTHROPIC_API_KEY and GH_TOKEN (or GITHUB_TOKEN).
BOAT_E2E_API_KEY, when set, is the run's Boat key (an admin key for harness runs: it lets
flotilla turn on Boat's AI proxy and mint launch-scoped keys, so delegation works in strict
launch mode); BOAT_API_KEY is the fallback, with model keys passed to boats directly. Boats get
E2E_BOAT_GITHUB_TOKEN when it is set (a fine-grained token for the sample repo),
else GH_TOKEN.`;

const { values } = parseArgs({
  options: {
    run: { type: "string" },
    repo: { type: "string" },
    out: { type: "string", default: join(REPO_ROOT, "e2e-runs") },
    port: { type: "string" },
    "worker-model": { type: "string", default: "haiku-5-5" },
    "coordinator-model": { type: "string", default: "claude-haiku-5-5" },
    "readability-model": { type: "string", default: "claude-haiku-5-5" },
    "max-usd": { type: "string", default: "10" },
    "env-file": { type: "string", default: DEFAULT_ENV_FILE },
    "no-record": { type: "boolean", default: false },
    network: { type: "string", default: "open" },
    "linear-issue": { type: "string" },
    "ai-proxy": { type: "string", default: "off" },
    cleanup: { type: "string" },
    rerender: { type: "string" },
    recheck: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  process.stdout.write(HELP + "\n");
  process.exit(0);
}

if (values.recheck) {
  const dir = resolve(values.recheck);
  const r = JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as RunResult;
  const finalTruth = [...r.truth].sort((a, b) => b.at - a.at)[0];
  // A run recorded before the final reading carried PR files: read them now (free, GitHub only).
  loadEnvFile(values["env-file"]);
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (finalTruth && token && finalTruth.github.prs.some((p) => !p.files)) {
    try {
      const withFiles = await readGitHub({ token, repo: r.repo, base: r.baseBranch, withFiles: true });
      for (const p of finalTruth.github.prs) p.files = withFiles.find((x) => x.number === p.number)?.files ?? p.files;
    } catch (e) {
      process.stderr.write(`could not read PR files from GitHub: ${(e as Error).message}\n`);
    }
  }
  r.mismatches = accuracy(r.snapshots, r.truth);
  r.timing = timing(r.snapshots, r.truth, r.events);
  const replyFile = join(dir, "readability-reply.txt");
  if (existsSync(replyFile) && finalTruth && RUNS[r.run]) {
    const reply = parseReply(readFileSync(replyFile, "utf8"));
    if (reply) r.readability = scoreReadability(reply, finalTruth, RUNS[r.run].expect);
  }
  const v = verdict({ snapshots: r.snapshots, mismatches: r.mismatches, timing: r.timing, readability: r.readability, readabilityNote: r.readabilityNote, events: r.events, truth: r.truth, checks: r.checks });
  if (v.pass && r.leftoverSandboxes.length) Object.assign(v, { pass: false, reason: `sandboxes not confirmed gone: ${r.leftoverSandboxes.join("; ")}` });
  Object.assign(r, v);
  r.summary = `${summaryLine(r)} · rechecked`;
  writeFileSync(join(dir, "result.json"), JSON.stringify(r, null, 2));
  if (r.recording?.file && existsSync(r.recording.file)) r.recording.dataUri = `data:video/webm;base64,${readFileSync(r.recording.file).toString("base64")}`;
  writeFileSync(join(dir, "report.html"), renderReport(r));
  process.stdout.write(`${r.summary}\nreport: ${join(dir, "report.html")}\n`);
  process.exit(r.pass ? 0 : 1);
}

if (values.rerender) {
  const dir = resolve(values.rerender);
  const r = JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as RunResult;
  if (r.recording?.file && existsSync(r.recording.file)) r.recording.dataUri = `data:video/webm;base64,${readFileSync(r.recording.file).toString("base64")}`;
  writeFileSync(join(dir, "report.html"), renderReport(r));
  process.stdout.write(`${join(dir, "report.html")}\n`);
  process.exit(0);
}

loadEnvFile(values["env-file"]);
const env = process.env;
// The run's Boat key: the harness's own admin key when set, else the default one. Only its name is ever written down.
const adminKey = Boolean(env.BOAT_E2E_API_KEY);
const boatKey = env.BOAT_E2E_API_KEY || env.BOAT_API_KEY;
const boatKeyName = adminKey ? "BOAT_E2E_API_KEY" : "BOAT_API_KEY";
// Boat's AI proxy, and with it launch-scoped keys, needs a personal Boat admin key: say so with --ai-proxy on.
const aiProxyOn = values["ai-proxy"] === "on";

if (values.cleanup) {
  if (!boatKey) throw new Error("neither BOAT_E2E_API_KEY nor BOAT_API_KEY is set");
  // Only a whole run prefix: the account is shared, so a shorter one could match other people's boats.
  if (!/^flt-e2e-[0-9a-f]{6}-$/.test(values.cleanup)) throw new Error("--cleanup takes one run's whole prefix, like flt-e2e-1a2b3c- (it is in the report and driver.jsonl)");
  const boat: BoatOpts = { apiKey: boatKey, namePrefix: values.cleanup };
  for (const s of await readBoat(boat)) {
    const d = await boatDelete(boat, s.id);
    process.stdout.write(`${s.name} (${s.id}, ${s.state}): ${d.ok ? "deleted" : `delete failed ${d.status}`}\n`);
  }
  process.exit(0);
}

const runName = values.run;
if (!runName || !RUNS[runName]) {
  process.stderr.write(`${HELP}\n`);
  process.exit(2);
}
const script = RUNS[runName];
if (!values.repo || !/^[\w.-]+\/[\w.-]+$/.test(values.repo)) {
  process.stderr.write(`--repo <owner/name> is required: a throwaway private repo the harness may create and write to.\n\n${HELP}\n`);
  process.exit(2);
}

const git = (...a: string[]) => {
  try {
    return execFileSync("git", a, { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
};
const ref = git("rev-parse", "--abbrev-ref", "HEAD");
const commit = git("rev-parse", "HEAD");
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
const id = `${runName}-${stamp}-${randomBytes(2).toString("hex")}`;
const namePrefix = `flt-e2e-${randomBytes(3).toString("hex")}-`;
const baseBranch = `run/${id}`;
const runDir = resolve(values.out, id);
const home = join(runDir, "home");
mkdirSync(join(home, ".config", "flotilla"), { recursive: true });
const log = new EventLog(join(runDir, "driver.jsonl"));
const warnings: string[] = [];
const startedAt = Date.now();
const repo: string = values.repo;
const rerun = `npm run verify:e2e -- --run ${runName} --repo ${repo}   # in a flotilla checkout of ${ref} (${commit.slice(0, 7)}), with ${boatKeyName}, ANTHROPIC_API_KEY and GH_TOKEN in the environment or ~/.config/flotilla/e2e.env`;

log.add("run-start", `${script.title} · run ${id} · flotilla ${ref} @ ${commit.slice(0, 7)} · boat prefix ${namePrefix} · base ${repo}@${baseBranch}`);

const missing = ["ANTHROPIC_API_KEY"].filter((k) => !env[k]);
if (!boatKey) missing.push("BOAT_E2E_API_KEY or BOAT_API_KEY");
const ghToken = env.GH_TOKEN || env.GITHUB_TOKEN;
if (!ghToken) missing.push("GH_TOKEN");
const boatGhToken = env.E2E_BOAT_GITHUB_TOKEN || ghToken;
// A strict run gives boats nothing but launch-scoped keys, proxied model keys and a GitHub token limited to the sample repo.
if (script.strict && !aiProxyOn) missing.push("--ai-proxy on (a strict run keeps model keys behind Boat's AI proxy; it needs a personal Boat admin key)");
if (script.strict && !env.E2E_BOAT_GITHUB_TOKEN) missing.push(`E2E_BOAT_GITHUB_TOKEN (a strict run's boats get only a fine-grained GitHub token limited to ${repo})`);
// A run that checks what boats can reach runs on flotilla's allow-list whatever --network says.
const network: "allow" | "open" = script.config?.allowList || values.network === "allow" ? "allow" : "open";
if (network !== "allow") warnings.push("Boats ran with open outbound network (--network open), since flotilla's allow-list needs a Boat key with network.write.");
else if (script.config?.allowList && values.network !== "allow") warnings.push(`This run checks what its boats can reach, so they ran on flotilla's allow-list (needs a Boat key with network.write) although --network was ${values.network}.`);
const ttlSeconds = script.config?.ttlSeconds ?? 3600;
// The ready run: a person for its boats, Linear for its pack, and the issue's title read here, from outside flotilla.
const linearIssue = values["linear-issue"] || env.E2E_LINEAR_ISSUE;
const person = script.config?.ready ? `${namePrefix.replace(/-$/, "")}@example.com` : undefined;
if (script.config?.ready) {
  if (!env.LINEAR_API_KEY) missing.push("LINEAR_API_KEY");
  if (!linearIssue) missing.push("--linear-issue (or E2E_LINEAR_ISSUE)");
}
warnings.push(
  `Boat key: ${boatKeyName}. ` +
    (aiProxyOn
      ? "Boat's AI proxy is on (--ai-proxy on): boats hold placeholders, not model keys, and boats that may launch get launch-scoped keys (strict launch mode). Boat charges $1/day plus $1 per 1,000 proxied requests for the proxy."
      : "Boat's AI proxy is off (--ai-proxy off): model keys go to boats directly, and in strict launch mode a boat that may launch starts as a plain boat."),
);
if (!env.E2E_BOAT_GITHUB_TOKEN) warnings.push("Boats were given GH_TOKEN, the run's own GitHub login. Set E2E_BOAT_GITHUB_TOKEN to a fine-grained token scoped to the sample repo to give them less.");

const boatOpts: BoatOpts | null = boatKey ? { apiKey: boatKey, namePrefix } : null;
const recorderOpts: RecorderOpts = {
  github: { token: ghToken ?? "", repo, base: baseBranch },
  boat: boatOpts,
};

const serverEnv: NodeJS.ProcessEnv = {
  PATH: env.PATH,
  LANG: env.LANG ?? "C.UTF-8",
  HOME: home,
  FLOTILLA_CONFIG: join(home, ".config", "flotilla", "config.json"),
  FLOTILLA_AUDIT_DIR: join(runDir, "audit"),
  // The flotilla server reads its Boat key as BOAT_API_KEY (runConfig's fromEnv): it gets the run's key.
  BOAT_API_KEY: boatKey,
  ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
  FLOTILLA_E2E_GH_TOKEN: boatGhToken,
  ...(script.config?.ready && env.LINEAR_API_KEY ? { FLOTILLA_E2E_LINEAR_KEY: env.LINEAR_API_KEY } : {}),
};
writeFileSync(
  serverEnv.FLOTILLA_CONFIG!,
  JSON.stringify(
    runConfig({
      namePrefix,
      repo,
      workerModel: values["worker-model"]!,
      coordinatorModel: values["coordinator-model"]!,
      githubEnv: "FLOTILLA_E2E_GH_TOKEN",
      maxBoats: 4,
      ttlSeconds,
      canLaunch: Boolean(script.canLaunch),
      dailyUsd: Number(values["max-usd"]),
      network,
      aiProxy: aiProxyOn,
      ...(script.config?.ready
        ? { person, linearEnv: "FLOTILLA_E2E_LINEAR_KEY", packHosts: [READY_ALLOWED_HOST], maxLifetimeSeconds: 2 * 3600 }
        : {}),
    }),
    null,
    2,
  ),
);

async function freePort(from: number): Promise<number> {
  const net = await import("node:net");
  for (let p = from; p < from + 200; p++) {
    const ok = await new Promise<boolean>((res) => {
      const s = net.createServer().once("error", () => res(false)).once("listening", () => s.close(() => res(true)));
      s.listen(p, "127.0.0.1");
    });
    if (ok) return p;
  }
  throw new Error("no free port");
}

const server = new FlotillaServer(values.port ? Number(values.port) : await freePort(45170), serverEnv, runDir);

// The person's machine (the mac-cli run): its own HOME and work items, no Boat key, and a config whose home
// box is the run's page, the CLI's default target. The page takes no access token, so any token stands in.
const macHome = join(runDir, "mac");
mkdirSync(join(macHome, ".config", "flotilla"), { recursive: true });
const macEnv: NodeJS.ProcessEnv = {
  PATH: env.PATH,
  LANG: env.LANG ?? "C.UTF-8",
  HOME: macHome,
  FLOTILLA_CONFIG: join(macHome, ".config", "flotilla", "config.json"),
  FLOTILLA_WORK: join(macHome, ".config", "flotilla", "work.json"),
  FLOTILLA_AUDIT_DIR: join(macHome, "audit"),
  E2E_MAC_PAGE_TOKEN: randomBytes(24).toString("base64url"),
};
writeFileSync(
  macEnv.FLOTILLA_CONFIG!,
  JSON.stringify({ envFiles: [], cloud: { sandboxId: "e2e-run-page", name: "e2e-run-page", url: server.url, port: server.port, authToken: { fromEnv: "E2E_MAC_PAGE_TOKEN" }, defaultRemote: true } }, null, 2),
);
function macCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, "bin/flotilla.mjs"), ...args], { env: macEnv, cwd: macHome, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.once("exit", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
  });
}
/** The home box's own terminal: the page's HOME, config and work items, with no page in between. */
function boxCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, "bin/flotilla.mjs"), ...args], { env: serverEnv, cwd: runDir, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.once("exit", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
  });
}
/** The seed commit the run's base was cut from, once main() has it. */
let seedSha = "";
const recorder = startRecorder({ ...recorderOpts, onReading: (r) => r.boat.sandboxes.filter((s) => !GONE.has(s.state)).length > 4 && warnings.push(`more than 4 sandboxes alive at ${new Date(r.at).toISOString()}`) });
const snapper = startSnapshotter(() => server.url, 10_000, () => server.running);
let recording: Awaited<ReturnType<typeof startRecording>> | undefined;
let spendStop = false;
let overBudget = false;

const ctx: RunContext = {
  repo,
  base: baseBranch,
  truth: () => readTruth(recorderOpts),
  waitFor: async (label, pred, timeoutMs, opts) => {
    log.add("wait", `waiting up to ${Math.round(timeoutMs / 60000)} min for ${label}`);
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (overBudget) throw new Error(`spend passed $${values["max-usd"]}; run ended`);
      const r = await readTruth(opts?.files ? { ...recorderOpts, github: { ...recorderOpts.github, withFiles: true } } : recorderOpts);
      if (pred(r)) {
        log.add("note", `seen: ${label}`);
        return r;
      }
      if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
      await sleep(10_000);
    }
  },
  ask: async (text) => {
    const coord = await server.coordinatorId();
    await server.ask(coord, text);
    log.add("ask", `told coordinator ${coord}: ${text.split("\n")[0]} … (${text.length} chars)`);
  },
  merge: async (n) => {
    const r = await ghPr("merge", repo, n, { ...env, GH_TOKEN: ghToken });
    log.add("pr-merge", `gh pr merge ${n}: ${r.out || (r.ok ? "merged" : "failed")}`, { target: String(n), ok: r.ok });
    return r.ok;
  },
  close: async (n) => {
    const r = await ghPr("close", repo, n, { ...env, GH_TOKEN: ghToken });
    log.add("pr-close", `gh pr close ${n}: ${r.out || (r.ok ? "closed" : "failed")}`, { target: String(n), ok: r.ok });
    return r.ok;
  },
  setStatus: async (sha, state, context, description) => {
    const r = await ghStatus(ghToken!, repo, sha, state, context, description);
    log.add("pr-check", `commit status ${r.out}${r.ok ? `: ${description}` : ""}`, { target: sha.slice(0, 12), ok: r.ok });
    return r.ok;
  },
  review: async (n, body) => {
    const r = await ghReview(ghToken!, repo, n, body);
    log.add("pr-review", `${r.out}${r.ok ? `: ${body}` : ""}`, { target: String(n), ok: r.ok });
    return r.ok;
  },
  label: async (n, label, on) => {
    const r = await ghLabel(ghToken!, repo, n, label, on);
    log.add("pr-label", r.out, { target: String(n), ok: r.ok });
    return r.ok;
  },
  draft: async (n, draft) => {
    const r = await ghDraft(ghToken!, repo, n, draft);
    log.add("pr-draft", r.out, { target: String(n), ok: r.ok });
    return r.ok;
  },
  openDecoy: async () => {
    const r = await ghDecoyPr(ghToken!, repo, baseBranch, seedSha);
    log.add("note", `decoy pull request: ${r.out}`);
    if (!r.ok || !r.number || !r.url) throw new Error(`could not open the decoy pull request: ${r.out}`);
    return { number: r.number, url: r.url };
  },
  whileServerDown: async (during) => {
    await server.stop();
    log.add("server-stop", "flotilla ui stopped (SIGTERM) for the driver to act while it is down");
    try {
      await during();
    } finally {
      await server.start();
      log.add("server-start", "flotilla ui started again");
    }
  },
  boxCli: async (args) => {
    const r = await boxCli(args);
    log.add("cli", `flotilla ${args.join(" ")} at the box's terminal: ${r.code === 0 ? "ok" : `exit ${r.code} ${r.stderr.trim().split("\n").pop() ?? ""}`}`, { ok: r.code === 0 });
    return r;
  },
  kill: async (s) => {
    if (!boatOpts) return false;
    const d = await boatDelete(boatOpts, s.id);
    log.add("boat-kill", `DELETE sandbox ${s.name} (${s.id}) mid-turn: ${d.ok ? "Boat accepted" : `${d.status} ${d.text}`}`, { target: s.id, ok: d.ok });
    return d.ok;
  },
  restartServer: async (downMs) => {
    await server.stop();
    log.add("server-stop", "flotilla ui stopped (SIGTERM)");
    await sleep(downMs);
    await server.start();
    log.add("server-start", "flotilla ui started again");
  },
  cli: async (args) => {
    const r = await macCli(args);
    log.add("cli", `flotilla ${args.join(" ")} from the Mac, through the page: ${r.code === 0 ? "ok" : `exit ${r.code} ${r.stderr.trim().split("\n").pop() ?? ""}`}`, { ok: r.code === 0 });
    return r;
  },
  stopFromCli: async (s) => {
    const name = s.labels["flotilla.name"] || s.name;
    const r = await macCli(["stop", name]);
    log.add("boat-kill", `flotilla stop ${name} (${s.id}) from the Mac, through the page: ${r.code === 0 ? "stopped" : `exit ${r.code} ${r.stderr.trim().slice(-200)}`}`, { target: s.id, ok: r.code === 0 });
    return r.code === 0;
  },
  note: (d) => log.add("note", d),
  sleep,
  check: (name, result) => {
    checks.push({ name, ok: result.ok, detail: result.detail, at: Date.now() });
    log.add("check", `${result.ok ? "PASS" : "FAIL"} ${name}: ${result.detail}`, { ok: result.ok });
  },
  launchAtUnpushedCommit: async () => {
    const boatName = "unpushed";
    log.add("note", `launching ${namePrefix}${boatName} from a copy of flotilla one commit ahead of GitHub; it must be refused`);
    const r = await launchAtUnpushedCommit(serverEnv, runDir, boatName, "tree");
    // A refusal after the sandbox was made must still have removed it: Boat is read a few seconds on.
    await sleep(5000);
    const left = boatOpts ? (await readBoatRetrying(boatOpts).catch(() => [])).filter((s) => s.name === `${namePrefix}${boatName}` && !GONE.has(s.state)).map((s) => `${s.name} (${s.state})`) : [];
    return judgeUnpushed(r, left);
  },
  scanKeys: async () => {
    if (!boatOpts) return;
    const live = (await readBoatRetrying(boatOpts).catch(() => [] as TruthSandbox[])).filter((s) => isAlive(s) && !keyScans.has(s.name));
    for (const s of live) {
      try {
        const r = await boatExec(boatOpts, s.id, keyScan(salt), 120);
        if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${scrub(r.stderr).slice(0, 200)}`);
        keyScans.set(s.name, { name: s.name, fingerprints: r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) });
        log.add("note", `scanned ${s.name} for the run's keys (${keyScans.get(s.name)!.fingerprints.length} fingerprints)`);
      } catch (e) {
        keyScans.set(s.name, { name: s.name, fingerprints: [], error: (e as Error).message });
        log.add("note", `could not scan ${s.name} for the run's keys: ${(e as Error).message}`);
      }
    }
  },
  judgeKeys: (children) =>
    judgeKeys(
      [...keyScans.values()],
      [
        { label: "the full Boat key", value: boatKey },
        { label: "the Anthropic key", value: env.ANTHROPIC_API_KEY },
        // The run's own GitHub login, when boats were given a narrower one.
        { label: "the run's own GitHub login", value: ghToken && ghToken !== boatGhToken ? ghToken : undefined },
      ],
      children,
      salt,
    ),
  fileAt: (ref, path) => githubFile(ghToken ?? "", repo, ref, path),
};

const checks: RunCheck[] = [];
const keyScans = new Map<string, KeyScan>();
// The run's own salt for key fingerprints: they mean nothing outside this run.
const salt = scanSalt();
const seen = new Map<string, string>();
const machineUsd = new Map<string, number>();
let flotillaModelUsd: number | null = null;
let readabilityUsd = 0;
let readability: ReadabilityAnswer[] = [];
let readabilityNote: string | undefined;
let finalTruth: TruthReading | undefined;
const leftovers: string[] = [];
let launchKeysSeen = 0;
let launchKeysRevoked = 0;

let tornDown = false;
async function teardown(): Promise<void> {
  if (tornDown) return;
  tornDown = true;
  spendStop = true;
  if (server.running) {
    flotillaModelUsd = (await server.modelSpend()) ?? flotillaModelUsd;
    await server.stop();
    log.add("server-stop", "flotilla ui stopped for teardown");
  }
  if (!boatOpts) return;
  for (const r of recorder.readings) for (const s of r.boat.sandboxes) seen.set(s.id, s.name);
  let live: TruthSandbox[];
  try {
    live = await readBoatRetrying(boatOpts);
  } catch (e) {
    // Boat could not list: delete every sandbox the recorder saw instead, and say the list failed.
    leftovers.push(`Boat list failed at teardown (${(e as Error).message}); deleted the ${seen.size} sandbox(es) the recorder saw, unchecked`);
    live = [...seen].map(([id, name]) => ({ id, name, state: "unknown", agent: null, role: null, coordinator: null, parent: null, labels: {}, createdAt: null }));
  }
  for (const s of live) seen.set(s.id, s.name);
  // Machine time: the last figure the recorder saw for each sandbox, or one read now for those still there.
  const keys = new Set<string>();
  for (const r of recorder.readings) for (const s of r.boat.sandboxes) {
    if (typeof s.machineUsd === "number") machineUsd.set(s.id, Math.max(machineUsd.get(s.id) ?? 0, s.machineUsd));
    if (s.labels["flotilla.keyId"]) keys.add(s.labels["flotilla.keyId"]);
  }
  for (const s of live) if (s.labels["flotilla.keyId"]) keys.add(s.labels["flotilla.keyId"]);
  for (const [sid] of seen) {
    const usd = await boatMachineUsd(boatOpts, sid);
    if (usd != null) machineUsd.set(sid, Math.max(machineUsd.get(sid) ?? 0, usd));
  }
  const del = async (list: TruthSandbox[]) => {
    for (const s of list) {
      if (s.state === "deleted") continue;
      const d = await boatDelete(boatOpts, s.id);
      log.add("teardown", `delete ${s.name} (${s.id}, ${s.state}): ${d.ok ? "ok" : `${d.status} ${d.text}`}`, { target: s.id, ok: d.ok });
    }
  };
  await del(live);
  // Launch-scoped keys flotilla minted for boats that launch boats: deleting the sandbox does not revoke them.
  for (const k of keys) {
    const ok = await boatRevokeKey(boatOpts, k);
    if (ok) launchKeysRevoked++;
    else leftovers.push(`launch-scoped Boat key ${k} not revoked`);
    log.add("teardown", `revoke launch key ${k}: ${ok ? "ok" : "failed"}`);
  }
  launchKeysSeen = keys.size;
  if (leftovers.length) return;
  for (let pass = 0; pass < 3; pass++) {
    await sleep(5000);
    let after: TruthSandbox[];
    try {
      after = (await readBoatRetrying(boatOpts)).filter((s) => !GONE.has(s.state));
    } catch (e) {
      leftovers.push(`Boat list failed after teardown (${(e as Error).message}); could not confirm the deletes`);
      break;
    }
    if (!after.length) break;
    if (pass < 2) await del(after);
    else for (const s of after) leftovers.push(`${s.name} (${s.id}, ${s.state})`);
  }
  log.add("teardown", leftovers.length ? `not confirmed gone after teardown: ${leftovers.join("; ")}` : `every sandbox the run made is gone (${seen.size} seen)`);
}

let interrupted = false;
const stopNow = (why: string, code: number) => {
  if (interrupted) {
    process.stderr.write(`\nTeardown is still running. If you stop it, delete the run's sandboxes with:\n  npm run verify:e2e -- --cleanup ${namePrefix}\n`);
    return;
  }
  interrupted = true;
  log.add("error", `${why}; tearing down`);
  void finish().finally(() => process.exit(code));
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => stopNow(`interrupted (${sig})`, 130));
process.on("uncaughtException", (e) => stopNow(`crashed: ${e.message}`, 1));
process.on("unhandledRejection", (e) => stopNow(`crashed: ${(e as Error)?.message ?? String(e)}`, 1));

async function main(): Promise<void> {
  if (missing.length) throw new Error(`missing ${missing.join(", ")}; set it in the environment or ${values["env-file"]}`);
  if (script.config?.ready) {
    const facts: ReadyFacts = {
      person: person!,
      ttlSeconds,
      allowedHost: READY_ALLOWED_HOST,
      blockedHost: READY_BLOCKED_HOST,
      linearIssue: linearIssue!,
      linearTitle: await linearTitle(env.LINEAR_API_KEY!, linearIssue!),
    };
    ctx.ready = facts;
    log.add("note", `ready run: boats started by ${facts.person}, TTL ${ttlSeconds / 60} min, pack host ${facts.allowedHost}; Linear ${facts.linearIssue} is titled ${JSON.stringify(facts.linearTitle)}`);
  }
  const seed = await ensureSampleRepo(ghToken!, repo, log);
  seedSha = seed;
  await createBaseBranch(ghToken!, repo, baseBranch, seed);
  log.add("note", `base branch ${baseBranch} cut from seed ${seed.slice(0, 7)}`);
  await server.start();
  log.add("server-start", `flotilla ui on ${server.url} (HOME and config in ${runDir})`);
  if (!values["no-record"]) recording = await startRecording(`${server.url}/tree`, runDir);
  void (async () => {
    const cap = Number(values["max-usd"]);
    while (!spendStop) {
      await sleep(60_000);
      if (spendStop || !server.running) continue;
      const usd = await server.modelSpend();
      if (usd != null) flotillaModelUsd = usd;
      if (usd != null && usd > cap && !overBudget) {
        overBudget = true;
        log.add("error", `flotilla's model estimate $${usd.toFixed(2)} passed the run's cap of $${cap}; ending the run`);
      }
    }
  })();
  await Promise.race([
    script.script(ctx),
    sleep(script.timeoutMin * 60_000).then(() => {
      throw new Error(`the run passed its ${script.timeoutMin} minute limit`);
    }),
  ]);
}

let finished: Promise<void> | undefined;
let passed = false;
function finish(): Promise<void> {
  finished ??= (async () => {
    finalTruth = await readTruth({ ...recorderOpts, github: { ...recorderOpts.github, withFiles: true } }).catch(() => undefined);
    if (finalTruth) recorder.readings.push(finalTruth);
    // Readability: only the exported HTML goes to a fresh agent.
    try {
      if (interrupted) readabilityNote = "the run was interrupted; readability was skipped to tear down at once";
      else {
        const exported = server.running ? await exportTreeHtml(server, serverEnv, runDir) : { why: "the server was not running" };
        if (!exported.html) readabilityNote = `no tree HTML to read: ${exported.why}`;
        else if (!finalTruth) readabilityNote = "no final truth reading to score against";
        else {
          const a = await askReadability(exported.html, { apiKey: env.ANTHROPIC_API_KEY!, model: values["readability-model"]! });
          readabilityUsd = a.usd;
          writeFileSync(join(runDir, "readability-reply.txt"), scrub(a.raw));
          if (!a.reply) readabilityNote = `the readability agent's reply could not be read: ${a.error}`;
          else readability = scoreReadability(a.reply, finalTruth, script.expect);
          log.add("note", `readability agent read ${exported.source} (${exported.html.length} bytes)`);
        }
      }
    } catch (e) {
      readabilityNote = `the readability check failed: ${(e as Error).message}`;
      log.add("error", readabilityNote);
    }
    const snapshots = await snapper.stop();
    let rec: { file?: string; frames: number; note?: string };
    try {
      rec = recording ? await recording.stop() : { frames: 0, note: values["no-record"] ? "recording skipped (--no-record)" : "the run ended before recording started" };
    } catch (e) {
      rec = { frames: 0, note: `the recording failed: ${(e as Error).message}` };
    }
    try {
      await teardown();
    } catch (e) {
      leftovers.push(`teardown failed: ${(e as Error).message}; run npm run verify:e2e -- --cleanup ${namePrefix}`);
      log.add("error", leftovers[leftovers.length - 1]);
    }
    const truth = await recorder.stop();
    log.add("run-end", `run ended after ${Math.round((Date.now() - startedAt) / 60000)} min`);
    await log.close();

    const events = log.events;
    const mismatches = accuracy(snapshots, truth);
    const tim = timing(snapshots, truth, events);
    const v = verdict({ snapshots, mismatches, timing: tim, readability, readabilityNote, events, truth, checks });
    // Every sandbox the run made must be gone; a run that leaves one fails, whatever the tree did.
    if (v.pass && leftovers.length) Object.assign(v, { pass: false, reason: `sandboxes not confirmed gone: ${leftovers.join("; ")}` });
    const boatMachine = machineUsd.size ? [...machineUsd.values()].reduce((a, b) => a + b, 0) : null;
    const spend: Spend = {
      flotillaModelUsd,
      readabilityUsd,
      boatMachineUsd: boatMachine,
      totalUsd: (flotillaModelUsd ?? 0) + readabilityUsd + (boatMachine ?? 0),
      notes: [
        ...(flotillaModelUsd == null ? ["Flotilla's usage estimate could not be read."] : []),
        ...(seen.size && boatMachine == null ? ["Boat did not report machine time for the run's sandboxes."] : []),
        `Sandboxes the run made: ${seen.size}.`,
      ],
    };
    let recField: RunResult["recording"];
    if (rec.file) {
      const bytes = readFileSync(rec.file);
      recField = { file: rec.file, note: rec.note, ...(bytes.length < 12 << 20 ? { dataUri: `data:video/webm;base64,${bytes.toString("base64")}` } : {}) };
    } else recField = { file: "", note: rec.note };
    const result: RunResult = {
      run: runName!,
      title: script.title,
      ...(script.note ? { note: script.note } : {}),
      id,
      ref,
      commit,
      startedAt,
      endedAt: Date.now(),
      pass: v.pass,
      reason: v.reason,
      summary: "",
      repo,
      baseBranch,
      events,
      truth,
      snapshots,
      mismatches,
      timing: tim,
      readability,
      ...(readabilityNote ? { readabilityNote } : {}),
      spend,
      leftoverSandboxes: leftovers,
      launchKeys: { seen: launchKeysSeen, revoked: launchKeysRevoked },
      ...(checks.length || script.strict ? { checks } : {}),
      warnings,
      recording: recField,
      rerun,
    };
    result.summary = summaryLine(result);
    passed = result.pass;
    const { dataUri: _d, ...recNoData } = result.recording ?? { file: "" };
    writeFileSync(join(runDir, "result.json"), scrub(JSON.stringify({ ...result, recording: recNoData }, null, 2)));
    writeFileSync(join(runDir, "report.html"), renderReport(result));
    writeFileSync(join(runDir, "summary.txt"), result.summary + "\n");
    process.stdout.write(`\n${result.summary}\nreport: ${join(runDir, "report.html")}\n`);
  })();
  return finished;
}

try {
  await main();
} catch (e) {
  log.add("error", (e as Error).message);
} finally {
  await finish();
}
process.exit(passed ? 0 : 1);
