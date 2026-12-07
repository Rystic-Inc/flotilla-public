// Loaded before every test file (`node --test --import ./test/setup.ts`): the
// run writes its audit entries to a temporary directory, never to the person's,
// and approves `fromCommand`s in a temporary trust file, never the person's.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FLOTILLA_AUDIT_DIR ??= mkdtempSync(join(tmpdir(), "flotilla-test-audit-"));

if (!process.env.FLOTILLA_TRUST_FILE) {
  process.env.FLOTILLA_TRUST_FILE = join(mkdtempSync(join(tmpdir(), "flotilla-test-trust-")), "trusted-commands.json");
  // The fixtures' stand-in coordinator key.
  writeFileSync(process.env.FLOTILLA_TRUST_FILE, JSON.stringify({ commands: ["echo k"] }), { mode: 0o600 });
}
