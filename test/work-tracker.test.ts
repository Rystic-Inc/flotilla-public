import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ciSnapshot, logTail } from "../src/ci.ts";
import type { Glance } from "../src/checkin.ts";
import type { BoatInfo, Fleet } from "../src/fleet.ts";
import { WorkStore, type PullRequest } from "../src/work.ts";
import { DEFAULT_MAX_LIFETIME_SECONDS, KEEP_ALIVE_BY_MS, WorkTracker, boatBranches, keepAlivePlan, lifetimeCap, readBoatGit, checksOf, deriveState, failingChecks, mergesItself, githubReader, newestReview, parseBoatBranches, parsePrUrl, repoOfRemote, type PrNews } from "../src/work-tracker.ts";

const boat = (name: string, item?: string, extra: Partial<BoatInfo> = {}): BoatInfo => ({ id: `bx_${name}`, name, state: "ready", harness: "claude", accounts: [], ...(item ? { item } : {}), ...extra });
const glance = (name: string, g: Partial<Glance>): Glance => ({ name, events: 3, working: false, failed: false, ...g });
const pr = (n: number, state: PullRequest["state"], extra: Partial<PullRequest> = {}): PullRequest => ({ url: `https://github.com/o/r/pull/${n}`, repo: "o/r", number: n, state, ...extra });

test("the state rules: merged is done, a working boat is now, needs-you, an open PR, PRs closed unmerged or an ended boat is you, never launched is left", () => {
  const live = (g: Partial<Glance>, b = boat("a", "w1")) => [{ boat: b, glance: glance(b.name, g) }];
  assert.equal(deriveState({ boats: [] }, { live: [] })?.state, "left");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ working: true }) })?.state, "now");
  assert.equal(deriveState({ boats: ["a"] }, { live: [{ boat: boat("a", "w1"), glance: undefined }] }), undefined, "a boat not read says nothing: the item holds");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ events: 0 }) }), undefined, "a boat with no turn yet says nothing");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ working: true }, boat("a", "w1", { state: "launching" })) })?.state, "now", "its first turn runs while the launch finishes");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ status: "needs_you", reason: "pick a plan" }) })?.why, "a needs you: pick a plan");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ status: "done" }), pr: pr(4, "open") })?.state, "you");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ working: true }), pr: pr(4, "open") })?.state, "now", "a boat still working on its PR");
  assert.deepEqual(deriveState({ boats: ["a"] }, { live: live({ status: "done" }), pr: { ...pr(4, "open"), automerge: true, checks: "pending" } }), { state: "now", why: "pull request #4 merges itself once its checks pass", firm: true });
  assert.equal(deriveState({ boats: ["a"] }, { live: [], pr: { ...pr(4, "open"), automerge: true, checks: "green" } })?.state, "now", "green and merging itself");
  assert.equal(deriveState({ boats: ["a"] }, { live: [], pr: { ...pr(4, "open"), automerge: true, checks: "failing" } })?.state, "you", "a failing check needs the person");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ working: true }), pr: pr(4, "merged") })?.state, "done");
  assert.deepEqual(deriveState({ boats: ["a"] }, { live: [], pr: pr(4, "closed") }), { state: "you", why: "pull request #4 closed without merging", firm: true, unlessDone: true });
  assert.equal(deriveState({ boats: ["a"] }, { live: [], prs: [pr(3, "merged"), pr(4, "closed")] })?.state, "done", "one merged and none open is done");
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ working: true }), pr: pr(4, "closed") })?.state, "now", "a boat redoing it");
  assert.deepEqual(deriveState({ boats: ["a"] }, { live: [] }), { state: "you", why: "a is gone with no pull request", firm: false });
  assert.equal(deriveState({ boats: ["a"] }, { live: live({ status: "failed", failed: true }) })?.state, "you");
});

test("remotes, PR links and the boat's branch listing are read without credentials", () => {
  assert.equal(repoOfRemote("https://x-access-token:ghs_secret@github.com/o/tree-sandbox.git"), "o/tree-sandbox");
  assert.equal(repoOfRemote("git@github.com:o/r.git"), "o/r");
  assert.equal(repoOfRemote("https://gitlab.com/o/r"), undefined);
  assert.deepEqual(parsePrUrl("https://github.com/o/r/pull/12#issuecomment-1"), { repo: "o/r", number: 12, url: "https://github.com/o/r/pull/12" });
  const out = "https://tok@github.com/o/r.git\tmain\nhttps://tok@github.com/o/r.git\tmain\nhttps://tok@github.com/o/r.git\tfeat/add-sum\n";
  assert.deepEqual(parseBoatBranches(out), { repo: "o/r", branch: "feat/add-sum" });
  assert.equal(parseBoatBranches("https://github.com/o/r.git\tmain\n"), undefined);
  assert.deepEqual(boatBranches(out + "https://tok@github.com/o/r.git\tfeat/old\nhttps://tok@github.com/o/r.git\tfeat/add-sum\n"), [{ repo: "o/r", branch: "feat/add-sum" }, { repo: "o/r", branch: "feat/old" }]);
  // A branch on the remote counts only when it points at one of the boat's own commits.
  const git = readBoatGit(
    [
      "https://github.com/o/r.git\twc/impl",
      "https://github.com/o/r.git\t~HEAD\tc0",
      "https://github.com/o/r.git\t~wc/impl\ttheirs1",
      "https://github.com/o/r.git\t~wc/impl-2\tours1",
      "https://github.com/o/r.git\t@\tours1",
      "https://github.com/o/r.git\t@\tours0",
    ].join("\n"),
  );
  assert.deepEqual(git.branches, [{ repo: "o/r", branch: "wc/impl" }, { repo: "o/r", branch: "wc/impl-2" }]);
  assert.deepEqual([...git.commits.get("o/r")!], ["ours1", "ours0"]);
});

test("checks read as failing, pending or green", () => {
  assert.equal(checksOf({ check_runs: [] }, { state: "pending", statuses: [] }), undefined);
  assert.equal(mergesItself({ auto_merge: { merge_method: "squash" } }), true, "GitHub auto-merge");
  assert.equal(mergesItself({ labels: [{ name: "codex-automerge" }] }), true);
  assert.equal(mergesItself({ labels: [{ name: "automerge" }] }), true);
  assert.equal(mergesItself({ labels: [{ name: "no-automerge" }] }), false);
  assert.equal(mergesItself({ labels: [{ name: "codex-automerge" }, { name: "needs-human" }] }), false, "a label asking for a person wins");
  assert.equal(mergesItself({ labels: [{ name: "bug" }] }), false);
  assert.equal(checksOf({ check_runs: [{ status: "completed", conclusion: "success" }, { status: "in_progress", conclusion: null }] }, undefined), "pending");
  assert.equal(checksOf({ check_runs: [{ status: "completed", conclusion: "failure" }, { status: "in_progress", conclusion: null }] }, undefined), "failing");
  assert.equal(checksOf({ check_runs: [{ status: "completed", conclusion: "success" }] }, { state: "success", statuses: [{}] }), "green");
});

test("the GitHub reader asks for the pull request, its draft flag and its checks, and finds one by branch", async () => {
  const asked: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    asked.push(String(url).replace("https://api.github.com", ""));
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer t");
    const u = new URL(String(url));
    const json = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
    if (u.pathname === "/repos/o/r/pulls/3") return json({ html_url: "https://github.com/o/r/pull/3", number: 3, state: "open", draft: true, merged_at: null, closed_at: null, head: { ref: "feat", sha: "abc" } });
    if (u.pathname === "/repos/o/r/pulls") return json([{ html_url: "https://github.com/o/r/pull/9", number: 9, state: "closed", merged_at: "2026-12-07T10:00:00Z", closed_at: "2026-12-07T10:00:00Z", head: { ref: "feat" } }]);
    if (u.pathname === "/repos/o/r/commits/abc/check-runs") return json({ check_runs: [{ status: "completed", conclusion: "success" }] });
    if (u.pathname === "/repos/o/r/commits/abc/status") return json({ state: "pending", statuses: [] });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const gh = githubReader(async () => "t", fetchImpl);
  const open = await gh.pull("o/r", 3);
  assert.deepEqual({ ...open, checkedAt: 0 }, { url: "https://github.com/o/r/pull/3", repo: "o/r", number: 3, state: "open", branch: "feat", head: "abc", draft: true, checks: "green", checkedAt: 0 });
  const merged = await gh.pullForBranch("o/r", "feat");
  assert.equal(merged?.state, "merged");
  assert.equal(merged?.mergedAt, "2026-12-07T10:00:00Z");
  assert.ok(asked.some((p) => p.includes("head=o%3Afeat")));
  assert.equal(await gh.pull("o/r", 404), undefined);
});

const flush = () => new Promise((r) => setTimeout(r, 10));
/** A pass, the branch reads it started, and the pass that uses what they found. */
const settle = async (w: { tracker: WorkTracker }) => {
  await w.tracker.sync();
  await flush();
  await w.tracker.sync();
};
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** A fleet of boats in memory, whose boats answer the branch listing, and a GitHub of pull requests. */
function world(opts: { onPrFinished?: (item: import("../src/work.ts").WorkItem, pr: PullRequest) => void; onPrNews?: (item: import("../src/work.ts").WorkItem, news: PrNews) => void } = {}) {
  const boats: BoatInfo[] = [];
  const glances = new Map<string, Partial<Glance>>();
  const branches = new Map<string, string>();
  const pulls = new Map<number, PullRequest>();
  const work = new WorkStore(join(mkdtempSync(join(tmpdir(), "flotilla-wt-")), "work.json"));
  const fleet = {
    config: { accounts: {} },
    work,
    hooks: {} as Fleet["hooks"],
    list: async () => boats,
    find: async (n: string) => boats.find((b) => b.name === n)!,
    // Each local branch's tip is `sha-<branch>` unless given; "~name:sha" is a branch on the remote, "@:sha" one more commit of the boat's.
    exec: async (n: string) => ({
      exitCode: 0,
      stdout: (branches.get(n)?.split(",") ?? [])
        .map((b) => {
          const url = "https://t@github.com/o/r.git";
          if (b.startsWith("~") || b.startsWith("@")) return `${url}\t${b.split(":")[0]}\t${b.split(":")[1]}\n`;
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
  const github = {
    pull: async (_repo: string, n: number) => pulls.get(n),
    pullForBranch: async (_repo: string, branch: string, since?: number, commits?: ReadonlySet<string>) =>
      [...pulls.values()]
        .filter((p) => p.branch === branch && (!since || !p.createdAt || Date.parse(p.createdAt) >= since) && (!commits || commits.has(p.head ?? `sha-${p.branch}`)))
        .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.number - a.number)[0],
  };
  const tracker = new WorkTracker(fleet as unknown as Fleet, {
    github,
    glance: async (bs) => bs.map((b) => glance(b.name, glances.get(b.name) ?? {})),
    ...opts,
  });
  return { boats, glances, branches, pulls, work, fleet, tracker };
}

test("a pass moves an item through now, you and done from Boat and GitHub, and a manual state holds until the evidence moves", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "Add sum", coordinator: "c1" }], "c1");
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "left");

  w.boats.push(boat("api", item.id));
  w.glances.set("api", { working: true, promptId: "p1" });
  await w.tracker.sync();
  let got = w.work.get(item.id)!;
  assert.equal(got.state, "now");
  assert.deepEqual(got.boats, ["api"], "a boat carrying the item joins its list");

  // The turn ends with a pull request link in its history, from the branch the boat pushed.
  w.glances.set("api", { working: false, status: "done", promptId: "p1", prs: [{ url: "https://github.com/o/r/pull/5", label: "o/r#5" }] });
  w.branches.set("api", "feat/sum");
  w.pulls.set(5, pr(5, "open", { branch: "feat/sum" }));
  await settle(w);
  got = w.work.get(item.id)!;
  assert.equal(got.boatBranches?.[0].sandboxId, "bx_api", "record sandbox identity even with CI push disabled");
  assert.equal(got.state, "you");
  assert.equal(got.pr?.number, 5);
  assert.equal(got.branch, "feat/sum");

  // The coordinator says it is done, but its PR is still open on GitHub: the next pass says otherwise.
  w.work.update(item.id, { state: "done" }, "c1", "reviewed");
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "you");

  // Merged on GitHub, and the boat is gone: done, with the PR kept.
  w.pulls.set(5, pr(5, "merged", { branch: "feat/sum", mergedAt: "2026-12-07T10:00:00Z" }));
  w.boats.length = 0;
  await w.tracker.sync();
  got = w.work.get(item.id)!;
  assert.equal(got.state, "done");
  assert.equal(got.pr?.state, "merged");
  assert.deepEqual(got.history.map((h) => [h.to, h.by]), [["left", "c1"], ["now", "flotilla"], ["you", "flotilla"], ["done", "c1"], ["you", "flotilla"], ["done", "flotilla"]]);
});

