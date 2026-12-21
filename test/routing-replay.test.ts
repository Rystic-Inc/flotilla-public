import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classify, type Assessment } from "../src/routing.ts";
import { renderReplay, replayRouting } from "../src/routing-replay.ts";

function archive() {
  const home = mkdtempSync(join(tmpdir(), "flotilla-replay-"));
  mkdirSync(join(home, "coordinators"));
  const save = (file: string, data: unknown) => {
    const path = join(home, file);
    writeFileSync(path, JSON.stringify(data));
    return path;
  };
  return { home, save, log: (name: string, log: unknown[]) => save("coordinators/" + name + ".json", { log }) };
}

const launch = (input: unknown) => ({ kind: "tool", name: "fleet_launch", input });
const many = (boats: unknown[]) => ({ kind: "tool", name: "mcp__flotilla__fleet_launch_many", input: { boats } });
const bounded: Assessment = {
  deliverable: "implementation", documentation: false, approach: "Use the existing formatter",
  scope: "One template", check: "Snapshot test", risk: "low", openDecision: false,
};

test("archived launches use the first nonempty brief, dedupe by item or coordinator/name, and never read outcomes into reports", () => {
  const { home, log, save } = archive();
  const task = "  Décide 🔎\n";
  const path = log("north", [
    launch({ name: "map", task: " ", agent: "old" }),
    { kind: "tool", name: "Bash", input: { command: "fleet_launch --name fake" } },
    { kind: "tool", name: "fleet_prompt", input: { name: "map", text: "later" } },
    many([
      { name: "map", task, type: "large", boat_type: "auto" },
      { name: "skip" },
      { name: "old", item: "w1", task: "calculate" },
      { name: "new", item: "w1", task: "replacement" },
    ]),
    launch({ name: "map", task: "later", assessment: bounded }),
    { kind: "result", text: "outcome" },
  ]);
  log("south", [launch({ name: "map", task: "request a different model" })]);
  save("work.json", { items: [{ id: "w1", initialRouting: { assessment: bounded }, routing: { assessment: { deliverable: "plan" } } }] });
  const before = readFileSync(path, "utf8");
  const report = replayRouting({ home });
  assert.equal(report.entries, 7);
  assert.equal(report.omissions.duplicates, 3);
  assert.equal(report.omissions.missingTasks, 1);
  assert.equal(report.unassessed, 2);
  assert.deepEqual(report.counts, { worker: 1, senior: 2, scientist: 0, manual: 0 });
  assert.equal(report.rows[0].id, "bb41c9ddcb8e3b69490e1841");
  assert.equal(report.rows[0].reason, classify().reason);
  assert.equal(report.rows[1].reason, classify(bounded).reason);
  assert.equal(report.briefs, undefined);
  assert.doesNotMatch(JSON.stringify(report) + renderReplay(report), /Décide|calculate|outcome|replacement|Snapshot test|old|north/);
  const { briefs } = replayRouting({ home, briefs: true });
  assert.deepEqual(briefs, [task, "calculate", "request a different model"].map((task, i) => ({ id: report.rows[i].id, task })));
  assert.equal(readFileSync(path, "utf8"), before);
});

test("separate annotations can set aside operational selectors and keep manual requests out of evaluation", () => {
  const { home, log, save } = archive();
  const entries = [{ agent: "old" }, { model: "old" }, { harness: "old" }, { effort: "high" }, { boat_type: "worker" }];
  log("one", [many(entries.map((selector, i) => ({ name: "test" + i, task: "A brief", ...selector })))]);
  const { rows, counts } = replayRouting({ home });
  assert.equal(counts.manual, 5);
  const annotations = save("labels.json", {
    [rows[0].id]: { manual: false, assessment: bounded, expected: "senior" },
    [rows[1].id]: { manual: false, assessment: { deliverable: "plan" }, expected: "worker" },
    [rows[2].id]: { manual: false, assessment: { deliverable: "deep_research" }, expected: "scientist" },
    [rows[3].id]: { manual: true, assessment: bounded, expected: "worker" },
    missing: { manual: true },
  });
  const report = replayRouting({ home, annotations });
  assert.deepEqual(report.counts, { worker: 1, senior: 0, scientist: 2, manual: 2 });
  assert.equal(report.omissions.unmatchedAnnotations, 1);
  assert.deepEqual(report.evaluation, { compared: 3, agreements: 1, unsafeWorker: 1, missedWorker: 1, alwaysSeniorAgreements: 1 });
  assert.match(renderReplay(report), /1 unmatched annotations/);
  assert.match(renderReplay(report), /expected senior/);
});

test("shadow replays the original assessment despite an operational model setting, while a pinned type stays separate", () => {
  const { home, log, save } = archive();
  log("north", [
    { kind: "tool", name: "flotilla.fleet_launch", input: { item: "w1", name: "auto", model: "old", task: "run" } },
    { kind: "tool", name: "flotilla:fleet_launch", input: { item: "w2", name: "pin", task: "plan" } },
    launch({ name: "inline", task: "research", assessment: { deliverable: "deep_research" } }),
  ]);
  save("work.json", { items: [
    { id: "w1", initialRouting: { mode: "shadow", requested: "auto", assessment: bounded } },
    { id: "w2", initialRouting: { mode: "shadow", requested: "senior", assessment: bounded } },
  ] });
  assert.deepEqual(replayRouting({ home }).rows.map((r) => r.type), ["worker", "manual", "scientist"]);
});

test("invalid archive records are reported, invalid assessments default safely and missing homes fail", () => {
  const { home, log } = archive();
  log("one", [launch(null), many([{ name: "one", task: "private", assessment: { deliverable: "unsupported" } }, {}])]);
  writeFileSync(join(home, "coordinators", "broken.json"), '{"secret":');
  const report = replayRouting({ home });
  assert.equal(report.omissions.invalidLogs, 1);
  assert.equal(report.omissions.invalidLaunches, 2);
  assert.equal(report.omissions.invalidAssessments, 1);
  assert.equal(report.counts.senior, 1);
  assert.equal(report.unassessed, 1);
  assert.throws(() => replayRouting({ home: join(home, "missing") }), /ENOENT/);
});

test("portable input runs the production policy, rejects ambiguous IDs and keeps comparison labels independent", () => {
  const { home, save } = archive();
  const input = save("input.json", [
    { id: "a", assessment: bounded, expected: "scientist" },
    { id: "b", assessment: { ...bounded, documentation: true } },
    { id: "c", assessment: { deliverable: "documentation" } },
    { id: "d", expected: "worker" },
  ]);
  const report = replayRouting({ input });
  assert.deepEqual(report.rows.map((r) => r.type), ["worker", "senior", "senior", "senior"]);
  assert.equal(report.unassessed, 1);
  assert.equal(report.evaluation.compared, 2);
  assert.equal(report.evaluation.agreements, 0);
  assert.throws(() => replayRouting({ input, home }), /--input/);
  assert.throws(() => replayRouting({ input: save("bad.json", [{ id: "a", assessment: { deliverable: "bad" } }]) }));
  assert.throws(() => replayRouting({ input: save("duplicate.json", [{ id: "a" }, { id: "a" }]) }), /Duplicate/);
});
