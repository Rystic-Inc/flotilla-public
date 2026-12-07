import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { AuditLog, asActor, auditDir, quietly, verifyAuditFile } from "../src/audit.ts";
import { BoatClient } from "../src/boat.ts";
import { forgetSecrets, rememberSecret } from "../src/redact.ts";

afterEach(() => forgetSecrets());

const tmp = () => mkdtempSync(join(tmpdir(), "flotilla-audit-test-"));
const lines = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean))
    .map((l) => JSON.parse(l));

test("the test run never writes to the person's own audit log", () => {
  assert.ok(process.env.FLOTILLA_AUDIT_DIR, "test/setup.ts sets FLOTILLA_AUDIT_DIR");
  assert.equal(auditDir(), process.env.FLOTILLA_AUDIT_DIR);
});

test("each entry is one appended JSON line with when, who and what, chained to the one before", () => {
  const dir = tmp();
  const log = new AuditLog(dir, { now: () => new Date("2026-12-05T10:00:00Z") });
  log.record({ action: "boat.create", boat: "a" });
  asActor("coordinator:ebpt", () => log.record({ action: "boat.exec", command: "ls" }));
  const [a, b] = lines(dir);
  assert.equal(a.ts, "2026-12-05T10:00:00.000Z");
  assert.equal(a.actor, "cli");
  assert.equal(typeof a.user, "string");
  assert.equal(a.action, "boat.create");
  assert.equal(a.prev, "");
  assert.equal(b.actor, "coordinator:ebpt");
  assert.equal(b.prev, a.hash);
  assert.deepEqual(readdirSync(dir), ["audit-2026-12.jsonl"]);
  assert.deepEqual(verifyAuditFile(join(dir, "audit-2026-12.jsonl")), { entries: 2, ok: true });
});

test("an edited or deleted entry breaks the chain at that line", () => {
  const dir = tmp();
  const log = new AuditLog(dir, { now: () => new Date("2026-12-05T10:00:00Z") });
  for (const boat of ["a", "b", "c"]) log.record({ action: "boat.delete", boat });
  const file = join(dir, "audit-2026-12.jsonl");
  const original = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, original.map((l, i) => (i === 1 ? l.replace('"boat":"b"', '"boat":"x"') : l)).join("\n"));
  assert.deepEqual(verifyAuditFile(file), { entries: 3, ok: false, badLine: 2 });
  writeFileSync(file, original.filter((_, i) => i !== 1).join("\n"));
  assert.deepEqual(verifyAuditFile(file), { entries: 2, ok: false, badLine: 2 });
});

test("secret values never reach the audit log", () => {
  const dir = tmp();
  rememberSecret("GH_TOKEN", "gho_secretvalue_0123456789");
  new AuditLog(dir).record({ action: "boat.exec", command: "echo gho_secretvalue_0123456789 | gh auth login --with-token" });
  const text = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
  assert.equal(text.includes("gho_secretvalue_0123456789"), false);
  assert.match(text, /\[redacted:GH_TOKEN\]/);
});

test("flotilla's own polling is not recorded", () => {
  const dir = tmp();
  const log = new AuditLog(dir);
  quietly(() => log.record({ action: "boat.exec", command: "cat ~/.flotilla/step.exit" }));
  assert.equal(existsSync(dir) ? lines(dir).length : 0, 0);
});

test("monthly files older than the retention are removed, newer ones kept", () => {
  const dir = tmp();
  for (const m of ["2025-09", "2025-10", "2025-11", "2026-11"]) writeFileSync(join(dir, `audit-${m}.jsonl`), "");
  writeFileSync(join(dir, "notes.txt"), "kept");
  const removed = new AuditLog(dir, { now: () => new Date("2026-12-15T00:00:00Z"), retentionDays: 400 }).prune();
  assert.deepEqual(removed.sort(), ["audit-2025-09.jsonl", "audit-2025-10.jsonl"]);
  assert.deepEqual(readdirSync(dir).sort(), ["audit-2025-11.jsonl", "audit-2026-11.jsonl", "notes.txt"]);
});

