import assert from "node:assert/strict";

/** Never edit the test host's managed config. Run only in a throwaway working directory. */
export function localCompactScript(script: string): string {
  assert.ok(!script.includes("SIGTERM"));
  const local = script.replace("sudo -n /usr/bin/python3 -I", "python3 -I")
    .replaceAll("/proc", "proc")
    .replaceAll("/etc/codex/managed_config.toml", "managed_config.toml");
  assert.doesNotMatch(local, /sudo|\/etc\//);
  return local;
}
