// RYS-10039, "the tree tells the truth": a case for each wrong state seen on the tree (5–9 December), each
// worked out the way the tree reads it now. Item states come from GitHub when read, pull requests join an item
// only through its boats' own branches, `flotilla stop` still gets the merged check-in to the coordinator, and a
// coordinator's goal is honest.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Glance } from "../src/checkin.ts";
import type { BoatInfo, Fleet } from "../src/fleet.ts";
import { endGoalCommand, goalFile, goalNotMet, openForGoal } from "../src/goal.ts";
import { goalGated } from "../src/mcp.ts";
import { buildTree } from "../src/tree.ts";
import type { FleetTool } from "../src/tools.ts";
import { WorkStore, asRead, prTruth, type PullRequest, type WorkItem } from "../src/work.ts";
import { WorkTracker, checksOf, deriveState, failingChecks, readBoatGit, type GitHubReader } from "../src/work-tracker.ts";

const pr = (n: number, state: PullRequest["state"], extra: Partial<PullRequest> = {}): PullRequest => ({ url: `https://github.com/o/r/pull/${n}`, repo: "o/r", number: n, state, ...extra });
const boat = (name: string, item?: string, extra: Partial<BoatInfo> = {}): BoatInfo => ({ id: `bx_${name}`, name, state: "ready", harness: "claude", accounts: [], ...(item ? { item } : {}), ...extra });
const glance = (name: string, g: Partial<Glance>): Glance => ({ name, events: 3, working: false, failed: false, ...g });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const flush = () => new Promise((r) => setTimeout(r, 10));
const store = () => new WorkStore(join(mkdtempSync(join(tmpdir(), "flotilla-truth-")), "work.json"));

/**
 * Boats and GitHub in memory. Each boat's clone is given as lines of the branch script's output: `b` is a local
 * branch whose tip is the boat's own commit `sha-b`; `~b:c` a branch on the remote at commit c; `@:c` a commit
 * the boat made; `b=c` a local branch at commit c that the boat did not make (checked out from someone else).
 */
function world(opts: { tell?: boolean; work?: WorkStore } = {}) {
  const boats: BoatInfo[] = [];
  const glances = new Map<string, Partial<Glance>>();
  const clones = new Map<string, string>();
  const pulls = new Map<number, PullRequest>();
  const told: string[] = [];
  const work = opts.work ?? store();
  const url = "https://t@github.com/o/r.git";
  const fleet = {
    config: { accounts: {} },
    work,
    hooks: {} as Fleet["hooks"],
    list: async () => boats,
    find: async (n: string) => boats.find((b) => b.name === n)!,
    exec: async (n: string) => ({
      exitCode: 0,
      stdout: (clones.get(n)?.split(",") ?? [])
        .map((b) => {
          if (b.startsWith("~") || b.startsWith("@")) return `${url}\t${b.split(":")[0]}\t${b.split(":")[1]}\n`;
          if (b.includes("=")) return `${url}\t${b.split("=")[0]}\t${b.split("=")[1]}\n`;
          return `${url}\t${b}\tsha-${b}\n${url}\t@\tsha-${b}\n`;
        })
        .join(""),
      stderr: "",
    }),
    stop: async (n: string) => {
      await fleet.hooks.beforeStop?.(n);
      boats.splice(boats.findIndex((b) => b.name === n), 1);
    },
  };
  const github: GitHubReader = {
    pull: async (_repo, n) => pulls.get(n),
    pullForBranch: async (_repo, branch, since, commits) =>
      [...pulls.values()]
        .filter((p) => p.branch === branch && (!since || !p.createdAt || Date.parse(p.createdAt) >= since) && (!commits || commits.has(p.head ?? `sha-${p.branch}`)))
        .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.number - a.number)[0],
  };
  const tracker = (tell = opts.tell ?? true) =>
    new WorkTracker(fleet as unknown as Fleet, {
      github,
      glance: async (bs) => bs.map((b) => glance(b.name, glances.get(b.name) ?? {})),
      ...(tell ? { onPrNews: (item, news) => void told.push(`${item.title} #${news.pr.number} ${news.what}`) } : {}),
    });
  return { boats, glances, clones, pulls, told, work, fleet, tracker };
}
const settle = async (t: WorkTracker) => {
  await t.sync();
  await flush();
  await t.sync();
};