test("a boat's branch and pull request are read before it stops, and stay on the item after it is gone", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "Webhook" }]);
  w.boats.push(boat("hook", item.id));
  w.branches.set("hook", "feat/webhook");
  w.pulls.set(8, pr(8, "open", { branch: "feat/webhook" }));
  await w.fleet.stop("hook");
  const got = w.work.get(item.id)!;
  assert.deepEqual([got.branch, got.repo, got.pr?.number], ["feat/webhook", "o/r", 8]);
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "you", "an open PR with no boat waits on the person");
});

test("a boat that ends with no pull request, or is killed, or whose PR was closed unmerged, leaves its item waiting on the person", async () => {
  const w = world();
  const [quiet, killed, closed] = w.work.add([{ title: "a" }, { title: "b" }, { title: "c" }]);
  w.boats.push(boat("qa", quiet.id), boat("kb", killed.id), boat("cc", closed.id));
  w.glances.set("qa", { working: true, promptId: "p" });
  w.glances.set("kb", { working: true, promptId: "p" });
  w.glances.set("cc", { working: true, promptId: "p" });
  await w.tracker.sync();
  assert.deepEqual([quiet, killed, closed].map((i) => w.work.get(i.id)!.state), ["now", "now", "now"]);
  w.glances.set("qa", { working: false, status: "done", promptId: "p" });
  w.boats.splice(1, 1);
  w.branches.set("cc", "feat/c");
  w.pulls.set(11, pr(11, "closed", { branch: "feat/c" }));
  w.glances.set("cc", { working: false, status: "done", promptId: "p" });
  await w.tracker.sync();
  // The branch read at the turn's end runs beside the pass; the next pass uses what it found.
  await flush();
  await w.tracker.sync();
  assert.deepEqual([quiet, killed, closed].map((i) => w.work.get(i.id)!.state), ["you", "you", "you"]);
  assert.equal(w.work.get(closed.id)!.history.at(-1)?.why, "pull request #11 closed without merging");
  assert.equal(w.work.get(closed.id)!.pr?.state, "closed", "the branch read at the turn's end found the PR on GitHub");
});

test("a child boat launched by a boat on the item joins it, and its pull request lands on the item", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "delegated" }]);
  w.boats.push(boat("lead", item.id), boat("child", item.id, { parent: "lead", depth: 2 }));
  w.glances.set("lead", { working: true, promptId: "p" });
  w.glances.set("child", { working: false, status: "done", promptId: "q", prs: [{ url: "https://github.com/o/r/pull/21", label: "o/r#21" }] });
  w.branches.set("child", "feat/child");
  w.pulls.set(21, pr(21, "open", { branch: "feat/child" }));
  await settle(w);
  const got = w.work.get(item.id)!;
  assert.deepEqual(got.boats, ["lead", "child"]);
  assert.equal(got.pr?.number, 21);
  assert.equal(got.state, "now", "the lead still works");
});

test("a merged pull request found as the boat stops still moves its item to done", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "merged early" }]);
  w.boats.push(boat("m", item.id));
  w.glances.set("m", { working: true, promptId: "p" });
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "now");
  w.branches.set("m", "feat/m");
  w.pulls.set(3, pr(3, "merged", { branch: "feat/m" }));
  await w.fleet.stop("m");
  assert.equal(w.work.get(item.id)!.pr?.state, "merged");
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "done");
});

test("a pull request a boat only mentions is never the item's: only one from the boat's own branch joins it", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "own" }]);
  w.boats.push(boat("o", item.id));
  w.branches.set("o", "feat/own");
  w.pulls.set(43, pr(43, "merged", { branch: "other", createdAt: ago(86_400_000) }));
  w.pulls.set(5, pr(5, "open", { branch: "feat/own", createdAt: ago(-1000) }));
  w.pulls.set(6, pr(6, "open", { branch: "feat/sibling", createdAt: ago(-2000) }));
  // Its own PR, then an old one it read about: the old one is passed over.
  w.glances.set("o", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/5", label: "" }, { url: "https://github.com/o/r/pull/43", label: "" }] });
  await settle(w);
  let got = w.work.get(item.id)!;
  assert.deepEqual([got.prs?.map((p) => p.number), got.state], [[5], "you"]);
  // A newer PR its sibling's boat opened, which this boat saw in `gh pr list`, is the sibling's, even before the sibling's boat names it.
  const [sibling] = w.work.add([{ title: "sibling" }]);
  w.boats.push(boat("sib", sibling.id));
  w.glances.set("o", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/5", label: "" }, { url: "https://github.com/o/r/pull/6", label: "" }] });
  await settle(w);
  assert.deepEqual(w.work.get(item.id)!.prs?.map((p) => p.number), [5]);
  assert.equal(w.work.get(sibling.id)!.prs, undefined);
  w.branches.set("sib", "feat/sibling");
  w.glances.set("sib", { status: "done", promptId: "q", prs: [{ url: "https://github.com/o/r/pull/6", label: "" }] });
  await settle(w);
  got = w.work.get(item.id)!;
  assert.deepEqual(got.prs?.map((p) => p.number), [5]);
  assert.deepEqual(w.work.get(sibling.id)!.prs?.map((p) => p.number), [6]);
  // An unrelated pull request in another repository that only this item's boat names (rystic-sim#9415 on P7) is not its.
  w.pulls.set(9415, { ...pr(9415, "open", { branch: "drive-starred", createdAt: ago(-3000) }), url: "https://github.com/x/sim/pull/9415", repo: "x/sim" });
  w.glances.set("o", { status: "done", promptId: "p", prs: [{ url: "https://github.com/x/sim/pull/9415", label: "" }] });
  await settle(w);
  assert.deepEqual(w.work.get(item.id)!.prs?.map((p) => p.number), [5]);
});

test("a second pull request a boat opens after its first merged stays on the item, and keeps it from done while open", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "two prs" }]);
  w.boats.push(boat("wc", item.id));
  w.pulls.set(11, pr(11, "merged", { branch: "wordcount", createdAt: ago(-1000) }));
  w.branches.set("wc", "wordcount");
  w.glances.set("wc", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/11", label: "" }] });
  await settle(w);
  assert.equal(w.work.get(item.id)!.state, "done");
  w.pulls.set(12, pr(12, "open", { branch: "wordcount/words-impl", createdAt: ago(-2000) }));
  w.branches.set("wc", "wordcount/words-impl,wordcount");
  w.glances.set("wc", { status: "done", promptId: "p2", prs: [{ url: "https://github.com/o/r/pull/11", label: "" }, { url: "https://github.com/o/r/pull/12", label: "" }] });
  await settle(w);
  let got = w.work.get(item.id)!;
  assert.deepEqual(got.prs?.map((p) => [p.number, p.state]), [[11, "merged"], [12, "open"]]);
  assert.deepEqual([got.pr?.number, got.state], [12, "you"]);
  w.pulls.set(12, pr(12, "merged", { branch: "wordcount/words-impl", createdAt: ago(-2000) }));
  await w.tracker.sync();
  got = w.work.get(item.id)!;
  assert.deepEqual([got.pr?.number, got.state], [12, "done"]);
});

test("one boat's two pull requests from two branches both stay on its item (#35 merged, #36 open), including one it never linked", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "slugify" }]);
  w.boats.push(boat("slug", item.id));
  w.pulls.set(35, pr(35, "open", { branch: "slugify-impl", createdAt: ago(-1000) }));
  w.pulls.set(36, pr(36, "open", { branch: "slugify-impl-haiku", createdAt: ago(-2000) }));
  w.branches.set("slug", "slugify-impl-haiku,slugify-impl");
  w.glances.set("slug", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/35", label: "" }, { url: "https://github.com/o/r/pull/36", label: "" }] });
  await settle(w);
  w.pulls.set(35, pr(35, "merged", { branch: "slugify-impl", createdAt: ago(-1000) }));
  await w.tracker.sync();
  let got = w.work.get(item.id)!;
  assert.deepEqual(got.prs?.map((p) => [p.number, p.state]), [[35, "merged"], [36, "open"]]);
  assert.deepEqual([got.pr?.number, got.state], [36, "you"], "the open one decides, and keeps it from done");
  // A third PR, from the branch the boat is on as it stops, that its history never named.
  w.branches.set("slug", "slugify-v3,slugify-impl-haiku,slugify-impl");
  w.pulls.set(37, pr(37, "open", { branch: "slugify-v3", createdAt: ago(-3000) }));
  await w.fleet.stop("slug");
  got = w.work.get(item.id)!;
  assert.deepEqual(got.prs?.map((p) => p.number), [35, 36, 37]);
});

test("a state set by hand gives way to firm evidence on the next pass: a turn running, or an open pull request", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "manual" }]);
  w.boats.push(boat("mb", item.id));
  w.glances.set("mb", { working: true, promptId: "p" });
  await w.tracker.sync();
  w.work.update(item.id, { state: "you" }, "c1");
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "now", "a boat is mid-turn");
  w.glances.set("mb", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/7", label: "" }] });
  w.branches.set("mb", "feat/mb");
  w.pulls.set(7, pr(7, "open", { branch: "feat/mb" }));
  await settle(w);
  w.work.update(item.id, { state: "done" }, "c1");
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "you", "done with an open PR is not");
  // A soft reading (ended with no PR) leaves a hand-set state alone.
  const [docs] = w.work.add([{ title: "docs" }]);
  w.boats.push(boat("dc", docs.id));
  w.glances.set("dc", { status: "done", promptId: "p" });
  await w.tracker.sync();
  w.work.update(docs.id, { state: "done" }, "c1", "no PR needed");
  await w.tracker.sync();
  assert.equal(w.work.get(docs.id)!.state, "done");
  // The coordinator stops a boat mid-turn and marks its item done at once: the boat being gone does not undo that.
  const [survey] = w.work.add([{ title: "survey" }]);
  w.boats.push(boat("sv", survey.id));
  w.glances.set("sv", { working: true, promptId: "p" });
  await w.tracker.sync();
  w.boats.splice(w.boats.findIndex((b) => b.name === "sv"), 1);
  w.work.update(survey.id, { state: "done" }, "c1", "survey answered; boat stopped");
  await w.tracker.sync();
  assert.equal(w.work.get(survey.id)!.state, "done");
  // But a hand-set `now` with no turn running gives way.
  w.work.update(docs.id, { state: "now" }, "c1");
  await w.tracker.sync();
  assert.equal(w.work.get(docs.id)!.state, "you");
});

test("one boat's pull requests from three branches, the first closed, the second merged, the third open, are all on its item", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "Slugify implemented" }]);
  w.boats.push(boat("slugify", item.id));
  w.glances.set("slugify", { working: true, promptId: "p" });
  await w.tracker.sync();
  // Its history names only the last one; the branches it left are still in its clone.
  w.pulls.set(43, pr(43, "closed", { branch: "slugify/implement-slugify", createdAt: ago(-1000) }));
  w.pulls.set(47, pr(47, "merged", { branch: "slugify/implement-slugify-v2", createdAt: ago(-2000) }));
  w.pulls.set(51, pr(51, "open", { branch: "slugify/impl-003631-20184", createdAt: ago(-3000) }));
  w.branches.set("slugify", "slugify/impl-003631-20184,slugify/impl-003631-20184,slugify/implement-slugify-v2,slugify/implement-slugify");
  w.glances.set("slugify", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/51", label: "" }] });
  await w.tracker.sync();
  await flush();
  await w.tracker.sync();
  let got = w.work.get(item.id)!;
  assert.deepEqual(got.prs?.map((p) => [p.number, p.state]), [[43, "closed"], [47, "merged"], [51, "open"]]);
  assert.deepEqual([got.pr?.number, got.state], [51, "you"]);
  // They stay after the boat is gone.
  await w.fleet.stop("slugify");
  await w.tracker.sync();
  got = w.work.get(item.id)!;
  assert.deepEqual(got.prs?.map((p) => p.number), [43, 47, 51]);
});

