import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sandbox } from "../../src/boat.ts";
import { defaultConfig, saveConfig } from "../../src/config.ts";

/** Run the real CLI in a second process with the page's chat directory and a snapshot of its cloud boat, if any. */
export async function seatCli(p: { dir: string; ui: { url: string } }, id: string, args: string[], boat?: Sandbox) {
  const file = join(p.dir, `${id}.json`);
  const before = readFileSync(file, "utf8");
  const inode = statSync(file).ino;
  const home = dirname(p.dir);
  const config = join(home, "config.json");
  const install = "h123456789abc";
  saveConfig({ ...defaultConfig(), home: install }, config);
  const sandboxes = boat ? [{ ...boat, labels: { ...boat.labels, "flotilla.home": install } }] : [];
  const probe = new URL("./seat-probe.ts", import.meta.url).href;
  const cli = fileURLToPath(new URL("../../bin/flotilla.mjs", import.meta.url));
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, ["--import", probe, cli, ...args], {
      cwd: home,
      timeout: 15_000,
      env: {
        HOME: home, USERPROFILE: home, PATH: home, BOAT_API_KEY: "test",
        FLOTILLA_PORT: new URL(p.ui.url).port, FLOTILLA_CONFIG: config, FLOTILLA_COORDINATORS: p.dir,
        TEST_SANDBOXES: JSON.stringify(sandboxes),
      },
    }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (typeof code !== "number") return reject(error);
      resolve({ code, stdout, stderr });
    });
  });
  assert.deepEqual({
    calls: result.stderr.match(/seat probe: \w+/g) ?? [],
    resumed: result.stderr.includes("carrying on the turn the restart cut short"),
    rewritten: statSync(file).ino !== inode || readFileSync(file, "utf8") !== before,
  }, { calls: [], resumed: false, rewritten: false }, result.stderr);
  return result;
}
