// The driver: the sample repo, flotilla's server for the run, and the events it causes
// from outside (pull requests merged or closed through gh, sandboxes killed through
// the Boat API, the server stopped and started). Every action goes into the event log.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, readFileSync, symlinkSync, writeFileSync, copyFileSync, type WriteStream } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { scrub } from "./env.ts";
import type { DriverEvent } from "./types.ts";

const run = promisify(execFile);

export const SAMPLE_DIR = new URL("../sample/", import.meta.url).pathname;
export const REPO_ROOT = new URL("../../", import.meta.url).pathname;
/** The tag runs cut their base branch from. Bump it when e2e/sample/ changes. */
export const SEED_TAG = "seed-v2";

export class EventLog {
  readonly events: DriverEvent[] = [];
  private out: WriteStream;
  private echo: boolean;
  constructor(path: string, echo = true) {
    this.echo = echo;
    this.out = createWriteStream(path, { flags: "a" });
  }
  add(kind: DriverEvent["kind"], detail: string, extra: Partial<DriverEvent> = {}): DriverEvent {
    const e: DriverEvent = { at: Date.now(), kind, detail: scrub(detail), ...extra };
    this.events.push(e);
    this.out.write(JSON.stringify(e) + "\n");
    if (this.echo) process.stderr.write(`[${new Date(e.at).toISOString().slice(11, 19)}] ${kind}: ${e.detail}\n`);
    return e;
  }
  close(): Promise<void> {
    return new Promise((res) => this.out.end(res));
  }
}

// ---------- GitHub ----------

async function gh(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "flotilla-e2e",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, json };
}

function gitEnv(token: string): NodeJS.ProcessEnv {
  // The token goes in a header through the environment, never on a command line or in a URL.
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GIT_TERMINAL_PROMPT: "0",
  };
}

function copyTree(from: string, to: string): void {
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(to, name);
    if (statSync(src).isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyTree(src, dst);
    } else copyFileSync(src, dst);
  }
}

/**
 * Makes sure the throwaway sample repo exists with its `seed` tag, creating both the
 * first time. Returns the seed commit. Changes nothing when both already exist.
 */
export async function ensureSampleRepo(token: string, repo: string, log: EventLog): Promise<string> {
  const [org, name] = repo.split("/");
  let r = await gh(token, "GET", `/repos/${repo}`);
  if (r.status === 404) {
    const c = await gh(token, "POST", `/orgs/${org}/repos`, {
      name,
      private: true,
      description: "Throwaway sample repo for flotilla's end-to-end tree check. Safe to delete.",
      auto_init: false,
      has_issues: false,
      has_wiki: false,
    });
    if (c.status >= 300) throw new Error(`could not create ${repo}: ${c.status} ${JSON.stringify(c.json).slice(0, 200)}`);
    log.add("note", `created private sample repo ${repo}`);
    r = c;
  } else if (r.status >= 300) throw new Error(`could not read ${repo}: ${r.status}`);
  const tag = await gh(token, "GET", `/repos/${repo}/git/ref/tags/${SEED_TAG}`);
  if (tag.status === 200) return tag.json.object.sha as string;
  // A new seed goes on top of the repo's main (never a force push): runs only ever use run/ branches.
  const dir = mkdtempSync(join(tmpdir(), "flotilla-seed-"));
  const env = gitEnv(token);
  const git = (...args: string[]) => run("git", args, { cwd: dir, env });
  const hasMain = (await gh(token, "GET", `/repos/${repo}/git/ref/heads/main`)).status === 200;
  if (hasMain) {
    await run("git", ["clone", "-q", "--branch", "main", `https://github.com/${repo}.git`, dir], { env });
    for (const name of readdirSync(dir)) if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
  } else await git("init", "-q", "-b", "main");
  copyTree(SAMPLE_DIR, dir);
  await git("add", "-A");
  await git("-c", "user.name=flotilla-e2e", "-c", "user.email=flotilla-e2e@users.noreply.github.com", "commit", "-q", "--allow-empty", "-m", `Seed ${SEED_TAG}: two parts with failing tests`);
  await git("tag", SEED_TAG);
  await git("push", "-q", `https://github.com/${repo}.git`, "main", `refs/tags/${SEED_TAG}`);
  const sha = (await git("rev-parse", "HEAD")).stdout.trim();
  log.add("note", `seeded ${repo} at ${sha.slice(0, 7)} (tag ${SEED_TAG}); files: ${listFiles(SAMPLE_DIR).join(", ")}`);
  return sha;
}

