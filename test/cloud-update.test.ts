import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLOUD_LABEL, CLOUD_NAME_LABEL } from "../src/cloud.ts";
import { cloudUpdate, cloudUpdateCheckScript, cloudUpdatePlanScript, cloudUpdateReport, cloudUpdateStageScript, cloudUpdateSwitchScript } from "../src/cloud-update.ts";
import { defaultConfig } from "../src/config.ts";
import type { Fleet } from "../src/fleet.ts";
import { REVISION_FILE, flotillaRevision } from "../src/version.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" }).trim();

/** A git repository standing in for flotilla's: a CLI that answers `help`, and no dependencies to fetch. */
function sourceRepo(): { dir: string; commit: (text: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-src-"));
  git(dir, "init", "--quiet");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "flotilla", version: "0.0.0", private: true }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "flotilla", version: "0.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "flotilla", version: "0.0.0" } } }));
  const commit = (text: string) => {
    writeFileSync(join(dir, "bin", "flotilla.mjs"), `#!/usr/bin/env node\n// ${text}\nif (process.argv[2] !== "help") process.exit(2);\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", text);
    return git(dir, "rev-parse", "HEAD");
  };
  return { dir, commit };
}

/**
 * A home box on this machine: a HOME the scripts run in, with systemctl and sudo that only write down what
 * they were asked, and a page that answers with the commit in ~/.flotilla/src (as one restarted on it would).
 */
async function homeBox() {
  const home = mkdtempSync(join(tmpdir(), "flotilla-home-"));
  const bin = join(home, "fakebin");
  mkdirSync(bin);
  for (const tool of ["systemctl", "sudo"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "$HOME/calls.log"\nexit 0\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  // What `flotilla cloud up` put there from a bundle: no REVISION, no git.
  mkdirSync(join(home, ".flotilla", "src", "bin"), { recursive: true });
  writeFileSync(join(home, ".flotilla", "src", "bin", "flotilla.mjs"), "// from the bundle\n");
  const page = { stuckOn: undefined as string | undefined, busy: ["Ada"], auth: [] as string[] };
  const server: Server = createServer((req, res) => {
    page.auth.push(String(req.headers.authorization));
    if (req.headers.authorization !== "Bearer box-token") return res.writeHead(401).end();
    const revision = (() => {
      try {
        return readFileSync(join(home, ".flotilla", "src", REVISION_FILE), "utf8").trim();
      } catch {
        return undefined;
      }
    })();
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/coordinators") return res.end(JSON.stringify({ coordinators: [{ name: "Ada", busy: page.busy.includes("Ada") }, { name: "Bo", busy: false }] }));
    if (req.url === "/api/version") return res.end(JSON.stringify({ ...(page.stuckOn ?? revision ? { commit: page.stuckOn ?? revision } : {}), startedAt: new Date().toISOString(), busy: [] }));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  mkdirSync(join(home, ".config", "flotilla", "secrets"), { recursive: true });
  writeFileSync(join(home, ".config", "flotilla", "cloud.env"), `FLOTILLA_PORT=${port}\n`);
  writeFileSync(join(home, ".config", "flotilla", "secrets", "cloud.auth"), "box-token\n");

  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  const run = (script: string) =>
    new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      execFile("bash", ["-c", script], { env, cwd: home, timeout: 60_000 }, (err, stdout, stderr) => {
        resolve({ exitCode: err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0, stdout, stderr });
      });
    });
  const steps: string[] = [];
  let state = "running";
  const box = { id: "bx_home", name: "me-trial", labels: { [CLOUD_LABEL]: "1", [CLOUD_NAME_LABEL]: "trial" } };
  const fleet = {
    config: { ...defaultConfig("me-"), cloud: { name: "trial", sandboxId: "bx_home" } },
    boat: {
      list: async (_label: string, opts?: { state?: string }) => (opts?.state === "archived" ? [] : [{ ...box, state }]),
      get: async () => ({ ...box, state }),
      exec: async (_id: string, script: string) => (steps.push(/^# flotilla cloud update: (\w+)/.exec(script)?.[1] ?? "?"), run(script)),
    },
    runScript: async (_id: string, script: string) => {
      steps.push(/^# flotilla cloud update: (\w+)/.exec(script)?.[1] ?? "?");
      const r = await run(script);
      return { exitCode: r.exitCode, tail: r.stdout + r.stderr };
    },
  };
  const calls = () => (existsSync(join(home, "calls.log")) ? readFileSync(join(home, "calls.log"), "utf8") : "");
  const revision = (dir: string) => readFileSync(join(home, ".flotilla", dir, REVISION_FILE), "utf8").trim();
  return { home, page, run, steps, fleet: fleet as unknown as Fleet, calls, revision, setState: (s: string) => (state = s), close: () => new Promise((r) => server.close(r)) };
}

test("cloud update installs the merged flotilla beside the running copy, swaps it in, restarts the service, and waits for the page on the new commit", async () => {
  const src = sourceRepo();
  const first = src.commit("one");
  const box = await homeBox();
  const accept = { acceptSource: () => true, healthSeconds: 5 };
  try {
    const logged: string[] = [];
    const r = await cloudUpdate(box.fleet, undefined, { source: src.dir, log: (l) => logged.push(l), ...accept });
    assert.deepEqual(box.steps, ["stage", "check", "switch", "check"]);
    assert.equal(r.action, "updated");
    assert.equal(r.from, undefined, "a box set up from a bundle does not say its commit");
    assert.equal(r.to, first);
    assert.deepEqual(r.busy, { before: ["Ada"], after: ["Ada"] });
    assert.deepEqual(r.box, { name: "trial", sandboxId: "bx_home" });
    assert.equal(box.revision("src"), first);
    assert.match(readFileSync(join(box.home, ".flotilla", "previous", "bin", "flotilla.mjs"), "utf8"), /from the bundle/, "the copy it ran before is kept");
    assert.equal(existsSync(join(box.home, ".flotilla", "next")), false);
    assert.match(box.calls(), /sudo systemctl restart flotilla-cloud/);
    assert.match(box.calls(), new RegExp(`sudo ln -sf ${box.home}/\\.flotilla/src/bin/flotilla\\.mjs /usr/local/bin/flotilla`));
    assert.ok(box.page.auth.every((a) => a === "Bearer box-token"), "the page is asked with the box's own token");
    assert.ok(logged.some((l) => /Ada is mid-turn and carry on once it is back/.test(l)));
    const report = cloudUpdateReport(r).join("\n");
    assert.match(report, new RegExp(`^updated home box trial \\(bx_home\\) from an unknown commit to ${first.slice(0, 12)}`));
    assert.match(report, /Ada was working at the restart; Ada carried on once the page was back/);

    // The same commit again is nothing to do, and touches nothing.
    box.steps.length = 0;
    const same = await cloudUpdate(box.fleet, "trial", { source: src.dir, ...accept });
    assert.equal(same.action, "unchanged");
    assert.deepEqual(box.steps, ["stage"]);
    assert.match(cloudUpdateReport(same)[0], /already runs .*nothing to do/);
    assert.equal(box.calls().match(/systemctl restart/g)?.length, 1);

    // A dry run says what it would do.
    const second = src.commit("two");
    box.steps.length = 0;
    const plan = await cloudUpdate(box.fleet, "bx_home", { source: src.dir, dryRun: true, ...accept });
    assert.deepEqual([plan.action, plan.from, plan.to], ["planned", first, second]);
    assert.deepEqual(box.steps, ["plan"]);
    assert.equal(box.revision("src"), first);

    // A page that does not come back on the new commit: the previous copy goes back, and the command fails.
    box.page.stuckOn = first;
    await assert.rejects(cloudUpdate(box.fleet, "trial", { source: src.dir, ...accept, healthSeconds: 1 }), new RegExp(`did not come back on ${second.slice(0, 12)} within 1s .*went back to ${first.slice(0, 12)}`));
    assert.equal(box.revision("src"), first);
    assert.equal(box.revision("failed"), second, "the copy that failed is kept to look at");
    assert.equal(box.calls().match(/systemctl restart/g)?.length, 3, "restarted on the new copy, then on the old");

    // A branch by name, once the page comes back.
    box.page.stuckOn = undefined;
    git(src.dir, "branch", "release", first);
    const third = src.commit("three");
    const onRelease = await cloudUpdate(box.fleet, "trial", { source: src.dir, ref: "release", ...accept, force: true });
    assert.deepEqual([onRelease.action, onRelease.to], ["updated", first], "--force installs a commit the box already runs");
    const onCommit = await cloudUpdate(box.fleet, "trial", { source: src.dir, ref: third, ...accept });
    assert.deepEqual([onCommit.action, onCommit.from, onCommit.to], ["updated", first, third]);
  } finally {
    await box.close();
  }
});

test("cloud update refuses a box that is not running, a ref that could be an option, and a source that is not a git address", async () => {
  const box = await homeBox();
  try {
    box.setState("archived");
    await assert.rejects(cloudUpdate(box.fleet, "trial", { source: "https://github.com/o/flotilla.git" }), /home box trial \(bx_home\) is archived; it must be running to update it/);
    box.setState("running");
    await assert.rejects(cloudUpdate(box.fleet, "trial", { source: "https://github.com/o/flotilla.git", ref: "--upload-pack=touch /tmp/x" }), /must be a branch, tag or commit name/);
    await assert.rejects(cloudUpdate(box.fleet, "trial", { source: "/tmp/x; rm -rf ~" }), /must be an https:\/\/ or git@host:path address/);
    await assert.rejects(cloudUpdate(box.fleet, "other", { source: "https://github.com/o/flotilla.git" }), /unknown home box other: the home boxes on this Boat account are trial \(bx_home, running\)/);
    assert.deepEqual(box.steps, [], "nothing ran on the box");
  } finally {
    await box.close();
  }
});

test("cloud update's steps say which they are, quote what they are given, and a failed stage leaves the running copy", async () => {
  for (const [script, step] of [
    [cloudUpdatePlanScript("https://x/y.git", "main"), "plan"],
    [cloudUpdateStageScript("https://x/y.git"), "stage"],
    [cloudUpdateSwitchScript(), "switch"],
    [cloudUpdateCheckScript("abc", 5), "check"],
  ] as const) {
    assert.match(script, new RegExp(`^# flotilla cloud update: ${step}\\n`));
  }
  assert.match(cloudUpdateStageScript("https://x/it's.git", "v1"), /git clone --quiet -- 'https:\/\/x\/it'\\''s\.git' ~\/\.flotilla\/next/);
  const box = await homeBox();
  try {
    const r = await box.run(cloudUpdateStageScript(join(box.home, "missing-repo")));
    assert.notEqual(r.exitCode, 0);
    assert.match(readFileSync(join(box.home, ".flotilla", "src", "bin", "flotilla.mjs"), "utf8"), /from the bundle/);
    // Nothing staged: the switch refuses rather than leave the box with no flotilla.
    const s = await box.run(cloudUpdateSwitchScript());
    assert.notEqual(s.exitCode, 0);
    assert.match(s.stderr, /nothing is staged/);
    assert.match(readFileSync(join(box.home, ".flotilla", "src", "bin", "flotilla.mjs"), "utf8"), /from the bundle/);
  } finally {
    await box.close();
  }
});

test("cloud update names the box in its cloud.env, so the page it restarts titles its tabs with the box's name", async () => {
  const src = sourceRepo();
  src.commit("one");
  const box = await homeBox();
  const envFile = join(box.home, ".config", "flotilla", "cloud.env");
  try {
    // A box set up before its pages were titled by its name: its cloud.env does not name it. The update names it
    // by its flotilla.name label, keeping every line it had.
    const before = readFileSync(envFile, "utf8");
    assert.doesNotMatch(before, /FLOTILLA_CLOUD_NAME/);
    const r = await cloudUpdate(box.fleet, undefined, { source: src.dir, acceptSource: () => true, healthSeconds: 5 });
    assert.equal(r.action, "updated");
    const named = `${before}export FLOTILLA_CLOUD_NAME=trial\n`;
    assert.equal(readFileSync(envFile, "utf8"), named);
    // The line is a shell line: sourced, as the service's run script does, it names the box.
    assert.equal((await box.run(". ~/.config/flotilla/cloud.env && printf %s \"$FLOTILLA_CLOUD_NAME\"")).stdout, "trial");

    // Each later switch: a named file is left as it is, another name is replaced, and a last line with no newline is kept whole.
    for (const [start, want] of [
      [named, named],
      [`export FLOTILLA_CLOUD_NAME=old-name\n${before}`, named],
      [before.trimEnd(), named],
    ]) {
      writeFileSync(envFile, start);
      mkdirSync(join(box.home, ".flotilla", "next", "bin"), { recursive: true });
      writeFileSync(join(box.home, ".flotilla", "next", "bin", "flotilla.mjs"), "// staged\n");
      const s = await box.run(cloudUpdateSwitchScript("trial"));
      assert.equal(s.exitCode, 0, s.stderr);
      assert.equal(readFileSync(envFile, "utf8"), want);
    }
    // With no name it can write, the switch leaves cloud.env alone.
    assert.doesNotMatch(cloudUpdateSwitchScript(), /FLOTILLA_CLOUD_NAME/);
    assert.doesNotMatch(cloudUpdateSwitchScript("x'; rm -rf ~"), /FLOTILLA_CLOUD_NAME/);
  } finally {
    await box.close();
  }
});

test("flotilla says which commit it runs: the REVISION an update wrote, else its git checkout's", () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-rev-"));
  assert.equal(flotillaRevision(dir), undefined);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  writeFileSync(join(dir, REVISION_FILE), `${sha}\n`);
  assert.equal(flotillaRevision(dir), sha);
  writeFileSync(join(dir, REVISION_FILE), "not a commit\n");
  assert.equal(flotillaRevision(dir), undefined);
  const src = sourceRepo();
  const head = src.commit("one");
  assert.equal(flotillaRevision(src.dir), head);
});
