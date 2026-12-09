import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GOAL_MAX, SYSTEM_PROMPT, coordinatorSystemPrompt, goalText, isGoalSet, nextGoal, outcomeOf } from "../src/coordinator.ts";
import { goalGated } from "../src/mcp.ts";
import { goalTool, type FleetTool } from "../src/tools.ts";

test("a goal is 1 to 60 characters with its spaces tidied", () => {
  assert.equal(GOAL_MAX, 60);
  assert.equal(goalText("  Checkout   shipped "), "Checkout shipped");
  assert.equal(goalText("Docs site is live!"), "Docs site is live!", "18 characters is a goal now");
  const sixty = "Billing exports reach every customer as CSV and as JSON too";
  assert.equal(sixty.length + 1, 60);
  assert.equal(goalText(sixty + "!"), sixty + "!", "60 characters");
  assert.equal(goalText(sixty + "!!"), undefined, "61 characters");
  assert.equal(goalText("   "), undefined);
  assert.equal(goalText(3), undefined);
});

test("an Outcome line is read anywhere in the message, with its number", () => {
  assert.deepEqual(outcomeOf("Do the thing.\nOutcome: #3 Checkout shipped\nthanks"), { outcome: "#3", text: "Checkout shipped" });
  assert.deepEqual(outcomeOf("outcome: 12 Docs live  "), { outcome: "12", text: "Docs live" });
  assert.equal(outcomeOf("The outcome: we ship"), undefined);
  assert.equal(outcomeOf("Outcome: #3"), undefined);
  // Ordinary text and pasted logs are not an outcome: its number is a number.
  assert.equal(outcomeOf("outcome: the tests pass"), undefined);
  assert.equal(outcomeOf("Outcome: failed because of X"), undefined);
  assert.equal(outcomeOf("Outcome: PASS all good"), undefined);
});

test("goal_set starts a goal, marks it met, keeps when it was set, and starts again on a new text", () => {
  const set = nextGoal(undefined, { goal: "Checkout shipped" }, 100)!;
  assert.deepEqual(set, { text: "Checkout shipped", setAt: 100 });
  assert.deepEqual(nextGoal(set, { goal: "Checkout shipped" }, 150), set, "the same call twice changes nothing");
  const met = nextGoal(set, { goal: "Checkout shipped", met: true }, 200)!;
  assert.deepEqual(met, { text: "Checkout shipped", met: true, metAt: 200, setAt: 100 });
  assert.deepEqual(nextGoal(met, { goal: "Checkout shipped" }, 250), met, "met stays met unless the call says otherwise");
  assert.equal(nextGoal(met, { met: true }, 300), undefined, "goal_set refuses a call with no goal, so it changes nothing");
  assert.deepEqual(nextGoal(met, { goal: "Refunds shipped" }, 400), { text: "Refunds shipped", setAt: 400 }, "a new scope is a new goal");
  assert.equal(nextGoal(set, { goal: "This is far too long a goal for one box in the tree, even at sixty" }, 500), undefined);
  assert.equal(nextGoal(undefined, { met: true }, 500), undefined);
});

test("the coordinator is told to set its goal before launching, and goal_set refuses a long one", async () => {
  assert.match(SYSTEM_PROMPT, /before you launch anything, call goal_set/);
  assert.match(SYSTEM_PROMPT, /60 characters or fewer/);
  assert.match(SYSTEM_PROMPT, /Outcome: <#> <text>/);
  const seen: unknown[] = [];
  const tool = goalTool((a) => seen.push(a));
  assert.deepEqual(await tool.run(undefined as never, { goal: "Checkout shipped" }), { goal: "Checkout shipped" });
  await assert.rejects(tool.run(undefined as never, { goal: "This is far too long a goal for one box in the tree, even at sixty" }), /1 to 60 characters/);
  assert.deepEqual(seen, [{ goal: "Checkout shipped" }]);
});

test("a goal_set call is known by its last name part, whatever prefix the harness gives it", () => {
  for (const n of ["goal_set", "mcp__flotilla__goal_set", "flotilla.goal_set", "flotilla:goal_set"]) assert.equal(isGoalSet(n), true, n);
  for (const n of ["fleet_launch", "goal_settle", "mcp__flotilla__fleet_list"]) assert.equal(isGoalSet(n), false, n);
});

test("a cloud coordinator's flotilla mcp refuses fleet_launch until goal_set, and remembers the goal over a restart", async () => {
  const marker = join(mkdtempSync(join(tmpdir(), "flotilla-goal-")), "sub", "goal-ab12");
  const launched: unknown[] = [];
  const launch: FleetTool = { name: "fleet_launch", description: "", shape: {}, run: async (_f, a) => (launched.push(a), { boat: "alpha" }) };
  const tools = goalGated([launch], marker);
  assert.deepEqual(tools.map((t) => t.name), ["goal_set", "fleet_launch"]);
  const run = (name: string, a: unknown) => tools.find((t) => t.name === name)!.run(undefined as never, a);
  await assert.rejects(run("fleet_launch", { name: "alpha" }), /set your goal with goal_set before launching/);
  await assert.rejects(run("goal_set", { goal: "This is far too long a goal for one box in the tree, even at sixty" }), /1 to 60/);
  assert.equal(existsSync(marker), false);
  await run("goal_set", { goal: "Checkout shipped" });
  assert.deepEqual(await run("fleet_launch", { name: "alpha" }), { boat: "alpha" });
  // A new server on the same boat (the harness restarted it) still has it.
  assert.deepEqual(await goalGated([launch], marker)[1].run(undefined as never, { name: "beta" }), { boat: "alpha" });
  assert.equal(launched.length, 2);
});

test("the cloud coordinator's prompt lists goal_set among its tools", () => {
  assert.match(coordinatorSystemPrompt({ cloud: { boatName: "coord-ab12", coordinatorId: "ab12" } }), /served by the `flotilla` MCP server \(`goal_set`/);
});
