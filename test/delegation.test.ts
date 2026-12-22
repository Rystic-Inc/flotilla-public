import { localCompactScript } from "./compact-script.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compactConfigScript } from "../src/compaction.ts";
import type { Config } from "../src/config.ts";
import { delegationRules, delegationScript, handoffSummary, handoffs } from "../src/delegation.ts";
import { parseUsageOutput, usageCommand } from "../src/usage/reader.ts";

const sol = "gpt-6.2-sol";
const astra = "gpt-6.3-astra";
const reserve = ["reserve", "step1", "Skip malformed entries", "node --test", "src/import.ts", "test/import.ts"];

function boat(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "flotilla-handoffs-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home };
  const agents = join(home, ".codex/agents");
  const role = join(agents, "flotilla_worker.toml");
  const config = join(home, ".codex/config.toml");
  const data = join(home, ".flotilla");
  const sessions = join(home, ".codex/sessions/2026/12/01");
  const run = (script: string) => spawnSync("bash", ["-euc", script], { cwd: home, env, encoding: "utf8" });
  const handoff = (thread: string, ...args: string[]) => {
    const helper = readdirSync(data).find((f) => f.endsWith(".py"))!;
    return spawnSync("python3", [join(data, helper), ...args], { cwd: home, env: { ...env, CODEX_THREAD_ID: thread }, encoding: "utf8" });
  };
  const session = (thread: string, model: string, ...ids: (string | undefined)[]) => {
    mkdirSync(sessions, { recursive: true });
    const rows = [
      { type: "turn_context", payload: { model } },
      ...ids.map((response_id) => ({ type: "token_usage_record", payload: { response_id, usage: { input_tokens: 50, output_tokens: 4 } } })),
    ];
    writeFileSync(join(sessions, "rollout-today-" + thread + ".jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  return { run, agents, role, config, data, session, handoff };
}

test("the active role is an idempotent standalone TOML file with explicit model and effort", (t) => {
  const { agents, config, role, run, data } = boat(t);
  mkdirSync(agents, { recursive: true });
  const existing = '[agents]\nmax_threads = 3\n';
  writeFileSync(config, existing);
  writeFileSync(join(agents, "other.toml"), 'name = "reviewer"');
  const install = delegationScript(sol, "high", "active", "work-123");
  assert.equal(run(install).status, 0);
  assert.equal(run(install).status, 0);
  const parsed = JSON.parse(execFileSync("python3", ["-c", "import json, sys, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))"], { input: readFileSync(role), encoding: "utf8" }));
  assert.equal(parsed.name, "flotilla_worker");
  assert.equal(parsed.model, sol);
  assert.equal(parsed.model_reasoning_effort, "high");
  assert.match(parsed.developer_instructions, /Never delegate/);
  assert.match(parsed.developer_instructions, /documentation/);
  assert.equal(readFileSync(config, "utf8"), existing);
  assert.equal(readFileSync(join(agents, "other.toml"), "utf8"), 'name = "reviewer"');
  const rules = delegationRules("active", sol, "high", "work-123");
  assert.ok(rules.includes(readdirSync(data)[0]));
  assert.match(rules, /verify STEP/);
  assert.match(rules, /one correction/);
  assert.match(rules, /restart/);
  assert.match(rules, /documentation/);
  assert.throws(() => delegationScript('bad"\nname = "other'));
});

test("explicitly disabled agents, name conflicts and symlinks keep the role and helper uninstalled", (t) => {
  const { agents, config, role, run, data } = boat(t);
  mkdirSync(agents, { recursive: true });
  const install = delegationScript(sol);
  writeFileSync(config, "[agents]\nenabled = false\n");
  assert.match(run(install).stderr, /disabled/);
  assert.ok(!existsSync(role));
  writeFileSync(config, "");
  const other = join(agents, "unrelated.toml");
  writeFileSync(other, 'name = "flotilla_worker"');
  assert.match(run(install).stderr, /Conflicting/);
  assert.ok(!existsSync(role));
  writeFileSync(other, 'name = "reviewer"');
  symlinkSync(other, role);
  assert.match(run(install).stderr, /symlink/);
  assert.ok(!existsSync(data));
  assert.equal(readFileSync(other, "utf8"), 'name = "reviewer"');
});

test("an image edit made after installation disables reservations and survives a provisioning retry", (t) => {
  const { run, role, handoff } = boat(t);
  const install = delegationScript(sol);
  assert.equal(run(install).status, 0);
  writeFileSync(role, 'name = "custom"');
  assert.match(handoff("parent", ...reserve).stderr, /missing or changed/);
  assert.match(run(install).stderr, /Conflicting/);
  assert.equal(readFileSync(role, "utf8"), 'name = "custom"');
});

test("shadow records one proposed handoff without provisioning or authorizing any Worker", (t) => {
  const { run, role, handoff } = boat(t);
  assert.equal(run(delegationScript(sol, "high", "shadow", "item")).status, 0);
  assert.ok(!existsSync(role));
  assert.match(delegationRules("shadow", sol), /never spawn/);
  assert.match(handoff("parent", ...reserve, "README.md").stderr, /Documentation/);
  const proposal = JSON.parse(handoff("parent", ...reserve).stdout);
  assert.equal(proposal.item, "item");
  assert.equal(proposal.state, "proposed");
  assert.equal(proposal.requestedModel, sol);
  assert.deepEqual(proposal.files, reserve.slice(4));
  assert.notEqual(handoff("parent", ...reserve).status, 0);
  assert.notEqual(handoff("child", "verify", "step1").status, 0);
});

test("reservations survive restart, block overlapping writers, and record the actual verified child", (t) => {
  const { run, handoff, session } = boat(t);
  const install = delegationScript(sol, "xhigh", "active", "work-123");
  assert.equal(run(install).status, 0);
  assert.equal(handoff("parent", ...reserve).status, 0);
  assert.equal(run(install).status, 0);
  assert.equal(JSON.parse(handoff("parent", "status").stdout).state, "reserved");
  assert.notEqual(handoff("parent", "reserve", "step2", ...reserve.slice(2)).status, 0);
  assert.notEqual(handoff("parent", "verify", "step1").status, 0);
  session("child", sol);
  const verified = JSON.parse(handoff("child", "verify", "step1").stdout);
  assert.equal(verified.state, "running");
  assert.equal(verified.thread, "child");
  assert.equal(verified.actualModel, sol);
  assert.deepEqual(JSON.parse(handoff("parent", "status").stdout).files, reserve.slice(4));
  assert.notEqual(handoff("another", "verify", "step1").status, 0);
  assert.notEqual(handoff("child", "finish", "step1", "done").status, 0);
  assert.equal(handoff("parent", "finish", "step1", "integration passed").status, 0);
  const captured = run(handoffSummary);
  assert.doesNotMatch(captured.stdout, /Skip malformed|integration passed|import\.ts|node --test/);
  const [step] = handoffs.parse(JSON.parse(captured.stdout));
  assert.equal(step.state, "finish");
  assert.equal(step.actualModel, sol);
  assert.equal(step.thread, "child");
  assert.notEqual(handoff("parent", ...reserve).status, 0);
  assert.notEqual(handoff("child", "reserve", "step2", ...reserve.slice(2)).status, 0);
  assert.equal(handoff("parent", "reserve", "step2", ...reserve.slice(2)).status, 0);
});

test("an unobserved or wrongly inherited Worker model blocks edits until the Senior confirms it stopped", (t) => {
  const { run, handoff, session } = boat(t);
  assert.equal(run(delegationScript(sol)).status, 0);
  session("wrong", astra);
  for (const step of ["missing", "wrong"]) {
    assert.equal(handoff("parent", "reserve", step, ...reserve.slice(2)).status, 0);
    assert.notEqual(handoff(step, "verify", step).status, 0);
    const status = JSON.parse(handoff("parent", "status").stdout);
    assert.equal(status.state, "blocked");
    assert.equal(status.actualModel, step === "wrong" ? astra : null);
    assert.notEqual(handoff("parent", "finish", step, "ok").status, 0);
    assert.equal(handoff("parent", "abort", step, "stopped").status, 0);
  }
});

test("recursive Codex reader counts each identified request once across parent and child, retaining ID-less requests", (t) => {
  const { run, session } = boat(t);
  session("a-parent", astra, "a");
  session("b-child", sol, "a", "b", "b", undefined, undefined);
  const rows = parseUsageOutput(run(usageCommand()).stdout);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.model === astra)?.requests, 1);
  assert.equal(rows.find((r) => r.model === sol)?.requests, 3);
});

test("Sol and Astra get the same effective post-turn compaction threshold", (t) => {
  const { run, config, agents } = boat(t);
  mkdirSync(agents, { recursive: true });
  const managed = join(config, "../..", "managed_config.toml");
  for (const model of [sol, astra]) {
    writeFileSync(config, "");
    assert.equal(run(localCompactScript(compactConfigScript({} as Config, "codex", model))).status, 0);
    const text = readFileSync(managed, "utf8");
    assert.match(text, /model_post_turn_compact_threshold_percent = 38/);
    assert.match(text, /model_auto_compact_token_limit = 400000/);
    const settings = { turnEndCompactTokens: 200_000, hardCompactTokens: 350_000 } as Config;
    assert.equal(run(localCompactScript(compactConfigScript(settings, "codex", model))).status, 0);
    assert.match(readFileSync(managed, "utf8"), /model_post_turn_compact_threshold_percent = 24/);
  }
});
