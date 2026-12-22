// Loaded before every test file (`node --test --import ./test/setup.ts`): the
// run writes its audit entries to a temporary directory, never to the person's.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FLOTILLA_AUDIT_DIR ??= mkdtempSync(join(tmpdir(), "flotilla-test-audit-"));
process.env.FLOTILLA_WORK ??= join(mkdtempSync(join(tmpdir(), "flotilla-test-work-")), "work.json");
process.env.FLOTILLA_OPEN ??= join(mkdtempSync(join(tmpdir(), "flotilla-test-open-")), "open.json");
// Who sent each boat's prompts and steers, as the fleet notes it.
process.env.FLOTILLA_SENDERS ??= mkdtempSync(join(tmpdir(), "flotilla-test-senders-"));
// The relay state and the ids of the relay agents a test registers (kept beside it) stay out of the person's config.
process.env.FLOTILLA_RELAY_STATE ??= join(mkdtempSync(join(tmpdir(), "flotilla-test-relay-")), "relay.json");

// No test reaches a git remote or GitHub from a launch: a commit's place is unknown and no GitHub token
// is limited. Imported only now, so the paths above are set before flotilla's modules read them.
const { fleetDefaults } = await import("../src/fleet.ts");
fleetDefaults.commitCheck = async () => "unknown";
fleetDefaults.githubReach = async () => ({ why: "was not checked (tests never ask GitHub)" });

/** Never run privileged commands, touch the real managed file or stop a server in tests. */
export function tempCompactScript(script: string, file: string): string {
  const local = script.replace("sudo -n /usr/bin/python3 -I", "python3 -I").replaceAll("/etc/codex/managed_config.toml", file);
  if (/sudo|\/etc\/codex|\/proc|SIGTERM/.test(local)) throw new Error("unsafe compaction test");
  return local;
}
