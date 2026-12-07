import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BoatClient } from "../src/boat.ts";
import { defaultConfig } from "../src/config.ts";
import { Fleet } from "../src/fleet.ts";
import { forgetSecrets, logLine, redact, redactDeep, rememberEnvSecrets, rememberSecret } from "../src/redact.ts";
import { coordinatorText } from "../src/tools.ts";
import { relayWakeText } from "../src/ui/server.ts";

afterEach(() => forgetSecrets());

const GH = "gho_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

test("a remembered secret is replaced by its name wherever it appears, longest first, also JSON-escaped", () => {
  rememberSecret("SHORT_TOKEN", "abcdefgh12");
  rememberSecret("LONG_TOKEN", "abcdefgh1234567890");
  rememberSecret("QUOTED_PASSWORD", 'pa"ss\\word-123');
  const text = `x abcdefgh1234567890 y abcdefgh12 z ${JSON.stringify({ p: 'pa"ss\\word-123' })}`;
  const out = redact(text);
  assert.equal(out.includes("abcdefgh12"), false);
  assert.equal(out.includes("pa\\\"ss"), false);
  assert.match(out, /\[redacted:LONG_TOKEN\] y \[redacted:SHORT_TOKEN\]/);
  assert.match(out, /\[redacted:QUOTED_PASSWORD\]/);
});

test("values too short to be a secret are not remembered, so ordinary words are left alone", () => {
  rememberSecret("FLAG", "true");
  rememberSecret("EMPTY", "");
  assert.equal(redact("true is true"), "true is true");
});

test("an env file's secrets are remembered by name, and its identifiers, URLs and logins are not", () => {
  rememberEnvSecrets({
    GH_ORACLE_PRIMARY_TOKEN: "oracle-token-value-123",
    TEAMS_ORACLE_ADMIN_PASSWORD: "hunter2hunter2",
    GOOGLE_ORACLE_ADMIN_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
    GH_ORACLE_ORG: "Example-Org-Name",
    JIRA_BASE_URL: "https://example.atlassian.net",
  });
  const out = redact("oracle-token-value-123 hunter2hunter2 JBSWY3DPEHPK3PXP Example-Org-Name https://example.atlassian.net");
  assert.equal(out, "[redacted:GH_ORACLE_PRIMARY_TOKEN] [redacted:TEAMS_ORACLE_ADMIN_PASSWORD] [redacted:GOOGLE_ORACLE_ADMIN_TOTP_SECRET] Example-Org-Name https://example.atlassian.net");
});

test("well-known token shapes are redacted even when flotilla never held the value", () => {
  const samples = [
    GH,
    "ghp_" + "Z".repeat(36),
    "github_pat_" + "11ABCDEFG0" + "x".repeat(60),
    "sk-ant-api03-" + "q".repeat(40),
    "sk-proj-" + "r".repeat(40),
    "xoxb-" + "1234567890-" + "abcdefABCDEF",
    "AKIA" + "ABCDEFGHIJKLMNOP",
    "lin_api_" + "s".repeat(40),
    "AIza" + "t".repeat(35),
    "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----",
  ];
  for (const s of samples) {
    const out = redact(`before ${s} after`);
    assert.equal(out.includes(s), false, `not redacted: ${s.slice(0, 12)}`);
    assert.match(out, /^before \[redacted\] after$/);
  }
});

test("redactDeep redacts every string inside a tool result and keeps its shape", () => {
  rememberSecret("GH_TOKEN", GH);
  const out = redactDeep({ exit_code: 0, stdout: `export GH_TOKEN='${GH}'`, nested: [{ s: GH }], n: 3 });
  assert.deepEqual(out, { exit_code: 0, stdout: "export GH_TOKEN='[redacted:GH_TOKEN]'", nested: [{ s: "[redacted:GH_TOKEN]" }], n: 3 });
});

test("what a coordinator reads of a tool result carries no secret flotilla knows", () => {
  rememberSecret("COLDSTORE_AWS_SECRET_ACCESS_KEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");
  const text = coordinatorText({ exit_code: 0, stdout: "COLDSTORE_AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n", stderr: "" });
  assert.equal(text.includes("wJalrXUtnFEMI"), false);
  assert.match(text, /\[redacted:COLDSTORE_AWS_SECRET_ACCESS_KEY\]/);
  assert.equal(coordinatorText("plain words"), "plain words");
});

test("a boat's relay message is redacted before it wakes a coordinator", () => {
  rememberSecret("LINEAR_API_KEY", "linear-secret-value-0001");
  const text = relayWakeText([{ from: "boat-a", text: "my key is linear-secret-value-0001" } as any]);
  assert.equal(text.includes("linear-secret-value-0001"), false);
  assert.match(text, /\[redacted:LINEAR_API_KEY\]/);
});

test("logLine writes one redacted, timestamped line", () => {
  rememberSecret("BOAT_API_KEY", "boat_live_key_0123456789");
  const lines: string[] = [];
  logLine("launch x failed: Bearer boat_live_key_0123456789 refused", (s) => lines.push(s));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T[\d:.]+Z launch x failed: Bearer \[redacted:BOAT_API_KEY\] refused\n$/);
});

test("a fleet remembers the account secrets and env-file secrets it reads, and its Boat key", () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-redact-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "export PACK_SERVICE_TOKEN='pack-file-secret-42'\nPACK_REGION=eu-west-1-region\n");
  const config = defaultConfig();
  config.envFiles = [envFile];
  config.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "GH_TOKEN" } } };
  config.packs.work = { envFiles: [envFile] };
  const fleet = new Fleet(config, new BoatClient({ apiKey: "boat-key-unused" }), { GH_TOKEN: GH });
  fleet.accountEnv(["github"]);
  assert.equal(redact(`token ${GH}`), "token [redacted:GH_TOKEN]");

  process.env.FLOTILLA_TEST_BOAT_KEY = "boat_fleet_open_key_987654";
  try {
    const opened = Fleet.open({ ...config, boat: { ...config.boat, apiKey: { fromEnv: "FLOTILLA_TEST_BOAT_KEY" } } });
    assert.ok(opened);
  } finally {
    delete process.env.FLOTILLA_TEST_BOAT_KEY;
  }
  assert.equal(redact("boat_fleet_open_key_987654"), "[redacted:BOAT_API_KEY]");
  assert.equal(redact("pack-file-secret-42 eu-west-1-region"), "[redacted:PACK_SERVICE_TOKEN] eu-west-1-region");
});
