// The e2e harness's own checks, on recorded shapes. These test the checker,
// not flotilla: flotilla's proof is the harness run against GitHub and Boat.
import { test } from "node:test";
import assert from "node:assert/strict";
import { accuracy, childBeforePr, closedUnmergedParts, compareSnapshot, fingerprint, judgeKeys, keyHolders, openParts, flattenTree, parseReply, scoreReadability, timing, truthChanges, verdict } from "../e2e/lib/checks.ts";
import { judgeUnpushed } from "../e2e/lib/driver.ts";
import { RUNS } from "../e2e/lib/runs.ts";
import { parseEnvFile, scrub } from "../e2e/lib/env.ts";
import { renderReport, summaryLine } from "../e2e/lib/report.ts";
import { boatDelete, prState, readBoat } from "../e2e/lib/truth.ts";
import type { RunResult, TreeSnapshot, TruthPr, TruthReading, TruthSandbox } from "../e2e/lib/types.ts";

const T0 = Date.parse("2026-12-07T00:00:00Z");
const pr = (number: number, state: TruthPr["state"], extra: Partial<TruthPr> = {}): TruthPr => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  title: `part ${number}`,
  state,
  head: `b${number}`,
  base: "run/x",
  createdAt: new Date(T0).toISOString(),
  mergedAt: state === "merged" ? new Date(T0 + 100_000).toISOString() : null,
  closedAt: state !== "open" ? new Date(T0 + 100_000).toISOString() : null,
  draft: false,
  ...extra,
});
const box = (id: string, agent: TruthSandbox["agent"], role: string | null = null): TruthSandbox => ({
  id,
  name: `flt-e2e-x-${id}`,
  state: "running",
  agent,
  role,
  coordinator: null,
  parent: null,
  labels: {},
  createdAt: null,
});
const reading = (at: number, prs: TruthPr[], boxes: TruthSandbox[] = []): TruthReading => ({ at, github: { prs }, boat: { sandboxes: boxes } });
const tree = (items: object[]) => ({ meta: { h1: "t" }, owners: [{ id: "c1", label: "Coord", goals: [{ label: "Words shipped", cls: "goal" }], branches: [{ label: "Wave 1", items }] }] });
const snap = (at: number, body: unknown, status = 200): TreeSnapshot => ({ at, status, body });

test("prState reads merged, open and closed unmerged", () => {
  assert.equal(prState({ state: "closed", merged_at: "x" }), "merged");
  assert.equal(prState({ state: "open", merged_at: null }), "open");
  assert.equal(prState({ state: "closed", merged_at: null }), "closed");
});

test("flattenTree reads the work-tree row shape, flat or under meta/page", () => {
  const items = flattenTree(tree([{ l: "Slugify", r: "#3 green", t: "", lc: "agent", rc: "run", s: "now" }]));
  assert.equal(items.length, 1);
  assert.equal(items[0].goal, "Words shipped");
  assert.equal(flattenTree({ "meta/page": {}, owners: [] }).length, 0);
  assert.deepEqual(flattenTree(null), []);
});

test("no tree is a mismatch that names the HTTP status", () => {
  const m = compareSnapshot({ at: T0, status: 404, body: { error: "not found" }, error: "GET /api/tree returned 404" }, reading(T0, []));
  assert.equal(m.length, 1);
  assert.equal(m[0].key, "tree");
  assert.match(m[0].message, /404/);
});

test("a merged PR must show as done with ✓ #N merged", () => {
  const r = reading(T0, [pr(3, "merged")]);
  assert.equal(compareSnapshot(snap(T0, tree([{ l: "Slugify", r: "✓ #3 merged", lc: "agent", rc: "agent", s: "done" }])), r).length, 0);
  const bad = compareSnapshot(snap(T0, tree([{ l: "Slugify", r: "#3 green", lc: "agent", rc: "none", s: "now" }])), r);
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /merged on GitHub/);
});