const item = (extra: Partial<WorkItem>): WorkItem => ({ id: "w1", group: "g", title: "Slugify implemented", state: "now", boats: ["a"], history: [], createdAt: 0, updatedAt: 0, ...extra });

test("1a: an item whose boat stopped while its pull request exists does not read as stopped with no pull request", async () => {
  // The boat opens its PR mid-turn and is deleted before its turn ends: its history names the PR, and that
  // is the moment its branches are read, so the PR is on the item before the boat is gone.
  const w = world();
  const t = w.tracker();
  const [it] = w.work.add([{ title: "Slugify implemented" }]);
  w.boats.push(boat("s", it.id));
  w.clones.set("s", "slug");
  w.pulls.set(5, pr(5, "open", { branch: "slug", createdAt: ago(-1000) }));
  w.glances.set("s", { working: true, promptId: "p", prs: [{ url: "https://github.com/o/r/pull/5", label: "" }] });
  await settle(t);
  assert.deepEqual(w.work.get(it.id)!.prs?.map((p) => p.number), [5], "found while the boat still works");
  w.boats.length = 0;
  await t.sync();
  const got = w.work.get(it.id)!;
  assert.equal(got.state, "you");
  assert.equal(got.history.at(-1)?.why, "pull request #5 is open for review");
  assert.ok(!got.history.some((h) => /with no pull request/.test(h.why ?? "")), got.history.map((h) => h.why).join("; "));

  // A boat read once (its branch pushed), that opens its PR and is gone before the next read: its branch, kept on the
  // item with the commit it pushed there, still finds the PR.
  const [other] = w.work.add([{ title: "Word count implemented" }]);
  w.boats.push(boat("wc", other.id, { createdAt: ago(60_000) }));
  w.clones.set("wc", "count");
  w.glances.set("wc", { status: "done", promptId: "q" });
  await settle(t);
  assert.deepEqual(w.work.get(other.id)!.boatBranches?.map((b) => [b.branch, b.heads]), [["count", ["sha-count"]]]);
  w.boats.length = 0;
  w.pulls.set(6, pr(6, "open", { branch: "count", createdAt: ago(-2000) }));
  await t.sync();
  assert.deepEqual([w.work.get(other.id)!.prs?.map((p) => p.number), w.work.get(other.id)!.state], [[6], "you"]);
});

test("1b: queued checks are not failing; a check is judged by its newest run", () => {
  // Cancelled because a newer run of the same check started, which is queued: pending, not failing.
  const runs = { check_runs: [{ id: 1, name: "test", status: "completed", conclusion: "cancelled" }, { id: 2, name: "test", status: "queued", conclusion: null }] };
  assert.equal(checksOf(runs, undefined), "pending");
  assert.deepEqual(failingChecks(runs, undefined), []);
  // Failed, then re-run and green.
  assert.equal(checksOf({ check_runs: [{ id: 3, name: "lint", status: "completed", conclusion: "failure" }, { id: 4, name: "lint", status: "completed", conclusion: "success" }] }, undefined), "green");
  // The newest run failing is failing, whatever came before.
  assert.equal(checksOf({ check_runs: [{ id: 5, name: "e2e", status: "completed", conclusion: "success" }, { id: 6, name: "e2e", status: "completed", conclusion: "failure" }] }, undefined), "failing");
  // A status re-set to pending (queued again after it failed): GitHub's combined state is pending.
  assert.equal(checksOf(undefined, { state: "pending", statuses: [{ context: "ci", state: "pending" }] }), "pending");
  // The tree box says so.
  const tree = buildTree({ coordinators: [], boats: [], items: [item({ state: "now", boats: [], pr: pr(9, "open", { checks: "pending" }), prs: [pr(9, "open", { checks: "pending" })] })] });
  assert.equal(tree.owners[0].branches[0].items[0].r, "#9 checks");
});

