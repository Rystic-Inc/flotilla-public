import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { CoordinatorStore } from "../src/coordinator.ts";
import { Fleet, type LaunchOptions } from "../src/fleet.ts";
import { routingSettings, type RoutingDecision } from "../src/routing.ts";
import { buildTree } from "../src/tree.ts";
import { serveUi } from "../src/ui/server.ts";
import { Ledger, summarize } from "../src/usage/ledger.ts";
import { WorkStore } from "../src/work.ts";

const settingsPath = "/api/options/boat-types";
const tmp = () => mkdtempSync(join(tmpdir(), "flotilla-boat-types-"));
const catalog = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const codex = catalog.find((h) => h.id === "codex")!;
codex.models.push({ ...codex.models[0], id: "gpt-6.3-astra", label: "Astra" });

async function page(t: TestContext, cloud = false) {
  const dir = tmp();
  const config = defaultConfig();
  config.accounts.linear = { vendor: "linear", env: { LINEAR_API_KEY: { fromEnv: "LINEAR_API_KEY" } } };
  config.agents.codex.accounts.push("linear");
  config.packs.repo = { accounts: ["linear"] };
  const saved: Config[] = [], scripts: string[] = [], launched: LaunchOptions[] = [];
  const boat = new BoatClient({ apiKey: "fake", fetch: async () => { throw new Error("unexpected Boat API call"); } });
  const fleet = new Fleet(config, boat, { OPENAI_API_KEY: "test-openai-secret", ANTHROPIC_API_KEY: "test-claude-secret", LINEAR_API_KEY: "test-service-secret" }, async () => catalog);
  fleet.work = new WorkStore(join(dir, "work.json"));
  fleet.list = async () => [];
  fleet.launch = async (opts) => {
    launched.push(opts);
    const { plan, accounts, routing } = await fleet.check(opts);
    return { ...plan, accounts, routing, name: opts.name, state: "ready", id: "sandbox-test" };
  };
  const coordinators = join(dir, "coordinators");
  if (cloud) {
    new CoordinatorStore(coordinators).save({
      info: { id: "test", name: "Fake", named: true, createdAt: 1, cloud: { boat: "coord-test", sandboxId: "fake" } },
      memory: {}, log: [],
    });
    boat.exec = async (_id, script) => { scripts.push(script); throw new Error("offline"); };
  }
  const ui = await serveUi(fleet, { port: 0, coordinators, saveConfig: (c) => saved.push(c) });
  t.after(() => ui.close());
  async function api(path: string, body?: unknown) {
    const res = await fetch(ui.url + path, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() as any };
  }
  return { api, saved, scripts, launched, fleet, config };
}

test("Settings previews locally, protects against stale saves and reports failed cloud sync", async (t) => {
  const { api, saved, scripts, config } = await page(t, true);
  const { data } = await api(settingsPath);
  assert.equal(data.routing.mode, "off");
  assert.deepEqual(data.availability.worker.accounts, ["openai", "linear"]);
  const path = settingsPath + "?revision=" + data.revision;
  const body = routingSettings(config);
  body.routing.mode = "trial";
  body.routing.seniorDelegation.mode = "shadow";
  body.boatTypes.worker.effort = "medium";
  body.boatTypes.worker.account = "openai";
  assert.equal((await api(settingsPath + "/preview", body)).data.availability.worker.effort, "medium");
  assert.equal(saved.length, 0);
  assert.equal(scripts.length, 0);
  const res = await api(path, body);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.missed, ["test"]);
  assert.deepEqual(routingSettings(config), body);
  assert.deepEqual(saved[0].packs.repo.accounts, ["linear"]);
  assert.deepEqual(saved[0].agents.codex.accounts, ["openai", "linear"]);
  assert.equal(scripts.length, 1);
  const payload = /echo '([^']+)'/.exec(scripts[0])![1];
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64").toString()), body);
  assert.equal((await api(path, body)).status, 409);
  assert.equal(saved.length, 1);
  assert.equal((await api("/api/boats", { name: "outdated", boatType: "worker", routingRevision: data.revision })).status, 409);
});