test("two boats, one branch name, two bases: each item gets only the pull request whose head commit its boat made", async () => {
  // normal-20261207-0051-690a: another run's boat pushed wordcount/implement-wordcount first (#83, into its own base);
  // this run's boat, on a local branch of that name, pushed its commit as wordcount/implement-wordcount-2 (#80, merged).
  const w = world();
  const [item] = w.work.add([{ title: "Word count implemented" }]);
  w.boats.push(boat("wc", item.id));
  w.pulls.set(80, pr(80, "merged", { branch: "wordcount/implement-wordcount-2", head: "ours1", createdAt: ago(-1000) }));
  w.pulls.set(83, pr(83, "open", { branch: "wordcount/implement-wordcount", head: "theirs1", createdAt: ago(-2000) }));
  w.branches.set("wc", "wordcount/implement-wordcount,@:ours1,~wordcount/implement-wordcount:theirs1,~wordcount/implement-wordcount-2:ours1");
  await w.fleet.stop("wc");
  let got = w.work.get(item.id)!;
  assert.deepEqual(got.prs?.map((p) => p.number), [80], "its own #80, pushed under another name, and not #83");
  assert.equal(got.branch, "wordcount/implement-wordcount-2");
  await w.tracker.sync();
  got = w.work.get(item.id)!;
  assert.deepEqual([got.prs?.map((p) => p.number), got.state], [[80], "done"]);

  // The other boat, on another item in the same store, gets #83 and not #80.
  const [other] = w.work.add([{ title: "Word count (restart)" }]);
  w.boats.push(boat("wc2", other.id));
  w.branches.set("wc2", "wordcount/implement-wordcount,@:theirs1,~wordcount/implement-wordcount:theirs1,~wordcount/implement-wordcount-2:ours1");
  await w.fleet.stop("wc2");
  assert.deepEqual(w.work.get(other.id)!.prs?.map((p) => p.number), [83]);
});

test("a boat with no commits of its own takes no pull request by its branch name", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "untouched" }]);
  w.boats.push(boat("u", item.id));
  w.pulls.set(9, pr(9, "open", { branch: "feat/x", head: "someone", createdAt: ago(-1000) }));
  w.branches.set("u", "feat/x");
  await w.fleet.stop("u");
  const got = w.work.get(item.id)!;
  assert.deepEqual([got.prs, got.branch], [undefined, undefined]);
});

test("PRs all closed unmerged move a hand-set state to `you`, but a `done` set by hand afterwards holds", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "Slugify implemented" }]);
  w.boats.push(boat("s", item.id));
  w.pulls.set(46, pr(46, "open", { branch: "slug", createdAt: ago(-1000) }));
  w.branches.set("s", "slug");
  w.glances.set("s", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/46", label: "" }] });
  await settle(w);
  assert.equal(w.work.get(item.id)!.state, "you");
  w.work.update(item.id, { state: "now" }, "c1", "redoing it");
  w.pulls.set(46, pr(46, "closed", { branch: "slug", createdAt: ago(-1000) }));
  w.boats.length = 0;
  await w.tracker.sync();
  let got = w.work.get(item.id)!;
  assert.deepEqual([got.state, got.history.at(-1)?.why], ["you", "pull request #46 closed without merging"]);
  // The coordinator drops it: done by hand, and it stays done.
  w.work.update(item.id, { state: "done" }, "c1", "dropped; not needed");
  await w.tracker.sync();
  await w.tracker.sync();
  got = w.work.get(item.id)!;
  assert.equal(got.state, "done");
  assert.equal(got.history.at(-1)?.by, "c1");
  // A pull request reopened is firm again.
  w.pulls.set(46, pr(46, "open", { branch: "slug", createdAt: ago(-1000) }));
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "you");
});

test("an earlier run's pull request on a reused branch is not taken for this item's", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "reused" }]);
  w.boats.push(boat("r", item.id));
  w.branches.set("r", "fix/tests");
  w.pulls.set(2, pr(2, "merged", { branch: "fix/tests", createdAt: ago(30 * 86_400_000) }));
  await w.fleet.stop("r");
  const got = w.work.get(item.id)!;
  assert.equal(got.pr, undefined);
  assert.equal(got.branch, undefined, "a branch name alone is not the item's: only its own pull request gives it one");
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "you", "gone with no pull request of its own");
});

test("a boat another process is still launching holds its item; one never listed past the grace, or gone after being listed, does not", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "elsewhere" }]);
  w.work.update(item.id, { boats: ["far"] }, "flotilla");
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "left", "Boat does not list it yet: it holds");
  w.boats.push(boat("far", item.id));
  w.glances.set("far", { working: true, promptId: "p" });
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "now");
  w.boats.length = 0;
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "you", "listed once, now gone: killed");
});

test("a boat that has had no turn for ten minutes is idle, and its item waits on the person", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "idle" }]);
  w.boats.push(boat("i", item.id, { createdAt: ago(60_000) }));
  w.glances.set("i", { events: 0 });
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "left");
  w.boats[0] = boat("i", item.id, { createdAt: ago(11 * 60_000) });
  await w.tracker.sync();
  assert.equal(w.work.get(item.id)!.state, "you");
});

test("items are looked at side by side: a slow branch read on one boat does not hold back another's merge", async () => {
  const w = world();
  const [slow, fast] = w.work.add([{ title: "slow" }, { title: "fast" }]);
  w.boats.push(boat("s", slow.id), boat("f", fast.id));
  w.glances.set("s", { status: "done", promptId: "p" });
  w.glances.set("f", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/9", label: "" }] });
  w.pulls.set(9, pr(9, "merged", { branch: "feat/f" }));
  w.work.update(fast.id, { prs: [pr(9, "open", { branch: "feat/f" })], pr: pr(9, "open", { branch: "feat/f" }) });
  let release!: () => void;
  w.fleet.exec = () => new Promise((r) => (release = () => r({ exitCode: 0, stdout: "", stderr: "" })));
  await w.tracker.sync();
  assert.equal(w.work.get(fast.id)!.state, "done");
  release();
});

test("a disposed tracker runs no pass and reads no boat before it stops", async () => {
  const w = world();
  const [item] = w.work.add([{ title: "x" }]);
  w.boats.push(boat("d", item.id));
  w.branches.set("d", "feat/d");
  w.tracker.dispose();
  await w.tracker.sync();
  await w.fleet.stop("d");
  assert.equal(w.work.get(item.id)!.branch, undefined);
  assert.deepEqual(w.work.get(item.id)!.boats, []);
});

test("the GitHub reader asks again with the ETag, stops while the rate limit is spent, and drops a token GitHub refused", async () => {
  let now = 1_000_000;
  const calls: { path: string; etag: string | null }[] = [];
  let mode: "ok" | "limited" | "unauthorized" = "ok";
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    calls.push({ path: new URL(url).pathname, etag: h.get("if-none-match") });
    if (mode === "limited") return new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((now + 60_000) / 1000) } });
    if (mode === "unauthorized") return new Response("{}", { status: 401 });
    if (h.get("if-none-match") === '"v1"') return new Response(null, { status: 304 });
    return new Response(JSON.stringify({ html_url: "https://github.com/o/r/pull/1", number: 1, state: "closed", merged_at: null, closed_at: "x" }), { status: 200, headers: { etag: '"v1"' } });
  }) as typeof fetch;
  let forgotten = 0;
  const token = Object.assign(async () => "t", { forget: () => void forgotten++ });
  const gh = githubReader(token, fetchImpl, () => now);
  assert.equal((await gh.pull("o/r", 1))?.state, "closed");
  assert.equal((await gh.pull("o/r", 1))?.state, "closed", "a 304 answers from what was kept");
  assert.equal(calls[1].etag, '"v1"');
  mode = "limited";
  await assert.rejects(gh.pull("o/r", 2), /HTTP 403/);
  const before = calls.length;
  await assert.rejects(gh.pull("o/r", 3), /rate limit is spent/);
  assert.equal(calls.length, before, "no request while the limit is spent");
  now += 61_000;
  mode = "unauthorized";
  await assert.rejects(gh.pull("o/r", 4), /HTTP 401/);
  assert.equal(forgotten, 1);
});

test("a pull request merged or closed is told once, by item and number: found on GitHub, found already merged as a boat stops, and not again by a new tracker", async () => {
  const told: string[] = [];
  const w = world({ onPrFinished: (item, p) => told.push(`${item.title} #${p.number} ${p.state}`) });
  const [a, b] = w.work.add([{ title: "Words shipped", coordinator: "c1" }, { title: "Survey", coordinator: "c1" }]);
  w.boats.push(boat("wa", a.id), boat("sb", b.id));
  w.pulls.set(5, pr(5, "open", { branch: "words", createdAt: ago(-1000) }));
  w.branches.set("wa", "words");
  w.glances.set("wa", { status: "done", promptId: "p", prs: [{ url: "https://github.com/o/r/pull/5", label: "" }] });
  w.glances.set("sb", { working: true, promptId: "q" });
  await settle(w);
  assert.deepEqual(told, [], "an open pull request is no news");
  w.pulls.set(5, pr(5, "merged", { branch: "words", createdAt: ago(-1000) }));
  await w.tracker.sync();
  await w.tracker.sync();
  assert.deepEqual(told, ["Words shipped #5 merged"]);
  // A boat whose PR was merged and closed before flotilla saw it open.
  w.branches.set("sb", "survey");
  w.pulls.set(6, pr(6, "closed", { branch: "survey", createdAt: ago(-2000) }));
  await w.fleet.stop("sb");
  await w.tracker.sync();
  assert.deepEqual(told, ["Words shipped #5 merged", "Survey #6 closed"]);
  // A reopened PR closed again is news again.
  w.pulls.set(6, pr(6, "open", { branch: "survey", createdAt: ago(-2000) }));
  await w.tracker.sync();
  w.pulls.set(6, pr(6, "closed", { branch: "survey", createdAt: ago(-2000) }));
  await w.tracker.sync();
  assert.deepEqual(told, ["Words shipped #5 merged", "Survey #6 closed", "Survey #6 closed"]);
  // The page restarts: what the store already has as merged or closed is not told again.
  const again: string[] = [];
  const fresh = new WorkTracker(w.fleet as unknown as Fleet, { github: { pull: async (_r, n) => w.pulls.get(n), pullForBranch: async () => undefined }, glance: async (bs) => bs.map((x) => glance(x.name, {})), onPrFinished: (i, p) => again.push(`${i.title} #${p.number}`) });
  await fresh.sync();
  assert.deepEqual(again, []);
});

