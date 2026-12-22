import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

/** Exercise the real TOML edit without sudo or access to the machine's Codex configuration. */
export function editManaged(home: string, command: string) {
  const prefix = "sudo -n python3 -I - <<'FLOTILLA_COMPACT'\n";
  assert.ok(command.startsWith(prefix), "the managed file needs a privileged edit");
  assert.ok(command.endsWith("\nFLOTILLA_COMPACT"));
  assert.ok(command.includes("/etc/codex/managed_config.toml"));
  const python = command.slice(prefix.length, -"\nFLOTILLA_COMPACT".length).replaceAll("/etc/codex/", "./codex/");
  return execFileSync("python3", ["-I", "-c", python], { cwd: home, encoding: "utf8", stdio: "pipe" });
}
