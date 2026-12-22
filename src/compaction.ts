import type { Config } from "./config.ts";
import { logLine } from "./redact.ts";

// Codex applies the percentage to the usable window, not the advertised context.
// Both Boat models have max_context_window 872,000 and effective_context_window_percent 95.
const CODEX_WINDOWS = new Map([
  ["gpt-6.3-astra", 828_400],
  ["gpt-6.2-sol", 828_400],
]);

export type CompactOptions = Pick<Config, "turnEndCompactTokens" | "hardCompactTokens">;
type CompactConfig = CompactOptions & Pick<Config, "autoCompactTokens">;

/** The same arguments on fleet_launch, fleet_compaction and the page's API. */
export interface CompactArgs {
  turn_end_compact_tokens?: number;
  hard_compact_tokens?: number;
}

export function compactOptions(args: CompactArgs): CompactOptions {
  return { turnEndCompactTokens: args.turn_end_compact_tokens, hardCompactTokens: args.hard_compact_tokens };
}

const keys = ["turnEndCompactTokens", "hardCompactTokens"] as const;

function invalidLimits(options: CompactOptions, live = false) {
  return keys.filter((key) => {
    const value = options[key];
    return value !== undefined && (!Number.isSafeInteger(value) || value < (live ? 1 : 0));
  });
}

function validate(options: CompactOptions, live = false) {
  const [key] = invalidLimits(options, live);
  if (key) throw new Error(`${key} must be a ${live ? "positive" : "non-negative"} whole number of tokens`);
}

// Launch previews and coordinator turns reuse the same config. Warn once, without logging its values.
const warned = new WeakMap<CompactConfig, string>();

function launchLimits(config: CompactConfig, overrides: CompactOptions) {
  validate(overrides);
  const invalid = invalidLimits(config);
  const fields = invalid.join(", ");
  if (fields && warned.get(config) !== fields) {
    logLine(`warning: ignoring ${fields} in config; each limit must be a non-negative whole number of tokens`);
    warned.set(config, fields);
  }
  const setting = (key: keyof CompactOptions) => overrides[key] ?? (invalid.includes(key) ? undefined : config[key]);
  const old = config.autoCompactTokens;
  const legacy = old === undefined ? undefined : Number.isSafeInteger(old) && old > 0 ? old : 0;
  return { turnEnd: setting("turnEndCompactTokens"), hard: setting("hardCompactTokens") ?? legacy, legacy };
}

/** Claude has one auto-compact window, not a separate end-of-turn trigger. */
export function claudeCompactEnv(config: CompactConfig, overrides: CompactOptions = {}): Record<string, string> {
  const hardCompactTokens = launchLimits(config, overrides).hard ?? 400_000;
  if (!hardCompactTokens) return {};
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(hardCompactTokens),
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
}

