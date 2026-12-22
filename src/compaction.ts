import type { Config } from "./config.ts";

// Codex applies whole percentages to 95% of the 872k context on these Boat images.
const CODEX_WINDOWS = new Map([
  ["gpt-6.3-astra", 828_400],
  ["gpt-6.2-sol", 828_400],
]);

export type CompactOverrides = Pick<Config, "turnEndCompactTokens" | "hardCompactTokens">;
type Settings = CompactOverrides & Pick<Config, "autoCompactTokens">;

export function compactLimits(config: Settings, overrides: CompactOverrides = {}): Required<CompactOverrides> {
  const legacy = config.autoCompactTokens;
  const limit = (key: keyof CompactOverrides, fallback: number) => {
    const value = overrides[key] !== undefined ? overrides[key] : config[key] !== undefined ? config[key] : legacy ?? fallback;
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${key} must be a non-negative integer token count`);
    return value;
  };
  return { turnEndCompactTokens: limit("turnEndCompactTokens", 315_000), hardCompactTokens: limit("hardCompactTokens", 400_000) };
}

/** The SDK coordinator loads no user settings, so give it the same defaults as a Claude boat. */
export function claudeCompactEnv(config: Settings): Record<string, string> {
  const { hardCompactTokens } = compactLimits(config);
  if (!hardCompactTokens) return {};
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(hardCompactTokens),
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
}

/** Safe to repeat on a new worker or cloud coordinator before the harness gets its first prompt. */
export function compactConfigScript(config: Settings, harness: string, model?: string, live = false): string {
  const { turnEndCompactTokens, hardCompactTokens } = compactLimits(config);
  if (harness === "claude") {
    if (!hardCompactTokens) return "";
    const env = live ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(hardCompactTokens) } : claudeCompactEnv(config);
    return String.raw`python3 - <<'FLOTILLA_COMPACT'
import json
from pathlib import Path

path = Path.home() / ".claude/settings.json"
path.parent.mkdir(parents=True, exist_ok=True)
text = path.read_text() if path.exists() else ""
settings = json.loads(text) if text.strip() else {}
settings.setdefault("env", {}).update(${JSON.stringify(env)})
path.write_text(json.dumps(settings, indent=2) + "\n")
FLOTILLA_COMPACT`;
  }
  if (harness !== "codex") return "";
  const window = CODEX_WINDOWS.get(model ?? "");
  const limits = {
    ...(hardCompactTokens ? { model_auto_compact_token_limit: hardCompactTokens } : {}),
    ...(window && turnEndCompactTokens
      ? { model_post_turn_compact_threshold_percent: Math.max(1, Math.min(100, Math.round(turnEndCompactTokens * 100 / window))) }
      : {}),
  };
  if (!Object.keys(limits).length) return "";

  // The system layer wins over Boat's --config. Don't load Python modules from the workspace as root.
  return String.raw`sudo -n /usr/bin/python3 -I - <<'FLOTILLA_COMPACT'
import os, re, tempfile, tomllib
from pathlib import Path

path = Path("/etc/codex/managed_config.toml")
path.parent.mkdir(parents=True, exist_ok=True)
if path.is_symlink():
    raise ValueError("refusing to replace linked Codex settings")
text = path.read_text() if path.exists() else ""
before = tomllib.loads(text)
limits = ${JSON.stringify(limits)}
# Update only top-level settings; a profile can contain the very same key.
for key, value in limits.items():
    line = f"{key} = {value}"
    if key in before:
        pattern = rf"""(?m)^[ \t]*(?:{key}|"{key}"|'{key}')[ \t]*=[ \t]*[^\s#]+"""
        text = re.sub(pattern, line, text, count=1)
    else:
        text = line + "\n" + text
if tomllib.loads(text) != {**before, **limits}:
    raise ValueError("could not safely update Codex settings")
with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
    tmp = Path(f.name)
    try:
        f.write(text)
        f.flush()
        if path.exists():
            info = path.stat()
            os.fchown(f.fileno(), info.st_uid, info.st_gid)
            tmp.chmod(info.st_mode & 0o777)
        else:
            tmp.chmod(0o644)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)
FLOTILLA_COMPACT`;
}

/** A live edit is a patch: never reset the boat's other limit to the launcher's defaults. */
export function compactUpdateScript(changes: CompactOverrides, harness: string, model?: string): string {
  const limits = compactLimits({ autoCompactTokens: 0 }, changes);
  if (!limits.hardCompactTokens && !limits.turnEndCompactTokens) throw new Error("Specify a positive compaction limit");
  if (changes.turnEndCompactTokens === 0 || changes.hardCompactTokens === 0) throw new Error("Live compaction limits must be positive");
  if (limits.turnEndCompactTokens && (harness !== "codex" || !CODEX_WINDOWS.has(model ?? ""))) {
    throw new Error(`Turn-end compaction is not supported on ${harness} ${model ?? ""}`);
  }
  const script = compactConfigScript(limits, harness, model, true);
  if (!script) throw new Error(`Compaction is not supported on ${harness}`);
  return script;
}

// Clients need not share a machine. A prompt start invalidates any pending
// restart, and a restart holds this same boat-local lock through server exit.
const LOCK = `set -e
dir="$HOME/.flotilla/compaction"
mkdir -p "$dir"
exec 9>>"$dir/lock"
flock -x 9`;

export function promptAdmission(ticket: string) {
  return {
    enter: `${LOCK}
rm -f "$dir/restart"
touch "$dir/starting-${ticket}"`,
    leave: `${LOCK}
rm -f "$dir/starting-${ticket}"`,
  };
}

export function compactEdit(script: string, ticket?: string) {
  return `${LOCK}
set -- "$dir"/starting-*
[ ! -e "$1" ] || exit 75
${script}
${ticket ? `echo ${ticket} > "$dir/restart"` : ""}`;
}

export function restartCodex(ticket: string) {
  return `${LOCK}
[ "$(cat "$dir/restart")" = "${ticket}" ] || exit 75
rm -f "$dir/restart"
${STOP_CODEX_SERVER}`;
}

// Only Boat's direct Codex app-server children. A pidfd can't signal a reused PID.
// Boat starts a new server on the next prompt, resuming the same conversation.
const STOP_CODEX_SERVER = String.raw`python3 -I - <<'FLOTILLA_RELOAD'
import os, select, signal
from pathlib import Path

def argv(proc):
    return (proc / "cmdline").read_bytes().split(b"\0")

stopped_any = False
for proc in Path("/proc").glob("[0-9]*"):
    try:
        if (proc / "comm").read_bytes().strip() != b"codex":
            continue
        fd = os.pidfd_open(int(proc.name))
        try:
            args = argv(proc)
            if os.path.basename(args[0]) != b"codex" or args[1:2] != [b"app-server"]:
                continue
            parent = (proc / "stat").read_text().rsplit(")", 1)[1].split()[1]
            if os.path.basename(argv(proc.parent / parent)[0]) != b"ascii-agents-server":
                continue
            signal.pidfd_send_signal(fd, signal.SIGTERM)
            stopped_any = True
            stopped = select.poll()
            stopped.register(fd, select.POLLIN)
            if not stopped.poll(10000):
                raise TimeoutError("Codex app-server has not stopped")
        finally:
            os.close(fd)
    except (FileNotFoundError, ProcessLookupError):
        continue
print("stopped" if stopped_any else "absent")
FLOTILLA_RELOAD`;