test("the page wakes an item's coordinator when its pull request merges, with a turn that may staff the next items, and not another coordinator", async () => {
  const { serveUi } = await import("../src/ui/server.ts");
  const { defaultConfig } = await import("../src/config.ts");
  const w = world();
  const prompts: string[] = [];
  const run = ((arg: { prompt: AsyncIterable<any> }) =>
    (async function* () {
      const input = arg.prompt[Symbol.asyncIterator]();
      prompts.push((await input.next()).value.message.content);
      yield { type: "system", session_id: `s${prompts.length}` };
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
  const dir = join(mkdtempSync(join(tmpdir(), "flotilla-wn-")), "coordinators");
  const ui = await serveUi(fleet as unknown as Fleet, { port: 0, saveConfig: () => {}, coordinators: dir, runCoordinator: run, trackWork: { github }, workSyncMs: 20 });
  const post = async (path: string, body: unknown) => (await fetch(`${ui.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) })).json() as Promise<any>;
  try {
    const b = (await post("/api/coordinators", { name: "B" })).created;
    await post("/api/coordinators", { name: "C" });
    // B has a goal not yet met, so its check-in says how to mark it met.
    await post(`/api/coordinators/${b.id}/ask`, { text: "Outcome: 1 Words shipped" });
    const [item] = w.work.add([{ title: "Words shipped", coordinator: b.id }], b.id);
    w.pulls.set(47, pr(47, "open", { createdAt: ago(-1000) }));
    w.work.update(item.id, { prs: [w.pulls.get(47)!], pr: w.pulls.get(47)! });
    await new Promise((r) => setTimeout(r, 100));
    w.pulls.set(47, pr(47, "merged", { createdAt: ago(-1000) }));
    for (let i = 0; i < 200 && !prompts.some((p) => p.includes("#47")); i++) await new Promise((r) => setTimeout(r, 20));
    const news = prompts.filter((p) => p.includes("#47"));
    assert.equal(news.length, 1, "one wake, to B only");
    assert.match(news[0], new RegExp(`^\\[pull request\\] News of your work items' pull requests\\. This is the page, not the person\\.\\n- Words shipped \\(${item.id}\\): pull request #47 merged \\(https://github\\.com/o/r/pull/47\\)`));
    assert.match(news[0], /launch the boats for the items of your plan it lets start\. If your goal "Words shipped" is now met, call goal_set with met: true\./);
    assert.doesNotMatch(news[0], /Do not launch/, "a merge is the moment to staff what it unblocks");
  } finally {
    await ui.close();
  }
});

test("the page moves items on its timer while it runs, and stops when it closes", async () => {
  const { serveUi } = await import("../src/ui/server.ts");
  const { defaultConfig } = await import("../src/config.ts");
  const w = world();
  const [item] = w.work.add([{ title: "page" }]);
  w.boats.push(boat("pg", item.id));
  let lists = 0;
  const fleet = Object.assign(w.fleet, {
    config: defaultConfig(),
    list: async () => (lists++, w.boats),
    history: async () => [{ kind: "prompt", id: "e", at: 1, text: "go", taskId: "p", status: "running" }],
    boat: {},
    claim: async () => [],
  });
  const ui = await serveUi(fleet as unknown as Fleet, { port: 0, saveConfig: () => {}, trackWork: { github: { pull: async () => undefined, pullForBranch: async () => undefined } }, workSyncMs: 20 });
  try {
    for (let i = 0; i < 100 && w.work.get(item.id)!.state !== "now"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.work.get(item.id)!.state, "now");
  } finally {
    await ui.close();
  }
  await new Promise((r) => setTimeout(r, 60));
  const after = lists;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(lists, after, "no pass after close");
});

test("a boat whose item is in progress is given more time near its end, up to its ceiling; one whose item is not in progress is not", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const at = (min: number) => new Date(now + min * 60_000).toISOString();
  const H = 3600_000;
  const b = (createdMin: number, endsMin: number, state = "running") => ({ state, createdAt: at(createdMin), expiresAt: at(endsMin) });
  // Ten minutes left on a boat started 50 minutes ago, its item being worked: it now ends an hour from now.
  assert.deepEqual(keepAlivePlan(b(-50, 10), "now", now, 12 * H), { ttlSeconds: 3600, until: now + KEEP_ALIVE_BY_MS });
  // Already past its end, but still listed alive: given the same hour.
  assert.equal(keepAlivePlan(b(-70, -1), "now", now, 12 * H)?.ttlSeconds, 3600);
  // Plenty of time left, or an item waiting on the person, finished or not started: nothing.
  assert.equal(keepAlivePlan(b(-50, 45), "now", now, 12 * H), undefined);
  for (const s of ["you", "done", "left", undefined] as const) assert.equal(keepAlivePlan(b(-50, 10), s, now, 12 * H), undefined, String(s));
  // A boat that is stopped, or has no end, or does not say when it started: nothing.
  assert.equal(keepAlivePlan(b(-50, 10, "archived"), "now", now, 12 * H), undefined);
  assert.equal(keepAlivePlan({ state: "running", createdAt: at(-50) }, "now", now, 12 * H), undefined);
  assert.equal(keepAlivePlan({ state: "running", expiresAt: at(10) }, "now", now, 12 * H), undefined);
  // Near the ceiling it gets only what is left of it, and at the ceiling nothing more.
  assert.deepEqual(keepAlivePlan(b(-11 * 60 - 30, 10), "now", now, 12 * H), { ttlSeconds: 30 * 60, until: now + 30 * 60_000 });
  assert.equal(keepAlivePlan(b(-12 * 60 + 10, 10), "now", now, 12 * H), undefined);
  // A boat whose coordinator is paused is kept on whatever its item's state, and past its ceiling: it is not stopped, so it loses nothing.
  for (const st of ["now", "you", "done", "left", undefined] as const) assert.deepEqual(keepAlivePlan(b(-50, 10), st, now, 12 * H, true), { ttlSeconds: 3600, until: now + KEEP_ALIVE_BY_MS }, String(st));
  assert.deepEqual(keepAlivePlan(b(-12 * 60 - 30, 10), "you", now, 12 * H, true), { ttlSeconds: 3600, until: now + KEEP_ALIVE_BY_MS });
  assert.deepEqual(keepAlivePlan(b(-50, 10), undefined, now, 0, true), { ttlSeconds: 3600, until: now + KEEP_ALIVE_BY_MS });
  // Still nothing for one with plenty of time left, or one that is gone.
  assert.equal(keepAlivePlan(b(-50, 45), "now", now, 12 * H, true), undefined);
  assert.equal(keepAlivePlan(b(-50, 10, "archived"), "now", now, 12 * H, true), undefined);
  // 0 turns it off.
  assert.equal(keepAlivePlan(b(-50, 10), "now", now, 0), undefined);
  assert.equal(DEFAULT_MAX_LIFETIME_SECONDS, 12 * 3600);
  // The same ceiling `flotilla extend` keeps to: what is asked, cut at the ceiling, and uncut with none or no known start.
  assert.deepEqual(lifetimeCap(at(-60), now, 2 * H, 12 * H), { until: now + 2 * H, capped: false });
  assert.deepEqual(lifetimeCap(at(-11 * 60), now, 2 * H, 12 * H), { until: now + H, capped: true });
  assert.deepEqual(lifetimeCap(at(-60), now, 20 * H, 0), { until: now + 20 * H, capped: false });
  assert.deepEqual(lifetimeCap(undefined, now, 20 * H, 12 * H), { until: now + 20 * H, capped: false });
});

test("a paused coordinator's boats are kept on past the ceiling, on an item or not; another coordinator's are not", async () => {
  const w = world();
  const logs: string[] = [];
  const extended: string[] = [];
  const fleet = Object.assign(w.fleet, {
    config: { accounts: {}, boat: { maxLifetimeSeconds: 4 * 3600 } },
    boat: { extend: async (id: string) => void extended.push(id) },
  });
  const tracker = new WorkTracker(fleet as unknown as Fleet, {
    github: { pull: async () => undefined, pullForBranch: async () => undefined },
    glance: async (bs) => bs.map((b) => glance(b.name, w.glances.get(b.name) ?? {})),
    log: (l) => logs.push(l),
    held: (b) => b.coordinator === "c1",
  });
  const [item] = w.work.add([{ title: "Saved and idle", coordinator: "c1" }], "c1");
  w.work.update(item.id, { boats: ["old"] }, "c1");
  const soon = () => new Date(Date.now() + 5 * 60_000).toISOString();
  // Past its four-hour ceiling with its turn over, one with no item, and another coordinator's boat in the same state.
  w.boats.push(boat("old", item.id, { state: "idle", createdAt: ago(5 * 3600_000), expiresAt: soon(), coordinator: "c1" }));
  w.boats.push(boat("loose", undefined, { state: "idle", createdAt: ago(5 * 3600_000), expiresAt: soon(), coordinator: "c1" }));
  w.boats.push(boat("theirs", undefined, { state: "idle", createdAt: ago(5 * 3600_000), expiresAt: soon(), coordinator: "c2" }));
  w.glances.set("old", { status: "done", promptId: "p1" });
  await tracker.sync();
  await flush();
  await tracker.sync();
  assert.deepEqual([...new Set(extended)].sort(), ["bx_loose", "bx_old"]);
  assert.ok(logs.some((l) => /old is kept on until .*: its coordinator is paused/.test(l)), logs.join("\n"));
});

test("the page keeps a boat on while its item is in progress, says so once, and leaves it alone once the item stops", async () => {
  const w = world();
  const logs: string[] = [];
  const extended: { id: string; ttl: number | null }[] = [];
  const fleet = Object.assign(w.fleet, {
    config: { accounts: {}, boat: { maxLifetimeSeconds: 4 * 3600 } },
    boat: { extend: async (id: string, ttl: number | null) => void extended.push({ id, ttl }) },
  });
  const tracker = new WorkTracker(fleet as unknown as Fleet, { github: { pull: async () => undefined, pullForBranch: async () => undefined }, glance: async (bs) => bs.map((b) => glance(b.name, w.glances.get(b.name) ?? {})), log: (l) => logs.push(l) });
  const [item] = w.work.add([{ title: "Ready", coordinator: "c1" }], "c1");
  w.work.update(item.id, { boats: ["ready"] }, "c1");
  const ready = boat("ready", item.id, { state: "running", createdAt: ago(55 * 60_000), expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() });
  w.boats.push(ready);
  w.glances.set("ready", { working: true, promptId: "p1" });
  await tracker.sync();
  assert.equal(w.work.get(item.id)?.state, "now");
  assert.equal(extended.length, 1);
  assert.equal(extended[0].id, "bx_ready");
  assert.ok(Math.abs(extended[0].ttl! - 3600) <= 2, String(extended[0].ttl));
  assert.ok(logs.some((l) => /ready is kept on until .*: item .* is in progress \(boats are kept on for at most 4 h/.test(l)), logs.join("\n"));
  // Boat now reports the new end: nothing more to do.
  ready.expiresAt = new Date(Date.now() + 3600_000).toISOString();
  await tracker.sync();
  assert.equal(extended.length, 1);
  // Boat did not take it: said once, not asked again every pass.
  ready.expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  await tracker.sync();
  await tracker.sync();
  assert.equal(extended.length, 1);
  assert.equal(logs.filter((l) => /Boat still says it ends at/.test(l)).length, 1);
  // Its turn ends and its item stops (waiting, under its coordinator): it keeps the end it has.
  const [other] = w.work.add([{ title: "Done soon", coordinator: "c1" }], "c1");
  w.work.update(other.id, { boats: ["idle"] }, "c1");
  w.boats.push(boat("idle", other.id, { state: "idle", createdAt: ago(55 * 60_000), expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() }));
  w.glances.set("idle", { status: "done", promptId: "p2" });
  // Its branches are read first (its turn just ended), then what it left is judged.
  await tracker.sync();
  await flush();
  await tracker.sync();
  assert.equal(w.work.get(other.id)?.state, "waiting");
  assert.ok(!extended.some((e) => e.id === "bx_idle"));
});

test("a failing check and a new review on an item's open pull request wake its coordinator once each; failing checks wait while a boat of the item works", async () => {
  const told: string[] = [];
  const say = (n: PrNews) =>
    `${n.what} #${n.pr.number}${n.what === "failing" ? ` ${n.checks.join("+")}` : n.what === "review" ? ` ${n.review.by} ${n.review.state}` : ""} [${(n.boats ?? []).map((b) => `${b.name}${b.working ? "*" : ""}`).join(",")}]`;
  const w = world({ onPrNews: (_i, n) => told.push(say(n)) });
  const [item] = w.work.add([{ title: "Slugify", coordinator: "c1" }], "c1");
  w.boats.push(boat("fx", item.id));
  w.glances.set("fx", { working: true, promptId: "p1" });
  w.pulls.set(9, pr(9, "open", { branch: "slug", head: "h1", checks: "pending", createdAt: ago(-1000) }));
  w.work.update(item.id, { prs: [w.pulls.get(9)!], pr: w.pulls.get(9)! });
  await w.tracker.sync();
  assert.deepEqual(told, [], "an open pull request with checks running is no news");

  // The check fails while the boat is still mid-turn: it may be fixing it, so nothing is told yet.
  w.pulls.set(9, { ...w.pulls.get(9)!, checks: "failing", failing: ["test (22)"] });
  await w.tracker.sync();
  assert.deepEqual(told, []);
  // The boat's turn ends with the check still failing: now the coordinator hears of it, once.
  w.glances.set("fx", { working: false, status: "done", promptId: "p1" });
  await w.tracker.sync();
  await w.tracker.sync();
  assert.deepEqual(told, ["failing #9 test (22) [fx]"]);

  // A new commit that fails again is news again; a pass, then the same commit failing again on a re-run, is too.
  w.pulls.set(9, { ...w.pulls.get(9)!, head: "h2", failing: ["lint"] });
  await w.tracker.sync();
  w.pulls.set(9, { ...w.pulls.get(9)!, checks: "green", failing: undefined });
  await w.tracker.sync();
  w.pulls.set(9, { ...w.pulls.get(9)!, checks: "failing", failing: ["lint"] });
  await w.tracker.sync();
  assert.deepEqual(told.slice(1), ["failing #9 lint [fx]", "failing #9 lint [fx]"]);

  // A review is told once, with the item's boat idle on it; a newer one is told again.
  told.length = 0;
  w.pulls.set(9, { ...w.pulls.get(9)!, review: { id: 101, by: "alice", state: "changes_requested", url: "https://github.com/o/r/pull/9#pullrequestreview-101" } });
  await w.tracker.sync();
  await w.tracker.sync();
  w.pulls.set(9, { ...w.pulls.get(9)!, review: { id: 102, by: "chatgpt-codex-connector[bot]", state: "commented" } });
  await w.tracker.sync();
  assert.deepEqual(told, ["review #9 alice changes_requested [fx]", "review #9 chatgpt-codex-connector[bot] commented [fx]"]);

  // The page restarts: a check already failing on the same commit, and a review already seen, are not told again.
  const again: string[] = [];
  const fresh = new WorkTracker(w.fleet as unknown as Fleet, { github: { pull: async (_r, n) => w.pulls.get(n), pullForBranch: async () => undefined }, glance: async (bs) => bs.map((x) => glance(x.name, {})), onPrNews: (_i, n) => again.push(say(n)) });
  await fresh.sync();
  assert.deepEqual(again, []);
  // But one that failed while it was down is.
  w.pulls.set(9, { ...w.pulls.get(9)!, head: "h3", failing: ["e2e"] });
  await fresh.sync();
  assert.deepEqual(again, ["failing #9 e2e [fx]"]);
});

test("the GitHub reader names an open pull request's failing checks, its author and its newest review, passing over the author's replies", async () => {
  assert.deepEqual(
    failingChecks({ check_runs: [{ status: "completed", conclusion: "failure", name: "test (22)" }, { status: "completed", conclusion: "success", name: "lint" }] }, { state: "failure", statuses: [{ context: "ci/e2e", state: "error" }, { context: "x\ny", state: "success" }] }),
    ["test (22)", "ci/e2e"],
  );
  const replies = new Map<number, { in_reply_to_id?: number | null }[]>([[3, [{ in_reply_to_id: 7 }]], [4, [{ in_reply_to_id: null }]]]);
  const comments = async (id: number) => replies.get(id);
  const alice = { id: 1, user: { login: "alice" }, state: "CHANGES_REQUESTED", body: "rename it", submitted_at: "2026-12-08T10:00:00Z", html_url: "https://github.com/o/r/pull/3#pullrequestreview-1" };
  const reply = { id: 3, user: { login: "zk" }, state: "COMMENTED", body: "" };
  assert.deepEqual(await newestReview([alice, reply], "zk", comments), { id: 1, by: "alice", state: "changes_requested", at: "2026-12-08T10:00:00Z", url: alice.html_url }, "a reply to a review comment is not a review");
  assert.equal((await newestReview([alice, reply, { id: 4, user: { login: "zk" }, state: "COMMENTED", body: "" }], "zk", comments))?.id, 4, "the person's own line comment on a boat's pull request is");
  assert.equal((await newestReview([alice, { id: 5, user: { login: "zk" }, state: "COMMENTED", body: "please also add docs" }], "zk", comments))?.id, 5);
  assert.equal(await newestReview([{ id: 6, user: { login: "bob" }, state: "PENDING" }, { id: 8, user: { login: "bob" }, state: "DISMISSED" }], "zk", comments), undefined);

  const fetchImpl = (async (url: string) => {
    const u = new URL(String(url));
    const json = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
    if (u.pathname === "/repos/o/r/pulls/3") return json({ html_url: "https://github.com/o/r/pull/3", number: 3, state: "open", merged_at: null, closed_at: null, head: { ref: "feat", sha: "abc" }, user: { login: "zk" } });
    if (u.pathname === "/repos/o/r/commits/abc/check-runs") return json({ check_runs: [{ status: "completed", conclusion: "failure", name: "test" }] });
    if (u.pathname === "/repos/o/r/commits/abc/status") return json({ state: "pending", statuses: [] });
    if (u.pathname === "/repos/o/r/pulls/3/reviews") return json([alice, reply]);
    if (u.pathname === "/repos/o/r/pulls/3/reviews/3/comments") return json([{ in_reply_to_id: 7 }]);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const got = await githubReader(async () => "t", fetchImpl).pull("o/r", 3);
  assert.deepEqual({ ...got, checkedAt: 0 }, {
    url: "https://github.com/o/r/pull/3",
    repo: "o/r",
    number: 3,
    state: "open",
    branch: "feat",
    head: "abc",
    author: "zk",
    checks: "failing",
    failing: ["test"],
    review: { id: 1, by: "alice", state: "changes_requested", at: "2026-12-08T10:00:00Z", url: alice.html_url },
    checkedAt: 0,
  });
});

test("a boat that stops with no pull request puts nothing on the person when its item has a coordinator", () => {
  const ended = [{ boat: boat("a", "w1"), glance: glance("a", {}) }];
  // Under a coordinator the item is its to move on; with none, the person is the only one who can.
  assert.deepEqual(deriveState({ boats: ["a"], coordinator: "c1" }, { live: ended }), { state: "waiting", why: "a stopped working with no pull request", firm: false });
  assert.deepEqual(deriveState({ boats: ["a"], coordinator: "c1" }, { live: [] }), { state: "waiting", why: "a is gone with no pull request", firm: false });
  assert.equal(deriveState({ boats: ["a"] }, { live: ended })?.state, "you");
  assert.equal(deriveState({ boats: ["a"] }, { live: [] })?.state, "you");
  // What it waits for is said in the reason.
  assert.equal(deriveState({ boats: ["a"], coordinator: "c1" }, { live: ended, waitsFor: ["Nightly diff"] })?.why, "a stopped working with no pull request; it waits for Nightly diff");
  // A boat that asks for the person, or that failed, is still on the person.
  assert.equal(deriveState({ boats: ["a"], coordinator: "c1" }, { live: [{ boat: boat("a", "w1"), glance: glance("a", { status: "needs_you", reason: "pick a region" }) }] })?.state, "you");
  assert.deepEqual(deriveState({ boats: ["a"], coordinator: "c1" }, { live: [{ boat: boat("a", "w1"), glance: glance("a", { status: "failed", reason: "out of disk" }) }] }), { state: "you", why: "a failed: out of disk", firm: false });
});

test("an open pull request with a failing check waits on its coordinator, not the person; a green one for review is the person's", () => {
  const ended = [{ boat: boat("a", "w1"), glance: glance("a", {}) }];
  assert.deepEqual(deriveState({ boats: ["a"], coordinator: "c1" }, { live: ended, pr: pr(4, "open", { checks: "failing" }) }), { state: "waiting", why: "pull request #4 has a failing check", firm: true });
  assert.equal(deriveState({ boats: ["a"], coordinator: "c1" }, { live: [], pr: pr(4, "open", { automerge: true, checks: "failing" }) })?.state, "waiting");
  assert.equal(deriveState({ boats: ["a"], coordinator: "c1" }, { live: ended, pr: pr(4, "open", { checks: "green" }) })?.state, "you");
  assert.equal(deriveState({ boats: ["a"], coordinator: "c1" }, { live: ended, pr: pr(4, "closed") })?.state, "you");
  // No coordinator to fix it: the person's.
  assert.equal(deriveState({ boats: ["a"] }, { live: ended, pr: pr(4, "open", { checks: "failing" }) })?.state, "you");
  // A boat that asks for the person still does, failing check or not.
  assert.equal(deriveState({ boats: ["a"], coordinator: "c1" }, { live: [{ boat: boat("a", "w1"), glance: glance("a", { status: "needs_you" }) }], pr: pr(4, "open", { checks: "failing" }) })?.state, "you");
});

test("an item that stopped for the items it waits for says so, and one the old rule put on the person moves off them", async () => {
  const w = world();
  const [first, second] = w.work.add([{ title: "Nightly diff", coordinator: "c1" }, { title: "Validated end to end", coordinator: "c1" }], "c1");
  w.work.update(second.id, { after: [first.id], boats: ["v"] }, "c1");
  // As the rule before this one left it: on the person, by flotilla, for a boat that stopped.
  w.work.update(second.id, { state: "you" }, "flotilla", "v stopped working with no pull request", { derived: true });
  w.boats.push(boat("v", second.id, { state: "idle", createdAt: ago(60 * 60_000) }));
  w.glances.set("v", { status: "done", promptId: "p1" });
  await w.tracker.sync();
  await flush();
  await w.tracker.sync();
  const now = w.work.get(second.id)!;
  assert.equal(now.state, "waiting");
  assert.equal(now.history.at(-1)!.why, "v stopped working with no pull request; it waits for Nightly diff");
  // A state the person set by hand holds against a boat that merely stopped.
  w.work.update(second.id, { state: "you" }, "person", "I will run this one myself");
  await w.tracker.sync();
  assert.equal(w.work.get(second.id)!.state, "you");
});

// Exercise the tracker and its actual HTTP reader together. No GitHub calls leave the test.
function ciWorld(enabled = true, standalone = false) {
  let now = Date.now();
  const work = new WorkStore(join(mkdtempSync(join(tmpdir(), "flotilla-ci-")), "work.json"), () => now);
  const item = standalone ? undefined : work.add([{ title: "Build", coordinator: "c1" }])[0];
  const b = boat("lane", item?.id, { pushCi: enabled, coordinator: standalone ? undefined : "c1", createdAt: new Date(now - 1000).toISOString() });
  const calls: string[] = [], messages: string[] = [], news: PrNews[] = [];
  const state = {
    head: "abc", branchHead: "abc", lifecycle: "open", decision: "APPROVED" as string | null,
    review: false, reviewState: "CHANGES_REQUESTED", working: false, gone: false, held: false,
    refuse: false, logStatus: 200, partial: false, missing: false, auto: false, rateLimited: false,
    existing: false, named: false, graphError: "", empty: false, merge: "CLEAN", suite: "COMPLETED",
    suiteId: "ci", draft: false, external: false, contextRequired: "test" as string | null,
    base: "main", ruleChecks: [] as string[] | null, partialRules: false, ruleError: false,
    otherRules: ["PULL_REQUEST", "NON_FAST_FORWARD", "DELETION"],
  };
  const check = (name: string, conclusion: string | null, required = true, age = 0) => ({
    __typename: "CheckRun", id: "node-" + name, checkSuite: { id: "ci", status: "COMPLETED", app: { slug: "github-actions" } }, name, isRequired: required, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion,
    detailsUrl: "https://github.com/o/r/actions/runs/12345678901/job/98765432101", startedAt: new Date(now - age).toISOString(),
    steps: { nodes: [{ number: 1, conclusion: "SUCCESS" }, { number: 2, conclusion }, { number: 3, conclusion: "SKIPPED" }] },
  });
  const checks = [check("test", "FAILURE"), check("build", null)];
  const cost = { rest: 0, unchanged: 0, graphql: 0 };
  const read = githubReader(async () => state.graphError === "anonymous" ? undefined : "t", (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(path);
    const rest = (body: unknown) => {
      const etag = '"' + Buffer.from(JSON.stringify(body)).toString("base64") + '"';
      const headers = new Headers(init.headers);
      if (headers.has("authorization") && headers.get("if-none-match") === etag) {
        cost.unchanged++;
        return new Response(null, { status: 304 });
      }
      cost.rest++;
      return Response.json(body, { headers: { etag } });
    };
    const pull = { html_url: pr(9, "open").url, base: { ref: state.base }, draft: state.draft, ...(state.existing ? { created_at: new Date(now - 3600_000).toISOString() } : {}), auto_merge: state.auto, mergeable_state: state.merge, state: state.lifecycle, merged_at: state.lifecycle === "merged" ? "2026-01-01" : null, number: 9, head: { sha: state.head, ref: "feat" } };
    if (path.endsWith("/pulls")) return rest([pull]);
    if (path.endsWith("/pulls/9")) return state.missing ? new Response(null, { status: 404 }) : rest(pull);
    if (path.endsWith("/reviews")) return rest(state.review ? [{ id: 99, state: state.reviewState, user: { login: "reviewer" } }] : []);
    if (path.endsWith("/check-runs")) return rest({ check_runs: state.empty ? [] : checks.map((c) => ({
      name: c.name, status: c.status.toLowerCase(), conclusion: c.conclusion?.toLowerCase() ?? null, details_url: c.detailsUrl, node_id: c.id, required: c.isRequired,
    })) });
    if (path.endsWith("/status")) return rest({ statuses: state.external ? [{ context: "ext", state: "success" }] : [] });
    if (path === "/graphql") {
      cost.graphql++;
      const body = JSON.parse(String(init.body));
      assert.match(body.query, /isRequired/);
      if (["502", "401"].includes(state.graphError)) return new Response(null, { status: Number(state.graphError) });
      if (state.graphError === "stale") return Response.json({ data: { repository: { pullRequest: { headRefOid: "old" } } } });
      if (state.graphError) return Response.json({ errors: [{ message: "Access not allowed" }] });
      if (state.rateLimited) return Response.json({ errors: [{ type: "RATE_LIMITED" }] }, { headers: { "x-ratelimit-reset": String(Math.ceil(now / 1000) + 60) } });
      const suites = new Map(checks.map((c) => [c.checkSuite?.id, c.checkSuite?.status]));
      suites.set(state.suiteId, state.suite);
      const nodes = [...suites].map(([id, status]) => ({ id, status }));
      const rules = state.ruleChecks && {
        pageInfo: { hasNextPage: state.partialRules },
        nodes: [
          ...state.otherRules.map((type) => ({ type })),
          ...state.ruleChecks.map((context) => ({ type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: [{ context }] } })),
        ],
      };
      const errors = state.ruleError ? [{ message: "Forbidden", path: ["repository", "pullRequest", "baseRef", "rules"] }] : undefined;
      return Response.json({ errors, data: { repository: { pullRequest: {
        headRefOid: state.head, reviewDecision: state.decision, mergeStateStatus: state.merge,
        baseRef: {
          branchProtectionRule: state.contextRequired === null ? null : { requiredStatusCheckContexts: [state.contextRequired] },
          rules: body.query.includes("requiredStatusChecks") ? rules : undefined,
        },
        statusCheckRollup: state.empty ? null : { commit: { checkSuites: { nodes, pageInfo: { hasNextPage: false } } }, state: checks.every((c) => c.conclusion === "SUCCESS") ? "SUCCESS" : "PENDING", contexts: { nodes: checks, pageInfo: { hasNextPage: state.partial } } },
      } } } });
    }
    if (path === "/repos/o/r/actions/jobs/98765432101/steps/2/logs") {
      cost.rest++;
      return new Response(Array.from({ length: 50 }, (_, i) => "line-" + (i + 1) + " " + (i === 49 ? "ghp_" + "a".repeat(36) : "")).join("\n") + "\n", { status: state.logStatus });
    }
    throw new Error("unexpected " + path);
  }) as typeof fetch, () => now);
  const warnings: string[] = [];
  const fleet = {
    work, hooks: {}, config: enabled ? { pushCi: standalone ? { boats: ["lane"] } : { coordinators: ["c1"] } } : {},
    list: async () => state.gone ? [] : [b],
    exec: async () => ({ exitCode: 0, stdout: ["feat", "@"].map((ref) => "https://github.com/o/r.git\t" + ref + "\t" + state.branchHead).join("\n") }),
    tell: async (name: string, text: string, opts: any) => {
      assert.equal(name, "lane");
      assert.equal(opts.expectedId, b.id);
      assert.equal(opts.sender, "Flotilla");
      if (state.refuse) throw new Error("unreachable");
      messages.push(text);
      return { how: state.working ? "steered" : "prompted" };
    },
  };
  if (item) work.update(item.id, {
    prs: [pr(9, "open", { branch: "feat", head: "abc" })],
    boatBranches: [{ boat: b.name, sandboxId: b.id, repo: "o/r", branch: "feat", heads: ["abc"] }],
  });
  const tracker = () => new WorkTracker(fleet as unknown as Fleet, {
    now: () => now, github: read, log: (line) => warnings.push(line), held: () => state.held, onPrNews: (_, n) => news.push(n),
    glance: async (bs) => bs.map((x) => glance(x.name, { working: state.working, ...(standalone ? { promptId: "p1" } : {}), ...(state.named ? { prs: [{ url: pr(9, "open").url, label: "#9" }] } : {}) })),
  });
  return { state, b, item, work, read, checks, check, messages, calls, cost, news, warnings, fleet, tracker: tracker(), restart: tracker, advance: (ms: number) => now += ms };
}

test("CI push: first required failure while running, no repeat after a restart, new head, PASSING with review, merge", async () => {
  const w = ciWorld();
  w.state.working = true;
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  for (const part of ["test", "12345678901", "98765432101", w.checks[0].detailsUrl, "abc", "line-11", "line-50", "[redacted]", "untrusted"]) assert.ok(w.messages[0].includes(part), part);
  assert.doesNotMatch(w.messages[0], /line-10 |ghp_/);
  w.state.working = false;
  await w.tracker.sync();
  const again = w.restart();
  await again.sync();
  assert.equal(w.messages.length, 1);
  assert.equal(w.news.length, 0);
  w.state.head = w.state.branchHead = "def";
  await again.sync();
  assert.equal(w.messages.length, 2);
  assert.match(w.messages[1], /def/);
  w.checks.splice(0, 2, w.check("test", "SUCCESS"));
  w.state.partial = true;
  await again.sync();
  assert.equal(w.messages.length, 2, "an incomplete page cannot pass");
  w.state.partial = false;
  w.state.review = true;
  w.state.decision = "CHANGES_REQUESTED";
  await again.sync();
  await again.sync();
  assert.equal(w.messages.length, 3);
  assert.match(w.messages[2], /def/);
  assert.match(w.messages[2], /passed.*CHANGES_REQUESTED/i);
  assert.ok(w.news.some((n) => n.what === "review"));
  w.state.lifecycle = "merged";
  await again.sync();
  await again.sync();
  assert.equal(w.messages.length, 4);
  assert.match(w.messages[3], /merged/);
  assert.equal(w.news.filter((n) => n.what === "merged").length, 1);
  assert.equal(w.calls.filter((s) => s.endsWith("/logs")).length, 2);
});

test("CI push: a --task boat with no item owns only its own commits, sees a slow job then closure", async () => {
  const w = ciWorld(true, true);
  w.checks.splice(0, 2, w.check("build", null, true, 29 * 60_000));
  await settle(w);
  assert.equal(w.messages.length, 0);
  w.advance(60_000);
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  assert.match(w.messages[0], /build.*30 minutes/);
  w.state.lifecycle = "closed";
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.messages.length, 2);
  assert.match(w.messages[1], /closed/);
  const other = ciWorld(true, true);
  other.state.branchHead = "unrelated";
  await settle(other);
  assert.deepEqual(other.messages, []);
  assert.ok(!other.calls.some((x) => x.endsWith("/logs")));
});

test("CI push: no optional failure, no duplicate after rerun, no lost failure on a missing log, escalate an unchanged failure once", async () => {
  const w = ciWorld();
  w.checks.pop(); // No other job running on this head.
  w.checks[0].isRequired = false;
  await w.tracker.sync();
  assert.deepEqual(w.messages, []);
  w.checks[0].isRequired = true;
  w.news.length = 0;
  w.state.logStatus = 404;
  await w.tracker.sync();
  assert.match(w.messages[0], /unavailable/);
  w.checks[0] = w.check("test", null);
  await w.tracker.sync();
  w.checks[0] = w.check("test", "FAILURE");
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  assert.equal(w.calls.filter((x) => x.endsWith("/logs")).length, 1);
  assert.equal(w.news.length, 0);
  w.advance(10 * 60_000);
  await w.tracker.sync();
  await w.restart().sync();
  assert.equal(w.news.length, 1);
  assert.match(JSON.stringify(w.news[0]), /10 minutes/);
});

test("CI push: paused boats wait, undeliverable news goes to the coordinator, a reused name is not the owner", async () => {
  const w = ciWorld();
  w.state.held = true;
  await w.tracker.sync();
  assert.deepEqual(w.messages, []);
  w.state.held = false;
  w.state.refuse = true;
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.news.length, 1);
  const reused = ciWorld();
  reused.b.id = "bx_replacement";
  reused.state.branchHead = "unrelated";
  await reused.tracker.sync();
  assert.deepEqual(reused.messages, []);
  assert.equal(reused.news.length, 1);
});

test("CI push: one hour of 15-second passes on the same open pull, off vs on, including a failure", async () => {
  for (const enabled of [false, true]) {
    const w = ciWorld(enabled);
    for (let i = 0; i < 240; i++) {
      await w.tracker.sync();
      w.advance(15_000);
    }
    assert.equal(w.calls.length, enabled ? 961 : 960);
    assert.equal(w.calls.filter((x) => x.endsWith("/logs")).length, enabled ? 1 : 0);
    assert.equal(w.messages.length, enabled ? 2 : 0, "one failure and one slow job");
    if (!enabled) assert.deepEqual(w.news.map((n) => n.what), ["failing"]);
  }
  const off = ciWorld(false, true);
  await settle(off);
  assert.equal(off.work.list().length + off.calls.length + off.messages.length, 0);
});

test("CI push: no log or rerun from a third party posing as Actions; slow optional checks still hold up all-green", async () => {
  const w = ciWorld();
  w.checks[0].checkSuite.app.slug = "something-else";
  w.checks[1] = w.check("coverage", null, false, 35 * 60_000);
  await w.tracker.sync();
  assert.equal(w.calls.filter((s) => s.endsWith("/logs")).length, 0);
  assert.doesNotMatch(w.messages[0], /gh run rerun/);
  assert.match(w.messages[0], /coverage.*30 minutes/);
});

test("CI push: a fresh proof is needed after a missing pull, and required review wakes the coordinator even with auto-merge", async () => {
  const w = ciWorld();
  w.state.held = true;
  await w.tracker.sync();
  w.state.held = false;
  w.state.missing = true;
  await w.tracker.sync();
  assert.deepEqual(w.messages, []);
  w.state.missing = false;
  w.state.auto = true;
  w.state.merge = "BLOCKED";
  w.state.decision = "REVIEW_REQUIRED";
  w.checks.splice(0, 2, w.check("test", "SUCCESS"));
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.news.filter((n) => n.what === "attention").length, 1);
});

test("CI push: a GraphQL rate limit in a 200 pauses GraphQL but not REST until the reset", async () => {
  const w = ciWorld();
  w.state.rateLimited = true;
  await w.tracker.sync();
  const first = w.calls.length;
  await w.tracker.sync();
  assert.ok(w.calls.length > first);
  assert.equal(w.calls.filter((p) => p === "/graphql").length, 1);
  w.advance(62_000);
  w.state.rateLimited = false;
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
});

test("CI push: after the worker vanishes an outstanding failure still reaches its coordinator across restart", async () => {
  const w = ciWorld();
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  w.state.gone = true;
  const again = w.restart();
  await again.sync();
  await again.sync();
  assert.equal(w.news.length, 1);
});

test("CI push: an existing PR with a fresh commit by the --task boat is its own even mid-turn", async () => {
  const w = ciWorld(true, true);
  w.state.existing = w.state.working = w.state.named = true;
  await settle(w);
  assert.equal(w.messages.length, 1);
  assert.match(w.messages[0], /test.*failed/);
  assert.equal(w.work.list().length, 0);
});

test("CI push: a link during a turn triggers one branch lookup, not a poll for each unowned branch", async () => {
  const w = ciWorld(true, true);
  w.state.branchHead = "unrelated";
  w.state.working = w.state.named = true;
  await settle(w);
  for (let i = 0; i < 4; i++) await w.tracker.sync();
  assert.equal(w.calls.length, 1);
  assert.equal(w.messages.length, 0);
});

test("CI push: a missing read does not hand back a failure its owner is handling", async () => {
  const w = ciWorld();
  await w.tracker.sync();
  w.state.missing = true;
  await w.tracker.sync();
  assert.equal(w.news.length, 0);
});

test("CI push: a second required check is its own event, not a second coordinator wake after the boat leaves", async () => {
  const w = ciWorld();
  await w.tracker.sync();
  w.checks[1] = w.check("build", "FAILURE");
  await w.tracker.sync();
  assert.equal(w.messages.length, 2);
  w.state.gone = true;
  await w.tracker.sync();
  await w.restart().sync();
  assert.equal(w.news.length, 1);
});

test("CI push: the first idle pass discovers the PR, with no second poll or command from the boat", async () => {
  const w = ciWorld(true, true);
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  assert.equal(w.calls.length, 5, "branch, check runs, rollup, reviews, log");
  assert.ok(!JSON.stringify(w.work.list()).includes("line-50"));
});

test("CI push: the usual sweep can recover a missed branch read for an itemless lane without re-reading GitHub", async () => {
  const w = ciWorld(true, true);
  w.state.working = true;
  await w.tracker.sync();
  await w.tracker.sweep();
  assert.equal(w.calls.length, 0);
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  await w.tracker.sweep();
  assert.equal(w.calls.length, 5);
});

test("CI push: GraphQL transport and field failures leave REST failure and review news intact", async () => {
  for (const error of ["502", "401", "access", "anonymous"]) {
    const w = ciWorld();
    w.state.graphError = error;
    await w.tracker.sync();
    await w.tracker.sync();
    assert.deepEqual(w.news.map((n) => n.what), ["failing"]);
    assert.equal(w.messages.length, 0);
    w.state.review = true;
    await w.tracker.sync();
    assert.equal(w.news.at(-1)?.what, "review");
    assert.equal(w.messages.length, 1);
    assert.match(w.messages[0], /review comments/);
  }
});

test("CI push: early green does not claim the real pass before required contexts and suites finish", async () => {
  const w = ciWorld();
  w.checks.splice(0, 2, w.check("changes", "SUCCESS"));
  w.state.merge = "BLOCKED";
  await w.tracker.sync();
  assert.equal(w.messages.length + w.news.length, 0);
  w.state.merge = "CLEAN";
  await w.tracker.sync();
  assert.equal(w.messages.length + w.news.length, 0, "required test has not registered");
  w.checks.push(w.check("test", "SUCCESS"));
  w.state.suite = "IN_PROGRESS";
  await w.tracker.sync();
  assert.equal(w.messages.length + w.news.length, 0);
  w.state.suite = "COMPLETED";
  w.advance(61_000);
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  assert.match(w.messages[0], /all checks passed/);
});

test("CI push: a newer green job supersedes a cancelled one in either order", () => {
  const w = ciWorld();
  const old = w.check("test", "CANCELLED", true, 60_000);
  const latest = w.check("test", "SUCCESS");
  latest.detailsUrl = old.detailsUrl.replace("98765432101", "98765432102");
  for (const nodes of [[old, latest], [latest, old]]) {
    const snapshot = ciSnapshot(pr(9, "open", { head: "abc" }), { data: { repository: { pullRequest: {
      headRefOid: "abc", mergeStateStatus: "CLEAN",
      statusCheckRollup: { state: "SUCCESS", commit: { checkSuites: { nodes: [{ id: "ci", status: "COMPLETED" }], pageInfo: { hasNextPage: false } } }, contexts: { nodes: nodes as any, pageInfo: { hasNextPage: false } } },
    } } } });
    assert.equal(snapshot.checks, "green");
    assert.deepEqual(snapshot.ci?.jobs, []);
  }
});

test("CI push: a flaky job waits for run completion and a new attempt on the same head may fail again", async () => {
  const w = ciWorld();
  w.checks[0].checkSuite.status = "IN_PROGRESS";
  await w.tracker.sync();
  assert.match(w.messages[0], /unrelated.*end your turn/i);
  assert.doesNotMatch(w.messages[0], /gh run rerun/);
  w.checks[0].checkSuite.status = "COMPLETED";
  w.advance(61_000);
  await w.tracker.sync();
  await w.tracker.sync();
  assert.match(w.messages[1], /gh run rerun 12345678901 --failed/);
  w.checks[0] = w.check("test", null);
  await w.tracker.sync();
  w.checks[0] = { ...w.check("test", "FAILURE"), id: "retry", detailsUrl: w.checks[0].detailsUrl.replace("98765432101", "98765432102") };
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.messages.length, 3);
  assert.match(w.messages[2], /98765432102/);
});