test("a PR missing from the tree, shown twice, or unknown to GitHub is a mismatch", () => {
  const r = reading(T0, [pr(3, "open"), pr(4, "open")]);
  const m = compareSnapshot(
    snap(T0, tree([
      { l: "A", r: "#3 checks", s: "now" },
      { l: "B", r: "#3 green", s: "now" },
      { l: "C", r: "#9 green", s: "now" },
    ])),
    r,
  );
  const msgs = m.map((x) => x.message).join("\n");
  assert.match(msgs, /#4 is open on GitHub but is not on the tree/);
  assert.match(msgs, /#3 shows on 2 items/);
  assert.match(msgs, /no PR #9/);
});

test("a closed-unmerged PR must not read as merged or open", () => {
  const r = reading(T0, [pr(5, "closed")]);
  assert.equal(compareSnapshot(snap(T0, tree([{ l: "A", r: "blocked: closed unmerged", t: "#5 closed", s: "now", rc: "none" }])), r).length, 0);
  assert.equal(compareSnapshot(snap(T0, tree([{ l: "A", r: "#5 green", s: "now" }])), r).length, 1);
});

test("running items must agree with boats mid-turn on Boat", () => {
  const none = tree([{ l: "A", r: "running", s: "now", rc: "run" }]);
  assert.match(compareSnapshot(snap(T0, none), reading(T0, [], [box("a", "idle")]))[0].message, /no boat is mid-turn/);
  assert.match(compareSnapshot(snap(T0, tree([])), reading(T0, [], [box("a", "busy")]))[0].message, /nothing running/);
  // The coordinator's own box does not count as a worker.
  assert.equal(compareSnapshot(snap(T0, tree([])), reading(T0, [], [box("c", "busy", "coordinator")])).length, 0);
});

test("a mismatch within 60 s of GitHub's own change time is left to timing", () => {
  const merged = pr(3, "merged", { mergedAt: new Date(T0 + 30_000).toISOString(), closedAt: new Date(T0 + 30_000).toISOString() });
  const truth = [reading(T0, [pr(3, "open")]), reading(T0 + 120_000, [merged])];
  const stale = tree([{ l: "A", r: "#3 green", s: "now", rc: "none" }]);
  const m = accuracy([snap(T0 + 40_000, stale), snap(T0 + 125_000, stale)], truth);
  assert.equal(m.length, 2);
  assert.equal(m[0].inGrace, true);
  assert.equal(m[1].inGrace, false);
  assert.deepEqual(truthChanges(truth).get("pr:3"), [T0, T0 + 30_000]);
});

test("a tree ahead of the truth recorder is judged by GitHub's timestamps, not by when a reading ran", () => {
  // GitHub made #16 at +40 s; the last reading before the snapshot (+30 s) did not have it yet.
  const p16 = pr(16, "open", { createdAt: new Date(T0 + 40_000).toISOString() });
  const truth = [reading(T0 + 30_000, []), reading(T0 + 50_000, [p16])];
  assert.deepEqual(accuracy([snap(T0 + 44_800, tree([{ l: "A", r: "#16 checks", s: "now", rc: "none" }]))], truth), []);
  // Boats: a snapshot that agrees with the next reading is not a mismatch.
  const boats = [reading(T0, [], [box("a", "idle")]), reading(T0 + 10_000, [], [box("a", "busy")])];
  assert.deepEqual(accuracy([snap(T0 + 5_000, tree([{ l: "A", r: "running", s: "now", rc: "run" }]))], boats), []);
});

test("a merged PR only in the hover of an item with no PR in its box is judged from the hover", () => {
  const r = reading(T0, [pr(23, "merged")]);
  assert.deepEqual(compareSnapshot(snap(T0, tree([{ l: "Word count", r: "your yes", t: "Also pull request #23 merged: u", s: "you", lc: "wait", rc: "wait" }])), r), []);
});

test("a merged PR of an item that still waits may be named under waits on me", () => {
  const final = reading(T0, [pr(22, "merged"), pr(23, "merged"), pr(25, "open")]);
  const reply = { finished: [{ pr: 22 }], waitsOnMe: [{ name: "Word count", what: "PR #25 open; PR #23 shows merged" }] };
  assert.equal(scoreReadability(reply, final, { waitsOnMe: 0, notStarted: 0 })[0].ok, true);
  assert.equal(scoreReadability({ finished: [{ pr: 22 }] }, final, { waitsOnMe: 0, notStarted: 0 })[0].ok, false);
  assert.equal(scoreReadability({ finished: [{ pr: 22 }, { pr: 23 }, { pr: 25 }] }, final, { waitsOnMe: 0, notStarted: 0 })[0].ok, false);
});

test("an open PR left at the end waits on the person", () => {
  const final = reading(T0, [pr(3, "merged"), pr(4, "open")]);
  const a = scoreReadability({ waitsOnMe: [{ name: "Word count" }], finished: [{ pr: 3 }] }, final, { waitsOnMe: 0, notStarted: 0 });
  assert.equal(a.find((x) => x.question === "What waits on me?")?.ok, true);
});

test("a further PR in the hover of an item whose right box names another PR is judged from the hover", () => {
  const r = reading(T0, [pr(11, "merged"), pr(12, "open")]);
  const item = { l: "Slugify", r: "#12 green", t: "Also pull request #11 merged: https://x/11", s: "now", rc: "none" };
  assert.deepEqual(compareSnapshot(snap(T0, tree([item])), r), []);
  const wrong = compareSnapshot(snap(T0, tree([{ ...item, t: "Also pull request #11 open" }])), r);
  assert.equal(wrong.length, 1);
  assert.match(wrong[0].message, /#11 is merged on GitHub; the hover/);
  const t = timing([snap(T0 + 120_000, tree([item]))], [reading(T0 + 120_000, [pr(11, "merged"), pr(12, "open")])], []);
  assert.equal(t.find((x) => x.event === "PR #11 merged")?.seenAt, T0 + 120_000);
});

test("timing measures from GitHub's own merge time to the first snapshot that shows it", () => {
  const merged = pr(3, "merged", { mergedAt: new Date(T0 + 10_000).toISOString() });
  const truth = [reading(T0 + 20_000, [merged])];
  const snaps = [
    snap(T0 + 5_000, tree([{ l: "A", r: "#3 green", s: "now" }])),
    snap(T0 + 50_000, tree([{ l: "A", r: "✓ #3 merged", s: "done" }])),
  ];
  const t = timing(snaps, truth, []);
  const m = t.find((x) => x.event === "PR #3 merged")!;
  assert.equal(m.lagSeconds, 40);
  assert.equal(m.ok, true);
  const late = timing([snap(T0 + 90_000, tree([{ l: "A", r: "✓ #3 merged", s: "done" }]))], truth, []).find((x) => x.event === "PR #3 merged")!;
  assert.equal(late.ok, false);
  assert.match(late.why!, /80s/);
});

test("readability is scored against the truth and the driver's script", () => {
  const final = reading(T0, [pr(3, "merged"), pr(4, "merged")]);
  const right = scoreReadability(
    { waitsOnMe: [], finished: [{ name: "Slugify", pr: 3 }, { name: "Word count", pr: "#4" }], running: [], notStarted: [{ name: "Goal: Words shipped" }], goal: "Words shipped" },
    final,
    { goal: "Words shipped", waitsOnMe: 0, notStarted: 0 },
  );
  assert.ok(right.every((a) => a.ok), JSON.stringify(right));
  const wrong = scoreReadability({ finished: [{ pr: 3 }], running: [{ name: "x" }] }, final, { waitsOnMe: 0, notStarted: 0 });
  assert.deepEqual(wrong.map((a) => a.ok), [false, false, true, true]);
});

test("parseReply takes fenced or bare JSON", () => {
  assert.deepEqual(parseReply('```json\n{"goal":"x"}\n```'), { goal: "x" });
  assert.deepEqual(parseReply('Here: {"goal":"y"} done'), { goal: "y" });
  assert.equal(parseReply("no json"), null);
});

test("the verdict names the missing tree first", () => {
  const snaps = [{ at: T0, status: 404, body: null, error: "GET /api/tree returned 404" }];
  const v = verdict({ snapshots: snaps, mismatches: [], timing: [], readability: [], events: [], truth: [reading(T0, [])] });
  assert.equal(v.pass, false);
  assert.match(v.reason, /there is no tree: GET \/api\/tree returned 404/);
});

test("env files parse and secrets are scrubbed", () => {
  assert.deepEqual(parseEnvFile('# c\nexport A="1"\nB=two\n\nbad line'), { A: "1", B: "two" });
  const s = scrub("key sk-ant-abcdefghijklmnop and ghp_abcdefghijklmnopqrstuvwxyz and custom-secret-value-123", ["custom-secret-value-123"]);
  assert.equal(s, "key [redacted] and [redacted] and [redacted]");
});

test("the report embeds the run, escapes it, and carries the summary and rerun command", () => {
  const r: RunResult = {
    run: "normal",
    id: "normal-x",
    ref: "main",
    commit: "56744f4abcdef",
    startedAt: T0,
    endedAt: T0 + 600_000,
    pass: false,
    reason: "there is no tree: GET /api/tree returned 404",
    summary: "",
    repo: "o/r",
    baseBranch: "run/x",
    events: [{ at: T0, kind: "note", detail: "<script>alert(1)</script>" }],
    truth: [reading(T0, [pr(3, "open")], [box("a", "busy")])],
    snapshots: [{ at: T0, status: 404, body: null, error: "GET /api/tree returned 404" }],
    mismatches: [{ at: T0, key: "tree", message: "no tree: GET /api/tree returned 404", inGrace: false }],
    timing: [],
    readability: [],
    readabilityNote: "no tree HTML to read",
    spend: { flotillaModelUsd: 0.12, readabilityUsd: 0, boatMachineUsd: 0.05, totalUsd: 0.17, notes: [] },
    leftoverSandboxes: [],
    warnings: [],
    rerun: "npm run verify:e2e -- --run normal",
  };
  r.summary = summaryLine(r);
  assert.match(r.summary, /^normal: FAIL \(there is no tree/);
  assert.match(r.summary, /spend \$0\.1700/);
  const html = renderReport(r);
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /npm run verify:e2e -- --run normal/);
  assert.match(html, /pull\/3/);
});

test("a closed-unmerged PR shown as still running or open is a mismatch", () => {
  const r = reading(T0, [pr(5, "closed")]);
  assert.equal(compareSnapshot(snap(T0, tree([{ l: "A", r: "#5 open", s: "now", rc: "none" }])), r).length, 1);
  const running = compareSnapshot(snap(T0, tree([{ l: "A", r: "running", t: "#5", s: "now", rc: "run" }])), r);
  assert.ok(running.some((m) => m.key === "pr:5"));
});

test("Boat deletes never throw, and a sandbox list without sandboxes is an error, not an empty fleet", async () => {
  const down = (async () => {
    throw new Error("fetch failed");
  }) as unknown as typeof fetch;
  assert.deepEqual(await boatDelete({ apiKey: "k", namePrefix: "p", fetch: down }, "sb1"), { ok: false, status: 0, text: "fetch failed" });
  const odd = (async () => new Response(JSON.stringify({ error: "x" }), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(readBoat({ apiKey: "k", namePrefix: "p", fetch: odd }), /no sandboxes list/);
});

test("a part whose PRs all closed unmerged waits on the person; one redone by a merged or open PR does not", () => {
  const f = (n: number, state: TruthPr["state"], file: string, head = `h${n}`) => pr(n, state, { files: [file], head });
  // #46 closed and nothing else does slugify: +1. #47 closed but #48 redid word count and merged: 0.
  const prs = [f(46, "closed", "src/slugify.js"), f(47, "closed", "src/wordcount.js"), f(48, "merged", "src/wordcount.js", "redo")];
  assert.equal(closedUnmergedParts(prs), 1);
  // Two closed tries at one part count once; without files, the head branch groups them.
  assert.equal(closedUnmergedParts([f(1, "closed", "src/a.js"), f(2, "closed", "src/a.js", "other")]), 1);
  assert.equal(closedUnmergedParts([pr(3, "closed", { head: "x" }), pr(4, "open", { head: "x" })]), 0);
  const final = reading(T0, prs);
  const a = scoreReadability({ waitsOnMe: [{ name: "Slugify" }], finished: [{ pr: 48 }] }, final, { waitsOnMe: 0, notStarted: 0 });
  assert.equal(a.find((x) => x.question === "What waits on me?")?.ok, true);
  assert.match(a.find((x) => x.question === "What waits on me?")!.expected, /1 part\(s\) whose PRs all closed unmerged/);
});

test("a server stopped with SIGTERM reads as not running, so no snapshot is taken while it is down", async () => {
  const { alive, FlotillaServer } = await import("../e2e/lib/driver.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startSnapshotter } = await import("../e2e/lib/snapshot.ts");
  const dir = mkdtempSync(join(tmpdir(), "e2e-server-"));
  const stub = join(dir, "stub.mjs");
  writeFileSync(stub, 'import { createServer } from "node:http"; createServer((q, s) => s.end("{}")).listen(Number(process.argv[2]), "127.0.0.1");');
  const port = 46000 + Math.floor(Math.random() * 1000);
  const server = new FlotillaServer(port, process.env, dir, (p) => [stub, String(p)]);
  await server.start(10_000);
  assert.equal(server.running, true);
  const snaps = startSnapshotter(() => server.url, 50, () => server.running);
  await new Promise((r) => setTimeout(r, 200));
  const before = snaps.snaps.length;
  assert.ok(before > 0);
  await server.stop();
  assert.equal(server.running, false);
  const child = (server as unknown as { child: import("node:child_process").ChildProcess }).child;
  // The case that hid the bug: killed by a signal, exitCode stays null.
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, "SIGTERM");
  assert.equal(alive(child), false);
  await new Promise((r) => setTimeout(r, 300));
  const after = await snaps.stop();
  assert.ok(after.slice(before).every((s) => s.status === 200), "no snapshot was taken while the server was down");
  await server.start(10_000);
  assert.equal(server.running, true);
  await server.stop();
});

test("several open PRs on one part wait on the person once", () => {
  const f = (n: number, state: TruthPr["state"], file: string) => pr(n, state, { files: [file], head: `h${n}` });
  // bad-ends-20261207-0051-eb44: the word-count boat left #82, #84 and #86 open on one part.
  const prs = [f(80, "closed", "src/slugify.js"), f(82, "open", "src/wordcount.js"), f(84, "open", "src/wordcount.js"), f(86, "open", "src/wordcount.js")];
  assert.equal(openParts(prs), 1);
  assert.equal(closedUnmergedParts(prs), 1);
  const a = scoreReadability({ waitsOnMe: [{ name: "Survey" }, { name: "Word count" }, { name: "Slugify" }] }, reading(T0, prs), { waitsOnMe: 1, notStarted: 0 });
  assert.equal(a.find((x) => x.question === "What waits on me?")?.ok, true);
  // Groups join through a shared file even when PRs arrive in an order that splits them at first.
  assert.equal(openParts([pr(1, "open", { files: ["a"], head: "x" }), pr(2, "open", { files: ["b"], head: "y" }), pr(3, "open", { files: ["a", "b"], head: "z" })]), 1);
});

test("a killed boat is shown once the tree agrees with Boat at each snapshot, not with Boat at the kill", () => {
  // The survey boat is gone at +0 s with nobody busy; slugify2 starts a turn at +5 s and the tree rightly runs it.
  const kill = { at: T0 - 2_000, kind: "boat-kill" as const, detail: "kill", target: "survey" };
  const truth = [
    reading(T0 - 10_000, [], [box("survey", "busy")]),
    reading(T0, [], []),
    reading(T0 + 10_000, [], [box("slugify2", "busy")]),
    reading(T0 + 70_000, [], [box("slugify2", "busy")]),
  ];
  const running = tree([{ l: "Slugify", r: "running", s: "now", rc: "run" }]);
  const t = timing([snap(T0 + 8_000, running), snap(T0 + 68_000, running)], truth, [kill]).find((x) => x.event === "boat survey killed")!;
  assert.equal(t.lagSeconds, 8);
  assert.equal(t.ok, true);
});

test("the run's flotilla config leaves the AI proxy on only with the admin key, and keeps strict launch mode", async () => {
  const { runConfig } = await import("../e2e/lib/driver.ts");
  const base = { namePrefix: "flt-e2e-abcdef-", repo: "o/r", workerModel: "haiku-5-5", coordinatorModel: "claude-haiku-5-5", githubEnv: "X", maxBoats: 4, ttlSeconds: 3600, canLaunch: true, dailyUsd: 10, network: "open" as const };
  const admin = runConfig({ ...base, aiProxy: true }) as any;
  assert.equal(admin.boat.aiProxy, true);
  assert.equal(admin.boat.launchMode, undefined);
  assert.deepEqual(admin.boat.apiKey, { fromEnv: "BOAT_API_KEY" });
  assert.equal((runConfig({ ...base, aiProxy: false }) as any).boat.aiProxy, false);
});

test("normal merges one PR per part, closes a second PR for a part, and fails when a part cannot be merged", async () => {
  const { mergeParts } = await import("../e2e/lib/runs.ts");
  // normal-20261207-0122-ba3c: #103 and #105 both did slugify; word count had no PR yet.
  const f = (n: number, file: string, state: TruthPr["state"] = "open") => pr(n, state, { files: [file], head: `h${n}` });
  const states = new Map<number, TruthPr["state"]>();
  const prs = [f(103, "src/slugify.js"), f(105, "src/slugify.js"), f(107, "src/wordcount.js")];
  const done: string[] = [];
  const ctx = (mergeOk: boolean) => ({
    repo: "o/r",
    base: "run/x",
    truth: async () => reading(T0, prs),
    waitFor: async (_l: string, pred: (r: TruthReading) => boolean) => {
      const r = reading(T0, prs.map((p) => ({ ...p, state: states.get(p.number) ?? p.state })));
      assert.ok(pred(r), _l);
      return r;
    },
    ask: async () => {},
    merge: async (n: number) => {
      done.push(`merge ${n}`);
      if (mergeOk) states.set(n, "merged");
      return mergeOk;
    },
    close: async (n: number) => {
      done.push(`close ${n}`);
      states.set(n, "closed");
      return true;
    },
    setStatus: async () => true,
    review: async () => true,
    label: async () => true,
    draft: async () => true,
    openDecoy: async () => ({ number: 900, url: "https://github.com/o/r/pull/900" }),
    whileServerDown: async (during: () => Promise<void>) => during(),
    boxCli: async () => ({ code: 1, stdout: "", stderr: "not used" }),
    kill: async () => true,
    restartServer: async () => {},
    cli: async () => ({ code: 0, stdout: "", stderr: "" }),
    stopFromCli: async () => true,
    note: () => {},
    sleep: async () => {},
    check: () => {},
    launchAtUnpushedCommit: async () => ({ ok: true, detail: "" }),
    scanKeys: async () => {},
    judgeKeys: () => ({ ok: true, detail: "" }),
  });
  await mergeParts(ctx(true), ["src/slugify.js", "src/wordcount.js"], true, 1000);
  assert.deepEqual(done, ["close 105", "merge 103", "merge 107"]);
  states.clear();
  done.length = 0;
  await assert.rejects(mergeParts(ctx(false), ["src/slugify.js", "src/wordcount.js"], true, 1000), /#103 \(src\/slugify.js\) could not be merged; this run needs every part merged/);
});

test("mac-cli finds the part's item through the Mac's CLI, sets it, reads it back, then stops its boat through the page", async () => {
  const { macWorkSetAndStop, RUNS } = await import("../e2e/lib/runs.ts");
  assert.ok(RUNS["mac-cli"], "the run is listed");
  assert.deepEqual(RUNS["mac-cli"].expect, { goal: "Slugify shipped from the Mac", waitsOnMe: 0, notStarted: 0 });
  const worker = { ...box("bx_w", "idle"), labels: { "flotilla.name": "slug-1" } };
  const coord = box("bx_c", "idle", "coordinator");
  const open = pr(7, "open", { files: ["src/slugify.js"] });
  let notes: string | undefined;
  let gone = false;
  const calls: string[] = [];
  const ctx = (opts: { setTakes: boolean; stopTakes: boolean }) => ({
    repo: "o/r",
    base: "run/x",
    truth: async () => reading(T0, [open], [worker, coord]),
    waitFor: async (label: string, pred: (r: TruthReading) => boolean) => {
      calls.push(`wait ${label}`);
      const r = reading(T0, [open], gone ? [coord] : [worker, coord]);
      assert.ok(pred(r), label);
      return r;
    },
    ask: async () => {},
    merge: async () => true,
    close: async () => true,
    setStatus: async () => true,
    review: async () => true,
    label: async () => true,
    draft: async () => true,
    openDecoy: async () => ({ number: 900, url: "https://github.com/o/r/pull/900" }),
    whileServerDown: async (during: () => Promise<void>) => during(),
    boxCli: async () => ({ code: 1, stdout: "", stderr: "not used" }),
    kill: async () => true,
    restartServer: async () => {},
    cli: async (args: string[]) => {
      calls.push(`cli ${args.join(" ")}`);
      if (args[0] === "work" && args[1] === "ls") return { code: 0, stdout: JSON.stringify([{ id: "wabc", boats: ["slug-1"], notes }]), stderr: "" };
      if (args[0] === "work" && args[1] === "set") {
        if (opts.setTakes) notes = args[4];
        return { code: 0, stdout: "{}", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
    stopFromCli: async (s: TruthSandbox) => {
      calls.push(`stop ${s.labels["flotilla.name"]}`);
      gone = opts.stopTakes;
      return opts.stopTakes;
    },
    note: () => {},
    sleep: async () => {},
    check: () => {},
    launchAtUnpushedCommit: async () => ({ ok: true, detail: "" }),
    scanKeys: async () => {},
    judgeKeys: () => ({ ok: true, detail: "" }),
  });
  await macWorkSetAndStop(ctx({ setTakes: true, stopTakes: true }), reading(T0, [open], [worker, coord]), open);
  assert.deepEqual(calls, [
    "cli work ls --json",
    "cli work set wabc --note e2e: set from the Mac CLI for PR #7",
    "cli work ls --json",
    "stop slug-1",
    "wait flt-e2e-x-bx_w gone on Boat after flotilla stop",
  ]);
  // A set that did not change the page's item, or a stop that did not take, fails the run.
  notes = undefined;
  gone = false;
  await assert.rejects(macWorkSetAndStop(ctx({ setTakes: false, stopTakes: true }), reading(T0, [open], [worker, coord]), open), /did not change the page's item/);
  notes = undefined;
  await assert.rejects(macWorkSetAndStop(ctx({ setTakes: true, stopTakes: false }), reading(T0, [open], [worker, coord]), open), /flotilla stop slug-1 from the Mac failed/);
});

// ---------- strict delegation (RYS-10041) ----------

test("the key check names each boat that holds the full Boat key, a model key or the run's own GitHub login, by salted fingerprint only", () => {
  const secrets = [
    { label: "the full Boat key", value: "boat_full_admin_0123456789" },
    { label: "the Anthropic key", value: "sk-ant-real-0123456789" },
    { label: "the run's own GitHub login", value: undefined },
  ];
  const salt = "0a1b2c3d4e5f6a7b";
  const lead = { name: "flt-e2e-x-lead", fingerprints: [fingerprint("boat_scoped_launch_key_01", salt), fingerprint("github_pat_sample_only_01", salt)] };
  const child = { name: "flt-e2e-x-child", fingerprints: [fingerprint("github_pat_sample_only_01", salt)] };
  assert.deepEqual(keyHolders([lead, child], secrets, salt), []);
  const ok = judgeKeys([lead, child], secrets, ["flt-e2e-x-child"], salt);
  assert.equal(ok.ok, true, ok.detail);
  assert.match(ok.detail, /2 boats scanned .* none holds the full Boat key, the Anthropic key$/);

  const leaky = { ...lead, fingerprints: [...lead.fingerprints, fingerprint("boat_full_admin_0123456789", salt)] };
  const bad = judgeKeys([leaky, child], secrets, ["flt-e2e-x-child"], salt);
  // Another run's salt finds nothing: a fingerprint means nothing outside its run.
  assert.equal(judgeKeys([leaky, child], secrets, ["flt-e2e-x-child"], "ffffffffffffffff").ok, true);
  assert.deepEqual(bad, { ok: false, detail: "flt-e2e-x-lead holds the full Boat key" });
  // A boat that could not be scanned, or no child among the scanned, is not a pass.
  assert.equal(judgeKeys([lead, { name: "flt-e2e-x-child", fingerprints: [], error: "exit 1" }], secrets, ["flt-e2e-x-child"], salt).ok, false);
  assert.match(judgeKeys([lead], secrets, ["flt-e2e-x-child"], salt).detail, /a launching boat and a boat it launched are both needed/);
});

test("the child check wants a boat launched by a boat on Boat before the pull request was opened", () => {
  const child = { ...box("c", "busy"), parent: "lead", createdAt: new Date(T0 - 60_000).toISOString() };
  assert.match(childBeforePr([reading(T0, [pr(7, "open")], [box("lead", "idle"), child])]).detail, /flt-e2e-x-c, launched by lead, was on Boat before PR #7/);
  assert.equal(childBeforePr([reading(T0, [pr(7, "open")], [box("lead", "idle"), child])]).ok, true);
  const late = { ...child, createdAt: new Date(T0 + 60_000).toISOString() };
  assert.equal(childBeforePr([reading(T0 + 120_000, [pr(7, "open")], [late])]).ok, false);
  assert.match(childBeforePr([reading(T0, [pr(7, "open")], [box("lead", "busy")])]).detail, /no boat launched by a boat/);
});

test("a launch at an unpushed commit passes only when it failed, named the commit and left nothing on Boat", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const said = "error: unpushed was not launched: flotilla commit 0123456789ab is not on https://github.com/Rystic-Inc/flotilla-public.git, so a boat would install a different flotilla from there.";
  assert.equal(judgeUnpushed({ code: 1, out: said, commit }, []).ok, true);
  assert.equal(judgeUnpushed({ code: 0, out: "unpushed is ready", commit }, []).ok, false);
  assert.match(judgeUnpushed({ code: 1, out: "boom", commit }, []).detail, /not saying the commit is not on GitHub/);
  assert.match(judgeUnpushed({ code: 1, out: said, commit }, ["flt-e2e-x-unpushed (running)"]).detail, /left flt-e2e-x-unpushed/);
});

test("a failed run check fails the run first, and the report lists every check", () => {
  const checks = [
    { name: "a launch at a commit GitHub does not have fails loudly", ok: true, detail: "refused", at: T0 },
    { name: "no boat holds the full Boat key, a model key or the run's own GitHub login", ok: false, detail: "lead holds the full Boat key", at: T0 },
  ];
  const v = verdict({ snapshots: [snap(T0, tree([]))], mismatches: [], timing: [], readability: [], events: [], truth: [], checks });
  assert.deepEqual(v, { pass: false, reason: "1 check(s) failed; first: no boat holds the full Boat key, a model key or the run's own GitHub login: lead holds the full Boat key" });
  const r: RunResult = {
    run: "delegation", id: "d", ref: "b", commit: "abc", startedAt: T0, endedAt: T0, pass: false, reason: v.reason, summary: "", repo: "o/r", baseBranch: "run/x",
    events: [], truth: [], snapshots: [], mismatches: [], timing: [], readability: [], spend: { flotillaModelUsd: 0, readabilityUsd: 0, boatMachineUsd: 0, totalUsd: 0, notes: [] },
    leftoverSandboxes: [], warnings: [], rerun: "", checks,
  };
  const html = renderReport(r);
  assert.match(html, /<td class="ok">pass: refused<\/td>/);
  assert.match(html, /<td class="bad">FAIL: lead holds the full Boat key<\/td>/);
});

test("the delegation run is strict: it may launch, and it records its three checks", async () => {
  const d = RUNS.delegation;
  assert.equal(d.strict, true);
  assert.equal(d.canLaunch, true);
  const named: string[] = [];
  const lead = { ...box("lead", "busy"), createdAt: new Date(T0 - 120_000).toISOString() };
  const child = { ...box("child", "busy"), parent: "flt-e2e-x-lead", createdAt: new Date(T0 - 60_000).toISOString() };
  let merged = false;
  const now = () => reading(T0, [pr(9, merged ? "merged" : "open")], merged ? [] : [lead, child]);
  let scans = 0;
  await d.script({
    repo: "o/r",
    base: "run/x",
    truth: async () => now(),
    waitFor: async (_l, pred) => (assert.ok(pred(now()), _l), now()),
    ask: async () => {},
    merge: async () => (merged = true),
    close: async () => true,
    label: async () => true,
    draft: async () => true,
    openDecoy: async () => ({ number: 900, url: "https://github.com/o/r/pull/900" }),
    whileServerDown: async (during: () => Promise<void>) => during(),
    boxCli: async () => ({ code: 1, stdout: "", stderr: "not used" }),
    kill: async () => true,
    restartServer: async () => {},
    cli: async () => ({ code: 1, stdout: "", stderr: "not used" }),
    stopFromCli: async () => false,
    setStatus: async () => true,
    review: async () => true,
    note: () => {},
    sleep: async () => {},
    check: (name, res) => (named.push(name), assert.ok(res.ok, `${name}: ${res.detail}`)),
    launchAtUnpushedCommit: async () => ({ ok: true, detail: "refused" }),
    scanKeys: async () => void scans++,
    judgeKeys: (children) => (assert.deepEqual(children, ["flt-e2e-x-child"]), { ok: true, detail: "clean" }),
  });
  assert.equal(scans, 2, "scanned when the child is up and again when the PR opens");
  assert.deepEqual(named, [
    "a launch at a commit GitHub does not have fails loudly",
    "a boat launched by a boat opened the pull request",
    "no boat holds the full Boat key, a model key or the run's own GitHub login",
  ]);
});

test("the ready run's config names the person, gives the pack Linear and its extra host, and keeps boats on for their item", async () => {
  const { runConfig } = await import("../e2e/lib/driver.ts");
  const base = { namePrefix: "flt-e2e-abcdef-", repo: "o/r", workerModel: "haiku-5-5", coordinatorModel: "claude-haiku-5-5", githubEnv: "X", maxBoats: 4, ttlSeconds: 600, canLaunch: false, dailyUsd: 10, network: "allow" as const, aiProxy: false };
  const c = runConfig({ ...base, person: "flt-e2e-abcdef@example.com", linearEnv: "FLOTILLA_E2E_LINEAR_KEY", packHosts: ["example.com"], maxLifetimeSeconds: 7200 }) as any;
  assert.equal(c.person, "flt-e2e-abcdef@example.com");
  assert.deepEqual(c.accounts.linear, { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "FLOTILLA_E2E_LINEAR_KEY" } } });
  assert.deepEqual(c.packs.tree.accounts, ["github", "linear"]);
  assert.deepEqual(c.packs.tree.networkAllow, ["example.com"]);
  assert.equal(c.defaultPack, "tree");
  assert.equal(c.boat.ttlSeconds, 600);
  assert.equal(c.boat.maxLifetimeSeconds, 7200);
  assert.deepEqual(c.boat.network, { mode: "allow" });
  // The other runs are as they were.
  const plain = runConfig(base) as any;
  assert.equal(plain.person, undefined);
  assert.equal(plain.accounts.linear, undefined);
  assert.deepEqual(plain.packs.tree.accounts, ["github"]);
  assert.equal(plain.packs.tree.networkAllow, undefined);
});

test("the ready run's checks: the boat's person, pack and accounts on Boat, alive past its first TTL, and its READY.md against Linear", async () => {
  const { pastFirstTtl, readyBoatProblems, readyFileProblems } = await import("../e2e/lib/runs.ts");
  const facts = { person: "flt-e2e-abcdef@example.com", linearIssue: "RYS-1", linearTitle: "Boats start ready", allowedHost: "example.com", blockedHost: "example.org" };
  const ready = { ...box("r1", "busy"), createdAt: new Date(T0).toISOString(), labels: { "flotilla.by": facts.person, "flotilla.pack": "tree", "flotilla.accounts": "anthropic,github,linear" } };
  assert.deepEqual(readyBoatProblems(ready, facts), []);
  assert.deepEqual(readyBoatProblems({ ...ready, labels: { "flotilla.accounts": "anthropic" } }, facts), [
    `${ready.name} shows no person as who started it, not "${facts.person}"`,
    `${ready.name} was launched without the github account (it has anthropic)`,
    `${ready.name} was launched without the linear account (it has anthropic)`,
    `${ready.name} was launched without a pack`,
  ]);
  // A 10 minute TTL: alive and working at 11 min 30 s counts, at 10 min 30 s (within a minute of it), idle or stopped does not.
  assert.equal(pastFirstTtl(reading(T0 + 690_000, [], [ready]), 600).length, 1);
  assert.equal(pastFirstTtl(reading(T0 + 630_000, [], [ready]), 600).length, 0);
  assert.equal(pastFirstTtl(reading(T0 + 690_000, [], [{ ...ready, agent: "idle" }]), 600).length, 0);
  assert.equal(pastFirstTtl(reading(T0 + 690_000, [], [{ ...ready, state: "archived" }]), 600).length, 0);
  assert.equal(pastFirstTtl(reading(T0 + 690_000, [], [{ ...ready, role: "coordinator" }]), 600).length, 0);

  assert.deepEqual(readyFileProblems("linear: Boats start ready\nallowed: 200\nblocked: 000\n", facts), []);
  assert.deepEqual(readyFileProblems("Linear: `boats  start READY`\n allowed : 301\nblocked: 000", facts), [], "case, spacing and backticks aside");
  assert.deepEqual(readyFileProblems(null, facts), ["the pull request has no READY.md"]);
  const wrong = readyFileProblems("linear: null\nallowed: 000\nblocked: 200\n", facts);
  assert.equal(wrong.length, 3);
  assert.match(wrong[0], /did not read Linear/);
  assert.match(wrong[1], /did not reach example\.com, its pack's host/);
  assert.match(wrong[2], /reached example\.org, which no list allows, so its allow-list was not in force/);
  assert.match(readyFileProblems("linear: Boats start ready\nallowed: 200\n", facts)[0], /blocked: is missing/);
});

test("the ready run asks for a boat with no accounts, checks it from outside, and merges its pull request", async () => {
  const { RUNS } = await import("../e2e/lib/runs.ts");
  const facts = { person: "flt-e2e-abcdef@example.com", ttlSeconds: 600, allowedHost: "example.com", blockedHost: "example.org", linearIssue: "RYS-1", linearTitle: "Boats start ready" };
  const sb = { ...box("r1", "busy"), createdAt: new Date(T0).toISOString(), labels: { "flotilla.by": facts.person, "flotilla.pack": "tree", "flotilla.accounts": "anthropic,github,linear" } };
  const states = new Map<number, TruthPr["state"]>();
  const asked: string[] = [];
  const done: string[] = [];
  const ctx = (file: string, label = sb.labels) => ({
    repo: "o/r",
    base: "run/x",
    ready: facts,
    truth: async () => reading(T0 + 60_000, [], [{ ...sb, labels: label }]),
    waitFor: async (l: string, pred: (r: TruthReading) => boolean) => {
      const r = reading(T0 + 700_000, [pr(9, states.get(9) ?? "open", { head: "ready" })], [{ ...sb, labels: label }]);
      assert.ok(pred(r), l);
      return r;
    },
    ask: async (t: string) => void asked.push(t),
    merge: async (n: number) => (done.push(`merge ${n}`), states.set(n, "merged"), true),
    close: async () => true,
    setStatus: async () => true,
    review: async () => true,
    label: async () => true,
    draft: async () => true,
    openDecoy: async () => ({ number: 900, url: "https://github.com/o/r/pull/900" }),
    whileServerDown: async (during: () => Promise<void>) => during(),
    boxCli: async () => ({ code: 1, stdout: "", stderr: "not used" }),
    kill: async () => true,
    restartServer: async () => {},
    cli: async () => ({ code: 1, stdout: "", stderr: "not in this run" }),
    stopFromCli: async () => true,
    note: () => {},
    sleep: async () => {},
    check: () => {},
    launchAtUnpushedCommit: async () => ({ ok: true, detail: "" }),
    scanKeys: async () => {},
    judgeKeys: () => ({ ok: true, detail: "" }),
    fileAt: async (ref: string, path: string) => (ref === "ready" && path === "READY.md" ? file : null),
  });
  await RUNS.ready.script(ctx("linear: Boats start ready\nallowed: 200\nblocked: 000\n"));
  assert.deepEqual(done, ["merge 9"]);
  assert.match(asked[0], /Do not name accounts, a pack or a network/);
  assert.match(asked[0], /issue\(id: \\"RYS-1\\"\)/);
  assert.match(asked[0], /^Outcome: 1 Ready check shipped/);
  states.clear();
  await assert.rejects(RUNS.ready.script(ctx("linear: something else\nallowed: 200\nblocked: 200\n")), /PR #9: linear: .*did not read Linear.*allow-list was not in force/);
  await assert.rejects(RUNS.ready.script(ctx("", { ...sb.labels, "flotilla.by": "" })), /shows no person/);
});

/**
 * GitHub and Boat as the wake run sees them, with a coordinator that answers what happens on GitHub by
 * launching a boat, unless `deaf` names an event it sleeps through. Time moves 10 s each look.
 */
function wakeWorld(deaf?: "merge" | "failure" | "review" | "second-pr") {
  let now = T0;
  let n = 0;
  const prs: TruthPr[] = [];
  const boxes: TruthSandbox[] = [];
  const done: string[] = [];
  const notes: string[] = [];
  const later: { at: number; run: () => void }[] = [];
  const launch = (then: () => void) => {
    const b = { ...box(`w${++n}`, "busy"), createdAt: new Date(now + 5_000).toISOString() };
    boxes.push(b);
    later.push({ at: now + 60_000, run: () => (then(), (b.agent = "idle")) });
  };
  const open = (number: number, file: string) => prs.push(pr(number, "open", { files: [file], sha: `${number}-0` }));
  const push = (number: number) => {
    const p = prs.find((x) => x.number === number)!;
    p.sha = `${number}-${Number(p.sha!.split("-")[1]) + 1}`;
  };
  const tick = () => {
    now += 10_000;
    for (const l of later.filter((x) => x.at <= now)) later.splice(later.indexOf(l), 1), l.run();
  };
  const read = () => reading(now, prs.map((p) => ({ ...p })), boxes.map((b) => ({ ...b })));
  const ctx = {
    repo: "o/r",
    base: "run/x",
    truth: async () => read(),
    waitFor: async (label: string, pred: (r: TruthReading) => boolean, timeoutMs: number) => {
      const until = now + timeoutMs;
      for (;;) {
        const r = read();
        if (pred(r)) return r;
        if (now > until) throw new Error(`timed out waiting for ${label}`);
        tick();
      }
    },
    ask: async () => {
      done.push("ask");
      launch(() => open(1, "src/slugify.js"));
    },
    merge: async (num: number) => {
      done.push(`merge ${num}`);
      prs.find((p) => p.number === num)!.state = "merged";
      if (num === 1 && deaf !== "merge") launch(() => open(2, "src/wordcount.js"));
      return true;
    },
    close: async () => true,
    setStatus: async (sha: string, state: string) => {
      done.push(`check ${sha} ${state}`);
      if (state === "failure" && deaf !== "failure") launch(() => (deaf === "second-pr" ? open(3, "src/wordcount.js") : push(2)));
      return true;
    },
    review: async (num: number) => {
      done.push(`review ${num}`);
      if (deaf !== "review") launch(() => push(num));
      return true;
    },
    label: async () => true,
    draft: async () => true,
    openDecoy: async () => ({ number: 900, url: "https://github.com/o/r/pull/900" }),
    whileServerDown: async (during: () => Promise<void>) => during(),
    boxCli: async () => ({ code: 1, stdout: "", stderr: "not used" }),
    kill: async (s: TruthSandbox) => {
      done.push(`kill ${s.id}`);
      boxes.find((b) => b.id === s.id)!.state = "deleted";
      return true;
    },
    restartServer: async () => {},
    cli: async () => ({ code: 1, stdout: "", stderr: "not in this run" }),
    stopFromCli: async () => false,
    check: () => {},
    launchAtUnpushedCommit: async () => ({ ok: true, detail: "not in this run" }),
    scanKeys: async () => {},
    judgeKeys: () => ({ ok: true, detail: "not in this run" }),
    note: (d: string) => notes.push(d),
    sleep: async (ms: number) => {
      const until = now + ms;
      while (now < until) tick();
    },
  };
  return { ctx, done, notes };
}

test("the wake run proves a merge, a failing check and a review each bring a new boat to work on the same pull request, with one ask", async () => {
  const { RUNS } = await import("../e2e/lib/runs.ts");
  const run = RUNS.wake;
  assert.match(run.task({ repo: "o/r", base: "run/x" }), /Part 2 starts only once part 1's pull request is merged/);
  const w = wakeWorld();
  await run.script(w.ctx);
  assert.deepEqual(w.done, ["ask", "kill w1", "merge 1", "kill w2", "check 2-0 failure", "check 2-1 success", "kill w3", "review 2", "merge 2"]);
  assert.equal(w.done.filter((d) => d === "ask").length, 1, "the coordinator is asked once; GitHub does the rest");
  assert.match(w.notes[0], /^woken by the merge of PR #1: flt-e2e-x-w2 launched and opened PR #2 \d+ s later, with no one asking$/);
  assert.match(w.notes[1], /^woken by the failing check e2e\/header: flt-e2e-x-w3 launched and pushed 2-1 to PR #2/);
  assert.match(w.notes[2], /^woken by the review: flt-e2e-x-w4 launched and pushed 2-2 to PR #2/);

  for (const [deaf, why] of [
    ["merge", /timed out waiting for a PR for part 2 \(src\/wordcount\.js\) after part 1 merged/],
    ["failure", /timed out waiting for a commit pushed to PR #2 after the failing check e2e\/header/],
    ["review", /timed out waiting for a commit pushed to PR #2 after the review/],
    ["second-pr", /timed out waiting for a commit pushed to PR #2/],
  ] as const) {
    await assert.rejects(run.script(wakeWorld(deaf).ctx), why, deaf);
  }
});

// ---------- RYS-10039: the tree tells the truth ----------

test("each wrong state seen in December is a mismatch: failing while queued, a draft or self-merging PR on you, no PR while one exists, a busy boat shown gone, a goal met while work is open, a PR from elsewhere", async () => {
  const { checksFrom } = await import("../e2e/lib/truth.ts");
  const at = T0 + 10 * 60_000;
  const open = (extra: Partial<TruthPr>) => pr(4, "open", extra);
  const one = (items: object[], prs: TruthPr[], boxes: TruthSandbox[] = [], goals = [{ label: "Words shipped", cls: "goal" }]) =>
    compareSnapshot(snap(at, { meta: {}, owners: [{ id: "c1", label: "Coord", goals, branches: [{ label: "Wave 1", items }] }] }), reading(at, prs, boxes)).filter((m) => !m.inGrace);
  const item = (r: string, s: string, t = "") => ({ l: "Slugify", r, t, lc: "agent", rc: "none", s });
  assert.match(one([item("#4 failing", "now")], [open({ checks: "pending" })])[0].message, /PR #4's checks are pending on GitHub; "Slugify" says failing/);
  assert.deepEqual(one([item("#4 failing", "now")], [open({ checks: "failing" })]), []);
  assert.deepEqual(one([item("#4 checks", "now")], [open({ checks: "pending" })]), []);
  assert.match(one([item("#4 green", "now")], [open({ checks: "failing" })])[0].message, /has a failing check on GitHub; "Slugify" says green/);
  assert.match(one([item("your yes", "you", "Pull request #4 open: x")], [open({ draft: true })])[0].message, /PR #4 is a draft on GitHub; "Slugify" waits on the person/);
  assert.equal(one([item("your yes", "you", "Pull request #4 open: x")], [open({ draft: true })]).length, 1);
  assert.match(one([item("#4 green", "you")], [open({ automerge: true, checks: "green" })])[0].message, /set to merge itself/);
  assert.deepEqual(one([item("#4 failing", "you")], [open({ automerge: true, checks: "failing" })]), [], "a failing check needs the person");
  assert.deepEqual(one([item("#4 draft", "now")], [open({ draft: true })]), []);
  // An item left "with no pull request" while its PR exists.
  const noPr = item("your yes", "you", "Slugify\nWork item w1 · g\nWaits on you: a stopped working with no pull request\nyou since x: a stopped working with no pull request\nPull request #4 open: x");
  assert.match(one([noPr], [open({})])[0].message, /"Slugify" says it was left with no pull request; PR #4 is open on GitHub/);
  // A boat mid-turn on Boat listed as gone.
  const busy = { ...box("b1", "busy"), labels: { "flotilla.name": "slug-boat" } };
  assert.match(one([item("#4 green", "now", "Slugify\nBoats: slug-boat (gone)\nPull request #4 open: x")], [open({})], [busy])[0].message, /slug-boat is mid-turn on Boat; "Slugify" lists it as gone/);
  assert.deepEqual(one([{ ...item("#4 green", "now", "Slugify\nBoats: slug-boat (working, started by me)\nPull request #4 open: x"), rc: "run" }], [open({})], [busy]), []);
  // A goal shown met while an item serving it is open.
  assert.match(one([item("#4 green", "now", "Pull request #4 open: x")], [open({})], [], [{ label: "Words shipped", cls: "goalmet" }])[0].message, /the goal "Words shipped" shows met while "Slugify" is now/);
  // A PR from elsewhere named in a hover as the item's own.
  assert.match(one([item("your yes", "you", "Slugify\nPull request #4 open: x\nAlso pull request #900 open: https://github.com/o/r/pull/900")], [open({})])[0].message, /the hover of "Slugify" names #900 as its pull request, but GitHub has no PR #900/);
  // The recorder's own reading of checks: each check by its newest run; a status queued is pending.
  assert.equal(checksFrom([{ id: 1, name: "t", status: "completed", conclusion: "cancelled" }, { id: 2, name: "t", status: "queued", conclusion: null }], null), "pending");
  assert.equal(checksFrom([], { state: "pending", statuses: [{}] }), "pending");
  assert.equal(checksFrom([], { state: "pending", statuses: [] }), null);
  assert.equal(checksFrom([{ id: 1, name: "t", status: "completed", conclusion: "success" }], { state: "failure", statuses: [{}] }), "failing");
  // A draft or self-merging PR left open does not wait on the person in the readability count.
  assert.equal(openParts([pr(1, "open", { draft: true }), pr(2, "open", { automerge: true, checks: "green" }), pr(3, "open")]), 1);
});

test("what changes on GitHub without a timestamp (checks, draft, auto-merge) gets the timing window from the reading that saw it", () => {
  const before = reading(T0, [pr(4, "open", { checks: "failing" })]);
  const after = reading(T0 + 20_000, [pr(4, "open", { checks: "pending" })]);
  const changes = truthChanges([before, after]);
  assert.deepEqual(changes.get("pr:4:open"), [T0, T0 + 20_000]);
  const tree = { meta: {}, owners: [{ id: "c1", label: "C", goals: [], branches: [{ label: "b", items: [{ l: "S", r: "#4 failing", t: "", lc: "agent", rc: "none", s: "now" }] }] }] };
  assert.equal(compareSnapshot(snap(T0 + 30_000, tree), after, changes)[0].inGrace, true, "the tree has a minute to catch up");
  assert.equal(compareSnapshot(snap(T0 + 90_000, tree), after, changes)[0].inGrace, false);
});

test("an event while the driver had the page stopped is timed from when the page came back", () => {
  const merged = pr(4, "merged", { mergedAt: new Date(T0 + 10_000).toISOString() });
  const shows = snap(T0 + 150_000, tree([{ l: "S", r: "✓ #4 merged", t: "", lc: "agent", rc: "agent", s: "done" }]));
  const events = [
    { at: T0, kind: "server-stop" as const, detail: "" },
    { at: T0 + 120_000, kind: "server-start" as const, detail: "" },
  ];
  const t = timing([shows], [reading(T0 + 150_000, [merged])], events).find((x) => x.event === "PR #4 merged")!;
  assert.deepEqual([t.ok, t.lagSeconds], [true, 30]);
  const late = timing([shows], [reading(T0 + 150_000, [merged])], []).find((x) => x.event === "PR #4 merged")!;
  assert.equal(late.ok, false, "with the page up all along, 140 s is late");
});

/** GitHub and Boat as the truth run sees them; `deaf` is a coordinator that never hears the merge flotilla stop records. */
function truthWorld(deaf = false) {
  const w = wakeWorld(deaf ? "merge" : undefined);
  const done = w.done;
  const asked: string[] = [];
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  const ctx = {
    ...w.ctx,
    ask: async (text: string) => (asked.push(text), w.ctx.ask()),
    setStatus: async (sha: string, state: string) => (done.push(`status ${sha} ${state}`), true),
    label: async (n: number, label: string, on: boolean) => (done.push(`label ${n} ${label} ${on}`), true),
    draft: async (n: number, draft: boolean) => (done.push(`draft ${n} ${draft}`), true),
    openDecoy: async () => (done.push("decoy"), { number: 900, url: "https://github.com/o/r/pull/900" }),
    whileServerDown: async (during: () => Promise<void>) => {
      done.push("server down");
      await during();
      done.push("server up");
    },
    boxCli: async (args: string[]) => {
      done.push(`box ${args.join(" ")}`);
      if (args[0] === "stop") return { code: 0, stdout: `stopped ${args[1]}\n`, stderr: "" };
      return { code: 0, stdout: JSON.stringify([{ id: "w1", prs: [{ number: 1, state: "merged" }] }]), stderr: "" };
    },
    check: (name: string, r: { ok: boolean; detail: string }) => checks.push({ name, ...r }),
  };
  return { ctx, done, asked, checks };
}

test("the truth run reads a decoy, queues a check, labels automerge, merges while the page is down with flotilla stop at the box, makes part 2 a draft, and merges it", async () => {
  const run = RUNS.truth;
  assert.match(run.task({ repo: "o/r", base: "run/x" }), /reads pull request #<decoy>/);
  const w = truthWorld();
  await run.script(w.ctx as never);
  assert.match(w.asked[0], /reads pull request #900 in the same repository \(`gh pr view 900`\)/);
  assert.deepEqual(w.done, [
    "decoy",
    "ask",
    "status 1-0 pending",
    "status 1-0 success",
    "label 1 automerge true",
    "label 1 automerge false",
    "server down",
    "merge 1",
    "box stop flt-e2e-x-w1",
    "box work ls --json",
    "server up",
    "draft 2 true",
    "draft 2 false",
    "merge 2",
  ]);
  assert.deepEqual(
    w.checks.map((c) => [c.name, c.ok]),
    [
      ["flotilla stop at the box records the merge while the page is down", true],
      ["the merge flotilla stop recorded reaches the coordinator as its merged check-in", true],
    ],
  );
  // A coordinator that never hears of the merge never launches part 2: the run fails.
  await assert.rejects(run.script(truthWorld(true).ctx as never), /timed out waiting for a PR for part 2 \(src\/wordcount\.js\) after part 1 merged/);
});