function fakeBoat(): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace(/^\/api\/v1/, "");
    const method = init?.method ?? "GET";
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (method === "POST" && path === "/sandboxes") return json({ sandbox: { id: "sb_1", name: "me-x", state: "running" } });
    if (method === "POST" && path.endsWith("/commands")) return json({ exitCode: 0, stdout: "ok", stderr: "" });
    if (method === "POST" && path === "/api-keys/scoped") return json({ id: "key_9", name: "flotilla-x", secret: "boat_scoped_secret_value_77" });
    if (method === "POST" && path.endsWith("/prompt")) return json({ promptId: "p1", conversationId: "c1", status: "running", done: false });
    if (method === "GET") return json({ sandboxes: [], pageInfo: { hasMore: false } });
    return json({});
  }) as unknown as typeof fetch;
}

test("every change made through Boat is recorded, with the names of the secrets a boat got and never their values", async () => {
  const dir = tmp();
  const boat = new BoatClient({ apiKey: "boat_admin_key_value_1", apiUrl: "https://boat.test/api/v1", fetch: fakeBoat(), audit: new AuditLog(dir) });
  await asActor("page", async () => {
    await boat.create({
      name: "me-x",
      type: "large",
      ttlSeconds: 7200,
      noEnv: true,
      snapshots: false,
      network: { mode: "open" },
      env: { GH_TOKEN: "gho_launch_token_value_42", FLOTILLA_K_BOAT_API_KEY: "boat_admin_key_value_1", BASH_ENV: "/home/user/.flotilla/env.sh" },
      labels: { flotilla: "1", "flotilla.name": "x", "flotilla.agent": "claude", "flotilla.model": "opus-5-5", "flotilla.pack": "rystic", "flotilla.accounts": "github,linear" },
      files: [
        { path: "AGENTS.md", content: "rules" },
        { path: ".flotilla/env.sh", content: "export COLDSTORE_AWS_SECRET_ACCESS_KEY='aws-secret-in-file-value'\nexport LINEAR_API_KEY='lin-secret-in-file-value'\n" },
        { path: ".config/flotilla/pack-env/0-rystic/0.env", content: "TEAMS_ORACLE_ADMIN_PASSWORD='pw-in-forwarded-file'\n" },
      ],
    });
    await boat.list();
    await boat.exec("sb_1", "git status", 30);
    await boat.prompt("sb_1", { prompt: "Fix the flaky test", provider: "claude", model: "opus-5-5", new: true });
    await boat.createScopedApiKey({ name: "flotilla-x", ttl: "3h", actions: ["sandbox.create"] });
    await boat.setCredentialProfileKey("prof", "anthropic-api-key", "sk-ant-profile-value-should-not-appear-000000");
  });
  const entries = lines(dir);
  assert.deepEqual(
    entries.map((e) => e.action),
    ["boat.create", "boat.exec", "boat.prompt", "key.create", "credential-profile.set-key"],
  );
  const [create, exec, prompt, key, setKey] = entries;
  assert.equal(create.actor, "page");
  assert.equal(create.boat, "me-x");
  assert.equal(create.sandbox, "sb_1");
  assert.equal(create.ttlSeconds, 7200);
  assert.equal(create.network, "open");
  assert.deepEqual(create.labels, { name: "x", agent: "claude", model: "opus-5-5", pack: "rystic", accounts: "github,linear" });
  assert.deepEqual(create.env, ["BASH_ENV", "FLOTILLA_K_BOAT_API_KEY", "GH_TOKEN"]);
  assert.deepEqual(create.files, [
    "AGENTS.md",
    { path: ".flotilla/env.sh", vars: ["COLDSTORE_AWS_SECRET_ACCESS_KEY", "LINEAR_API_KEY"] },
    { path: ".config/flotilla/pack-env/0-rystic/0.env", vars: ["TEAMS_ORACLE_ADMIN_PASSWORD"] },
  ]);
  assert.equal(exec.sandbox, "sb_1");
  assert.equal(exec.command, "git status");
  assert.equal(exec.exitCode, 0);
  assert.equal(prompt.prompt, "Fix the flaky test");
  assert.equal(prompt.model, "opus-5-5");
  assert.deepEqual([key.name, key.keyId, key.actions], ["flotilla-x", "key_9", ["sandbox.create"]]);
  assert.equal(setKey.status, 200);

  const raw = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("");
  for (const secret of ["gho_launch_token_value_42", "boat_admin_key_value_1", "aws-secret-in-file-value", "lin-secret-in-file-value", "pw-in-forwarded-file", "boat_scoped_secret_value_77", "sk-ant-profile-value"]) {
    assert.equal(raw.includes(secret), false, `audit log holds a secret value (${secret.slice(0, 8)}…)`);
  }
});