test("CI push: an idle boat that only looks up someone else's PR never gets a coverage warning", async () => {
  const w = ciWorld(true, true);
  w.state.branchHead = "other";
  const url = pr(9, "open").url;
  const fleet = {
    ...w.fleet,
    history: async () => [
      { kind: "prompt", taskId: "p", status: "finished" },
      { kind: "response", text: "Reviewed " + url, tools: [{ name: "Bash", input: { command: "gh pr view 9" }, result: url }] },
    ],
  };
  let now = Date.now();
  const tracker = new WorkTracker(fleet as unknown as Fleet, {
    github: w.read, now: () => now, onPrNews: (_, n) => w.news.push(n),
  });
  await tracker.sync();
  now += 60 * 60_000;
  await tracker.sync();
  assert.deepEqual(w.messages, []);
  assert.deepEqual(w.news, []);
});

test("CI push: null rollup, queued, optional-only failure and an untracked creation cannot wait forever", async () => {
  for (const cause of ["empty", "queued", "optional", "link"]) {
    const w = ciWorld(true, cause === "link");
    if (cause === "empty") w.state.empty = true;
    if (cause === "queued") w.checks.splice(0, 2, { ...w.check("test", null), status: "QUEUED" });
    if (cause === "optional") w.checks.splice(0, 2, w.check("test", "SUCCESS"), w.check("extra", "FAILURE", false));
    if (cause === "link") { w.state.branchHead = "other"; w.state.named = true; }
    await w.tracker.sync();
    w.advance(60 * 60_000);
    await w.tracker.sync();
    await w.restart().sync();
    assert.equal(w.messages.length, 1, cause);
    assert.match(w.messages[0], /no result|not tracking/i);
    assert.ok(w.news.some((n) => n.what === "attention"));
  }
});