test("A second save cannot overtake pending cloud copies, even with a fresh revision", async (t) => {
  const { api, saved, fleet, config } = await page(t, true);
  let start!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const finish = new Promise<void>((resolve) => { release = resolve; });
  fleet.boat.exec = async () => {
    start();
    await finish;
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const first = await api(settingsPath);
  const body = routingSettings(config);
  body.routing.mode = "auto";
  const saving = api(settingsPath + "?revision=" + first.data.revision, body);
  try {
    await Promise.race([started, saving.then(() => assert.fail("settings sync was skipped"))]);
    const current = await api(settingsPath);
    assert.notEqual(current.data.revision, first.data.revision);
    body.routing.mode = "trial";
    assert.equal((await api(settingsPath + "?revision=" + current.data.revision, body)).status, 409);
    assert.equal(saved.length, 1);
  } finally {
    release();
    assert.deepEqual((await saving).data.missed, []);
  }
});

test("Settings cannot add an account, substitute a service credential or override the model catalog", async (t) => {
  const { api, saved, config } = await page(t);
  const { data } = await api(settingsPath);
  const path = settingsPath + "?revision=" + data.revision;
  const body = routingSettings(config);
  for (const change of [{ account: "missing" }, { account: "linear" }, { account: "anthropic" }, { agent: "bogus" }, { model: "unlisted" }, { effort: "unlimited" }]) {
    const worker = { ...body.boatTypes.worker, ...change };
    const res = await api(path, { ...body, boatTypes: { ...body.boatTypes, worker } });
    assert.equal(res.status, 400, JSON.stringify(change));
  }
  assert.equal((await api(path, { ...body, accounts: {} })).status, 400);
  assert.equal((await api(path, { ...body, routing: { ...body.routing, workerTrialPercent: 101 } })).status, 400);
  assert.equal(saved.length, 0);
});

test("The form previews and launches the same choice without exposing secrets or changing size and service accounts", async (t) => {
  const { api, launched, fleet, config } = await page(t);
  config.routing = { mode: "auto" };
  const assessment = { deliverable: "implementation", approach: "Use parser", scope: "src/parser.ts", check: "npm test", risk: "low", documentation: false, openDecision: false };
  const body = { name: "parse", boatType: "auto", type: "small", assessment, pack: "repo" };
  const preview = await api("/api/boats/preview", body);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.routing.selected, "worker");
  assert.equal(preview.data.effort, "xhigh");
  assert.equal(preview.data.model, "gpt-6.2-sol");
  assert.deepEqual(preview.data.accounts, ["openai", "linear"]);
  assert.doesNotMatch(JSON.stringify(preview.data), /secret|API_KEY|assessment|binding/);
  assert.equal(launched.length, 0);
  assert.deepEqual(fleet.work.list(), []);
  const actual = await api("/api/boats", { ...body, sync: true });
  assert.equal(actual.status, 200);
  assert.equal(actual.data.model, preview.data.model);
  assert.deepEqual(actual.data.accounts, preview.data.accounts);
  assert.deepEqual(launched[0].assessment, assessment);
  assert.equal(launched[0].boatType, "auto");
  assert.equal(launched[0].type, "small");
  assert.equal((await api("/api/boats", { ...body, boatType: "scientist", model: "opus" })).status, 400);
  assert.equal((await api("/api/boats", { ...body, boatType: "unknown" })).status, 400);
  assert.equal(launched.length, 1);
});

test("The board preserves custom choices in shadow and uses the work assessment in auto", async (t) => {
  const { api, config } = await page(t);
  const { data } = await api("/api/work", { title: "Design", assessment: { deliverable: "plan" } });
  const item = data.items[0].id;
  config.routing = { mode: "shadow" };
  const body = { name: "design", boatType: "auto", item };
  assert.match(JSON.stringify((await api("/api/tree")).data), /Suggested scientist/);
  assert.equal((await api("/api/work")).data.items[0].routing, undefined);
  const shadow = await api("/api/boats/preview", { ...body, agent: "codex" });
  assert.equal(shadow.data.routing.suggested, "scientist");
  assert.equal(shadow.data.model, "gpt-6.3-astra");
  config.routing.mode = "auto";
  const auto = await api("/api/boats/preview", body);
  assert.equal(auto.data.model, "claude-fable-5-2");
  await api("/api/work/" + item, { assessment: { deliverable: "documentation" } });
  assert.equal((await api("/api/boats/preview", body)).data.routing.selected, "senior");
});