test("1c: a merged pull request is never shown open, and its item is done whatever state was stored", () => {
  for (const stored of ["now", "you", "left"] as const) {
    const it = item({ state: stored, pr: pr(7, "merged", { mergedAt: "2026-12-08T10:00:00Z" }), prs: [pr(7, "merged", { mergedAt: "2026-12-08T10:00:00Z" })] });
    const row = buildTree({ coordinators: [], boats: [], items: [it] }).owners[0].branches[0].items[0];
    assert.deepEqual([row.s, row.r], ["done", "✓ #7 merged"], stored);
    assert.match(row.t, /done since 2026-12-08 10:00 UTC, by flotilla: pull request #7 merged \(GitHub\)/);
  }
  assert.equal(prTruth(item({ state: "done", pr: pr(7, "merged"), prs: [pr(7, "merged")] })), undefined, "agrees: nothing to say");
});

test("1d: a running boat is shown running, not stopped", () => {
  // The item was left `you` ("stopped working") by the last pass, and its boat has been told more work since.
  const it = item({ state: "you", history: [{ at: 1, to: "you", by: "flotilla", why: "a stopped working with no pull request" }] });
  const tree = buildTree({ coordinators: [], boats: [{ name: "a", state: "ready", item: "w1", glance: { working: true } }], items: [it] });
  const rows = tree.owners[0].branches[0].items;
  assert.match(rows[0].t, /Boats: a \(working, started by/);
  // The state rules say so on the next pass, over the stored state: a turn running is firm.
  assert.equal(deriveState({ boats: ["a"] }, { live: [{ boat: boat("a", "w1"), glance: glance("a", { working: true }) }] })?.state, "now");
});

test("1e: an item whose pull requests merged is not 'not started', even when it was set back by hand after it was done", async () => {
  const w = world();
  const t = w.tracker();
  const [it] = w.work.add([{ title: "Words shipped" }]);
  w.boats.push(boat("w", it.id));
  w.clones.set("w", "words");
  w.pulls.set(3, pr(3, "merged", { branch: "words", createdAt: ago(-1000) }));
  w.glances.set("w", { status: "done", promptId: "p" });
  await settle(t);
  assert.equal(w.work.get(it.id)!.state, "done");
  w.boats.length = 0;
  w.work.update(it.id, { state: "left" }, "c1", "replanned");
  // Read at once, before any pass: the tree and the work list say done.
  assert.equal(asRead(w.work.get(it.id)!).state, "done");
  assert.equal(buildTree({ coordinators: [], boats: [], items: w.work.list() }).owners[0].branches[0].items[0].s, "done");
  // And the next pass moves it back, though the item was done before (it used to be passed over for good).
  await t.sync();
  assert.equal(w.work.get(it.id)!.state, "done");
});

test("2: a boat that ends does not put a draft, or a pull request that merges itself, on the person", async () => {
  const ended = [{ boat: boat("a", "w1"), glance: glance("a", { status: "needs_you", reason: "waiting for your review" }) }];
  assert.deepEqual(deriveState({ boats: ["a"] }, { live: ended, pr: pr(4, "open", { draft: true }) }), { state: "now", why: "pull request #4 is a draft", firm: true });
  assert.deepEqual(deriveState({ boats: ["a"] }, { live: ended, pr: pr(4, "open", { automerge: true, checks: "pending" }) }), { state: "now", why: "pull request #4 merges itself once its checks pass", firm: true });
  assert.equal(deriveState({ boats: ["a"] }, { live: [], pr: pr(4, "open", { draft: true }) })?.state, "now", "its boat gone");
  // A pull request for review, with no one else to merge it, waits on the person; one with a failing check too.
  assert.equal(deriveState({ boats: ["a"] }, { live: ended, pr: pr(4, "open") })?.state, "you");
  assert.equal(deriveState({ boats: ["a"] }, { live: [], pr: pr(4, "open", { automerge: true, checks: "failing" }) })?.state, "you");
  // Read: a stored `you` with a draft reads now, with the draft in its box and nothing on the person.
  const tree = buildTree({ coordinators: [], boats: [], items: [item({ state: "you", boats: [], pr: pr(4, "open", { draft: true }), prs: [pr(4, "open", { draft: true })] })] });
  assert.deepEqual([tree.owners[0].branches[0].items[0].s, tree.owners[0].branches[0].items[0].r], ["now", "#4 draft"]);
  assert.deepEqual(tree.meta.needs, []);
  // The tracker moves it so too, and an open PR set done by hand reads as waiting on the person again.
  assert.equal(prTruth(item({ state: "done", pr: pr(8, "open"), prs: [pr(8, "open")] }))?.state, "you");
  assert.equal(prTruth(item({ state: "done", pr: pr(8, "open", { automerge: true }), prs: [pr(8, "open", { automerge: true })] }))?.state, "now");
});

test("3: a pull request joins an item only through its boat's own branch: not by a link, not from a branch the boat checked out", async () => {
  const w = world();
  const t = w.tracker();
  const [p7] = w.work.add([{ title: "P7 harness" }]);
  w.boats.push(boat("p7", p7.id));
  // Its own branch, and a branch it checked out to read another pull request (`gh pr checkout`): tip not its commit.
  w.clones.set("p7", "p7-impl,review=theirs");
  w.pulls.set(12, pr(12, "open", { branch: "p7-impl", createdAt: ago(-1000) }));
  w.pulls.set(9293, { ...pr(9293, "open", { branch: "review", head: "theirs", createdAt: ago(-1500) }), url: "https://github.com/x/sim/pull/9293", repo: "x/sim" });
  w.pulls.set(9415, pr(9415, "open", { branch: "starred", head: "theirs", createdAt: ago(-2000) }));
  w.glances.set("p7", { status: "done", promptId: "p", prs: [{ url: "https://github.com/x/sim/pull/9293", label: "" }, { url: "https://github.com/o/r/pull/9415", label: "" }, { url: "https://github.com/o/r/pull/12", label: "" }] });
  await settle(t);
  await settle(t);
  const got = w.work.get(p7.id)!;
  assert.deepEqual(got.prs?.map((p) => p.number), [12]);
  assert.deepEqual(got.boatBranches?.map((b) => b.branch), ["p7-impl"]);
  // The script's output for such a clone keeps the checked-out branch out of the boat's own.
  const git = readBoatGit("https://github.com/o/r.git\tp7-impl\tc1\nhttps://github.com/o/r.git\treview\tc9\nhttps://github.com/o/r.git\t~review\tc9\nhttps://github.com/o/r.git\t@\tc1\n");
  assert.deepEqual(git.branches, [{ repo: "o/r", branch: "p7-impl" }]);
});

test("4: a merge `flotilla stop` records at a terminal still reaches the coordinator as its merged check-in, once", async () => {
  const work = store();
  // The page's tracker, which tells the coordinator, has seen the PR open.
  const page = world({ work });
  const t = page.tracker();
  const [it] = work.add([{ title: "Slugify implemented", coordinator: "c1" }], "c1");
  page.boats.push(boat("s", it.id));
  page.clones.set("s", "slug");
  page.pulls.set(5, pr(5, "open", { branch: "slug", createdAt: ago(-1000) }));
  page.glances.set("s", { status: "done", promptId: "p" });
  await settle(t);
  assert.equal(work.get(it.id)!.pr?.state, "open");
  // The PR merges and the person runs `flotilla stop s` at a terminal: that process reads the boat as it goes and records the merge.
  page.pulls.set(5, pr(5, "merged", { branch: "slug", createdAt: ago(-1000) }));
  const terminal = world({ work, tell: false });
  terminal.boats.push(boat("s", it.id));
  terminal.clones.set("s", "slug");
  terminal.pulls.set(5, page.pulls.get(5)!);
  terminal.tracker();
  await terminal.fleet.stop("s");
  assert.equal(work.get(it.id)!.pr?.state, "merged");
  assert.deepEqual(terminal.told, [], "the terminal tells no one");
  // The page's next pass tells the coordinator, and only once.
  page.boats.length = 0;
  await t.sync();
  await t.sync();
  assert.deepEqual(page.told, ["Slugify implemented #5 merged"]);
  assert.deepEqual(work.get(it.id)!.told, { "https://github.com/o/r/pull/5": "merged" });
  // A page started again does not tell it twice.
  const again = page.tracker();
  await again.sync();
  assert.deepEqual(page.told, ["Slugify implemented #5 merged"]);
  // A PR the page never saw open, first read (already merged) by the terminal's stop: the page tells it all the same.
  const [quick] = work.add([{ title: "Word count implemented", coordinator: "c1" }], "c1");
  page.pulls.set(6, pr(6, "merged", { branch: "count", createdAt: ago(-2000) }));
  terminal.pulls.set(6, page.pulls.get(6)!);
  terminal.boats.push(boat("wc", quick.id));
  terminal.clones.set("wc", "count");
  await terminal.fleet.stop("wc");
  assert.deepEqual([work.get(quick.id)!.pr?.state, work.get(quick.id)!.told], ["merged", {}]);
  await again.sync();
  assert.deepEqual(page.told, ["Slugify implemented #5 merged", "Word count implemented #6 merged"]);
});

test("4b: an item from before check-ins were kept is not told its old merges again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-truth-legacy-"));
  const path = join(dir, "work.json");
  // Written by an older flotilla: a merged PR and no record of what was told.
  const old: WorkItem = { ...item({ id: "wold", state: "done", boats: [] }), prs: [pr(3, "merged")], pr: pr(3, "merged"), createdAt: Date.now() - 1000 };
  writeFileSync(path, JSON.stringify({ items: [old] }));
  const legacy = new WorkStore(path);
  const w = world({ work: legacy });
  const t = w.tracker();
  await t.sync();
  assert.deepEqual(w.told, [], "its old merge is not news");
  assert.equal(legacy.get("wold")!.told, undefined);
  // When its PRs change, the ones that had ended count as told, and only a new end is told.
  legacy.update("wold", { prs: [pr(3, "merged"), pr(4, "open")], pr: pr(4, "open") });
  assert.deepEqual(legacy.get("wold")!.told, { "https://github.com/o/r/pull/3": "merged" });
  w.pulls.set(3, pr(3, "merged"));
  w.pulls.set(4, pr(4, "closed"));
  await t.sync();
  assert.deepEqual(w.told, ["Slugify implemented #4 closed"]);
  assert.deepEqual(legacy.markTold("wold", [{ url: "https://github.com/o/r/pull/4", state: "closed" }]), [], "told once");
  assert.deepEqual(legacy.markTold("wold", [], ["https://github.com/o/r/pull/4"]), [], "reopened: forgotten, so its next end is news");
  assert.deepEqual(legacy.get("wold")!.told, { "https://github.com/o/r/pull/3": "merged" });
});

