// With a cloud home boat configured, `flotilla up`, `flotilla ui` and `flotilla launch` start
// nothing on this machine unless --local is passed; with none, they behave as before.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CATALOG_URL } from "../src/catalog.ts";
import { defaultConfig, saveConfig, type CloudConfig, type Config } from "../src/config.ts";
import { CoordinatorStore } from "../src/coordinator.ts";
import { boatConfig } from "../src/fleet.ts";
import { configuredHomeBoat, localStartRefusal } from "../src/remote.ts";

const LAUNCHER = fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url));
const HOME_BOAT: CloudConfig = { sandboxId: "bx_home", name: "rystic-home", url: "https://rystic-home.example.test", port: 4517 };

/** A config with a home boat, as `flotilla cloud up` leaves it. */
function withHomeBoat(extra: Partial<CloudConfig> = {}): Config {
  const config = defaultConfig();
  config.cloud = { ...HOME_BOAT, ...extra };
  return config;
}

function assertRefusal(message: string | undefined, command: string): void {
  assert.ok(message, `${command} should be refused`);
  assert.match(message, /cloud home boat is configured \(rystic-home at https:\/\/rystic-home\.example\.test\)/);
  assert.match(message, /--remote/);
  assert.match(message, /flotilla cloud use remote/);
  assert.match(message, new RegExp(`flotilla ${command} --local`));
}

test("localStartRefusal: a configured home boat refuses up, ui and launch with how to target it, unless --local", () => {
  const config = withHomeBoat();
  assert.deepEqual(configuredHomeBoat(config), { name: "rystic-home", url: "https://rystic-home.example.test" });
  for (const command of ["up", "ui", "launch"] as const) {
    assertRefusal(localStartRefusal(config, command, { env: {} }), command);
    assert.equal(localStartRefusal(config, command, { local: true, env: {} }), undefined);
  }
  assert.match(localStartRefusal(config, "launch", { env: {} })!, /flotilla --remote launch/);
  assert.match(localStartRefusal(config, "up", { env: {} })!, /flotilla up --remote {3}\(or flotilla cloud open\)/);
  // `flotilla cloud use local` and FLOTILLA_REMOTE=0 are not --local: the person must say it on the command.
  const usedLocal = withHomeBoat({ defaultRemote: false });
  assertRefusal(localStartRefusal(usedLocal, "launch", { env: { FLOTILLA_REMOTE: "0" } }), "launch");
  // A stopped home boat (no URL saved yet) still counts.
  assert.match(localStartRefusal(withHomeBoat({ url: undefined }), "up", { env: {} })!, /cloud home boat is configured \(rystic-home\)/);
});

test("localStartRefusal: no home boat, or the home boat itself, changes nothing", () => {
  const none = defaultConfig();
  assert.equal(configuredHomeBoat(none), undefined);
  for (const command of ["up", "ui", "launch"] as const) assert.equal(localStartRefusal(none, command, { env: {} }), undefined);
  // `flotilla cloud use local` with no home boat writes only `defaultRemote: false`.
  const onlyChoice = defaultConfig();
  onlyChoice.cloud = { defaultRemote: false };
  assert.equal(configuredHomeBoat(onlyChoice), undefined);
  assert.equal(localStartRefusal(onlyChoice, "launch", { env: {} }), undefined);
  // The home boat runs `flotilla ui` under FLOTILLA_CLOUD_HOME=1; its own page must never refuse.
  assert.equal(localStartRefusal(withHomeBoat(), "ui", { env: { FLOTILLA_CLOUD_HOME: "1" } }), undefined);
});

test("a boat's config does not carry the person's home boat, so `flotilla launch` on a boat is not refused", () => {
  const config = withHomeBoat({ defaultRemote: true, authToken: { fromFile: "~/.config/flotilla/secrets/cloud.FLOTILLA_CLOUD_TOKEN" } });
  const onBoat = boatConfig(config, []);
  assert.equal(onBoat.cloud, undefined);
  assert.equal(localStartRefusal(onBoat, "launch", { env: {} }), undefined);
});

// --- The CLI itself, run as a person runs it -------------------------------------------------

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Loaded into every CLI run: Boat's model list is answered with the test fixture instead of the
 * network, so a run reads the same on a machine that can reach boat.dev (CI) as on one that cannot.
 */
