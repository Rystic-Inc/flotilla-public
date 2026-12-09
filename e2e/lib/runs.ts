// The six runs. Each is a task for the coordinator and a script of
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
  /** The most the whole run may take before the driver ends it. */
  timeoutMin: number;
  task: (ctx: Pick<RunContext, "repo" | "base">) => string;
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