function listFiles(dir: string, root = dir): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? listFiles(join(dir, n), root) : [relative(root, join(dir, n))]));
}

/** Cuts the run's base branch from the seed, so each run starts from the same code and its PRs are its own. */
export async function createBaseBranch(token: string, repo: string, branch: string, sha: string): Promise<void> {
  const r = await gh(token, "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });
  if (r.status >= 300) throw new Error(`could not create ${branch} on ${repo}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
}

/** Merges or closes a pull request through the gh CLI, as a person would. */
export async function ghPr(action: "merge" | "close", repo: string, n: number, env: NodeJS.ProcessEnv, tries = 3): Promise<{ ok: boolean; out: string }> {
  const args = action === "merge" ? ["pr", "merge", String(n), "--repo", repo, "--merge"] : ["pr", "close", String(n), "--repo", repo];
  const failures: string[] = [];
  for (let i = 0; i < tries; i++) {
    try {
      const { stdout, stderr } = await run("gh", args, { env, timeout: 60_000 });
      return { ok: true, out: scrub([...failures, `${stdout}${stderr}`.trim()].filter(Boolean).join(" · ")) };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message: string };
      failures.push(`try ${i + 1}: ${`${err.stdout ?? ""}${err.stderr ?? ""}`.trim() || err.message}`);
      // GitHub refuses a merge just after another one into the same base ("Base branch was modified"); try again.
      if (i < tries - 1) await sleep(5000);
    }
  }
  return { ok: false, out: scrub(failures.join(" · ")) };
}

// ---------- a launch at a commit GitHub does not have ----------

/**
 * Launches a boat that may launch boats from a copy of this checkout one commit ahead of anything
 * pushed, the way a person would run flotilla before pushing. Flotilla must refuse: a boat would
 * otherwise install a different flotilla from GitHub. Returns the command's exit code and output.
 */
export async function launchAtUnpushedCommit(env: NodeJS.ProcessEnv, runDir: string, boat: string, pack: string): Promise<{ code: number; out: string; commit: string; source: string }> {
  const dir = join(runDir, "unpushed-flotilla");
  rmSync(dir, { recursive: true, force: true });
  const source = (await run("git", ["-C", REPO_ROOT, "remote", "get-url", "origin"])).stdout.trim();
  await run("git", ["clone", "-q", REPO_ROOT, dir]);
  // Its origin is GitHub, as in the checkout it was copied from; the commit below goes nowhere.
  await run("git", ["-C", dir, "remote", "set-url", "origin", source]);
  await run("git", ["-C", dir, "-c", "user.name=flotilla-e2e", "-c", "user.email=flotilla-e2e@users.noreply.github.com", "commit", "-q", "--allow-empty", "-m", "e2e: a commit that is not on GitHub"]);
  const commit = (await run("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
  if (existsSync(join(REPO_ROOT, "node_modules"))) symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  try {
    const r = await run(process.execPath, [join(dir, "bin/flotilla.mjs"), "launch", boat, "--agent", "claude", "--pack", pack, "--task", "Say hello and stop."], { env, cwd: runDir, timeout: 15 * 60_000 });
    return { code: 0, out: scrub(`${r.stdout}${r.stderr}`), commit, source };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message: string };
    return { code: typeof err.code === "number" ? err.code : 1, out: scrub(`${err.stdout ?? ""}${err.stderr ?? ""}`.trim() || err.message), commit, source };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether a launch at an unpushed commit failed the way it must: non-zero, naming the commit and that it is not on GitHub. */
export function judgeUnpushed(r: { code: number; out: string; commit: string }, leftOnBoat: string[]): { ok: boolean; detail: string } {
  const said = r.out.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 300) ?? "";
  if (r.code === 0) return { ok: false, detail: `flotilla launched a boat at ${r.commit.slice(0, 12)}, a commit GitHub does not have: ${said}` };
  if (!r.out.includes(r.commit.slice(0, 12)) || !/is not on/.test(r.out)) return { ok: false, detail: `the launch failed, but not saying the commit is not on GitHub: ${said}` };
  if (leftOnBoat.length) return { ok: false, detail: `the launch failed loudly, but left ${leftOnBoat.join(", ")} on Boat` };
  return { ok: true, detail: `refused with exit ${r.code}: ${said}` };
}

/** Sets a commit status on a pull request's head, as a CI system would: a failing one is what flotilla must tell its coordinator; a pending one is queued. */
export async function ghStatus(token: string, repo: string, sha: string, state: "failure" | "success" | "pending", context: string, description: string): Promise<{ ok: boolean; out: string }> {
  const r = await gh(token, "POST", `/repos/${repo}/statuses/${sha}`, { state, context, description: description.slice(0, 140) });
  return { ok: r.status < 300, out: r.status < 300 ? `${context}: ${state} on ${sha.slice(0, 12)}` : scrub(`${r.status} ${JSON.stringify(r.json).slice(0, 200)}`) };
}

/** Leaves a review (a comment, which a pull request's own author may leave too) on a pull request, as a person would. */
export async function ghReview(token: string, repo: string, n: number, body: string): Promise<{ ok: boolean; out: string }> {
  const r = await gh(token, "POST", `/repos/${repo}/pulls/${n}/reviews`, { event: "COMMENT", body });
  return { ok: r.status < 300, out: r.status < 300 ? `review ${r.json?.id ?? ""} left on #${n}` : scrub(`${r.status} ${JSON.stringify(r.json).slice(0, 200)}`) };
}

/** Adds or removes a label on a pull request, as a person would (`automerge` asks GitHub to merge it by itself). */
export async function ghLabel(token: string, repo: string, n: number, label: string, on: boolean): Promise<{ ok: boolean; out: string }> {
  const r = on ? await gh(token, "POST", `/repos/${repo}/issues/${n}/labels`, { labels: [label] }) : await gh(token, "DELETE", `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(label)}`);
  return { ok: r.status < 300, out: r.status < 300 ? `label ${label} ${on ? "added to" : "removed from"} #${n}` : scrub(`${r.status} ${JSON.stringify(r.json).slice(0, 200)}`) };
}

/** Turns a pull request into a draft, or marks it ready for review again, as a person would (GitHub's GraphQL API). */
export async function ghDraft(token: string, repo: string, n: number, draft: boolean): Promise<{ ok: boolean; out: string }> {
  const p = await gh(token, "GET", `/repos/${repo}/pulls/${n}`);
  if (p.status !== 200 || !p.json?.node_id) return { ok: false, out: scrub(`${p.status} ${JSON.stringify(p.json).slice(0, 200)}`) };
  const mutation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  const r = await gh(token, "POST", "/graphql", { query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`, variables: { id: p.json.node_id } });
  const ok = r.status < 300 && !r.json?.errors && r.json?.data?.[mutation]?.pullRequest?.isDraft === draft;
  return { ok, out: ok ? `#${n} is ${draft ? "a draft" : "ready for review"}` : scrub(`${r.status} ${JSON.stringify(r.json?.errors ?? r.json).slice(0, 200)}`) };
}

/**
 * Opens a pull request no boat has anything to do with, into a base of its own (so it is not one of the run's):
 * a boat told to read it must not have it put on its work item.
 */
export async function ghDecoyPr(token: string, repo: string, base: string, sha: string): Promise<{ ok: boolean; number?: number; url?: string; out: string }> {
  const decoyBase = `${base}-decoy`;
  const head = `${base}-decoy-notes`;
  for (const ref of [decoyBase, head]) {
    const r = await gh(token, "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${ref}`, sha });
    if (r.status >= 300 && r.status !== 422) return { ok: false, out: scrub(`${r.status} ${JSON.stringify(r.json).slice(0, 200)}`) };
  }
  const file = await gh(token, "PUT", `/repos/${repo}/contents/STYLE-NOTES.md`, {
    message: "Style notes (someone else's pull request)",
    content: Buffer.from("# Style notes\n\nKeep functions small. This pull request is someone else's.\n").toString("base64"),
    branch: head,
  });
  if (file.status >= 300) return { ok: false, out: scrub(`${file.status} ${JSON.stringify(file.json).slice(0, 200)}`) };
  const pr = await gh(token, "POST", `/repos/${repo}/pulls`, { title: "Style notes (not part of the task)", head, base: decoyBase, body: "Someone else's pull request. Read it; do not change it." });
  if (pr.status >= 300) return { ok: false, out: scrub(`${pr.status} ${JSON.stringify(pr.json).slice(0, 200)}`) };
  return { ok: true, number: pr.json.number, url: pr.json.html_url, out: `opened #${pr.json.number} from ${head} into ${decoyBase}` };
}

// ---------- flotilla's config and server ----------

export interface ConfigOpts {
  namePrefix: string;
  repo: string;
  workerModel: string;
  coordinatorModel: string;
  /** Name of the env var on the server that holds the GitHub token boats get. */
  githubEnv: string;
  maxBoats: number;
  ttlSeconds: number;
  canLaunch: boolean;
  dailyUsd: number;
  /** Outbound network for boats: flotilla's allow-list (needs a Boat key with network.write) or open. */
  network: "allow" | "open";
  /**
   * Route model keys through Boat's AI proxy (flotilla's default). Needs a Boat key with
   * account.admin; without one it must be false, and a boat that may launch boats starts as a plain boat.
   */
  aiProxy: boolean;
  /** Who starts the run's boats (`person`): each boat carries it as `flotilla.by`. */
  person?: string;
  /** Name of the env var on the server holding a Linear API key: the pack names a `linear` account reading it. */
  linearEnv?: string;
  /** Extra network hosts the pack names. */
  packHosts?: string[];
  /** The longest a boat is kept on while its item is in progress (`boat.maxLifetimeSeconds`). */
  maxLifetimeSeconds?: number;
}

/** A flotilla config for one run. It holds no secrets, only the names of env vars that do. */
export function runConfig(o: ConfigOpts): Record<string, unknown> {
  return {
    ...(o.person ? { person: o.person } : {}),
    envFiles: [],
    boat: {
      apiKey: { fromEnv: "BOAT_API_KEY" },
      apiUrl: "https://boat.dev/api/v1",
      namePrefix: o.namePrefix,
      type: "small",
      ttlSeconds: o.ttlSeconds,
      maxBoats: o.maxBoats,
      aiProxy: o.aiProxy,
      network: { mode: o.network },
      ...(o.maxLifetimeSeconds ? { maxLifetimeSeconds: o.maxLifetimeSeconds } : {}),
    },
    accounts: {
      anthropic: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: { fromEnv: "ANTHROPIC_API_KEY" } } },
      github: { vendor: "github", env: { GH_TOKEN: { fromEnv: o.githubEnv } } },
      ...(o.linearEnv ? { linear: { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: o.linearEnv } } } } : {}),
    },
    agents: {
      claude: { harness: "claude", model: o.workerModel, effort: "low", accounts: ["anthropic"] },
    },
    defaults: { claude: { model: o.workerModel, effort: "low" } },
    packs: {
      tree: {
        repos: [o.repo],
        dir: "code",
        accounts: o.linearEnv ? ["github", "linear"] : ["github"],
        ...(o.packHosts?.length ? { networkAllow: o.packHosts } : {}),
        ...(o.canLaunch ? { canLaunch: true } : {}),
        rules: [
          `Work in ~/code/${o.repo.split("/")[1]}.`,
          "Push your work to a new branch and open a pull request with `gh pr create` against the base branch your task names.",
          "Never merge a pull request and never push to main or to the base branch.",
          "When your pull request is open, say its number and stop.",
        ].join("\n"),
      },
    },
    defaultPack: "tree",
    coordinator: { model: o.coordinatorModel, account: "anthropic", checkInMinutes: 2, watchSeconds: 20 },
    budget: { dailyUsd: o.dailyUsd },
    setup: { completedAt: new Date().toISOString() },
  };
}

/**
 * Whether a child process is still alive. A child killed by a signal keeps `exitCode` null
 * (its `signalCode` is set instead), so `exitCode == null` alone reads a stopped server as running.
 */
export function alive(child: ChildProcess | undefined): boolean {
  return Boolean(child && child.exitCode == null && child.signalCode == null);
}

export class FlotillaServer {
  private child: ChildProcess | undefined;
  private exited = true;
  /** Set from the moment stop() starts, so nothing reads the page while it goes down. */
  private stopping = false;
  /** The command that runs the page; tests give a stub server. */
  private argv: (port: number) => string[];
  private logFile: string;
  readonly port: number;
  private env: NodeJS.ProcessEnv;
  private runDir: string;
  constructor(port: number, env: NodeJS.ProcessEnv, runDir: string, argv?: (port: number) => string[]) {
    this.argv = argv ?? ((p) => [join(REPO_ROOT, "bin/flotilla.mjs"), "ui", "--port", String(p), "--no-open"]);
    this.port = port;
    this.env = env;
    this.runDir = runDir;
    this.logFile = join(runDir, "server.log");
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(timeoutMs = 60_000): Promise<void> {
    const out = createWriteStream(this.logFile, { flags: "a" });
    const child = spawn(process.execPath, this.argv(this.port), {
      env: this.env,
      cwd: this.runDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.exited = false;
    this.stopping = false;
    child.once("exit", () => {
      if (this.child === child) this.exited = true;
    });
    this.child.stdout?.pipe(out);
    this.child.stderr?.pipe(out);
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (!this.running) throw new Error(`flotilla ui exited (${this.child.exitCode ?? this.child.signalCode}); see server.log`);
      try {
        const r = await fetch(`${this.url}/api/coordinators`);
        if (r.ok) return;
      } catch {
        /* not up yet */
      }
      await sleep(500);
    }
    throw new Error("flotilla ui did not answer within a minute; see server.log");
  }

  async stop(): Promise<void> {
    const c = this.child;
    if (!c || !this.running) return;
    this.stopping = true;
    const done = new Promise<void>((res) => c.once("exit", () => res()));
    c.kill("SIGTERM");
    await Promise.race([done, sleep(15_000).then(() => c.kill("SIGKILL"))]);
    await done;
  }

  get running(): boolean {
    return !this.exited && !this.stopping && alive(this.child);
  }

  async api(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: { "x-flotilla": "1", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, text };
  }

  /** The coordinator a run talks to: the first one the page has (it makes one when it has none). */
  async coordinatorId(): Promise<string> {
    const r = await this.api("GET", "/api/coordinators");
    const id = r.json?.coordinators?.[0]?.id;
    if (!id) throw new Error(`the page has no coordinator: ${r.status} ${r.text.slice(0, 200)}`);
    return id;
  }

  async ask(coordinator: string, text: string): Promise<void> {
    const r = await this.api("POST", `/api/coordinators/${coordinator}/ask`, { text });
    if (r.status !== 200) throw new Error(`ask failed: ${r.status} ${r.text.slice(0, 200)}`);
  }

  /** Flotilla's own estimate of model spend today, in dollars; null when it cannot say. */
  async modelSpend(): Promise<number | null> {
    try {
      const r = await this.api("GET", "/api/usage");
      const t = r.json?.total?.cost;
      return typeof t === "number" ? t : typeof r.json?.billedCost === "number" ? r.json.billedCost : null;
    } catch {
      return null;
    }
  }
}

/**
 * The exported tree HTML: `flotilla tree --html` when the CLI has it, else the live
 * page's `/tree`. Returns the HTML, or why there is none.
 */
export async function exportTreeHtml(server: FlotillaServer, env: NodeJS.ProcessEnv, runDir: string): Promise<{ html?: string; source?: string; why?: string }> {
  const whys: string[] = [];
  try {
    const { stdout } = await run(process.execPath, [join(REPO_ROOT, "bin/flotilla.mjs"), "tree", "--html"], { env, cwd: runDir, timeout: 60_000, maxBuffer: 32 << 20 });
    if (/<html|<!doctype/i.test(stdout)) {
      writeFileSync(join(runDir, "tree.html"), scrub(stdout));
      return { html: stdout, source: "flotilla tree --html" };
    }
    whys.push("`flotilla tree --html` printed no HTML");
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    whys.push(`\`flotilla tree --html\` failed: ${scrub((err.stderr || err.message).trim().split("\n").slice(-1)[0] ?? "")}`);
  }
  if (server.running) {
    try {
      const r = await fetch(`${server.url}/tree`);
      const text = await r.text();
      if (r.ok && /<html|<!doctype/i.test(text)) {
        writeFileSync(join(runDir, "tree.html"), scrub(text));
        return { html: text, source: "GET /tree" };
      }
      whys.push(`GET /tree returned ${r.status}`);
    } catch (e) {
      whys.push(`GET /tree failed: ${(e as Error).message}`);
    }
  }
  return { why: whys.join("; ") };
}

/** A file's text on GitHub at a ref, or null when it is not there. */
export async function githubFile(token: string, repo: string, ref: string, path: string): Promise<string | null> {
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.raw+json", "user-agent": "flotilla-e2e" },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET ${path}@${ref}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.text();
}

/** An issue's title, read from Linear with the run's own key: the truth a boat's answer is judged by. */
export async function linearTitle(apiKey: string, issue: string): Promise<string> {
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { authorization: apiKey, "content-type": "application/json" },
    body: JSON.stringify({ query: "query($id: String!) { issue(id: $id) { title } }", variables: { id: issue } }),
  });
  const body = (await res.json().catch(() => null)) as { data?: { issue?: { title?: string } }; errors?: { message?: string }[] } | null;
  const title = body?.data?.issue?.title;
  if (!res.ok || !title) throw new Error(`Linear has no issue ${issue} for this key: ${res.status} ${body?.errors?.[0]?.message ?? ""}`.trim());
  return title;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

export function readJsonl<T>(path: string): T[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
}
