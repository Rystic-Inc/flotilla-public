// `flotilla cloud up --type` on an existing home boat resizes it and keeps its
// disk; `--max-boats` sets the home boat's boat.maxBoats. A fake Boat API stands in.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileStore } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { CLOUD_LABEL, CLOUD_NAME_LABEL, cloudMaxBoatsScript, cloudUp, cloudUpReport } from "../src/cloud.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Fleet } from "../src/fleet.ts";

const run = promisify(execFile);
const HOME_ID = "bx_home";

interface Call {
  method: string;
  path: string;
  body?: any;
}

/** A fake Boat API holding one home boat, recording every call. */
function fakeBoat(home: { state: string; type?: string } | undefined, opts: { refuseTypes?: string[] } = {}) {
  const calls: Call[] = [];
  const sandboxes = new Map<string, any>();
  if (home) {
    sandboxes.set(HOME_ID, {
      id: HOME_ID,
      name: "test-flotilla-home",
      ...home,
      labels: { [CLOUD_LABEL]: "1", [CLOUD_NAME_LABEL]: "flotilla-home" },
    });
  }
  const environments: any[] = [];
  const profiles: any[] = [];
  let seq = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = u.pathname.replace(/^\/api\/v1/, "");
    calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const id = path.split("/")[2];
    const sb = id ? sandboxes.get(id) : undefined;

    if (/^\/sandboxes\/[^/]+$/.test(path) && method === "GET") {
      if (!sb) return json({ error: "not found" }, 404);
      const now = { ...sb };
      // A stop takes a moment: the boat reads "stopping" once, then "archived" when its disk is snapshotted.
      if (sb.state === "stopping") sb.state = "archived";
      return json({ sandbox: now });
    }
    if (/^\/sandboxes\/[^/]+\/stop$/.test(path) && method === "POST") {
      sb.state = "stopping";
      return json({ ok: true });
    }
    if (/^\/sandboxes\/[^/]+\/resume$/.test(path) && method === "POST") {
      if (!["archived", "stopped"].includes(sb.state)) return json({ code: "conflict", message: `sandbox is ${sb.state}` }, 409);
      if (body.type && opts.refuseTypes?.includes(body.type)) {
        return json({ code: "type_not_allowed", message: `the data does not fit a ${body.type} machine` }, 409);
      }
      sb.state = "running";
      if (body.type) sb.type = body.type;
      return json({ sandbox: sb });
    }
    if (/^\/sandboxes\/[^/]+\/host$/.test(path) && method === "POST") {
      return json({ port: body.port, url: `https://${id}-${body.port}.on.boat.dev?_token=edge-secret` });
    }
    if (/^\/sandboxes\/[^/]+\/commands$/.test(path) && method === "POST") {
      // `runScript` (the install on a new home boat) polls ~/.flotilla/step.exit for the script's exit code.
      return json({ exitCode: 0, stdout: String(body.command).includes("step.exit") ? "0\nok\n" : "ok\n", stderr: "" });
    }
    if (path === "/sandboxes" && method === "GET") return json({ sandboxes: [...sandboxes.values()] });
    if (path === "/sandboxes" && method === "POST") {
      const sbNew = { id: `bx_new_${++seq}`, name: body.name, state: "running", type: body.type, labels: body.labels };
      sandboxes.set(sbNew.id, sbNew);
      return json({ sandbox: sbNew });
    }
    if (path === "/ai-proxy" && method === "GET") return json({ enabled: true });
    if (path === "/credential-profiles" && method === "GET") return json({ profiles });
    if (path === "/credential-profiles" && method === "POST") {
      const p = { id: body.name, name: body.name };
      profiles.push(p);
      return json({ profile: p });
    }
    if (/^\/credential-profiles\/.+\/keys\//.test(path) && method === "PUT") return json({ ok: true });
    if (path === "/environments" && method === "GET") return json({ environments });
    if (path === "/environments" && method === "POST") {
      const e = { id: `env_${environments.length + 1}`, name: body.name, safeForThirdParties: true };
      environments.push(e);
      return json({ environment: e, environments });
    }
    if (/^\/environments\/.+/.test(path) && method === "PUT") {
      const e = environments.find((x) => x.id === path.split("/").at(-1));
      Object.assign(e, body);
      return json({ environment: e });
    }
    if (path === "/api-keys/scoped" && method === "POST") {
      const keyId = `key_${++seq}`;
      return json({ apiKey: { id: keyId, name: body.name, expiresAt: "2027-01-01T00:00:00Z" }, secret: `boat_scoped_${keyId}` });
    }
    return json({ error: `unexpected ${method} ${path}` }, 500);
  };
  return { calls, sandboxes, fetchImpl };
}