const OFFLINE_CATALOG = (() => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-offline-catalog-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "offline-catalog.mjs");
  const fixture = fileURLToPath(new URL("./fixtures/provider-models.json", import.meta.url));
  writeFileSync(
    file,
    `import { readFileSync } from "node:fs";
const body = readFileSync(${JSON.stringify(fixture)}, "utf8");
const real = globalThis.fetch;
globalThis.fetch = (input, init) =>
  String(input instanceof Request ? input.url : input) === ${JSON.stringify(CATALOG_URL)}
    ? Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }))
    : real(input, init);
`,
  );
  return pathToFileURL(file).href;
})();

function spawnCli(args: string[], env: Record<string, string>) {
  return spawn(process.execPath, ["--import", OFFLINE_CATALOG, LAUNCHER, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
}

/** A clean HOME and config for one CLI run; nothing from this machine's own setup leaks in. */
function sandbox(config: Config): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-home-boat-guard-"));
  const configPath = join(dir, "config.json");
  saveConfig(config, configPath);
  return {
    dir,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      FLOTILLA_CONFIG: configPath,
      ...(process.env.FLOTILLA_AUDIT_DIR ? { FLOTILLA_AUDIT_DIR: process.env.FLOTILLA_AUDIT_DIR } : {}),
      ...(process.env.FLOTILLA_WORK ? { FLOTILLA_WORK: process.env.FLOTILLA_WORK } : {}),
    },
  };
}