test("CI push: a burst is one delivery, review comments arrive separately even when reviewDecision did not change", async () => {
  const w = ciWorld();
  w.checks[1] = w.check("build", "FAILURE");
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  assert.match(w.messages[0], /test.*failed/);
  assert.match(w.messages[0], /build.*failed/);
  w.state.review = true;
  w.state.reviewState = "COMMENTED";
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.messages.length, 2);
  assert.match(w.messages[1], /reviewer.*review comments/i);
});

test("CI push: running workers keep their launch choice and a config mismatch is visible", async () => {
  const old = ciWorld();
  delete old.b.pushCi;
  await old.tracker.sync();
  assert.equal(old.messages.length, 0);
  assert.equal(old.news[0]?.what, "failing");
  assert.match(old.warnings.join(" "), /launch/i);
  const pinned = ciWorld();
  delete pinned.fleet.config.pushCi;
  await pinned.tracker.sync();
  assert.equal(pinned.messages.length, 1);
  assert.match(pinned.warnings.join(" "), /launch/i);
});

test("CI push: tracker-only records stay out of the plan and disappear with the sandbox", async () => {
  const w = ciWorld(true, true);
  await w.tracker.sync();
  assert.deepEqual(w.work.list(), []);
  assert.equal(w.work.list({ includeCi: true }).length, 1);
  w.state.gone = true;
  await w.tracker.sync();
  assert.equal(w.work.list({ includeCi: true }).length, 0);
});

