import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig } from "../src/config.ts";
import { BoatClient } from "../src/boat.ts";
import { Fleet, boatConfig } from "../src/fleet.ts";
import { cloudHomeConfig } from "../src/cloud.ts";
import { classify, parseRoutingSettings, planBoatType, readRoutingLabel, resolveLaunch, routingLabel, routingSettings, routingSyncScript, type Assessment, type RoutingAsk, type RoutingDecision } from "../src/routing.ts";
import { WorkStore } from "../src/work.ts";
import { trialReport } from "../src/routing-report.ts";

const bounded: Assessment = {
  deliverable: "implementation", approach: "Use existing parser", scope: "Argument handling",
  check: "Run argument tests", documentation: false, risk: "low", openDecision: false,
};
const catalog = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const codex = catalog.find((h) => h.id === "codex")!;
codex.models.push({ ...codex.models.find((m) => m.id === "gpt-6.2-astra")!, id: "gpt-6.3-astra" });

function fixture() {
  const config = defaultConfig();
  config.routing = { mode: "auto", seniorDelegation: { mode: "auto" } };
  const resolve = (a: Partial<RoutingAsk> = {}, prior?: RoutingDecision) =>
    resolveLaunch({ name: "test", ...a }, config, catalog, () => true, prior);
  return { config, resolve };
}

test("enabling routing alone never enables Senior delegation", () => {
  const { config, resolve } = fixture();
  for (const mode of ["auto", "trial"] as const) {
    config.routing = { mode };
    assert.equal(routingSettings(config).routing.seniorDelegation.mode, "off");
    for (const boatType of ["auto", "senior"] as const) {
      const launch = resolve({ boatType, assessment: { ...bounded, openDecision: true } });
      assert.equal(launch.routing?.selected, "senior");
      assert.equal(launch.routing?.delegation, undefined);
      assert.equal(launch.workerRole, undefined);
    }
  }
});

test("only fully specified low risk steps qualify and documentation always has a Senior", () => {
  assert.equal(classify().type, "senior");
  assert.equal(classify(bounded).type, "worker");
  assert.equal(classify({ ...bounded, deliverable: "run" }).type, "worker");
  for (const field of Object.keys(bounded)) assert.equal(classify({ ...bounded, [field]: undefined }).type, "senior", field);
  for (const change of [{ risk: "high" }, { documentation: true }, { check: "  " }, { openDecision: true }, { deliverable: "documentation" }] as const) {
    assert.equal(classify({ ...bounded, ...change }).type, "senior");
  }
  const { resolve } = fixture();
  assert.equal(resolve({ assessment: { deliverable: "documentation" } }).workerRole, undefined);
  assert.equal(resolve({ assessment: { ...bounded, documentation: true } }).workerRole?.mode, "active");
  for (const deliverable of ["plan", "deep_research", "plan", "plan"] as const) {
    const { plan, workerRole } = resolve({ assessment: { deliverable } });
    assert.equal(plan.model, "claude-fable-5-2");
    assert.equal(workerRole, undefined);
  }
});