test("5a: goal met is refused while an item serving it is open as GitHub has it, even one set done by hand", () => {
  const plan = [
    item({ id: "w1", state: "done", goal: "Words shipped", pr: pr(4, "open"), prs: [pr(4, "open")] }),
    item({ id: "w2", title: "Survey", state: "done", goal: "Words shipped" }),
    item({ id: "w3", title: "Words shipped", group: "Goal", state: "left", goal: "Words shipped" }),
    item({ id: "w4", title: "Other goal's", state: "now", goal: "Glossary shipped" }),
  ];
  const open = openForGoal(plan, "Words shipped");
  assert.deepEqual(open.map((i) => i.id), ["w1"]);
  assert.equal(goalNotMet(open), 'the goal is not met yet: "Slugify implemented" is you (pull request #4 open). Met means what it names exists, e.g. its pull requests are merged.');
});

test("5b: a coordinator's flotilla mcp refuses met while its plan is open, and removes its goal file when the goal ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-goal5-"));
  const marker = goalFile("ab12", dir);
  assert.equal(marker, join(dir, ".flotilla", "goal-ab12"));
  const launch: FleetTool = { name: "fleet_launch", description: "", shape: {}, run: async () => ({ boat: "alpha" }) };
  let plan: WorkItem[] = [item({ goal: "Words shipped", state: "now", coordinator: "ab12" })];
  const tools = goalGated([launch], marker, () => plan);
  const run = (name: string, a: unknown) => tools.find((t) => t.name === name)!.run(undefined as never, a);
  await run("goal_set", { goal: "Words shipped" });
  assert.equal(existsSync(marker), true);
  await assert.rejects(run("goal_set", { goal: "Words shipped", met: true }), /the goal is not met yet: "Slugify implemented" is now/);
  assert.equal(existsSync(marker), true, "refused: the goal goes on");
  plan = [item({ goal: "Words shipped", state: "now", coordinator: "ab12", pr: pr(4, "merged"), prs: [pr(4, "merged")] })];
  await run("goal_set", { goal: "Words shipped", met: true });
  assert.equal(existsSync(marker), false, "met: the goal has ended, and its file is gone");
  await assert.rejects(run("fleet_launch", { name: "beta" }), /set your goal with goal_set before launching/);
  assert.equal(endGoalCommand("ab12"), 'rm -f "$HOME/.flotilla/goal-ab12"');
  assert.throws(() => endGoalCommand("ab12; rm -rf /"), /not a coordinator id/);
});