test("a refused change is recorded with its status", async () => {
  const dir = tmp();
  const refuse = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
  const boat = new BoatClient({ apiKey: "k", apiUrl: "https://boat.test/api/v1", fetch: refuse, audit: new AuditLog(dir) });
  await assert.rejects(boat.delete("sb_2"));
  const [e] = lines(dir);
  assert.equal(e.action, "boat.delete");
  assert.equal(e.sandbox, "sb_2");
  assert.equal(e.status, 403);
});

function boatWithOne(name: string): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace(/^\/api\/v1/, "");
    const method = init?.method ?? "GET";
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (method === "GET" && path === "/sandboxes") {
      return json({ sandboxes: [{ id: "sb_7", name, state: "running", labels: { flotilla: "1", "flotilla.name": name, "flotilla.harness": "claude" } }], pageInfo: { hasMore: false } });
    }
    if (method === "POST" && path.endsWith("/commands")) return json({ exitCode: 0, stdout: "", stderr: "" });
    return json({});
  }) as unknown as typeof fetch;
}

test("a stop from the page is recorded as the page's, a command from a coordinator as that coordinator's", async () => {
  const dir = tmp();
  const { defaultConfig } = await import("../src/config.ts");
  const { Fleet } = await import("../src/fleet.ts");
  const { Coordinator } = await import("../src/coordinator.ts");
  const { fleetTools } = await import("../src/tools.ts");
  const { serveUi } = await import("../src/ui/server.ts");
  const fleet = new Fleet(defaultConfig(), new BoatClient({ apiKey: "k", apiUrl: "https://boat.test/api/v1", fetch: boatWithOne("w1"), audit: new AuditLog(dir) }), {});
  const coord = new Coordinator(fleet, fleetTools, (() => (async function* () {})()) as any, "ebpt");
  await coord.runTool(fleetTools.find((t) => t.name === "fleet_exec")!, { name: "w1", command: "npm test" });
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {} });
  try {
    const r = await fetch(`${ui.url}/api/boats/w1/stop`, { method: "POST", headers: { "x-flotilla": ui.token, "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 200);
  } finally {
    await ui.close();
  }
  const got = lines(dir).map((e) => [e.actor, e.action, e.command ?? e.sandbox]);
  assert.deepEqual(got, [
    ["coordinator:ebpt", "boat.exec", "npm test"],
    ["page", "boat.delete", "sb_7"],
  ]);
});

test("a fleet opened from a config records to the audit log", async () => {
  const { defaultConfig } = await import("../src/config.ts");
  const { Fleet } = await import("../src/fleet.ts");
  process.env.FLOTILLA_TEST_BOAT_KEY = "boat_open_key_for_audit";
  try {
    const fleet = Fleet.open({ ...defaultConfig(), boat: { ...defaultConfig().boat, apiKey: { fromEnv: "FLOTILLA_TEST_BOAT_KEY" } } }, boatWithOne("w2"));
    assert.equal(fleet.boat.audit?.dir, process.env.FLOTILLA_AUDIT_DIR);
  } finally {
    delete process.env.FLOTILLA_TEST_BOAT_KEY;
  }
});
