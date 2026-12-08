import assert from "node:assert/strict";
import { test } from "node:test";
import { relayRuntimePreflight, type ProbeContext } from "../e2e/relay-runtime-preflight.ts";

function context(overrides: Partial<ProbeContext> = {}): ProbeContext {
  return { platform: "linux", arch: "x64", env: {}, find: () => undefined,
    run: () => { throw new Error("unexpected process execution"); }, ...overrides };
}

test("missing programs are reported without running anything", () => {
  const report = relayRuntimePreflight(context());
  assert.equal(report.linuxPrerequisitesPresent, false);
  assert.equal(report.userManager, "unavailable");
  assert.equal(report.binaries.claude.present, false);
});

test("installed programs do not imply enrollment, authentication or native runtime readiness", () => {
  const calls: string[][] = [];
  const report = relayRuntimePreflight(context({
    find: (name) => `/usr/bin/${name}`,
    run: (_program, args) => {
      calls.push(args);
      return { status: 0, stdout: args[0] === "--user" ? "running\n" : "tool 1.2.3\n", stderr: "" };
    },
  }));
  assert.equal(report.linuxPrerequisitesPresent, true);
  assert.equal(report.userManager, "running");
  assert.equal(report.providerEnvironment.ANTHROPIC_API_KEY, false);
  assert.ok(report.validationRequired.some((item) => item.includes("bootstrap")));
  assert.ok(calls.every((args) => args.join(" ") === "--version" || args.join(" ") === "--user is-system-running"));
});

test("credential values, private paths and raw CLI output never appear in the report", () => {
  const secret = "DO_NOT_PRINT_CREDENTIAL_773";
  const privatePath = "/private/provider/profile";
  const report = relayRuntimePreflight(context({
    env: { ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: `https://proxy.test/?token=${secret}`,
      OPENAI_API_KEY: secret, CODEX_HOME: privatePath, RELAY_WORKSPACE_KEY: secret },
    find: (name) => `${privatePath}/${name}`,
    run: () => ({ status: 0, stdout: `tool 1.2.3 ${secret}`, stderr: secret }),
  }));
  const output = JSON.stringify(report);
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes(privatePath), false);
  assert.equal(report.providerEnvironment.ANTHROPIC_API_KEY, true);
  assert.equal(report.controlCredentialEnvironment.RELAY_WORKSPACE_KEY, true);
  assert.equal(report.binaries.claude.version, "1.2.3");
});

test("a present binary whose version check fails has no claimed version", () => {
  const report = relayRuntimePreflight(context({
    find: (name) => name === "claude" ? "/bin/claude" : undefined,
    run: () => ({ status: null, stdout: "stale version 9.9.9", stderr: "timeout" }),
  }));
  assert.equal(report.binaries.claude.present, true);
  assert.equal(report.binaries.claude.version, null);
  assert.equal(report.linuxPrerequisitesPresent, false);
});

test("a degraded systemd user manager is distinguishable from no user manager", () => {
  const report = relayRuntimePreflight(context({
    find: (name) => name === "systemctl" ? "/bin/systemctl" : undefined,
    run: () => ({ status: 1, stdout: "degraded\n", stderr: "" }),
  }));
  assert.equal(report.userManager, "degraded");
});

test("non-Linux hosts do not pass the Linux preflight or call systemctl", () => {
  const report = relayRuntimePreflight(context({ platform: "darwin",
    find: (name) => `/bin/${name}`,
    run: (_program, args) => {
      assert.deepEqual(args, ["--version"]);
      return { status: 0, stdout: "1.2.3", stderr: "" };
    },
  }));
  assert.equal(report.linuxPrerequisitesPresent, false);
  assert.equal(report.userManager, "unavailable");
});