/** Safe to repeat on a new worker or cloud coordinator before the harness gets its first prompt. */
export function compactConfigScript(config: CompactConfig, harness: string, model?: string, overrides: CompactOptions = {}): string {
  if (harness === "claude") {
    const env = claudeCompactEnv(config, overrides);
    if (!env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) return "";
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
  const { turnEnd, hard, legacy } = launchLimits(config, overrides);
  if (harness !== "codex") return "";
  const percent = turnEnd === undefined && legacy !== undefined
    ? legacyPercent(model, legacy)
    : turnEndPercent(model, turnEnd ?? 199_000);
  return codexScript(hard ?? 255_000, percent);
}

/** A live edit must not reset an omitted limit to today's fleet defaults. */
export function liveCompactScript(options: CompactOptions, model?: string): string {
  validate(options, true);
  if (!options.turnEndCompactTokens && !options.hardCompactTokens) throw new Error("give at least one compaction limit");
  if (options.turnEndCompactTokens && !CODEX_WINDOWS.has(model ?? "")) {
    throw new Error(`unknown Codex window for ${model ?? "this model"}; set only the hard limit`);
  }
  return `set -e
python3 -I - <<'FLOTILLA_CODEX_CHECK'
${CODEX_SERVERS}
print(json.dumps(servers()))
FLOTILLA_CODEX_CHECK
${codexScript(options.hardCompactTokens, turnEndPercent(model, options.turnEndCompactTokens))}`;
}

function turnEndPercent(model?: string, tokens?: number): number | undefined {
  const window = CODEX_WINDOWS.get(model ?? "");
  return window && tokens ? Math.max(1, Math.min(100, Math.round((tokens / window) * 100))) : undefined;
}

// Existing autoCompactTokens configs used the advertised window, even rounding tiny limits to 0%.
function legacyPercent(model: string | undefined, tokens: number): number | undefined {
  return CODEX_WINDOWS.has(model ?? "") && tokens ? Math.min(100, Math.round((tokens / 1_050_000) * 100)) : undefined;
}

function codexScript(hardCompactTokens: number | undefined, percent: number | undefined): string {
  const limits = {
    ...(hardCompactTokens ? { model_auto_compact_token_limit: hardCompactTokens } : {}),
    ...(percent !== undefined ? { model_post_turn_compact_threshold_percent: percent } : {}),
  };
  if (!Object.keys(limits).length) return "";
  // Only the managed layer beats Boat's --config. Don't run user Python startup
  // code as root, or copy anything from the user's config into this file.
  return String.raw`sudo -n /usr/bin/python3 -I - <<'FLOTILLA_COMPACT'
import fcntl, os, re, tempfile, tomllib
from pathlib import Path

path = Path("/etc/codex/managed_config.toml")
path.parent.mkdir(parents=True, exist_ok=True)
# Lock a stable sibling, not the inode we replace. Two independent launchers
# can edit different limits on the same boat.
lock = path.with_name(".flotilla-compact.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX)
text = path.read_text() if path.exists() else ""
before = tomllib.loads(text)
limits = ${JSON.stringify(limits)}
if all(type(before.get(key)) is int and before[key] == value for key, value in limits.items()):
    raise SystemExit(0)
# Prepend missing keys above every table. An existing top-level assignment
# always precedes any table entry with the same name.
for key, value in limits.items():
    line = f"{key} = {value}"
    if key in before:
        pattern = rf"""(?m)^[ \t]*(?:{key}|"{key}"|'{key}')[ \t]*=[ \t]*[^\s#]+"""
        text = re.sub(pattern, line, text, count=1)
    else:
        text = line + "\n" + text
if tomllib.loads(text) != {**before, **limits}:
    raise ValueError("could not safely update Codex settings")
with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as tmp:
    tmp.write(text)
try:
    if path.exists():
        stat = path.stat()
        os.chown(tmp.name, stat.st_uid, stat.st_gid)
        os.chmod(tmp.name, stat.st_mode & 0o777)
    else:
        os.chmod(tmp.name, 0o644)
    os.replace(tmp.name, path)
finally:
    Path(tmp.name).unlink(missing_ok=True)
FLOTILLA_COMPACT`;
}

// Record the app-server(s) before the last idle check. Boat delivers prompts
// over stdin, so a read by Codex from *any* source during the round trip is
// reason to leave it alone. Never match shell command lines by substring.
const CODEX_SERVERS = String.raw`import os, select, signal
import json
from pathlib import Path

def identity(proc):
    # Linux stat field 22 is the process start time. "codex" has no spaces.
    stat = (proc / "stat").read_text().split()
    parent = proc.parent / stat[3]
    # Linux truncates ascii-agents-server's comm to 15 characters.
    if (parent / "comm").read_text().strip() != "ascii-agents-se":
        raise RuntimeError("cannot identify Boat's Codex app-server")
    chars = (proc / "io").read_text().splitlines()[0]
    if not chars.startswith("rchar:"):
        raise RuntimeError("cannot check Codex activity")
    return [int(proc.name), int(stat[21]), int(chars.split()[1])]

def servers():
    found = []
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            name = (proc / "comm").read_bytes().strip()
            if not name.startswith(b"codex") or proc.stat().st_uid != os.getuid():
                continue
            args = (proc / "cmdline").read_bytes().split(b"\0")
        except (FileNotFoundError, ProcessLookupError):
            continue
        if b"app-server" in args:
            if name != b"codex" or args[1:2] != [b"app-server"] or args[0].split(b"/")[-1] != b"codex":
                raise RuntimeError("unexpected Codex app-server arguments")
            found.append(identity(proc))
    return sorted(found)`;

// Signal only the exact, still-quiet Boat child. Pin its PID through exit;
// neither force a stop nor start a conversation just to reload settings.
export function stopCodexScript(snapshot: string): string {
  // Only interpolate numeric triples, never raw command output.
  let expected: unknown;
  try {
    expected = JSON.parse(snapshot);
  } catch {
    // Fail closed below without quoting the command output.
  }
  if (!Array.isArray(expected) || !expected.every((row) => Array.isArray(row) && row.length === 3 && row.every(Number.isSafeInteger))) {
    throw new Error("could not verify the Codex app-server snapshot");
  }
  return String.raw`python3 -I - <<'FLOTILLA_STOP_CODEX'
${CODEX_SERVERS}
expected = ${JSON.stringify(expected)}
if servers() != expected:
    raise RuntimeError("Codex activity changed; retry when idle")
for server in expected:
    pid = server[0]
    fd = os.pidfd_open(pid)
    try:
        if identity(Path("/proc") / str(pid)) != server:
            raise RuntimeError("Codex activity changed; retry when idle")
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        if not select.select([fd], [], [], 10)[0]:
            raise TimeoutError("Codex app-server did not stop")
    finally:
        os.close(fd)
FLOTILLA_STOP_CODEX`;
}