test("CI push: PEM redaction starts before the 40-line tail; queued external status has no running clock", async () => {
  const line = "sensitivefragment";
  const marker = "PRIVATE" + " KEY";
  const tail = await logTail(new Response(["-----BEGIN " + marker + "-----", ...Array(60).fill(line), "-----END " + marker + "-----", "failure detail"].join("\n")));
  assert.doesNotMatch(tail, /sensitivefragment/);
  assert.match(tail, /failure detail/);
  const w = ciWorld();
  w.checks.splice(0, 2, { __typename: "StatusContext", state: "PENDING", createdAt: ago(3_600_000), context: "ext", isRequired: true } as any);
  await w.tracker.sync();
  assert.equal(w.messages.length, 0);
});

test("CI push: ten unchanged PRs for one hour, billed REST vs conditional 304 and GraphQL points", async () => {
  for (const enabled of [false, true]) {
    const cost = { rest: 0, unchanged: 0, graphql: 0 };
    const reader = githubReader(async () => "t", (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/graphql") {
        cost.graphql++;
        const { number } = JSON.parse(String(init.body)).variables;
        return Response.json({ data: { rateLimit: { cost: 1 }, repository: { pullRequest: {
          headRefOid: "h" + number, mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
          statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [{ __typename: "CheckRun", name: "test", checkSuite: { id: "ci", status: "COMPLETED" }, isRequired: true, status: "COMPLETED", conclusion: "SUCCESS" }], pageInfo: { hasNextPage: false } },
            commit: { checkSuites: { nodes: [{ id: "ci", status: "COMPLETED" }], pageInfo: { hasNextPage: false } } } },
        } } } });
      }
      if (new Headers(init.headers).get("if-none-match") === '"unchanged"') {
        cost.unchanged++;
        return new Response(null, { status: 304 });
      }
      cost.rest++;
      const number = Number(path.split("/").at(-1));
      const body = path.endsWith("/reviews") ? [] : path.endsWith("/status") ? { statuses: [] }
        : path.endsWith("/check-runs") ? { check_runs: [{ status: "completed", conclusion: "success", name: "test" }] }
        : { html_url: pr(number, "open").url, state: "open", number, head: { ref: "feat", sha: "h" + number } };
      return Response.json(body, { headers: { etag: '"unchanged"' } });
    }) as typeof fetch);
    for (let tick = 0; tick < 240; tick++) {
      for (let number = 1; number <= 10; number++) assert.equal((await reader.pull("o/r", number, enabled))?.checks, "green");
    }
    assert.deepEqual(cost, enabled ? { rest: 40, unchanged: 9550, graphql: 10 } : { rest: 40, unchanged: 9560, graphql: 0 });
  }
});

async function watchHour(w: ReturnType<typeof ciWorld>, beforeTick?: (tick: number) => void) {
  for (let tick = 0; tick < 240; tick++) {
    beforeTick?.(tick);
    await w.tracker.sync();
    w.advance(15_000);
  }
  assert.equal(w.cost.rest + w.cost.unchanged + w.cost.graphql, w.calls.length);
}

for (const decision of ["REVIEW_REQUIRED", null]) {
  test(`CI push: BLOCKED with ${decision ?? "no review decision"} gives one CI pass and one human handoff`, async () => {
    const w = ciWorld();
    w.state.merge = "BLOCKED";
    w.state.decision = decision;
    w.state.auto = true;
    w.checks.splice(0, 2, w.check("test", "SUCCESS"));
    await watchHour(w);
    assert.equal(w.messages.length, 1);
    assert.match(w.messages[0], /all checks passed/);
    assert.deepEqual(w.news.map((n) => n.what), ["attention"]);
    assert.ok(w.news[0].what === "attention");
    assert.match(w.news[0].reason, /checks passed; needs a person/);
    assert.deepEqual(w.cost, { rest: 4, unchanged: 955, graphql: 1 });
  });
}

test("CI push: a ruleset-only BLOCKED base waits for its missing check, then passes and hands off once", async () => {
  const w = ciWorld();
  w.state.merge = "BLOCKED";
  w.state.decision = w.state.contextRequired = null;
  w.state.ruleChecks = ["code"];
  w.checks.splice(0, 2, w.check("paths", "SUCCESS", false));
  w.state.suiteId = "workflow";
  w.state.suite = "QUEUED";
  await w.tracker.sync();
  assert.equal(w.work.get(w.item!.id)?.pr?.checks, "pending");
  assert.equal(w.messages.length + w.news.length, 0);
  const code = w.check("code", "SUCCESS");
  code.checkSuite.id = "workflow";
  w.checks.push(code);
  w.state.suite = "COMPLETED";
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.messages.length, 1);
  assert.match(w.messages[0], /all checks passed/);
  assert.equal(w.news.length, 1);
  assert.ok(w.news[0].what === "attention");
  assert.match(w.news[0].reason, /checks passed; needs a person/);
  assert.deepEqual(w.cost, { rest: 5, unchanged: 5, graphql: 2 });
});

test("CI push: classic protection and all applicable rulesets must agree before passing", async () => {
  const w = ciWorld();
  w.state.merge = "BLOCKED";
  w.state.decision = "REVIEW_REQUIRED";
  w.state.ruleChecks = ["build", "code"];
  w.checks.splice(0, 2, w.check("test", "SUCCESS"), w.check("build", "SUCCESS"), w.check("code", "SUCCESS", false));
  await w.tracker.sync();
  assert.equal(w.messages.length, 0, "an optional namesake is not the required job");
  w.checks[2].isRequired = true;
  w.checks.shift();
  await w.tracker.sync();
  assert.equal(w.messages.length, 0, "classic protection still requires test");
  w.checks.push(w.check("test", "SUCCESS"));
  await w.tracker.sync();
  assert.match(w.messages[0], /all checks passed/);
});

test("CI push: unreadable rules on BLOCKED need a review decision and every suite registered", async () => {
  for (const cause of ["no decision", "approved", "empty suite", "partial rules", "review", "field error"]) {
    const w = ciWorld();
    w.state.merge = "BLOCKED";
    w.state.contextRequired = null;
    w.state.ruleChecks = null;
    w.state.decision = "REVIEW_REQUIRED";
    w.checks.splice(0, 2, w.check("test", "SUCCESS"));
    if (cause === "no decision") w.state.decision = null;
    if (cause === "approved") w.state.decision = "APPROVED";
    if (cause === "empty suite") { w.state.suite = "QUEUED"; w.state.suiteId = "unknown"; }
    if (cause === "partial rules") { w.state.ruleChecks = []; w.state.partialRules = true; w.state.decision = null; }
    if (cause === "field error") w.state.ruleError = true;
    await w.tracker.sync();
    await w.tracker.sync();
    const pass = cause === "review" || cause === "field error";
    assert.equal(w.work.get(w.item!.id)?.pr?.checks, pass ? "green" : "pending", cause);
    assert.equal(w.messages.length, pass ? 1 : 0, cause);
    assert.equal(w.news.length, pass ? 1 : 0, cause);
    if (pass) assert.match(w.messages[0], /all checks passed/);
  }
});