/** The home boat's page answering the health check `cloud up` waits for. */
const remoteFetch: typeof fetch = async (input, init) => {
  const u = new URL(String(input));
  if (!new Headers(init?.headers).get("authorization")?.startsWith("Bearer ")) return new Response("{}", { status: 401 });
  if (u.pathname === "/api/setup") return new Response(JSON.stringify({ ok: true }), { status: 200 });
  return new Response("{}", { status: 404 });
};

function setup(
  home: { state: string; type?: string } | undefined,
  opts: { refuseTypes?: string[]; cloud?: Partial<NonNullable<Config["cloud"]>>; prepare?: (config: Config) => void; env?: Record<string, string> } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-resize-"));
  const store = fileStore(join(dir, "secrets"));
  const boat = fakeBoat(home, opts);
  const config = defaultConfig("test-");
  opts.prepare?.(config);
  if (home) {
    config.cloud = {
      sandboxId: HOME_ID,
      name: "flotilla-home",
      port: 4517,
      authToken: store.put("cloud", "FLOTILLA_CLOUD_TOKEN", "auth-token-1"),
      keyId: "key_home",
      keyExpiresAt: "2099-01-01T00:00:00Z",
      ...opts.cloud,
    };
  }
  const fleet = new Fleet(config, new BoatClient({ apiKey: "boat_admin_key", apiUrl: "https://boat.test/api/v1", fetch: boat.fetchImpl }), {
    BOAT_API_KEY: "boat_admin_key",
    ANTHROPIC_API_KEY: "sk-ant-real-key",
    ...opts.env,
  });
  fleet.pollMs = 1;
  const saved: Config[] = [];
  const logs: string[] = [];
  const up = (o: Parameters<typeof cloudUp>[1] = {}) =>
    cloudUp(fleet, {
      secrets: store,
      saveConfig: (c) => saved.push(structuredClone(c)),
      relayState: null,
      fetch: remoteFetch,
      healthPollMs: 1,
      log: (l) => logs.push(l),
      ...o,
    });
  return { ...boat, config, fleet, up, saved, logs, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const lifecycle = (calls: Call[]) =>
  calls.filter((c) => c.method !== "GET" && /^\/sandboxes(\/[^/]+(\/(stop|resume))?)?$/.test(c.path)).map((c) => `${c.method} ${c.path}${c.body?.type ? ` type=${c.body.type}` : ""}`);
const commands = (calls: Call[]) => calls.filter((c) => c.path.endsWith("/commands")).map((c) => String(c.body.command));

test("cloud up --type on a running home boat of another size stops it, resumes it on that size from its disk snapshot, and reports old -> new", async () => {
  const t = setup({ state: "running", type: "default" });
  try {
    const r = await t.up({ type: "large" });

    assert.equal(r.action, "resized");
    assert.deepEqual(r.resize, { from: "default", to: "large" });
    assert.equal(r.sandboxId, HOME_ID, "the same boat, so the same disk");
    assert.equal(t.sandboxes.get(HOME_ID).type, "large");
    assert.equal(t.sandboxes.get(HOME_ID).state, "running");
    // Stopped (Boat snapshots the disk), waited for until stopped, then resumed from that snapshot on the new size.
    // No new boat is created and none is deleted.
    assert.deepEqual(lifecycle(t.calls), [`POST /sandboxes/${HOME_ID}/stop`, `POST /sandboxes/${HOME_ID}/resume type=large`]);
    const stopAt = t.calls.findIndex((c) => c.path.endsWith("/stop"));
    const resumeAt = t.calls.findIndex((c) => c.path.endsWith("/resume"));
    const polled = t.calls.slice(stopAt, resumeAt).filter((c) => c.method === "GET" && c.path === `/sandboxes/${HOME_ID}`);
    assert.ok(polled.length >= 2, "waits for the stop to finish before resuming");
    // The service is restarted after the resize, as on every reuse.
    const restartAt = t.calls.findIndex((c) => c.path.endsWith("/commands") && String(c.body.command).includes("systemctl restart"));
    assert.ok(restartAt > resumeAt);
    assert.deepEqual(r.warnings, []);
    assert.ok(t.logs.some((l) => /resize it from default to large/.test(l)));

    const report = cloudUpReport(r);
    assert.equal(report[0], `cloud home boat flotilla-home (${HOME_ID}) resized`);
    assert.ok(report.includes("  type:    default -> large (disk kept)"));
  } finally {
    t.cleanup();
  }
});

test("cloud up --type on a home boat already that size changes nothing and reports already <type>", async () => {
  const t = setup({ state: "running", type: "large" });
  try {
    const r = await t.up({ type: "large" });
    assert.equal(r.action, "reused");
    assert.deepEqual(r.resize, { from: "large", to: "large" });
    assert.deepEqual(lifecycle(t.calls), [], "no stop, resume, create, or delete");
    assert.ok(cloudUpReport(r).includes("  type:    already large"));
  } finally {
    t.cleanup();
  }
});

test("cloud up without --type reuses a home boat that matches boat.type at its size and says nothing about size", async () => {
  const t = setup({ state: "running", type: "default" }, { prepare: (config) => (config.boat.type = "default") });
  try {
    const r = await t.up();
    assert.equal(r.action, "reused");
    assert.equal(r.resize, undefined);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(lifecycle(t.calls), []);
    assert.equal(cloudUpReport(r).some((l) => l.includes("type:")), false);
  } finally {
    t.cleanup();
  }
});

test("cloud up --type on a stopped home boat of another size resumes it on that size, with no extra stop", async () => {
  const t = setup({ state: "archived", type: "large" });
  try {
    const r = await t.up({ type: "small" });
    assert.equal(r.action, "resized");
    assert.deepEqual(r.resize, { from: "large", to: "small" });
    assert.deepEqual(lifecycle(t.calls), [`POST /sandboxes/${HOME_ID}/resume type=small`]);
    assert.ok(cloudUpReport(r).includes("  type:    large -> small (disk kept)"));
  } finally {
    t.cleanup();
  }
});

test("when Boat refuses the new size, the home boat is resumed on its old size, not left stopped, with a warning", async () => {
  const t = setup({ state: "running", type: "large" }, { refuseTypes: ["small"] });
  try {
    const r = await t.up({ type: "small" });
    assert.equal(r.action, "resumed");
    assert.equal(r.resize, undefined);
    assert.equal(t.sandboxes.get(HOME_ID).state, "running");
    assert.equal(t.sandboxes.get(HOME_ID).type, "large");
    assert.deepEqual(lifecycle(t.calls), [
      `POST /sandboxes/${HOME_ID}/stop`,
      `POST /sandboxes/${HOME_ID}/resume type=small`,
      `POST /sandboxes/${HOME_ID}/resume`,
    ]);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /not resized: Boat would not resume it on small \(.*does not fit a small machine.*\), so it was resumed on large with its disk/);
  } finally {
    t.cleanup();
  }
});

test("cloud up --type leaves the home boat alone when Boat does not say its size", async () => {
  const t = setup({ state: "running" });
  try {
    const r = await t.up({ type: "large" });
    assert.equal(r.action, "reused");
    assert.equal(r.resize, undefined);
    assert.deepEqual(lifecycle(t.calls), []);
    assert.match(r.warnings.join("\n"), /did not say what size the home boat is, so it was not resized to large/);
  } finally {
    t.cleanup();
  }
});

test("a bad --type or --max-boats is refused before Boat is asked anything", async () => {
  const t = setup({ state: "running", type: "default" });
  try {
    await assert.rejects(t.up({ type: "huge" as any }), /--type must be one of small, default, large, xlarge/);
    for (const n of [0, -1, 2.5, Number.NaN]) {
      await assert.rejects(t.up({ maxBoats: n }), /--max-boats must be a whole number, 1 or more/);
    }
    assert.deepEqual(t.calls, []);
    assert.throws(() => cloudMaxBoatsScript(0));
  } finally {
    t.cleanup();
  }
});

test("cloud up --max-boats writes boat.maxBoats into a reused home boat's config before the service restart, and remembers it", async () => {
  const t = setup({ state: "running", type: "default" });
  const home = mkdtempSync(join(tmpdir(), "flotilla-cloud-home-"));
  try {
    const r = await t.up({ maxBoats: 24 });
    assert.equal(r.maxBoats, 24);
    assert.equal(t.config.cloud?.maxBoats, 24);
    assert.equal(t.saved.at(-1)?.cloud?.maxBoats, 24);
    assert.ok(cloudUpReport(r).includes("  boats:   at most 24 at once (boat.maxBoats on the home boat)"));

    const cmds = commands(t.calls);
    const setAt = cmds.indexOf(cloudMaxBoatsScript(24));
    const restartAt = cmds.findIndex((c) => c.includes("systemctl restart"));
    assert.ok(setAt >= 0 && setAt < restartAt, "set before the restart that makes the home boat's fleet take it");

    // The command really sets boat.maxBoats and keeps the rest of the home boat's config.
    mkdirSync(join(home, ".config/flotilla"), { recursive: true });
    const cfgPath = join(home, ".config/flotilla/config.json");
    const before = { boat: { namePrefix: "zp-", maxBoats: 16, apiKey: { fromFile: "~/k" } }, accounts: { a: { env: {} } }, packs: { p: { accounts: ["a"] } } };
    writeFileSync(cfgPath, JSON.stringify(before), { mode: 0o600 });
    await run("bash", ["-c", cmds[setAt]], { env: { ...process.env, HOME: home } });
    const after = JSON.parse(readFileSync(cfgPath, "utf8"));
    assert.deepEqual(after, { ...before, boat: { ...before.boat, maxBoats: 24 } });
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);

    // The next cloud up, with no flag, sets the remembered value again.
    t.calls.length = 0;
    const r2 = await t.up();
    assert.equal(r2.maxBoats, 24);
    assert.ok(commands(t.calls).includes(cloudMaxBoatsScript(24)));
  } finally {
    t.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("cloud up --max-boats together with --type resizes, then sets boat.maxBoats on the resized home boat", async () => {
  const t = setup({ state: "running", type: "default" });
  try {
    const r = await t.up({ type: "xlarge", maxBoats: 40 });
    assert.equal(r.action, "resized");
    assert.deepEqual(r.resize, { from: "default", to: "xlarge" });
    assert.equal(r.maxBoats, 40);
    const resumeAt = t.calls.findIndex((c) => c.path.endsWith("/resume"));
    const setAt = t.calls.findIndex((c) => c.path.endsWith("/commands") && c.body.command === cloudMaxBoatsScript(40));
    assert.ok(resumeAt >= 0 && setAt > resumeAt);
  } finally {
    t.cleanup();
  }
});

test("cloud up --max-boats on a new home boat puts boat.maxBoats in the config it is created with", async () => {
  const t = setup(undefined);
  try {
    const r = await t.up({ maxBoats: 8, source: "https://github.com/Rystic-Inc/flotilla-public.git" });
    assert.equal(r.action, "created");
    assert.equal(r.maxBoats, 8);
    const create = t.calls.find((c) => c.method === "POST" && c.path === "/sandboxes");
    const cfg = JSON.parse(create!.body.files.find((f: { path: string }) => f.path === ".config/flotilla/config.json").content);
    assert.equal(cfg.boat.maxBoats, 8);
    assert.equal(t.config.cloud?.maxBoats, 8);
  } finally {
    t.cleanup();
  }
});

test("on an existing home boat, --type and --max-boats work together with the service-account sync: resize, maxBoats, secret files, accounts merge, then restart", async () => {
  const GH = "ghp_local_github_token_123";
  const t = setup(
    { state: "running", type: "default" },
    {
      prepare: (config) => {
        config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "LOCAL_GH" }, GITHUB_TOKEN: { fromEnv: "LOCAL_GH" } } };
        config.packs.work = { repos: ["org/repo"], accounts: ["github"] };
      },
      env: { LOCAL_GH: GH },
    },
  );
  const home = mkdtempSync(join(tmpdir(), "flotilla-cloud-home-"));
  try {
    const r = await t.up({ type: "large", maxBoats: 12 });
    assert.equal(r.action, "resized");
    assert.deepEqual(r.resize, { from: "default", to: "large" });
    assert.equal(r.maxBoats, 12);
    assert.deepEqual(r.warnings, []);

    const resumeAt = t.calls.findIndex((c) => c.path.endsWith("/resume"));
    const cmds = t.calls.map((c, i) => ({ i, cmd: c.path.endsWith("/commands") ? String(c.body.command) : "" })).filter((c) => c.cmd);
    const at = (pred: (cmd: string) => boolean) => cmds.find((c) => pred(c.cmd))?.i ?? -1;
    const setMax = at((c) => c === cloudMaxBoatsScript(12));
    const secrets = at((c) => c.includes("secrets/github.GH_TOKEN"));
    const merge = at((c) => c.includes("c.accounts="));
    const restart = at((c) => c.includes("systemctl restart"));
    assert.ok(resumeAt >= 0 && resumeAt < setMax && setMax < secrets && secrets < merge && merge < restart, JSON.stringify({ resumeAt, setMax, secrets, merge, restart }));

    // Run those commands, in that order, on a home boat's disk: both changes land in its config.
    mkdirSync(join(home, ".config/flotilla"), { recursive: true });
    const cfgPath = join(home, ".config/flotilla/config.json");
    writeFileSync(cfgPath, JSON.stringify({ boat: { namePrefix: "test-", maxBoats: 16 }, accounts: {}, agents: {}, packs: { work: { repos: ["org/repo"], accounts: [] } } }), { mode: 0o600 });
    for (const i of [setMax, secrets, merge]) await run("bash", ["-c", String(t.calls[i].body.command)], { env: { ...process.env, HOME: home } });
    const after = JSON.parse(readFileSync(cfgPath, "utf8"));
    assert.equal(after.boat.maxBoats, 12);
    assert.deepEqual(after.packs.work.accounts, ["github"]);
    assert.equal(after.accounts.github.env.GH_TOKEN.fromFile, "~/.config/flotilla/secrets/github.GH_TOKEN");
    assert.equal(readFileSync(join(home, ".config/flotilla/secrets/github.GH_TOKEN"), "utf8").trim(), GH);
  } finally {
    t.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("on an existing home boat, --type wins over the config's boat.type, and a plain cloud up after it does not undo the resize", async () => {
  const t = setup({ state: "running", type: "large" }, { prepare: (config) => (config.boat.type = "large") });
  try {
    const r = await t.up({ type: "small" });
    assert.equal(r.action, "resized");
    assert.deepEqual(r.resize, { from: "large", to: "small" });

    // boat.type is still large, but without --type the home boat keeps the size it was given: no stop, no resume.
    t.calls.length = 0;
    const r2 = await t.up();
    assert.equal(r2.action, "reused");
    assert.equal(r2.resize, undefined);
    assert.deepEqual(lifecycle(t.calls), []);
    assert.equal(t.sandboxes.get(HOME_ID).type, "small");
    assert.equal(r2.warnings.length, 1);
    assert.match(r2.warnings[0], /the home boat is small but boat.type in the config is large; it was not resized\. Pass --type large to resize it/);
  } finally {
    t.cleanup();
  }
});

test("a new home boat is made at the config's boat.type when no --type is given", async () => {
  const t = setup(undefined, { prepare: (config) => (config.boat.type = "small") });
  try {
    await t.up({ source: "https://github.com/Rystic-Inc/flotilla-public.git" });
    assert.equal(t.calls.find((c) => c.method === "POST" && c.path === "/sandboxes")?.body.type, "small");
  } finally {
    t.cleanup();
  }
});
