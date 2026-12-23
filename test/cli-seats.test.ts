import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultConfig, saveConfig } from "../src/config.ts";
import { CoordinatorStore } from "../src/coordinator.ts";
import { RemoteClient } from "../src/remote.ts";

const cli = ["--import", new URL("./fixtures/hold-turns.ts", import.meta.url).href, fileURLToPath(new URL("../bin/flotilla.mjs", import.meta.url))];

function machine() {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cli-seats-"));
  const calls = join(dir, "calls");
  const coordinators = join(dir, "coordinators");
  const config = join(dir, "config.json");
  const local = defaultConfig();
  local.boat.apiUrl = "https://boat.example.test/api/v1";
  saveConfig({ ...local, home: "test", person: "tester" }, config);
  writeFileSync(calls, "");
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  // An empty search path also keeps the bare command from opening a browser.
  const env = { HOME: dir, PATH: dir, FLOTILLA_CONFIG: config, FLOTILLA_COORDINATORS: coordinators, BOAT_API_KEY: "fake-boat", TEST_CALLS: calls };
  const run = (args: string[], port: string) => {
    const result = spawnSync(process.execPath, [...cli, ...args], {
      env: { ...env, FLOTILLA_PORT: port }, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
    });
    if (result.error) throw result.error;
    return result;
  };
  const chats = () => readdirSync(coordinators).sort().map((file) => {
    const path = join(coordinators, file);
    // Catch even an idle seat saved again with identical bytes.
    return { file, modified: statSync(path, { bigint: true }).mtimeNs, contents: readFileSync(path, "utf8") };
  });
  return { env, run, cleanup, chats, calls: () => readFileSync(calls, "utf8") };
}

async function runningPage(t: TestContext) {
  const m = machine();
  const store = new CoordinatorStore(m.env.FLOTILLA_COORDINATORS);
  store.save({ info: { id: "l123", name: "Local", createdAt: 1 }, memory: {}, log: [] });
  store.save({
    info: { id: "c123", name: "Cloud", createdAt: 2, cloud: { boat: "coord-c123", sandboxId: "bx_cloud" } },
    memory: { conversationId: "chat" },
    log: [],
  });

  const page = spawn(process.execPath, [...cli, "up", "--no-open", "--port", "0"], {
    env: m.env, stdio: ["ignore", "ignore", "pipe"], timeout: 45_000, killSignal: "SIGKILL",
  });
  const closed = once(page, "close");
  t.after(async () => {
    page.kill("SIGTERM");
    await closed.finally(m.cleanup);
  });
  // Wait for the actual listener, not a sleep or a guess at an unused port.
  let stderr = "";
  for await (const line of createInterface({ input: page.stderr })) {
    stderr += line + "\n";
    const url = /^flotilla ui: (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1];
    if (!url) continue;
    const client = new RemoteClient({ url });
    await client.askCoordinator("l123", "local task");
    await client.askCoordinator("c123", "cloud task");
    assert.deepEqual((await client.coordinators()).coordinators.map((c) => c.busy), [true, true]);
    assert.match(m.calls(), /send local task\nsend cloud task\n$/);
    return { ...m, url, client };
  }
  throw new Error(`page failed to start: ${stderr}`);
}

for (const args of [[], ["up", "--no-open"], ["ui"]]) {
  const command = args.length ? "flotilla " + args.join(" ") : "bare flotilla";
  test(`${command} leaves the running page's turns alone`, async (t) => {
    const page = await runningPage(t);
    const before = { calls: page.calls(), chats: page.chats() };
    const result = page.run(args, new URL(page.url).port);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(`flotilla is already running at ${page.url}`), result.stderr);
    assert.deepEqual({ calls: page.calls(), chats: page.chats() }, before);
    assert.doesNotMatch(result.stderr, /carrying on the turn/);
    if (!args.length) assert.equal(result.stderr, `flotilla is already running at ${page.url}; opening it. Use --port for a second one.\n`);
    assert.deepEqual((await page.client.coordinators()).coordinators.map((c) => c.busy), [true, true]);
  });
}

test("worker commands cannot prompt or steer a cloud coordinator behind the page's back", (t) => {
  const m = machine();
  t.after(m.cleanup);
  const results = [["prompt", "coord-c123"], ["tell", "bx_cloud"], ["relay", "send", "coord-c123"]]
    .map((args) => m.run([...args, "do this"], "0"));
  assert.equal(m.calls(), "");
  for (const result of results) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /flotilla ask/);
  }
});

test("interrupt and stop leave cloud turns to the page; stop --all still removes workers", async (t) => {
  const page = await runningPage(t);
  const port = new URL(page.url).port;
  const before = { calls: page.calls(), chats: page.chats() };
  const interrupt = page.run(["interrupt", "coord-c123"], port);
  const stop = page.run(["stop", "bx_cloud"], port);
  const all = page.run(["stop", "--all"], port);
  assert.equal(page.calls(), before.calls + "DELETE /api/v1/sandboxes/bx_worker\n");
  assert.deepEqual(page.chats(), before.chats);
  assert.equal(interrupt.status, 1);
  assert.match(interrupt.stderr, /flotilla pause c123/);
  assert.equal(stop.status, 1);
  assert.match(stop.stderr, /close.*page/);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stdout, "stopped worker\n");

  const paused = await page.client.pauseCoordinator("c123");
  assert.deepEqual(paused.boats, [{ name: "coord-c123", interrupted: true }]);
  assert.match(page.calls(), /POST \/api\/v1\/sandboxes\/bx_cloud\/interrupt\n$/);
});