test("settings merge by type, validate and never export a credential", () => {
  const config = defaultConfig();
  config.boatTypes = { worker: { effort: "medium" } };
  const all = routingSettings(config);
  assert.equal(all.routing.mode, "off");
  assert.equal(all.boatTypes.worker.model, "gpt-6.2-sol");
  assert.equal(all.boatTypes.worker.effort, "medium");
  assert.equal(all.boatTypes.senior.model, "gpt-6.3-astra");
  assert.equal(planBoatType("worker", config, catalog, () => true).effort, "medium");
  assert.throws(() => parseRoutingSettings({ ...all, accounts: {} }));
  assert.throws(() => routingSettings({ routing: { workerTrialPercent: 101 } }));
  assert.throws(() => parseRoutingSettings({ ...all, routing: { ...all.routing, seniorDelegation: { mode: "auto", maxConcurrentWorkers: 2 } } }));
  const home = mkdtempSync(join(tmpdir(), "routing-"));
  const cloud = new Fleet(defaultConfig(), new BoatClient({ apiKey: "test" }), { FLOTILLA_DEPTH: "0", FLOTILLA_COORDINATOR: "c1", HOME: home });
  assert.throws(() => execFileSync("bash", ["-ec", routingSyncScript(config)], { env: { HOME: home, PATH: process.env.PATH } }));
  mkdirSync(join(home, ".flotilla"));
  writeFileSync(join(home, ".flotilla/routing-v1.ready"), "1\n");
  for (const m of ["trial", "off"] as const) {
    config.routing = { mode: m };
    execFileSync("bash", ["-ec", routingSyncScript(config)], { env: { HOME: home, PATH: process.env.PATH } });
    assert.deepEqual(cloud.workerRouting, routingSettings(config));
    assert.deepEqual(cloudHomeConfig(config, { proxiedEnvs: {} }).routing, config.routing);
    assert.deepEqual(boatConfig(config, []).boatTypes, config.boatTypes);
  }
  writeFileSync(join(home, ".flotilla/routing.json"), '{"version":999}');
  assert.throws(() => cloud.workerRouting);
});

test("off and shadow do not change legacy selectors, auto honors explicit models and excludes coordinators", () => {
  const { config, resolve } = fixture();
  const ask = { agent: "claude", assessment: bounded };
  config.routing!.mode = "off";
  const off = resolve(ask);
  assert.equal(off.routing, undefined);
  assert.equal(resolve({ boatType: "worker" }).plan.model, "gpt-6.2-sol");
  assert.throws(() => resolve({ boatType: "auto" }), /off/);
  config.routing!.mode = "shadow";
  const shadow = resolve({ ...ask, boatType: "auto" });
  assert.deepEqual(shadow.plan, off.plan);
  assert.equal(shadow.routing?.suggested, "worker");
  assert.equal(shadow.workerRole, undefined);
  config.routing!.mode = "auto";
  assert.equal(resolve({ ...ask, role: "coordinator" }).routing, undefined);
  assert.deepEqual(resolve(ask).plan, off.plan);
  assert.deepEqual(resolve({ boatType: "auto" }, resolve(ask).routing).plan, off.plan);
  assert.throws(() => resolve({ ...ask, boatType: "scientist" }), /custom/);
  assert.throws(() => resolve({ ...ask, boatType: "auto" }), /custom/);
});

test("both trial arms stay stable and standalone controls never delegate", () => {
  const { config, resolve } = fixture();
  config.routing!.mode = "trial";
  const arms = new Set();
  for (let i = 0; i < 100; i++) {
    const ask = { assessment: bounded, item: "w" + i };
    const first = resolve(ask);
    arms.add(first.routing?.arm);
    assert.equal(first.workerRole, undefined);
    assert.deepEqual(resolve({ ...ask, name: "retry" }), first);
  }
  assert.equal(arms.size, 2);
  config.routing!.workerTrialPercent = 100;
  const first = resolve({ assessment: bounded });
  config.routing!.workerTrialPercent = 0;
  config.boatTypes = { worker: { model: "gpt-6.2-astra" } };
  assert.equal(resolve({ assessment: bounded }).routing?.selected, "senior");
  assert.deepEqual(resolve({}, first.routing).plan, first.plan);
  const recovery = resolve({ escalate: true }, first.routing);
  assert.equal(recovery.routing?.selected, "senior");
  assert.equal(recovery.routing?.arm, "worker");
  assert.equal(resolve({}, recovery.routing).workerRole, undefined);
  assert.throws(() => resolve({ escalate: true }, recovery.routing), /Worker/);
  assert.equal(resolve({ assessment: { deliverable: "documentation" } }, first.routing).routing?.selected, "senior");
});