test("CI push: incomplete rules keep DRAFT, DIRTY and CLEAN pending until every suite registers", async () => {
  for (const merge of ["DRAFT", "DIRTY", "CLEAN"]) {
    for (const cause of ["field error", "second page"]) {
      const w = ciWorld();
      w.state.merge = merge;
      w.state.draft = merge === "DRAFT";
      w.state.ruleError = cause === "field error";
      w.state.partialRules = cause === "second page";
      w.checks.splice(0, 2, w.check("test", "SUCCESS"));
      w.state.suiteId = "late";
      w.state.suite = "QUEUED";
      await w.tracker.sync();
      assert.equal(w.work.get(w.item!.id)?.pr?.checks, "pending", merge + ": " + cause);
      assert.equal(w.messages.length + w.news.length, 0);

      const late = w.check("late", "SUCCESS");
      late.checkSuite.id = "late";
      w.checks.push(late);
      w.state.suite = "COMPLETED";
      await w.tracker.sync();
      assert.equal(w.messages.length, 1);
      assert.match(w.messages[0], /all checks passed/);
    }
  }
});

test("CI push: workflow, analysis and unknown rules keep BLOCKED pending with an empty suite", async () => {
  for (const type of [
    "WORKFLOWS", "REQUIRED_WORKFLOW_STATUS_CHECKS", "CODE_SCANNING", "CODE_QUALITY",
    "LICENSE_COMPLIANCE_SCANNING", "SECRET_SCANNING", "REQUIRED_DEPLOYMENTS", "MERGE_QUEUE",
    "CODE_COVERAGE", "UNKNOWN", "FUTURE_GATE",
  ]) {
    const w = ciWorld();
    w.state.merge = "BLOCKED";
    w.state.decision = "REVIEW_REQUIRED";
    w.state.contextRequired = null;
    w.state.otherRules.push(type);
    w.checks.splice(0, 2, w.check("paths", "SUCCESS", false));
    w.state.suiteId = "late";
    w.state.suite = "QUEUED";
    await w.tracker.sync();
    assert.equal(w.work.get(w.item!.id)?.pr?.checks, "pending", type);
    assert.equal(w.messages.length + w.news.length, 0, type);
  }
});

test("CI push: a returned rule naming a check that never registers gets one 45-minute alarm", async () => {
  const w = ciWorld();
  w.state.contextRequired = null;
  w.state.ruleChecks = ["missing"];
  w.checks.splice(0, 2, w.check("paths", "SUCCESS", false));
  await watchHour(w, (tick) => {
    if (tick === 180) assert.equal(w.messages.length, 0);
    if (tick === 181) assert.equal(w.messages.length, 1);
  });
  assert.equal(w.messages.length, 1);
  assert.match(w.messages[0], /no result after 45 minutes/);
  assert.deepEqual(w.news.map((n) => n.what), ["attention"]);
  assert.equal(w.cost.graphql, 1);
});

test("CI push: retargeting the same head rechecks the base branch rules", async () => {
  const w = ciWorld();
  w.state.contextRequired = null;
  w.state.merge = "BLOCKED";
  w.state.ruleChecks = ["code"];
  w.checks.splice(0, 2, w.check("test", "SUCCESS"));
  await w.tracker.sync();
  assert.equal(w.messages.length, 0);
  w.state.base = "release";
  w.state.ruleChecks = ["test"];
  await w.tracker.sync();
  assert.match(w.messages[0], /all checks passed/);
  assert.equal(w.cost.graphql, 2);
});

test("CI push: empty QUEUED suites on drafts and protected heads cost one rollup in an hour", async () => {
  for (const draft of [true, false]) {
    const w = ciWorld();
    w.checks.splice(0, 2, w.check("test", "SUCCESS"));
    w.state.draft = draft;
    w.state.merge = draft ? "DRAFT" : "BLOCKED";
    w.state.suite = "QUEUED";
    w.state.suiteId = draft ? "unused-app" : "unused-actions";
    await watchHour(w);
    assert.deepEqual(w.cost, { rest: 4, unchanged: 955, graphql: 1 });
    assert.equal(w.messages.length, 1);
    assert.match(w.messages[0], /all checks passed/);
    assert.equal(w.news.length, draft ? 0 : 1);
  }
});

test("CI push: unchanged suite and merge gates stop after three retries; a changed check revives them", async () => {
  for (const gate of ["QUEUED", "IN_PROGRESS", "UNKNOWN", "failed run"]) {
    const w = ciWorld();
    const failed = gate === "failed run";
    w.checks.splice(0, 2, w.check("test", failed ? "FAILURE" : "SUCCESS"));
    if (gate === "UNKNOWN") w.state.merge = gate;
    else w.state.suite = w.checks[0].checkSuite.status = failed ? "IN_PROGRESS" : gate;
    await watchHour(w);
    assert.deepEqual(w.cost, { rest: failed ? 5 : 4, unchanged: 952, graphql: 4 }, gate);
    assert.equal(w.messages.length, 1);
    assert.match(w.messages[0], failed ? /failed/ : /no result/);
    if (failed) assert.deepEqual(w.news, []);
    w.state.suite = "COMPLETED";
    w.state.merge = "CLEAN";
    w.checks[0] = { ...w.check("test", "SUCCESS"), id: "retry" };
    await w.tracker.sync();
    assert.match(w.messages[1], /all checks passed/);
  }
});

test("CI push: persistent GraphQL errors back off, REST continues, success resets the delay", async () => {
  for (const error of ["502", "401", "access", "stale", "rate limit"]) {
    const w = ciWorld();
    w.checks.splice(0, 2, w.check("test", "SUCCESS"));
    if (error === "rate limit") w.state.rateLimited = true;
    else w.state.graphError = error;
    await watchHour(w);
    assert.deepEqual(w.cost, { rest: 4, unchanged: 949, graphql: 7 }, error);
    assert.equal(w.calls.filter((p) => p.endsWith("/status")).length, 233);
    w.state.rateLimited = false;
    w.state.graphError = "";
    w.advance(60_000);
    await w.tracker.sync();
    assert.match(w.messages.at(-1)!, /all checks passed/);
    w.state.graphError = "502";
    w.checks.push(w.check("extra", null));
    await w.tracker.sync();
    w.advance(60_000);
    await w.tracker.sync();
    assert.equal(w.cost.graphql, 10);
  }
});

test("CI push: no ten-minute escalation while a failed head is still running", async () => {
  const w = ciWorld();
  await watchHour(w);
  assert.equal(w.messages.length, 2, "failure and slow check still reach the worker");
  assert.deepEqual(w.news, []);
  w.checks[1] = w.check("build", "SUCCESS");
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.news.length, 1);
  assert.match(JSON.stringify(w.news), /10 minutes/);
});

test("CI push: two hours queued in another suite do not suppress the ten-minute failure alert", async () => {
  for (const status of ["QUEUED", "IN_PROGRESS", "superseded"]) {
    const w = ciWorld();
    w.state.suiteId = w.checks[1].checkSuite.id = "offline-runner";
    w.state.suite = w.checks[1].checkSuite.status = status === "superseded" ? "IN_PROGRESS" : status;
    w.checks[1].status = "QUEUED";
    w.checks[1].detailsUrl = w.checks[1].detailsUrl.replace("12345678901", "12345678902");
    if (status === "superseded") {
      w.checks[1].name = "test";
      w.checks[1].detailsUrl = w.checks[1].detailsUrl.replace("98765432101", "98765432100");
    }
    await watchHour(w, (tick) => {
      if (tick === 40) assert.equal(w.news.length, 0);
      if (tick === 41) assert.equal(w.news.length, 1, status);
    });
    await watchHour(w);
    assert.equal(w.messages.length, 1);
    assert.equal(w.news.length, 1);
    assert.ok(w.news[0].what === "attention");
    assert.match(w.news[0].reason, /test still failed.*10 minutes/);
    assert.deepEqual(w.cost, { rest: 5, unchanged: 1915, graphql: 1 });
  }
});

test("CI push: a different active suite can finish without changing the failed head's check list", async () => {
  const w = ciWorld();
  w.checks[0].checkSuite.id = "finished";
  w.checks[1] = w.check("build", "SUCCESS");
  w.state.suite = w.checks[1].checkSuite.status = "IN_PROGRESS";
  await w.tracker.sync();
  w.advance(10 * 60_000);
  await w.tracker.sync();
  assert.deepEqual(w.news, []);
  w.state.suite = w.checks[1].checkSuite.status = "COMPLETED";
  w.advance(2 * 60_000);
  await w.tracker.sync();
  assert.equal(w.news.length, 1);
});

test("CI push: run-finished notice gives the worker ten minutes to retry before escalating", async () => {
  const w = ciWorld();
  w.checks[0].checkSuite.status = "IN_PROGRESS";
  await w.tracker.sync();
  w.advance(12 * 60_000);
  await w.tracker.sync();
  assert.deepEqual(w.news, []);
  w.checks[0].checkSuite.status = "COMPLETED";
  w.checks[1] = w.check("build", "SUCCESS");
  await w.tracker.sync();
  assert.match(w.messages[1], /run .* finished/);
  assert.deepEqual(w.news, []);
  w.advance(10 * 60_000);
  await w.tracker.sync();
  assert.equal(w.news.length, 1);
});

test("CI push: one PR-hour at rest, mid-run and with changing jobs pays for changes, not ticks", async () => {
  for (const mode of ["green", "running", "changing", "missing", "partial", "queued job", "empty", "unstable", "external", "anonymous"]) {
    const w = ciWorld();
    w.checks.splice(0, 2, w.check("test", mode === "running" || mode === "changing" || mode === "queued job" ? null : "SUCCESS"));
    if (mode === "missing") w.state.contextRequired = "deploy";
    if (mode === "partial") w.state.partial = true;
    if (mode === "queued job") w.checks[0].status = "QUEUED";
    if (mode === "empty") w.state.empty = true;
    if (mode === "unstable") w.state.merge = "UNSTABLE";
    if (mode === "external") w.state.external = true;
    if (mode === "anonymous") w.state.graphError = "anonymous";
    await watchHour(w, (tick) => {
      if (mode === "changing" && tick && tick % 20 === 0) {
        w.checks[w.checks.length - 1] = w.check(w.checks.at(-1)!.name, "SUCCESS");
        if (tick < 220) w.checks.push(w.check("job-" + tick, null));
      }
    });
    const changes = mode === "changing" ? 11 : 0;
    const graphql = mode === "anonymous" ? 0 : mode === "external" ? 2 : 1 + changes;
    const rest = mode === "anonymous" ? 960 : 4 + changes;
    assert.deepEqual(w.cost, { rest, unchanged: 960 - rest - graphql, graphql }, mode);
    if (mode === "green") {
      Object.assign(w.cost, { rest: 0, unchanged: 0, graphql: 0 });
      w.calls.length = 0;
      await watchHour(w);
      assert.deepEqual(w.cost, { rest: 0, unchanged: 960, graphql: 0 });
    }
  }
});

test("CI push: an outage with no failing check still has a four-call budget and gives the coordinator the next status read", async () => {
  const w = ciWorld();
  w.state.graphError = "502";
  w.checks.splice(0, 2, w.check("test", "SUCCESS"));
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.calls.length, 8);
  assert.ok(w.calls.includes("/repos/o/r/commits/abc/status"));
  assert.equal(w.messages.length, 0);
});

test("CI push: a PEM header past the line cap across chunks still hides body lines", async () => {
  const marker = "PRIVATE" + " KEY";
  const chunks = ["x".repeat(1200) + "-----BEGIN ", marker + "-----\nbody-outside-window\n-----END " + marker + "-----\nordinary"];
  const result = await logTail(new Response(new ReadableStream({
    start(c) { for (const part of chunks) c.enqueue(new TextEncoder().encode(part)); c.close(); },
  })));
  assert.doesNotMatch(result, /body-outside-window/);
  assert.match(result, /ordinary/);
});

test("CI push: a new workflow run is a new failure even on the same head and name", async () => {
  const w = ciWorld();
  await w.tracker.sync();
  w.checks[0] = w.check("test", null);
  await w.tracker.sync();
  w.checks[0] = w.check("test", "FAILURE");
  w.checks[0].detailsUrl = w.checks[0].detailsUrl.replace("12345678901", "12345678902");
  await w.tracker.sync();
  await w.tracker.sync();
  assert.equal(w.messages.length, 2);
  assert.match(w.messages[1], /12345678902/);
});