test("5c: a coordinator settles an item that waits on the person only in a turn the person started, and launches nothing once its goal is met", async () => {
  const { serveUi } = await import("../src/ui/server.ts");
  const { defaultConfig } = await import("../src/config.ts");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const w = world();
  // Each turn calls the tools its prompt asks for, through the turn's own MCP server, as the model would.
  const results: { prompt: string; tool: string; text: string; isError: boolean }[] = [];
  let calls: (prompt: string) => { name: string; arguments: Record<string, unknown> }[] = () => [];
  const run = ((arg: { prompt: AsyncIterable<any>; options: { mcpServers: { flotilla: { instance: { connect(t: unknown): Promise<void> } } } } }) =>
    (async function* () {
      const prompt = String((await arg.prompt[Symbol.asyncIterator]().next()).value.message.content);
      yield { type: "system", session_id: "s1" };
      const [here, there] = InMemoryTransport.createLinkedPair();
      await arg.options.mcpServers.flotilla.instance.connect(here);
      const client = new Client({ name: "test", version: "0" });
      await client.connect(there);
      for (const call of calls(prompt)) {
        yield { type: "assistant", message: { id: `m${results.length}`, content: [{ type: "tool_use", name: `mcp__flotilla__${call.name}`, input: call.arguments }] } };
        const r = (await client.callTool(call)) as { isError?: boolean; content: { text: string }[] };
        results.push({ prompt, tool: call.name, text: r.content[0]?.text ?? "", isError: Boolean(r.isError) });
      }
      await client.close();
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  const fleet = Object.assign(w.fleet, {
    config: { ...defaultConfig(), coordinator: { apiKey: { fromCommand: "echo k" } } },
    history: async () => [],
    guard: async () => undefined,
    boat: {},
    claim: async () => [],
  });
  const github = { pull: async (_r: string, n: number) => w.pulls.get(n), pullForBranch: async () => undefined };
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-truth-page-")), "coordinators");
  const ui = await serveUi(fleet as unknown as Fleet, { port: 0, saveConfig: () => {}, coordinators: dir, runCoordinator: run, trackWork: { github }, workSyncMs: 20 });
  const post = async (path: string, body: unknown) => (await fetch(`${ui.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) })).json() as Promise<any>;
  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(ok(), `timed out waiting for ${what}`);
  };
  try {
    const c = (await post("/api/coordinators", { name: "B" })).created;
    const [decision, words] = w.work.add([{ title: "Slug rule chosen", coordinator: c.id }, { title: "Words shipped", coordinator: c.id }], c.id);
    w.work.update(decision.id, { state: "you" }, c.id, "the person chooses whether underscores stay");
    w.pulls.set(47, pr(47, "open", { createdAt: ago(-1000) }));
    w.work.update(words.id, { prs: [w.pulls.get(47)!], pr: w.pulls.get(47)! });
    // A [pull request] turn (a merge) is the page, not the person: it may not settle the decision.
    calls = (prompt) => (prompt.startsWith("[pull request]") ? [{ name: "work_update", arguments: { id: decision.id, state: "done", why: "approved" } }] : []);
    w.pulls.set(47, pr(47, "merged", { createdAt: ago(-1000) }));
    await until(() => results.some((r) => r.tool === "work_update"), "the [pull request] turn");
    const refused = results.find((r) => r.tool === "work_update")!;
    assert.equal(refused.isError, true);
    assert.match(refused.text, /"Slug rule chosen" waits on the person \(the person chooses whether underscores stay\): only they can settle it/);
    assert.equal(w.work.get(decision.id)!.state, "you");
    // The person's own message: the coordinator records what they said.
    calls = (prompt) => (prompt.includes("underscores become dashes") ? [{ name: "work_update", arguments: { id: decision.id, state: "done", why: "the person chose dashes" } }] : []);
    await post(`/api/coordinators/${c.id}/ask`, { text: "Outcome: 1 Words shipped\nunderscores become dashes" });
    await until(() => w.work.get(decision.id)!.state === "done", "the person's answer recorded");
    // The goal met (every item done), a launch waits for the next goal.
    calls = (prompt) =>
      prompt.includes("ship it")
        ? [
            { name: "goal_set", arguments: { goal: "Words shipped", met: true } },
            { name: "fleet_launch", arguments: { name: "late", agent: "claude" } },
          ]
        : [];
    await post(`/api/coordinators/${c.id}/ask`, { text: "ship it" });
    await until(() => results.some((r) => r.tool === "fleet_launch"), "the launch after met");
    assert.equal(results.find((r) => r.tool === "goal_set")!.isError, false, results.find((r) => r.tool === "goal_set")!.text);
    const late = results.find((r) => r.tool === "fleet_launch")!;
    assert.equal(late.isError, true);
    assert.match(late.text, /your goal "Words shipped" is met, so it has ended: set your goal with goal_set before launching/);
  } finally {
    await ui.close();
  }
});