test("The launch form sends custom selectors only when visible, including in shadow", () => {
  const page = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const request = page.slice(page.indexOf("function launchRequest()"), page.indexOf('$("launch").oninput'));
  const show = page.slice(page.indexOf("function showBoatType()"), page.indexOf('$("boatType").onchange'));
  const values: Record<string, string> = { harness: "codex", model: "astra", effort: "high", account: "openai", boatType: "auto", size: "large", deliverable: "implementation", approach: "parser", scope: "parse.ts", check: "tests" };
  const inputs = new Map<string, any>();
  function field(id: string) {
    if (!inputs.has(id)) inputs.set(id, { value: values[id] ?? "", parentElement: {}, checked: ["lowRisk", "settled"].includes(id) });
    return inputs.get(id);
  }
  function body(mode: string) {
    const boatSettings = { routing: { mode }, availability: {}, revision: "one" };
    return runInNewContext(show + request + "showBoatType(); launchRequest()", {
      $: field, catalog: { boatSettings }, curHarness: () => "codex", selectedSims: () => [], NO_ACCOUNT: "none",
    });
  }
  assert.equal(body("off").model, "astra");
  assert.equal(body("off").hard_compact_tokens, undefined);
  field("turnEndCompact").value = "200000";
  field("hardCompact").value = "320000";
  assert.equal(body("off").turn_end_compact_tokens, 200000);
  assert.equal(body("off").hard_compact_tokens, 320000);
  assert.equal(body("shadow").assessment.scope, "parse.ts");
  assert.equal(body("shadow").model, "astra");
  assert.equal(body("auto").model, undefined);
  assert.equal(body("trial").accounts, undefined);
  assert.equal(body("trial").type, "large");
  field("boatType").value = "worker";
  assert.equal(body("shadow").assessment, undefined);
  assert.equal(body("shadow").harness, undefined);
  field("boatType").value = "";
  assert.equal(body("auto").model, "astra");
  assert.equal(body("auto").boatType, undefined);
});

test("Tree and Usage retain the assignment with the sandbox after a restart and name reuse", () => {
  const dir = tmp(), path = join(dir, "ledger.json");
  const work = new WorkStore(join(dir, "work.json"));
  const [item] = work.add([{ title: "Parser" }], "person");
  const routing: RoutingDecision = { version: 1, mode: "auto", requested: "auto", selected: "worker", reason: "Defined scope", model: "gpt-6.2-sol" };
  work.bindRouting(item.id, "parser", routing);
  const tree = buildTree({ coordinators: [], items: work.list(), boats: [] });
  assert.match(JSON.stringify(tree), /worker · gpt-6.2-sol · Defined scope/);
  const ledger = new Ledger(path);
  const source = { name: "parser", harness: "codex", accounts: ["openai"] };
  const usage = [{ harness: "codex", model: "gpt-6.3-astra", requests: 1, input: 5, output: 6, cacheRead: 0, cacheWrite: 0 }];
  ledger.record({ ...source, id: "first", item: item.id, model: routing.model, routing }, usage);
  ledger.recordMachine({ ...source, id: "first" }, {}, { final: true });
  ledger.record({ ...source, id: "second" }, usage);
  ledger.settle(new Set(["second"]));
  const report = summarize(new Ledger(path).all(), defaultConfig());
  const first = report.boats.find((b) => b.id === "first")!;
  assert.equal(first.model, "gpt-6.2-sol");
  assert.deepEqual(first.models, ["gpt-6.3-astra"]);
  assert.equal(first.item, item.id);
  assert.equal(first.routing?.reason, "Defined scope");
  assert.equal(report.boats.find((b) => b.id === "second")?.routing, undefined);
});

test("compaction overrides pass through the launch API and invalid previews fail", async (t) => {
  const { api, launched } = await page(t);
  const args = { name: "small", agent: "codex", sync: true, turn_end_compact_tokens: 200000, hard_compact_tokens: 350000 };
  assert.equal((await api("/api/boats/preview", { ...args, hard_compact_tokens: -2 })).status, 400);
  assert.equal((await api("/api/boats", args)).status, 200);
  assert.equal(launched[0].turnEndCompactTokens, 200000);
  assert.equal(launched[0].hardCompactTokens, 350000);
});

test("compaction overrides are visible in collapsed options and reset only after an accepted launch", async () => {
  const page = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const summary = page.slice(page.indexOf("function showMoreSummary()"), page.indexOf('$("more").addEventListener("change", showMoreSummary)'));
  const submit = page.slice(page.indexOf('$("launch").onsubmit ='), page.indexOf('$("refresh").onclick = loadBoats'));
  const fields: Record<string, any> = {};
  const field = (id: string) => fields[id] ??= { value: "" };
  field("turnEndCompact").value = "0";
  field("hardCompact").value = "350000";
  const noop = () => {};
  let accept = false;
  runInNewContext(summary + submit + "showMoreSummary()", {
    $: field, coordOf: noop, updateLaunchCoordTitle: noop, launchRequest: () => ({}), awaited: new Set(), reveal: new Set(),
    launchBoat: () => accept && { boat: "new", accounts: [] }, loadBoats: noop, closeLaunch: noop, showLaunchError: noop,
    fillOptions: noop, fillModelDeps: noop, note: noop,
  });
  await field("launch").onsubmit({ preventDefault: noop });
  assert.equal(field("turnEndCompact").value, "0");
  assert.equal(field("hardCompact").value, "350000");
  accept = true;
  await field("launch").onsubmit({ preventDefault: noop });
  assert.equal(field("turnEndCompact").value, "");
  assert.equal(field("hardCompact").value, "");
  assert.match(field("moreSummary").textContent, /turn.end 0.*hard 350000/i);
});