test("model and credential failures respect account restrictions, including subordinate Workers", () => {
  const { config, resolve } = fixture();
  config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "GITHUB" } } };
  assert.deepEqual(resolve({ assessment: bounded, accounts: ["github"] }).plan.accounts, ["openai", "github"]);
  config.boatTypes = { worker: { account: "missing" } };
  assert.equal(resolve({ assessment: bounded }).routing?.fallback, true);
  assert.throws(() => resolve({ boatType: "worker" }), /no account/);
  assert.throws(() => resolve({ assessment: bounded, accounts: ["openai"] }), /conflicts/);
  assert.equal(resolve().routing?.delegation, "unsupported");
  config.boatTypes = { worker: { model: "missing" } };
  assert.throws(() => resolve({ boatType: "worker" }), /unavailable/);
  config.boatTypes = { worker: { effort: "unlisted" } };
  assert.throws(() => resolve({ boatType: "worker" }), /effort/);
  assert.throws(() => planBoatType("senior", config, catalog, () => false), /ready/);
  config.accounts.personal = config.accounts.openai;
  config.agents.codex.accounts = [];
  assert.throws(() => resolve(), /authorized/);
});

test("work store binds atomically, keeps original attempts and omits private fields from labels", () => {
  const path = join(mkdtempSync(join(tmpdir(), "routing-")), "work.json");
  const first = new WorkStore(path);
  const second = new WorkStore(path);
  const [work] = first.add([{ title: "feature", assessment: bounded }]);
  const { resolve } = fixture();
  const decision = resolve({ assessment: bounded }).routing!;
  first.bindRouting(work.id, "initial", decision, undefined, bounded);
  assert.throws(() => second.bindRouting(work.id, "other", resolve().routing!, undefined, bounded), /changed/);
  first.recordSandbox(work.id, "initial", "box");
  second.bindRouting(work.id, "recovery", resolve({ escalate: true }, decision).routing!, decision, bounded);
  const final = first.get(work.id)!;
  assert.equal(final.initialRouting?.selected, "worker");
  assert.equal(final.routing?.selected, "senior");
  assert.equal(final.routingAttempts?.[0].sandboxId, "box");
  assert.equal(final.routingAttempts?.length, 2);
  const label = routingLabel(decision);
  assert.doesNotMatch(label, /Argument handling|openai|assessment|binding/);
  assert.equal(readRoutingLabel(label)?.selected, "worker");
  assert.equal(readRoutingLabel("broken"), undefined);
});

test("the trial report charges every attempt to its original arm and flags missing meters", () => {
  const store = new WorkStore(join(mkdtempSync(join(tmpdir(), "routing-")), "work.json"));
  const [a, b] = store.add([{ title: "patch" }, { title: "another" }]);
  const { config, resolve } = fixture();
  config.routing = { mode: "trial", workerTrialPercent: 100 };
  const first = resolve({ assessment: bounded }).routing!;
  store.bindRouting(a.id, "patch", first);
  store.recordSandbox(a.id, "patch", "one");
  store.bindRouting(a.id, "patch", resolve({ escalate: true }, first).routing!, first);
  store.recordSandbox(a.id, "patch", "two");
  store.update(a.id, { pr: { url: "https://github.com/example/test/pull/1", repo: "example/test", state: "merged", number: 1 } });
  const row = { item: a.id, requests: 10, lowerBound: false, unpriced: [], models: ["test"] };
  const meters = [{ ...row, id: "one", cost: 1 }, { ...row, id: "two", cost: 3 }];
  const group = trialReport(store.list(), meters).groups[0];
  assert.equal(group.group, "standalone-worker");
  assert.equal(group.usdPerMerge, 4);
  assert.equal(group.recoveries, 1);
  store.bindRouting(b.id, "other", first);
  assert.equal(trialReport(store.list(), meters).groups[0].usdPerMerge, null);
  store.recordSandbox(b.id, "other", "three");
  const all = trialReport(store.list(), [...meters, { ...row, id: "three", item: b.id, cost: 2 }]);
  assert.equal(all.groups[0].usdPerMerge, 6);
});