/** Runs the CLI to its end. */
function runCli(args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawnCli(args, env);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`flotilla ${args.join(" ")} did not finish; stderr:\n${stderr}`));
    }, 30_000);
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Run the check while the CLI serves the page, then stop it. */
async function startPage(args: string[], env: Record<string, string>, check?: (url: string) => Promise<void>): Promise<string> {
  const child = spawnCli(args, env);
  const exited = once(child, "exit");
  const url = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    let listening = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the page did not start; stderr:\n${stderr}`));
    }, 30_000);
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
      const m = /flotilla ui: (http:\/\/127\.0\.0\.1:\d+)/.exec(stderr);
      if (m && !listening) {
        listening = true;
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.once("exit", (code) => {
      if (listening) return;
      clearTimeout(timer);
      reject(new Error(`flotilla exited with code ${code} before the page started; stderr:\n${stderr}`));
    });
  });
  try {
    await check?.(url);
    return url;
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
}

/** Just enough of Boat's API for one local launch; records what it was asked. */
async function fakeBoat(sandboxes: { id: string; name: string; state: string; labels: Record<string, string>; type: string }[] = []) {
  const calls: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    calls.push(`${req.method} ${url.pathname}`);
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.pathname === "/api/v1/sandboxes") return send(200, { sandboxes });
    if (req.method === "POST" && url.pathname === "/api/v1/sandboxes") {
      const sb = { id: `bx_${sandboxes.length + 1}`, name: body.name, state: "ready", labels: body.labels ?? {}, type: body.type ?? "large" };
      sandboxes.push(sb);
      return send(200, { sandbox: sb });
    }
    const one = /^\/api\/v1\/sandboxes\/([^/]+)$/.exec(url.pathname);
    if (one && req.method === "GET") {
      const sb = sandboxes.find((s) => s.id === one[1]);
      return sb ? send(200, { sandbox: sb }) : send(404, { error: "not found" });
    }
    send(404, { error: `unhandled ${req.method} ${url.pathname}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { apiUrl: `http://127.0.0.1:${port}/api/v1`, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const launch = (name: string) => ["launch", name, "--harness", "claude", "--model", "opus-5-5", "--account", "anthropic", "--pack", "none"];

/** A config whose Boat is the fake, with an Anthropic key in the environment and no proxy to set up. */
function launchConfig(apiUrl: string, cloud?: CloudConfig): Config {
  const config = defaultConfig();
  config.boat.apiUrl = apiUrl;
  config.boat.aiProxy = false;
  if (cloud) config.cloud = cloud;
  return config;
}
const LAUNCH_ENV = { BOAT_API_KEY: "boat_test_key", ANTHROPIC_API_KEY: "sk-ant-test" };

for (const args of [[], ["up", "--no-open"], ["ui"]]) {
  test(`CLI: ${args.length ? "flotilla " + args[0] : "bare flotilla"} leaves the running page's local and cloud turns alone`, async () => {
    const boat = await fakeBoat();
    const { dir, env } = sandbox(launchConfig(boat.apiUrl));
    const chats = join(dir, "coordinators");
    const store = new CoordinatorStore(chats);
    const log = [{ seq: 1, kind: "user", text: "finish the work" }, { seq: 2, kind: "busy", busy: true, turn: "user" }];
    store.save({ info: { id: "a123", name: "Local", createdAt: 1 }, memory: {}, log });
    store.save({
      info: { id: "b234", name: "Cloud", createdAt: 2, cloud: { boat: "coord-b234", sandboxId: "bx_cloud" } },
      memory: { conversationId: "conversation" }, log,
    });
    const calls = join(dir, "calls");
    const cli = {
      ...env, ...LAUNCH_ENV, PATH: dir, FLOTILLA_COORDINATORS: chats, FLOTILLA_WORK: join(dir, "work.json"),
      NODE_OPTIONS: "--import=" + new URL("./fixtures/seat-spy.ts", import.meta.url).href, SEAT_LOG: calls,
    };
    const snapshot = () => readdirSync(chats).sort().map((name) => {
      const path = join(chats, name);
      return [name, statSync(path).ino, readFileSync(path, "utf8")];
    });
    try {
      await startPage(["up", "--port", "0", "--no-open"], cli, async (url) => {
        const version = await (await fetch(url + "/api/version")).json() as { busy: string[] };
        assert.deepEqual(version.busy.sort(), ["a123", "b234"]);
        const actions = readFileSync(calls, "utf8");
        assert.deepEqual(actions.trim().split("\n").sort(), ["follow", "resumeCut", "resumeCut", "send"]);
        const before = snapshot();
        const result = await runCli(args, { ...cli, FLOTILLA_PORT: new URL(url).port });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout, "");
        assert.ok(result.stderr.includes(`flotilla is already running at ${url}${args.length ? "" : "; opening it"}.`), result.stderr);
        assert.deepEqual({
          actions: readFileSync(calls, "utf8").slice(actions.length),
          resumed: result.stderr.includes("carrying on the turn the restart cut short"),
          chats: snapshot(),
        }, { actions: "", resumed: false, chats: before });
      });
    } finally {
      await boat.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("CLI: prompt, tell and relay send cannot wake a cloud coordinator as a worker", async () => {
  const boat = await fakeBoat([{
    id: "bx_cloud", name: "coord-b234", state: "running", type: "small",
    labels: { flotilla: "1", "flotilla.home": "here", "flotilla.role": "coordinator", "flotilla.convo": "conversation" },
  }]);
  const { dir, env } = sandbox({ ...launchConfig(boat.apiUrl), home: "here" });
  try {
    const results = [];
    for (const args of [["prompt", "coord-b234", "start", "--fresh"], ["tell", "bx_cloud", "continue"], ["relay", "send", "coord-b234", "news"]]) {
      results.push(await runCli(args, { ...env, ...LAUNCH_ENV }));
    }
    assert.deepEqual(boat.calls.filter((call) => !call.startsWith("GET ")), []);
    for (const result of results) {
      assert.equal(result.code, 1);
      assert.match(result.stderr, /flotilla ask/);
    }
  } finally {
    await boat.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: with a home boat, `flotilla launch` refuses without touching Boat; with --local it launches locally", async () => {
  const boat = await fakeBoat();
  const { dir, env } = sandbox(launchConfig(boat.apiUrl, HOME_BOAT));
  try {
    const refused = await runCli(launch("guard-refused"), { ...env, ...LAUNCH_ENV });
    assert.equal(refused.code, 1);
    assertRefusal(refused.stderr, "launch");
    assert.equal(boat.calls.length, 0, `a refused launch asks Boat for nothing: ${boat.calls.join(", ")}`);

    for (const [name, args] of [
      ["guard-trailing", [...launch("guard-trailing"), "--local"]],
      ["guard-leading", ["--local", ...launch("guard-leading")]],
    ] as const) {
      boat.calls.length = 0;
      const local = await runCli([...args], { ...env, ...LAUNCH_ENV });
      assert.equal(local.code, 0, local.stderr);
      assert.match(local.stdout, new RegExp(`^${name} is ready: claude opus-5-5 \\(xhigh\\) on anthropic\\n`));
      assert.ok(boat.calls.includes("POST /api/v1/sandboxes"), `launched through this machine's Boat: ${boat.calls.join(", ")}`);
    }
  } finally {
    await boat.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: with no home boat, `flotilla launch` launches locally as before", async () => {
  const boat = await fakeBoat();
  const { dir, env } = sandbox(launchConfig(boat.apiUrl));
  try {
    const r = await runCli(launch("guard-test"), { ...env, ...LAUNCH_ENV });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^guard-test is ready: claude opus-5-5 \(xhigh\) on anthropic\n/);
    assert.doesNotMatch(r.stderr, /home boat/);
    assert.ok(boat.calls.includes("POST /api/v1/sandboxes"));
  } finally {
    await boat.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: with a home boat, `flotilla up` and `flotilla ui` refuse, bare `flotilla` prints the home boat's status; with --local the page starts", async () => {
  const { dir, env } = sandbox(withHomeBoat());
  try {
    for (const [args, command] of [
      [["up", "--port", "0", "--no-open"], "up"],
      [["ui", "--port", "0"], "ui"],
    ] as const) {
      const r = await runCli([...args], env);
      assert.equal(r.code, 1, `flotilla ${args.join(" ")} should refuse; stderr:\n${r.stderr}`);
      assertRefusal(r.stderr, command);
      assert.doesNotMatch(r.stderr, /flotilla ui: http/, "no page was started");
    }
    // Bare `flotilla` says how the home boat is (here, with no Boat key and no token, what the config knows) and starts nothing.
    for (const args of [[], ["--port", "0", "--no-open"]]) {
      const r = await runCli(args, env);
      assert.equal(r.code, 0, `bare flotilla ${args.join(" ")} should print the status; stderr:\n${r.stderr}`);
      assert.match(r.stdout, /^home boat: +rystic-home$/m);
      assert.match(r.stdout, /^url: +https:\/\/rystic-home\.example\.test$/m);
      assert.match(r.stdout, /this machine starts no page/);
      assert.match(r.stdout, /flotilla ask <coordinator>/);
      assert.match(r.stdout, /flotilla --local +start a page on this machine anyway/);
      assert.doesNotMatch(r.stderr, /flotilla ui: http/, "no page was started");
    }
    for (const args of [
      ["up", "--local", "--port", "0", "--no-open"],
      ["--local", "--port", "0", "--no-open"],
      ["ui", "--local", "--port", "0"],
    ]) {
      assert.match(await startPage(args, env), /^http:\/\/127\.0\.0\.1:\d+$/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: with a home boat, `flotilla up --remote` (or `cloud use remote`) gives the home boat's page instead of starting one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-home-boat-guard-token-"));
  const tokenFile = join(dir, "cloud.auth");
  writeFileSync(tokenFile, "home-box-auth-token\n", { mode: 0o600 });
  for (const [cloud, args] of [
    [{ ...HOME_BOAT, authToken: { fromFile: tokenFile } }, ["up", "--remote", "--no-open"]],
    [{ ...HOME_BOAT, authToken: { fromFile: tokenFile }, defaultRemote: true }, ["up", "--no-open"]],
  ] as const) {
    const { dir: home, env } = sandbox(withHomeBoat(cloud));
    try {
      const r = await runCli([...args], env);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^https:\/\/rystic-home\.example\.test\/#/);
      assert.match(r.stderr, /cloud home boat's page/);
      assert.doesNotMatch(r.stderr, /flotilla ui: http/, "no local page was started");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test("CLI: with no home boat, `flotilla up` starts the page as before", async () => {
  const { dir, env } = sandbox(defaultConfig());
  try {
    assert.match(await startPage(["up", "--port", "0", "--no-open"], env), /^http:\/\/127\.0\.0\.1:\d+$/);
    // --remote means nothing to `up` without a home boat: the local page starts, as it did.
    assert.match(await startPage(["up", "--remote", "--port", "0", "--no-open"], env), /^http:\/\/127\.0\.0\.1:\d+$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
