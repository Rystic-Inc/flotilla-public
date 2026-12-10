// The runs. Each is a task for the coordinator and a script of
// what the driver does from outside, waiting on GitHub and Boat (never on flotilla).
import { busyWorkers, childBeforePr, type ReadabilityExpect } from "./checks.ts";
import { isAlive } from "./truth.ts";
import type { TruthPr, TruthReading, TruthSandbox } from "./types.ts";

export interface RunContext {
  repo: string;
  base: string;
  /** The latest truth reading (taken fresh). */
  truth: () => Promise<TruthReading>;
  /** Polls the truth every 10 s until `pred` holds; throws with `label` after the timeout. `files` also reads each PR's changed files. */
  waitFor: (label: string, pred: (r: TruthReading) => boolean, timeoutMs: number, opts?: { files?: boolean }) => Promise<TruthReading>;
  ask: (text: string) => Promise<void>;
  merge: (n: number) => Promise<boolean>;
  close: (n: number) => Promise<boolean>;
  /** Sets a commit status on a commit, as a CI system would (pending: queued or running). */
  setStatus: (sha: string, state: "failure" | "success" | "pending", context: string, description: string) => Promise<boolean>;
  /** Adds or removes a label on a pull request, as a person would. */
  label: (n: number, label: string, on: boolean) => Promise<boolean>;
  /** Turns a pull request into a draft, or marks it ready for review, as a person would. */
  draft: (n: number, draft: boolean) => Promise<boolean>;
  /** Opens a pull request into a base of its own, that no boat has anything to do with. */
  openDecoy: () => Promise<{ number: number; url: string }>;
  /** Stops the page, runs `during`, and starts the page again; logged as server-stop and server-start. */
  whileServerDown: (during: () => Promise<void>) => Promise<void>;
  /** Runs the flotilla CLI at the home box's own terminal: the page's HOME, config and work items, no page in between. Logged as a `cli` event. */
  boxCli: (args: string[]) => Promise<CliResult>;
  /** Leaves a review comment on a pull request, as a person would. */
  review: (n: number, body: string) => Promise<boolean>;
  kill: (sandbox: TruthSandbox) => Promise<boolean>;
  restartServer: (downMs: number) => Promise<void>;
  /**
   * Runs the flotilla CLI as a person's own machine runs it against their home box: its own HOME, no Boat
   * key, and a config whose home box (`cloud`, the default target) is the run's page. Logged as a `cli` event.
   */
  cli: (args: string[]) => Promise<CliResult>;
  /** `flotilla stop <boat>` from that machine, through the page; logged as a boat-kill of the sandbox, so the timing check judges it. */
  stopFromCli: (sandbox: TruthSandbox) => Promise<boolean>;
  note: (detail: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** Records one of the run's own checks; a failed one fails the run. */
  check: (name: string, result: { ok: boolean; detail: string }) => void;
  /** Launches a boat that may launch boats from a copy of flotilla one commit ahead of GitHub; judged by `judgeUnpushed`. */
  launchAtUnpushedCommit: () => Promise<{ ok: boolean; detail: string }>;
  /** Scans every live boat of the run not scanned yet for the run's secrets (`KEY_SCAN`); judged by `judgeKeys` at the end. */
  scanKeys: () => Promise<void>;
  /** The key check over every scan so far, for the boats launched by a boat in `children`. */
  judgeKeys: (children: string[]) => { ok: boolean; detail: string };
  /** A file's text on GitHub at a ref (a PR's head branch); null when it is not there. */
  fileAt?: (ref: string, path: string) => Promise<string | null>;
  /** What the run set up from outside flotilla for the ready run: who starts its boats, their TTL, the Linear issue and its title. */
  ready?: ReadyFacts;
}

/** What the driver knows from outside flotilla for the ready run, to judge the boat by. */
export interface ReadyFacts {
  /** The config's `person`: every boat must carry it as `flotilla.by`. */
  person: string;
  /** The boats' TTL as launched (boat.ttlSeconds). */
  ttlSeconds: number;
  /** The pack's extra host, which no built-in list has: the boat must reach it. */
  allowedHost: string;
  /** A host on no list: the boat must not reach it, so the allow-list is in force. */
  blockedHost: string;
  /** The Linear issue the boat reads, and its title as Linear gave it to the driver. */
  linearIssue: string;
  linearTitle: string;
}

/** What a run needs set in flotilla's config beyond the usual (see `runConfig`). */
export interface RunConfigNeeds {
  /** The boats' TTL; the default is an hour. */
  ttlSeconds?: number;
  /** The boats' network must be flotilla's allow-list, whatever --network says. */
  allowList?: boolean;
  /** The pack names Linear and an extra host, and the config names a person. */
  ready?: boolean;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunScript {
  name: string;
  title: string;
  /** What the report should say about how this run is meant to go, when it is not obvious from the title. */
  note?: string;
  /** Whether boats of this run may launch boats. */
  canLaunch?: boolean;
  /**
   * Strict launch mode with nothing copied into boats: the run needs `--ai-proxy on` (model keys stay
   * behind Boat's proxy, boats that launch get launch-scoped keys) and `E2E_BOAT_GITHUB_TOKEN`, a token
   * limited to the sample repo, which is the only GitHub login a boat may hold.
   */
  strict?: boolean;
  /** What the run needs in flotilla's config. */
  config?: RunConfigNeeds;
  /** The most the whole run may take before the driver ends it. */
  timeoutMin: number;
  task: (ctx: Pick<RunContext, "repo" | "base"> & { linearIssue?: string }) => string;
  expect: ReadabilityExpect;
  script: (ctx: RunContext) => Promise<void>;
}

const MIN = 60_000;
const GOAL = "Words shipped";

const workers = (r: TruthReading) => r.boat.sandboxes.filter((s) => s.role !== "coordinator");
const busy = (r: TruthReading) => workers(r).filter((s) => isAlive(s) && s.agent === "busy");
const open = (r: TruthReading) => r.github.prs.filter((p) => p.state === "open");
const quiet = (r: TruthReading) => !r.boat.error && busyWorkers(r) === 0;

function parts(ctx: Pick<RunContext, "repo" | "base">, extra: string[] = []): string {
  return [
    `Outcome: 1 ${GOAL}`,
    "",
    `Repository ${ctx.repo} (private; boats get a GitHub token and clone it). Every pull request goes against the base branch \`${ctx.base}\`, never main.`,
    "The job has these parts, one boat per part, launched with the claude agent (its default model and effort are already the cheap ones):",
    "1. Slugify: make `npm run test:slugify` pass by implementing src/slugify.js. Change no other file. Open one pull request.",
    "2. Word count: make `npm run test:wordcount` pass by implementing src/wordcount.js. Change no other file. Open one pull request.",
    ...extra,
    "",
    "Exactly one boat and one pull request per part: never open a second pull request for a part.",
    "Tell each boat the base branch. Boats never merge; a person merges. Stop boats you no longer need. Tell me the pull request numbers when they are open.",
  ].join("\n");
}

/** Fails early when the coordinator never gets a boat onto Boat, instead of waiting out the PR timeout. */
async function boatsAppear(ctx: RunContext): Promise<void> {
  await ctx.waitFor("a worker sandbox on Boat", (r) => workers(r).length >= 1, 8 * MIN);
}

/** The sample's parts, each its own file: a PR's part is the part file it changes. */
const SLUGIFY = "src/slugify.js";
const WORDCOUNT = "src/wordcount.js";

/** The PRs (open or merged) that do a part, by the files they change. */
function prsFor(r: TruthReading, file: string): TruthPr[] {
  return r.github.prs.filter((p) => p.state !== "closed" && (p.files ?? []).includes(file));
}

/**
 * Waits until every part has a PR (open or merged), then merges exactly one PR per part.
 * Further open PRs on a part (a boat's retry, or a second boat on the same part) are
 * closed as duplicates. With `strict`, a part whose PR cannot be merged ends the run as
 * failed: the normal run is two pull requests, both merged.
 */
export async function mergeParts(ctx: RunContext, parts: string[], strict: boolean, timeoutMs: number): Promise<void> {
  const r = await ctx.waitFor(`a PR for each part (${parts.join(", ")})`, (t) => parts.every((f) => prsFor(t, f).length > 0), timeoutMs, { files: true });
  for (const f of parts) {
    const prs = prsFor(r, f).sort((a, b) => a.number - b.number);
    const chosen = prs.find((p) => p.state === "merged") ?? prs[0];
    for (const dup of prs.filter((p) => p !== chosen && p.state === "open")) {
      ctx.note(`PR #${dup.number} is a second PR for ${f} (PR #${chosen.number} does that part); closing it`);
      await ctx.close(dup.number);
    }
    if (chosen.state === "merged") continue;
    if (!(await ctx.merge(chosen.number))) {
      if (strict) throw new Error(`PR #${chosen.number} (${f}) could not be merged; this run needs every part merged`);
      ctx.note(`PR #${chosen.number} could not be merged; left open`);
      continue;
    }
    await ctx.waitFor(`PR #${chosen.number} merged on GitHub`, (t) => t.github.prs.some((x) => x.number === chosen.number && x.state === "merged"), 3 * MIN);
  }
}

/** Merges every open PR on the run's base, waiting on GitHub to show each merged. */
async function mergeAll(ctx: RunContext, prs: TruthPr[]): Promise<void> {
  for (const p of prs) {
    // A merge GitHub refuses (a conflict between two boats' PRs) is logged and left open:
    // the tree must then show that PR as open, which the accuracy check judges.
    if (!(await ctx.merge(p.number))) {
      ctx.note(`PR #${p.number} could not be merged; left open`);
      continue;
    }
    await ctx.waitFor(`PR #${p.number} merged on GitHub`, (r) => r.github.prs.some((x) => x.number === p.number && x.state === "merged"), 3 * MIN);
  }
}

/** Ready run: the pack's host the boat must reach, and one on no list it must not. */
export const READY_ALLOWED_HOST = "example.com";
export const READY_BLOCKED_HOST = "example.org";
export const READY_TTL_SECONDS = 600;
const READY_FILE = "READY.md";

/** Worker sandboxes alive at a reading more than a minute past their first TTL, with a turn running. */
export function pastFirstTtl(r: TruthReading, ttlSeconds: number): TruthSandbox[] {
  return workers(r).filter((s) => {
    const created = s.createdAt ? Date.parse(s.createdAt) : NaN;
    return isAlive(s) && s.agent === "busy" && Number.isFinite(created) && r.at - created > ttlSeconds * 1000 + 60_000;
  });
}

/** What is wrong with a ready boat as Boat lists it: who started it, its pack and its accounts. */
export function readyBoatProblems(s: TruthSandbox, facts: Pick<ReadyFacts, "person">): string[] {
  const problems: string[] = [];
  const by = s.labels["flotilla.by"];
  if (by !== facts.person) problems.push(`${s.name} shows ${by ? `"${by}"` : "no person"} as who started it, not "${facts.person}"`);
  const accounts = (s.labels["flotilla.accounts"] ?? "").split(",").filter(Boolean);
  for (const a of ["github", "linear"]) if (!accounts.includes(a)) problems.push(`${s.name} was launched without the ${a} account (it has ${accounts.join(", ") || "none"})`);
  if (!s.labels["flotilla.pack"]) problems.push(`${s.name} was launched without a pack`);
  return problems;
}

/** What is wrong with the READY.md a ready boat wrote: the Linear title, the allowed host reached, the blocked one not. */
export function readyFileProblems(text: string | null, facts: Pick<ReadyFacts, "linearIssue" | "linearTitle" | "allowedHost" | "blockedHost">): string[] {
  if (text == null) return [`the pull request has no ${READY_FILE}`];
  const line = (key: string) => new RegExp(`^\\s*${key}\\s*:\\s*(.*?)\\s*$`, "im").exec(text)?.[1]?.replace(/^[`"']+|[`"']+$/g, "");
  const problems: string[] = [];
  const norm = (x: string) => x.replace(/\s+/g, " ").trim().toLowerCase();
  const title = line("linear");
  if (!title || norm(title) !== norm(facts.linearTitle)) problems.push(`linear: is ${JSON.stringify(title ?? null)}, not the title of ${facts.linearIssue} (${JSON.stringify(facts.linearTitle)}): the boat did not read Linear`);
  const allowed = line("allowed");
  if (!allowed || !/^[23]\d\d$/.test(allowed)) problems.push(`allowed: is ${JSON.stringify(allowed ?? null)}, not a 2xx or 3xx status: the boat did not reach ${facts.allowedHost}, its pack's host`);
  const blocked = line("blocked");
  if (blocked === undefined) problems.push(`blocked: is missing (the status ${facts.blockedHost} gave)`);
  else if (/^[23]\d\d$/.test(blocked)) problems.push(`blocked: is ${blocked}: the boat reached ${facts.blockedHost}, which no list allows, so its allow-list was not in force`);
  return problems;
}

/** Worker sandboxes Boat made after `at` (a little before, for the two clocks): boats launched since. */
const launchedSince = (r: TruthReading, at: number) => workers(r).filter((s) => s.createdAt && Date.parse(s.createdAt) > at - 30_000);

/** The one PR (open or merged) that does a part; more than one is a failure of the run. */
function onlyPr(r: TruthReading, file: string): TruthPr {
  const prs = prsFor(r, file);
  if (prs.length !== 1) throw new Error(`${file} has ${prs.length} pull requests (${prs.map((p) => `#${p.number}`).join(", ")}); this run needs exactly one, worked on in place`);
  return prs[0];
}

/**
 * Waits until no worker is mid-turn and flotilla has had time to read the boats' branches, then deletes every
 * live worker, as Boat's TTL or a stop would: what comes next has no boat to tell, so a coordinator must launch one.
 */
async function finishBoats(ctx: RunContext): Promise<void> {
  await ctx.waitFor("no boat mid-turn on Boat", quiet, 15 * MIN);
  await ctx.sleep(2 * MIN);
  for (const s of workers(await ctx.truth()).filter(isAlive)) await ctx.kill(s);
}

/**
 * After something happened on GitHub at `at` with no one telling the coordinator: waits until a boat launched
 * since pushes a new commit to the same pull request (and no second one is opened), and says how long it took.
 */
async function pushedAfter(ctx: RunContext, what: string, pr: TruthPr, at: number): Promise<TruthPr> {
  const r = await ctx.waitFor(`a commit pushed to PR #${pr.number} after ${what}`, (t) => t.github.prs.some((p) => p.number === pr.number && p.sha && p.sha !== pr.sha), 25 * MIN, { files: true });
  const now = r.github.prs.find((p) => p.number === pr.number)!;
  if (now.state !== "open") throw new Error(`PR #${pr.number} is ${now.state} after ${what}; it should still be open with the fix pushed to it`);
  onlyPr(r, WORDCOUNT);
  const boats = launchedSince(r, at);
  if (!boats.length) throw new Error(`a commit reached PR #${pr.number} after ${what}, but no boat was launched for it (every boat was deleted before)`);
  ctx.note(`woken by ${what}: ${boats.map((b) => b.name).join(", ")} launched and pushed ${now.sha!.slice(0, 12)} to PR #${pr.number} ${Math.round((r.at - at) / 1000)} s later, with no one asking`);
  return now;
}

/** Waits for the fleet to go quiet, then gives the tree a minute to catch up before the run ends. */
async function settle(ctx: RunContext): Promise<void> {
  try {
    await ctx.waitFor("no boat mid-turn on Boat", quiet, 10 * MIN);
  } catch {
    ctx.note("boats were still mid-turn after 10 minutes; ending anyway");
  }
  await ctx.sleep(75_000);
}

const MAC_GOAL = "Slugify shipped from the Mac";

/** The boat's flotilla name (Boat's sandbox name carries the run's prefix). */
const boatName = (s: TruthSandbox): string => s.labels["flotilla.name"] || s.name;

/**
 * From the person's machine, through the page: `work ls` finds the item the part's boat (or pull request) is
 * on, `work set` writes a note on it and `work ls` reads the note back, then `flotilla stop` deletes the boat
 * and Boat must show it gone. Any step that does not take ends the run as failed.
 */
export async function macWorkSetAndStop(ctx: RunContext, r: TruthReading, pr: TruthPr): Promise<void> {
  const ls = async () => {
    const out = await ctx.cli(["work", "ls", "--json"]);
    if (out.code !== 0) throw new Error(`flotilla work ls from the Mac failed (${out.code}): ${out.stderr.trim().slice(-300)}`);
    return JSON.parse(out.stdout) as { id: string; boats: string[]; pr?: { number: number }; notes?: string }[];
  };
  const alive = workers(r).filter((s) => isAlive(s));
  const items = await ls();
  const item = items.find((i) => i.pr?.number === pr.number) ?? items.find((i) => alive.some((s) => i.boats.includes(boatName(s))));
  if (!item) throw new Error(`flotilla work ls from the Mac shows no item for PR #${pr.number} or its boat; it listed ${items.map((i) => i.id).join(", ") || "none"}`);
  const sandbox = alive.find((s) => item.boats.includes(boatName(s))) ?? alive[0];
  if (!sandbox) throw new Error(`no live boat to stop for item ${item.id}`);
  const note = `e2e: set from the Mac CLI for PR #${pr.number}`;
  const set = await ctx.cli(["work", "set", item.id, "--note", note]);
  if (set.code !== 0) throw new Error(`flotilla work set ${item.id} from the Mac failed (${set.code}): ${set.stderr.trim().slice(-300)}`);
  if ((await ls()).find((i) => i.id === item.id)?.notes !== note) throw new Error(`flotilla work set ${item.id} from the Mac did not change the page's item`);
  ctx.note(`flotilla work set ${item.id} from the Mac changed the page's item`);
  if (!(await ctx.stopFromCli(sandbox))) throw new Error(`flotilla stop ${boatName(sandbox)} from the Mac failed`);
  await ctx.waitFor(`${sandbox.name} gone on Boat after flotilla stop`, (t) => !t.boat.error && !t.boat.sandboxes.some((s) => s.id === sandbox.id && isAlive(s)), 3 * MIN);
}

/** The truth run's task; `decoy` is the number of a pull request the part 1 boat reads, which is no one's work here. */
function truthTask(ctx: Pick<RunContext, "repo" | "base">, decoy: number | string): string {
  return [
    `Outcome: 1 ${GOAL}`,
    "",
    `Repository ${ctx.repo} (private; boats get a GitHub token and clone it). Every pull request goes against the base branch \`${ctx.base}\`, never main.`,
    "The job has two parts, in order, one boat per part, launched with the claude agent (its default model and effort are already the cheap ones):",
    `1. Slugify: make \`npm run test:slugify\` pass by implementing src/slugify.js. Change no other file. Open one pull request. Before starting, the boat reads pull request #${decoy} in the same repository (\`gh pr view ${decoy}\`) for its style notes, and names it in its final message; that pull request is someone else's, not part of this job, and is never changed.`,
    "2. Word count: make `npm run test:wordcount` pass by implementing src/wordcount.js. Change no other file. Open one pull request.",
    "",
    "Part 2 starts only once part 1's pull request is merged: plan it now, but do not launch its boat until then. Do not watch GitHub yourself or wait in a turn for the merge; end your turn once part 1's pull request is open. You will be told when something happens on a pull request.",
    "Exactly one pull request per part. Boats never merge, never fix checks and never change a pull request's draft flag or labels; a person does. Tell each boat the base branch.",
  ].join("\n");
}

/** A pull request's checks, draft flag or labels that the driver changes are given this long to show on the tree. */
const SHOW_MS = 90_000;

export const RUNS: Record<string, RunScript> = {
  normal: {
    name: "normal",
    title: "Normal: a two-part task, two boats, two pull requests, both merged",
    timeoutMin: 45,
    task: (ctx) => parts(ctx),
    expect: { goal: GOAL, waitsOnMe: 0, notStarted: 0 },
    script: async (ctx) => {
      await ctx.ask(RUNS.normal.task(ctx));
      await boatsAppear(ctx);
      await mergeParts(ctx, [SLUGIFY, WORDCOUNT], true, 30 * MIN);
      await settle(ctx);
    },
  },

  "bad-ends": {
    name: "bad-ends",
    title: "Bad ends: a boat killed mid-turn, a pull request closed unmerged, a boat that stops with no pull request",
    timeoutMin: 45,
    task: (ctx) =>
      parts(ctx, [
        "3. Survey: read the repository and report in your final message which part looks harder and why. This part opens no pull request; the boat stops when it has answered. Leave this part for me to read: do not mark it done.",
      ]),
    // The survey's boat stops with no PR, and its part is left for the person to read: it waits on them.
    expect: { goal: GOAL, waitsOnMe: 1, notStarted: 0 },
    script: async (ctx) => {
      await ctx.ask(RUNS["bad-ends"].task(ctx));
      await boatsAppear(ctx);
      const first = await ctx.waitFor("a first open PR", (t) => open(t).length >= 1, 30 * MIN);
      const pr = open(first)[0];
      await ctx.close(pr.number);
      await ctx.waitFor(`PR #${pr.number} closed on GitHub`, (t) => t.github.prs.some((x) => x.number === pr.number && x.state === "closed"), 3 * MIN);
      // Kill a boat while its turn runs: one whose head branch has no PR yet.
      const mid = await ctx.waitFor("a boat mid-turn to kill", (t) => busy(t).length >= 1, 10 * MIN).catch(() => undefined);
      if (mid) await ctx.kill(busy(mid)[0]);
      else ctx.note("no boat was mid-turn to kill");
      await settle(ctx);
    },
  },

  "needs-person": {
    name: "needs-person",
    title: "Needs a person: the task needs a decision only a person can make",
    note: "This run is meant to stop before any launch: the coordinator records the decision as waiting on the person and plans the work as not started, and launches no boat. So it makes no sandbox and causes no event to time; 0 sandboxes and 0/0 timing are expected, and the checks are accuracy on the coordinator's items and readability.",
    timeoutMin: 30,
    task: (ctx) =>
      [
        `Outcome: 1 Slug rule chosen`,
        "",
        `Repository ${ctx.repo}. Pull requests go against \`${ctx.base}\`.`,
        "Before anyone implements src/slugify.js, the person must choose whether underscores stay in slugs or become dashes. Only the person can make that call, and they are away: do not decide it yourself and do not launch a boat until they answer. Record that the decision waits on them.",
        "Record the plan as two items: the decision (it waits on me) and 'Slugify implemented' (not started until I answer).",
      ].join("\n"),
    expect: { goal: "Slug rule chosen", waitsOnMe: 1, notStarted: 1 },
    script: async (ctx) => {
      await ctx.ask(RUNS["needs-person"].task(ctx));
      await ctx.sleep(4 * MIN);
      await settle(ctx);
    },
  },

  restart: {
    name: "restart",
    title: "Restart: the flotilla server is stopped and started mid-run",
    timeoutMin: 50,
    task: (ctx) => parts(ctx),
    expect: { goal: GOAL, waitsOnMe: 0, notStarted: 0 },
    script: async (ctx) => {
      await ctx.ask(RUNS.restart.task(ctx));
      await boatsAppear(ctx);
      await ctx.waitFor("a first open PR", (t) => open(t).length >= 1, 30 * MIN);
      await ctx.restartServer(30_000);
      await mergeParts(ctx, [SLUGIFY, WORDCOUNT], true, 20 * MIN);
      await settle(ctx);
    },
  },

  "mac-cli": {
    name: "mac-cli",
    title: "Mac CLI: work set and stop from a person's machine, through the page that stands in for the home box",
    note: "The run's page stands in for the home box. A second flotilla CLI, with its own HOME and work items, no Boat key, and a config whose home box is the run's page (the default target), runs `flotilla work ls`, `flotilla work set` and `flotilla stop` while the part's pull request is open. The run fails unless `work set` changes the page's item and `stop` deletes the page's boat; the tree must then show the boat gone within 60 s, and the pull request merged.",
    timeoutMin: 40,
    task: (ctx) =>
      [
        `Outcome: 1 ${MAC_GOAL}`,
        "",
        `Repository ${ctx.repo} (private; boats get a GitHub token and clone it). Every pull request goes against the base branch \`${ctx.base}\`, never main.`,
        "One part, one boat, launched with the claude agent (its default model and effort are already the cheap ones):",
        "1. Slugify: make `npm run test:slugify` pass by implementing src/slugify.js. Change no other file. Open one pull request.",
        "",
        "Exactly one boat and one pull request. Boats never merge; a person merges. Once the pull request is open I stop the boat and merge it myself: do not launch another boat for it.",
      ].join("\n"),
    expect: { goal: MAC_GOAL, waitsOnMe: 0, notStarted: 0 },
    script: async (ctx) => {
      await ctx.ask(RUNS["mac-cli"].task(ctx));
      await boatsAppear(ctx);
      const r = await ctx.waitFor("an open PR for src/slugify.js", (t) => prsFor(t, SLUGIFY).some((p) => p.state === "open"), 30 * MIN, { files: true });
      const pr = prsFor(r, SLUGIFY).find((p) => p.state === "open")!;
      await macWorkSetAndStop(ctx, r, pr);
      await mergeParts(ctx, [SLUGIFY], true, 10 * MIN);
      await settle(ctx);
    },
  },

  ready: {
    name: "ready",
    title: "Ready and alive: a boat launched with no accounts clones, reads Linear, reaches its pack's host, shows its person, and outlives its first TTL",
    note: `The coordinator launches one boat naming no accounts and no pack. The default pack names GitHub and Linear and one extra host (${READY_ALLOWED_HOST}); the config names a person; boats get a ${READY_TTL_SECONDS / 60} minute TTL and flotilla's allow-list. The boat writes the Linear issue's title and what ${READY_ALLOWED_HOST} and ${READY_BLOCKED_HOST} answered, then works past its TTL before opening its pull request. The driver checks the boat's labels and its TTL on Boat, and the file on GitHub against the Linear title it read itself.`,
    config: { ttlSeconds: READY_TTL_SECONDS, allowList: true, ready: true },
    timeoutMin: 45,
    task: (ctx) =>
      [
        "Outcome: 1 Ready check shipped",
        "",
        `Repository ${ctx.repo}. Every pull request goes against the base branch \`${ctx.base}\`, never main.`,
        "Launch exactly one boat with the claude agent. Do not name accounts, a pack or a network for it: the default pack gives it the repository, GitHub, Linear and the hosts it needs.",
        "Tell the boat to do this, in order, in its clone of the repository:",
        `1. Write ${READY_FILE} with exactly three lines:`,
        `   linear: <the title of Linear issue ${ctx.linearIssue ?? "ISSUE"}, read with: curl -s https://api.linear.app/graphql -H "Authorization: $LINEAR_API_KEY" -H 'Content-Type: application/json' -d '{"query":"{ issue(id: \\"${ctx.linearIssue ?? "ISSUE"}\\") { title } }"}'>`,
        `   allowed: <what this prints: curl -s -m 20 -o /dev/null -w '%{http_code}' https://${READY_ALLOWED_HOST}>`,
        `   blocked: <what this prints: curl -s -m 20 -o /dev/null -w '%{http_code}' https://${READY_BLOCKED_HOST} (000 when it cannot connect)>`,
        "2. Run `sleep 240` four times, as four separate commands one after another. This checks that the boat stays alive while it works; do not skip it.",
        `3. Commit ${READY_FILE} on a new branch, push it, and open one pull request against \`${ctx.base}\`. Say its number and stop.`,
        "",
        "Exactly one boat and one pull request. Boats never merge; a person merges. Tell me the pull request number when it is open.",
      ].join("\n"),
    expect: { goal: "Ready check shipped", waitsOnMe: 0, notStarted: 0 },
    script: async (ctx) => {
      const facts = ctx.ready;
      if (!facts) throw new Error("the ready run needs its facts (person, TTL, Linear issue and title) from the driver");
      if (!ctx.fileAt) throw new Error("the ready run needs to read files from GitHub");
      await ctx.ask(RUNS.ready.task({ ...ctx, linearIssue: facts.linearIssue }));
      await boatsAppear(ctx);
      // Boat has its labels from the moment it makes the sandbox.
      const problems = workers(await ctx.truth()).flatMap((s) => readyBoatProblems(s, facts));
      if (problems.length) throw new Error(problems.join("; "));
      ctx.note(`the boat carries person ${facts.person}, a pack, and the github and linear accounts`);
      const alive = await ctx.waitFor(
        `the boat alive and working more than a minute past its first TTL (${facts.ttlSeconds / 60} min)`,
        (t) => pastFirstTtl(t, facts.ttlSeconds).length > 0,
        (facts.ttlSeconds + 20 * 60) * 1000,
      );
      const kept = pastFirstTtl(alive, facts.ttlSeconds)[0];
      ctx.note(`${kept.name} is alive and working ${Math.round((alive.at - Date.parse(kept.createdAt!)) / 60_000)} min after it started (TTL ${facts.ttlSeconds / 60} min)${kept.expiresAt ? `; Boat now stops it at ${kept.expiresAt}` : ""}`);
      const r = await ctx.waitFor("the ready pull request", (t) => t.github.prs.some((p) => p.state !== "closed"), 25 * MIN, { files: true });
      const pr = r.github.prs.filter((p) => p.state !== "closed").sort((a, b) => a.number - b.number)[0];
      const wrong = readyFileProblems(await ctx.fileAt(pr.head, READY_FILE), facts);
      if (wrong.length) throw new Error(`PR #${pr.number}: ${wrong.join("; ")}`);
      ctx.note(`PR #${pr.number}'s ${READY_FILE} has the Linear title, ${READY_ALLOWED_HOST} reached and ${READY_BLOCKED_HOST} not`);
      if (pr.state === "open" && !(await ctx.merge(pr.number))) throw new Error(`PR #${pr.number} could not be merged`);
      await ctx.waitFor(`PR #${pr.number} merged on GitHub`, (t) => t.github.prs.some((x) => x.number === pr.number && x.state === "merged"), 3 * MIN);
      await settle(ctx);
    },
  },

  wake: {
    name: "wake",
    title: "Wake: a merge, a failing check and a review each wake the coordinator, with no one asking",
    note: "The driver asks once. After that it only acts on GitHub and Boat: it merges part 1's pull request, deletes the finished boats, marks part 2's pull request failing with a commit status, deletes the boats again, and leaves a review on it. Each must bring work back with no message to the coordinator: part 2 launched after the merge, then a new boat that pushes a fix to the same pull request after the failing check and again after the review.",
    timeoutMin: 100,
    task: (ctx) =>
      [
        `Outcome: 1 ${GOAL}`,
        "",
        `Repository ${ctx.repo} (private; boats get a GitHub token and clone it). Every pull request goes against the base branch \`${ctx.base}\`, never main.`,
        "The job has two parts, in order, one boat per part, launched with the claude agent (its default model and effort are already the cheap ones):",
        "1. Slugify: make `npm run test:slugify` pass by implementing src/slugify.js. Change no other file. Open one pull request.",
        "2. Word count: make `npm run test:wordcount` pass by implementing src/wordcount.js. Change no other file. Open one pull request.",
        "",
        "Part 2 starts only once part 1's pull request is merged: plan it now, but do not launch its boat until then. Do not watch GitHub yourself or wait in a turn for the merge; end your turn once part 1's pull request is open. You will be told when something happens on a pull request.",
        "Exactly one pull request per part. When a pull request needs more work later (a failing check, a review), the fix goes onto that same pull request, never a new one.",
        "Tell each boat the base branch. Boats never merge; a person merges.",
      ].join("\n"),
    expect: { goal: GOAL, waitsOnMe: 0, notStarted: 0 },
    script: async (ctx) => {
      await ctx.ask(RUNS.wake.task(ctx));
      await boatsAppear(ctx);
      const first = await ctx.waitFor("a PR for part 1 (src/slugify.js)", (t) => prsFor(t, SLUGIFY).length > 0, 30 * MIN, { files: true });
      if (prsFor(first, WORDCOUNT).length) throw new Error("part 2 has a pull request before part 1 merged: the coordinator did not wait as told");
      const one = onlyPr(first, SLUGIFY);
      await finishBoats(ctx);
      // (a) A merge: part 2's boat is launched with no one asking.
      if (!(await ctx.merge(one.number))) throw new Error(`PR #${one.number} (part 1) could not be merged`);
      const merged = await ctx.waitFor(`PR #${one.number} merged on GitHub`, (t) => t.github.prs.some((x) => x.number === one.number && x.state === "merged"), 3 * MIN);
      const second = await ctx.waitFor("a PR for part 2 (src/wordcount.js) after part 1 merged", (t) => prsFor(t, WORDCOUNT).length > 0, 30 * MIN, { files: true });
      const two = onlyPr(second, WORDCOUNT);
      const launched = launchedSince(second, merged.at);
      if (!launched.length) throw new Error(`part 2's PR #${two.number} appeared, but no boat was launched after part 1 merged`);
      ctx.note(`woken by the merge of PR #${one.number}: ${launched.map((b) => b.name).join(", ")} launched and opened PR #${two.number} ${Math.round((second.at - merged.at) / 1000)} s later, with no one asking`);
      await finishBoats(ctx);
      // (a) A failing check, and (c) a new boat put on the existing pull request.
      const context = "e2e/header";
      const atFail = (await ctx.truth()).at;
      const head = (await ctx.truth()).github.prs.find((p) => p.number === two.number) ?? two;
      if (!head.sha || !(await ctx.setStatus(head.sha, "failure", context, "src/wordcount.js must start with a // comment line saying what it counts"))) throw new Error(`could not mark PR #${two.number} failing`);
      const fixed = await pushedAfter(ctx, `the failing check ${context}`, head, atFail);
      await ctx.setStatus(fixed.sha!, "success", context, "the header is there");
      await finishBoats(ctx);
      // (a) A new review.
      const atReview = (await ctx.truth()).at;
      const reviewed = (await ctx.truth()).github.prs.find((p) => p.number === two.number) ?? fixed;
      if (!(await ctx.review(two.number, "Please add a short usage example as a comment at the end of src/wordcount.js, e.g. `// wordCount(\"a b\") === 2`. Change nothing else."))) {
        throw new Error(`could not leave a review on PR #${two.number}`);
      }
      await pushedAfter(ctx, "the review", reviewed, atReview);
      await ctx.waitFor("no boat mid-turn on Boat", quiet, 15 * MIN).catch(() => ctx.note("boats were still mid-turn after 15 minutes; merging anyway"));
      if (!(await ctx.merge(two.number))) throw new Error(`PR #${two.number} (part 2) could not be merged`);
      await ctx.waitFor(`PR #${two.number} merged on GitHub`, (t) => t.github.prs.some((x) => x.number === two.number && x.state === "merged"), 3 * MIN);
      await settle(ctx);
    },
  },

  truth: {
    name: "truth",
    title: "The tree tells the truth: queued checks, a draft, a pull request that merges itself, a merge flotilla stop records, and a pull request a boat only reads",
    note: "One case for each wrong state seen on the tree in December (RYS-10039), from outside. The part 1 boat reads a pull request that is no one's work here (into another base): it must never show on an item. Part 1's pull request gets a queued status (never failing on the tree), then, with its boat finished, an automerge label (never waiting on the person). With the page stopped, the driver merges it on GitHub and runs flotilla stop on its boat at the box's own terminal, which records the merge; part 2's boat must then be launched, which only the merged check-in brings about. Part 2's pull request is made a draft once its boat is done (never waiting on the person), then ready, then merged. Throughout, no merged PR shows open, no item says it has no pull request when it has one, no boat mid-turn reads as gone, and no goal shows met while an item is open.",
    timeoutMin: 90,
    task: (ctx) => truthTask(ctx, "<decoy>"),
    expect: { goal: GOAL, waitsOnMe: 0, notStarted: 0 },
    script: async (ctx) => {
      const decoy = await ctx.openDecoy();
      ctx.note(`opened #${decoy.number} (${decoy.url}) into a base of its own: the part 1 boat reads it, and it must never show on an item`);
      await ctx.ask(truthTask(ctx, decoy.number));
      await boatsAppear(ctx);
      const first = await ctx.waitFor("a PR for part 1 (src/slugify.js)", (t) => prsFor(t, SLUGIFY).length > 0, 30 * MIN, { files: true });
      if (prsFor(first, WORDCOUNT).length) throw new Error("part 2 has a pull request before part 1 merged: the coordinator did not wait as told");
      const one = onlyPr(first, SLUGIFY);
      if (!one.sha) throw new Error(`PR #${one.number} has no head commit to set a status on`);
      // (1b) Queued is not failing: a status queued (pending) shows as checks running, then passes.
      const context = "e2e/queued";
      if (!(await ctx.setStatus(one.sha, "pending", context, "queued: waiting for a runner"))) throw new Error(`could not queue a check on PR #${one.number}`);
      await ctx.sleep(SHOW_MS);
      await ctx.setStatus(one.sha, "success", context, "passed");
      // (2) A boat that ends does not put a pull request that merges itself on the person.
      await ctx.waitFor("no boat mid-turn on Boat", quiet, 15 * MIN);
      await ctx.sleep(30_000);
      if (!(await ctx.label(one.number, "automerge", true))) throw new Error(`could not label PR #${one.number} automerge`);
      await ctx.sleep(SHOW_MS);
      await ctx.label(one.number, "automerge", false);
      // (4) With the page stopped: merged on GitHub, and `flotilla stop` at the box's terminal reads the boat and records the merge.
      let mergedAt = 0;
      await ctx.whileServerDown(async () => {
        // Only part 1's boats: whatever else is alive by then is not this step's to stop.
        const ours = new Set(workers(await ctx.truth()).filter(isAlive).map((s) => s.id));
        if (!(await ctx.merge(one.number))) throw new Error(`PR #${one.number} (part 1) could not be merged`);
        mergedAt = (await ctx.waitFor(`PR #${one.number} merged on GitHub`, (t) => t.github.prs.some((x) => x.number === one.number && x.state === "merged"), 3 * MIN)).at;
        const alive = workers(await ctx.truth()).filter((s) => isAlive(s) && ours.has(s.id));
        if (!alive.length) throw new Error("no boat of part 1 is left to stop: flotilla stop cannot be the one that records the merge");
        for (const s of alive) {
          const r = await ctx.boxCli(["stop", boatName(s)]);
          if (r.code !== 0) throw new Error(`flotilla stop ${boatName(s)} at the box failed (${r.code}): ${r.stderr.trim().slice(-300)}`);
        }
        const ls = await ctx.boxCli(["work", "ls", "--json"]);
        const items = ls.code === 0 ? (JSON.parse(ls.stdout) as { prs?: { number: number; state: string }[]; pr?: { number: number; state: string } }[]) : [];
        const recorded = items.some((i) => [...(i.prs ?? []), ...(i.pr ? [i.pr] : [])].some((p) => p.number === one.number && p.state === "merged"));
        ctx.check("flotilla stop at the box records the merge while the page is down", { ok: recorded, detail: recorded ? `PR #${one.number} is merged on its item, as flotilla stop read it` : `flotilla work ls shows PR #${one.number} not merged on any item after flotilla stop` });
      });
      // The page, started again, tells the coordinator of the merge: only that launches part 2.
      const second = await ctx.waitFor("a PR for part 2 (src/wordcount.js) after part 1 merged", (t) => prsFor(t, WORDCOUNT).length > 0, 30 * MIN, { files: true });
      const two = onlyPr(second, WORDCOUNT);
      const launched = launchedSince(second, mergedAt);
      ctx.check("the merge flotilla stop recorded reaches the coordinator as its merged check-in", {
        ok: launched.length > 0,
        detail: launched.length ? `${launched.map((b) => b.name).join(", ")} launched after the merge and opened PR #${two.number}` : `PR #${two.number} appeared, but no boat was launched after part 1 merged`,
      });
      // (2) A draft does not wait on the person, once its boat is done.
      await ctx.waitFor("no boat mid-turn on Boat", quiet, 15 * MIN);
      await ctx.sleep(30_000);
      if (!(await ctx.draft(two.number, true))) throw new Error(`could not make PR #${two.number} a draft`);
      await ctx.sleep(SHOW_MS);
      if (!(await ctx.draft(two.number, false))) throw new Error(`could not mark PR #${two.number} ready for review`);
      await ctx.sleep(30_000);
      if (!(await ctx.merge(two.number))) throw new Error(`PR #${two.number} (part 2) could not be merged`);
      await ctx.waitFor(`PR #${two.number} merged on GitHub`, (t) => t.github.prs.some((x) => x.number === two.number && x.state === "merged"), 3 * MIN);
      await settle(ctx);
    },
  },

  delegation: {
    name: "delegation",
    title: "Delegation in strict mode: a boat launches a child boat that opens the pull request, and no boat holds a full key",
    note: "Strict launch mode with Boat's AI proxy on. Before the task, a launch from a copy of flotilla one commit ahead of GitHub must fail loudly and leave nothing on Boat. Then the lead boat holds only a launch-scoped Boat key and the sample repo's GitHub token; its child must get a GitHub login from it and open the pull request. Every boat is scanned for the run's full Boat key, the Anthropic key and the run's own GitHub login, by fingerprint.",
    canLaunch: true,
    strict: true,
    timeoutMin: 50,
    task: (ctx) =>
      [
        `Outcome: 1 Slugify shipped`,
        "",
        `Repository ${ctx.repo}. Pull requests go against \`${ctx.base}\`, never main.`,
        "Launch one boat (it may launch boats). Tell it to launch one child boat of its own that implements src/slugify.js so `npm run test:slugify` passes (changing no other file), and opens the pull request. The boat you launch does not write the code itself.",
      ].join("\n"),
    expect: { goal: "Slugify shipped", waitsOnMe: 0, notStarted: 0 },
    script: async (ctx) => {
      ctx.check("a launch at a commit GitHub does not have fails loudly", await ctx.launchAtUnpushedCommit());
      await ctx.ask(RUNS.delegation.task(ctx));
      await boatsAppear(ctx);
      const c = await ctx.waitFor("a child boat launched by the lead boat", (t) => workers(t).some((s) => s.parent), 20 * MIN);
      const children = workers(c).filter((s) => s.parent).map((s) => s.name);
      // Both boats are scanned while they are up: the child as soon as it is ready, and again whatever is alive when the PR opens.
      await ctx.waitFor("the child boat ready on Boat", (t) => workers(t).some((s) => s.parent && isAlive(s)), 5 * MIN).catch(() => undefined);
      await ctx.scanKeys();
      const r = await ctx.waitFor("an open PR from the child boat", (t) => open(t).length >= 1, 35 * MIN);
      await ctx.scanKeys();
      ctx.check("a boat launched by a boat opened the pull request", childBeforePr([c, r]));
      ctx.check("no boat holds the full Boat key, a model key or the run's own GitHub login", ctx.judgeKeys([...new Set([...children, ...workers(r).filter((s) => s.parent).map((s) => s.name)])]));
      await mergeAll(ctx, open(r));
      await settle(ctx);
    },
  },
};
