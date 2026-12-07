import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { macKeychain, linuxKeyring, windowsStore, type RunSync } from "../src/accounts.ts";
import { commandsIn, isTrustedCommand, resolveSecret, trustCommand, UntrustedCommandError } from "../src/env.ts";
import { trustCommandCommand } from "../src/setup.ts";

/** Runs `fn` with a fresh, empty trust file of its own. */
async function withTrustFile(fn: (path: string) => Promise<void> | void): Promise<void> {
  const before = process.env.FLOTILLA_TRUST_FILE;
  const path = join(mkdtempSync(join(tmpdir(), "flotilla-trust-")), "trusted-commands.json");
  process.env.FLOTILLA_TRUST_FILE = path;
  try {
    await fn(path);
  } finally {
    process.env.FLOTILLA_TRUST_FILE = before;
  }
}

const ok: RunSync = () => ({ status: 0, stdout: "encrypted", stderr: "" });

test("a fromCommand nobody approved does not run", () =>
  withTrustFile(() => {
    const marker = join(mkdtempSync(join(tmpdir(), "flotilla-ran-")), "ran");
    const command = `touch ${marker}; echo v`;
    assert.throws(() => resolveSecret({ fromCommand: command }, {}), (e: unknown) => {
      assert.ok(e instanceof UntrustedCommandError);
      assert.equal(e.command, command);
      assert.match(e.message, /flotilla trust-command/);
      assert.match(e.message, /config\.json is code/);
      return true;
    });
    assert.equal(existsSync(marker), false);
  }));

test("an approved command runs, and the approval lives in a 0600 file outside the config", () =>
  withTrustFile((path) => {
    trustCommand("echo approved");
    assert.equal(resolveSecret({ fromCommand: "echo approved" }, {}), "approved");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).commands, ["echo approved"]);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    // Approval is of the exact string.
    assert.throws(() => resolveSecret({ fromCommand: "echo approved; id" }, {}), UntrustedCommandError);
  }));

test("a trust file others can write is not believed", { skip: process.platform === "win32" }, () =>
  withTrustFile((path) => {
    writeFileSync(path, JSON.stringify({ commands: ["echo x"] }));
    chmodSync(path, 0o666);
    assert.throws(() => resolveSecret({ fromCommand: "echo x" }, {}), /chmod 600/);
  }));

test("the secret-store lookups flotilla writes itself run without an approval", () =>
  withTrustFile((path) => {
    const mac = macKeychain(ok).put("work", "OPENAI_API_KEY", "sk-x");
    const linux = linuxKeyring(ok).put("work", "OPENAI_API_KEY", "sk-x");
    const win = windowsStore(mkdtempSync(join(tmpdir(), "flotilla-win-")), ok).put("work", "OPENAI_API_KEY", "sk-x");
    for (const ref of [mac, linux, win]) {
      assert.ok("fromCommand" in ref);
      assert.equal(isTrustedCommand(ref.fromCommand), true, ref.fromCommand);
    }
    assert.equal(existsSync(path), false);
    // Look-alikes with something tacked on are not.
    assert.equal(isTrustedCommand("security find-generic-password -s flotilla:work:K -w; id"), false);
    assert.equal(isTrustedCommand("secret-tool lookup service flotilla account a variable K && id"), false);
    assert.equal(
      isTrustedCommand(`powershell -NoProfile -NonInteractive -Command "[Net.NetworkCredential]::new('', (ConvertTo-SecureString (Get-Content -Raw -LiteralPath 'x" & calc & "').Trim())).Password"`),
      false,
    );
  }));

test("commandsIn finds every fromCommand in a config", () => {
  const config = { boat: { apiKey: { fromCommand: "a" } }, accounts: { x: { env: { K: { fromCommand: "b" }, L: { fromEnv: "L" } } } }, list: [{ fromCommand: "a" }] };
  assert.deepEqual(commandsIn(config).sort(), ["a", "b"]);
});

test("trust-command approves a named command, forgets it with --delete, and asks for each one in the config", () =>
  withTrustFile(async () => {
    const out: string[] = [];
    const write = (s: string) => void out.push(s);
    await trustCommandCommand(["echo", "one"], {}, { write });
    assert.equal(isTrustedCommand("echo one"), true);
    await trustCommandCommand(["echo one"], { delete: true }, { write });
    assert.equal(isTrustedCommand("echo one"), false);

    const config = { accounts: { a: { env: { K: { fromCommand: "echo yes" } } }, b: { env: { K: { fromCommand: "echo no" } } } } };
    // Without a terminal it lists them and approves nothing.
    await assert.rejects(trustCommandCommand([], {}, { config: () => config, tty: false, write }), /trust-command/);
    assert.match(out.join("\n"), /echo yes[\s\S]*echo no/);
    assert.equal(isTrustedCommand("echo yes"), false);

    const answers = ["y", ""];
    await trustCommandCommand([], {}, { config: () => config, tty: true, ask: async () => answers.shift()!, write });
    assert.equal(isTrustedCommand("echo yes"), true);
    assert.equal(isTrustedCommand("echo no"), false);
  }));
