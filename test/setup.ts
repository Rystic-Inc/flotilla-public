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

/** Never run the privileged boat command or write the host's Codex settings. */
export function localCompactScript(command: string): string {
  if (!command.includes("model_auto_compact_token_limit") && !command.includes("model_post_turn_compact_threshold_percent")) return command;
  const managed = "/etc/codex/managed_config.toml";
  if (!command.includes(managed)) throw new Error("expected managed Codex configuration");
  const script = command.replace("sudo -n /usr/bin/python3 -I", "python3 -I").replace(managed, "managed_config.toml");
  if (script.includes("sudo") || script.includes("/etc/")) throw new Error("unsafe test command");
  return script;
}
