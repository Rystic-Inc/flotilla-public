import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultConfig, saveConfig } from "../src/config.ts";
import { CoordinatorStore } from "../src/coordinator.ts";

const cli = ["--import", new URL("./fixtures/cli-seats.ts", import.meta.url).href, fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url))];

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cli-seats-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const coordinators = join(dir, "coordinators");
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  // Nothing from the real install, including its browser opener.
  const env = {
    HOME: dir, PATH: dir, FLOTILLA_CONFIG: join(dir, "config.json"), FLOTILLA_COORDINATORS: coordinators,
    BOAT_API_KEY: "test-only", TEST_CALLS: calls, FLOTILLA_PORT: "0",
  };
  saveConfig({ ...defaultConfig(), home: "test" }, env.FLOTILLA_CONFIG);
  const store = new CoordinatorStore(coordinators);
  store.save({ info: { id: "dock", name: "Dock", createdAt: 1 }, memory: {}, log: [] });
  store.save({
    info: { id: "cdfy", name: "Decent journeys", createdAt: 2, cloud: { boat: "coord-cdfy", sandboxId: "bx_cloud" } },
    memory: { conversationId: "existing" }, log: [],
  });
  const files = () => readdirSync(coordinators).sort().map((name) => {
    const path = join(coordinators, name);
    return { name, contents: readFileSync(path, "utf8"), modified: statSync(path, { bigint: true }).mtimeNs };
  });
  const actions = () => readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const run = (args: readonly string[]) => spawnSync(process.execPath, [...cli, ...args], { env, encoding: "utf8", timeout: 30_000 });
  return { env, files, actions, run };
}

/** A real `up` on a port assigned by the OS. Wait for the listen message, not a sleep. */
async function startPage(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [...cli, "up", "--no-open"], { env, stdio: ["ignore", "ignore", "pipe"] });
  const closed = once(child, "close");
  let stderr = "";
  const ready = new Promise<string>((resolve, reject) => {
    child.stderr.on("data", (data) => {
      stderr += data;
      const match = /flotilla ui: (http:\/\/127\.0\.0\.1:\d+)\n/.exec(stderr);
      if (match) resolve(match[1]);
    });
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`up exited (${code}) before listening: ${stderr}`)));
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    return { url: await ready, stop: async () => { child.kill(); await closed; } };
  } finally {
    clearTimeout(timeout);
  }
}

/** Hold both turns in the serving process while another CLI runs against the same port and files. */
async function runWithLiveTurns(t: TestContext, args: readonly string[]) {
  const s = sandbox(t);
  const page = await startPage(s.env);
  try {
    const port = new URL(page.url).port;
    for (const id of ["dock", "cdfy"]) {
      const r = await fetch(`${page.url}/api/coordinators/${id}/ask`, {
        method: "POST", headers: { "x-flotilla": "1", "content-type": "application/json" }, body: JSON.stringify({ text: "keep working" }),
      });
      assert.equal(r.status, 200);
      assert.equal((await r.json()).busy, true);
    }
    const before = { actions: s.actions(), files: s.files() };
    assert.equal(before.files.length, 2);
    assert.deepEqual(before.actions.slice(-2), ["send dock: keep working", "send cdfy: keep working"]);
    for (const file of before.files) assert.equal(JSON.parse(file.contents).log.at(-1).busy, true);

    if (args[0] !== "up") s.env.FLOTILLA_PORT = port;
    if (args[0] === "--remote") Object.assign(s.env, { FLOTILLA_REMOTE_URL: page.url, FLOTILLA_AUTH_TOKEN: "test-only" });
    const other = s.run(args[0] === "up" ? [...args, "--port", port] : args);
    assert.deepEqual({ actions: s.actions(), files: s.files() }, before);
    assert.doesNotMatch(other.stderr, /carrying on the turn the restart cut short/);
    const version = await (await fetch(page.url + "/api/version")).json();
    assert.deepEqual(version.busy.sort(), ["cdfy", "dock"]);
    return { result: other, url: page.url };
  } finally {
    await page.stop();
  }
}

test("bare flotilla opens the serving page successfully and leaves its live turns alone", async (t) => {
  const { result, url } = await runWithLiveTurns(t, []);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `flotilla is already running at ${url}; opening it. Use --port for a second one.\n`);
});

const refusal = 'flotilla: only the running page can wake or resume coordinators; use `flotilla ask <coordinator> "…"` to send a message.\n';

for (const args of [
  ["up"],
  ["up", "--no-open"],
  ["ui"],
  ["ui", "--open"],
  ["--no-open"],
  ["prompt", "coord-cdfy", "hello", "--fresh"],
  ["tell", "bx_cloud", "hello"],
  ["relay", "send", "coord-cdfy", "hello"],
  ["--remote", "prompt", "coord-cdfy", "hello"],
  ["--remote", "tell", "coord-cdfy", "hello"],
] as const) {
  test(`flotilla ${args.join(" ")} refuses with exit 3 and leaves the serving page's live turns alone`, async (t) => {
    const { result, url } = await runWithLiveTurns(t, args);
    const address = ["up", "ui", "--no-open"].includes(args[0]) ? url + "\n" : "";
    assert.deepEqual(
      { status: result.status, stdout: result.stdout, stderr: result.stderr },
      { status: 3, stdout: "", stderr: refusal + address },
    );
  });
}

test("an ordinary boat lookup failure still exits 1", (t) => {
  const result = sandbox(t).run(["tell", "missing", "hello"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /no boat named missing/);
});
