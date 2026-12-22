import type { CompactionSettings, Config } from "./config.ts";

// Codex applies the percentage to its usable window. Boat asks for 1,050,000;
// Codex caps both models at 872,000 and uses 95% of that (828,400).
const CODEX_WINDOWS = new Map([
  ["gpt-6.3-astra", 828_400],
  ["gpt-6.2-sol", 828_400],
]);

export interface CompactArgs {
  turn_end_compact_tokens?: number;
  hard_compact_tokens?: number;
}

export function compactOptions(args: CompactArgs): CompactionSettings {
  return { turnEndCompactTokens: args.turn_end_compact_tokens, hardCompactTokens: args.hard_compact_tokens };
}

function checkTokens(tokens: number, positive = false): number {
  if (!Number.isSafeInteger(tokens) || tokens < (positive ? 1 : 0)) {
    throw new Error(`compaction tokens must be a ${positive ? "positive" : "non-negative"} safe integer`);
  }
  return tokens;
}

function limit(config: Config, overrides: CompactionSettings, key: keyof CompactionSettings) {
  const { autoCompactTokens: old } = config;
  // An invalid legacy setting used to opt out, just like zero.
  const legacy = old === undefined ? undefined : Number.isSafeInteger(old) && old > 0 ? old : 0;
  const fallback = key === "hardCompactTokens" ? 400_000 : 315_000;
  const fromConfig = config[key] === undefined ? legacy ?? fallback : config[key];
  return checkTokens(overrides[key] === undefined ? fromConfig : overrides[key]);
}

/** Claude Code has one auto-compact window, not a separate post-turn trigger. */
export function claudeCompactEnv(config: Config, overrides: CompactionSettings = {}): Record<string, string> {
  const hardCompactTokens = limit(config, overrides, "hardCompactTokens");
  if (!hardCompactTokens) return {};
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(hardCompactTokens),
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
}

/** Safe to repeat on a new worker or cloud coordinator before the harness gets its first prompt. */
export function compactConfigScript(config: Config, harness: string, model?: string, overrides: CompactionSettings = {}): string {
  if (harness === "codex") {
    return codexScript({
      turnEndCompactTokens: limit(config, overrides, "turnEndCompactTokens"),
      hardCompactTokens: limit(config, overrides, "hardCompactTokens"),
    }, model);
  }
  if (harness !== "claude") return "";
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

/** A live edit is a patch, not a fresh application of the launch defaults. */
export function compactUpdateScript(settings: CompactionSettings, model?: string): string {
  const { turnEndCompactTokens, hardCompactTokens } = settings;
  if (turnEndCompactTokens === undefined && hardCompactTokens === undefined) throw new Error("specify at least one compaction limit");
  if (hardCompactTokens !== undefined) checkTokens(hardCompactTokens, true);
  if (turnEndCompactTokens !== undefined) {
    checkTokens(turnEndCompactTokens, true);
    if (!CODEX_WINDOWS.has(model ?? "")) throw new Error(`unknown Codex window for ${model ?? "this model"}; change only the hard limit`);
  }
  return codexScript(settings, model);
}

function codexScript({ turnEndCompactTokens: target, hardCompactTokens: hard }: CompactionSettings, model?: string): string {
  const window = CODEX_WINDOWS.get(model ?? "");
  const limits = {
    ...(hard ? { model_auto_compact_token_limit: hard } : {}),
    // Zero percent disables the trigger; a positive target should never round to zero.
    ...(window && target ? { model_post_turn_compact_threshold_percent: Math.max(1, Math.min(100, Math.round((target / window) * 100))) } : {}),
  };
  if (!Object.keys(limits).length) return "";
  // Managed config takes precedence even over Boat's --config argument. Merge
  // there, without rewriting the user's settings or exposing partial TOML.
  return String.raw`sudo -n python3 -I - /etc/codex/managed_config.toml <<'FLOTILLA_COMPACT'
import fcntl, os, re, sys, tempfile, tomllib
from pathlib import Path

path = Path(sys.argv[1])
path.parent.mkdir(parents=True, exist_ok=True)
fcntl.flock(os.open(path.parent, os.O_RDONLY), fcntl.LOCK_EX)
if path.is_symlink():
    raise ValueError("refusing to replace a managed config symlink")
existing = path.stat() if path.exists() else None
text = path.read_text() if existing else ""
before = tomllib.loads(text)
limits = ${JSON.stringify(limits)}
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
with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
    temp = Path(f.name)
    try:
        f.write(text)
        f.flush()
        if existing:
            os.fchown(f.fileno(), existing.st_uid, existing.st_gid)
        temp.chmod(existing.st_mode & 0o777 if existing else 0o644)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)
FLOTILLA_COMPACT`;
}

// Boat uses stdio, where Codex doesn't enable its daemon shutdown drain. Record
// each server's PID, start time and bytes read before the last idle check. If
// another client started a server or submitted input in the meantime, refuse
// the reload. A pidfd keeps a recycled PID from receiving the signal.
export function codexServersScript(snapshot?: string): string {
  if (snapshot !== undefined && !/^(none|\d+:\d+:\d+(,\d+:\d+:\d+)*)$/.test(snapshot)) {
    throw new Error("could not verify the Codex app-server list");
  }
  const action = snapshot === undefined ? "print(state)" : String.raw`
if state != "${snapshot}":
    raise RuntimeError("Codex activity changed")
for fd in servers.values():
    try:
        signal.pidfd_send_signal(fd, signal.SIGTERM)
    except ProcessLookupError:
        pass
for fd in servers.values():
    if not select.select([fd], [], [], 10)[0]:
        raise RuntimeError("Codex app-server has not stopped")`;
  return String.raw`python3 -I - <<'FLOTILLA_SERVERS' || exit 1
import os, select, signal
from pathlib import Path

proc = Path("/proc")
candidates = []
unknown = False
for p in proc.glob("[0-9]*"):
    try:
        if p.stat().st_uid != os.getuid() or (p / "comm").read_text().strip() != "codex":
            continue
        fd = os.pidfd_open(int(p.name))
        args = (p / "cmdline").read_bytes().split(b"\0")
        if b"app-server" not in args:
            continue
        stat = (p / "stat").read_text().rsplit(") ", 1)[1].split()
        parent = (proc / stat[1] / "cmdline").read_bytes().split(b"\0")[0]
        if Path(os.fsdecode(parent)).name not in ("ascii-agents-server", "ascii-agents-server-linux-x64", "boat-agents-server"):
            unknown = True
            continue
        if Path(os.fsdecode(args[0])).name != "codex" or args[1] != b"app-server":
            raise RuntimeError("unrecognized Codex invocation")
        candidates.append((p, stat[19], fd))
    except (FileNotFoundError, ProcessLookupError):
        pass  # already stopped
if unknown and not candidates:
    raise RuntimeError("cannot identify Boat's Codex app-server")
# Sample last, not during the process scan.
servers = {}
for p, started, fd in candidates:
    read = next(line.split()[1] for line in (p / "io").read_text().splitlines() if line.startswith("rchar:"))
    servers[f"{p.name}:{started}:{read}"] = fd
state = ",".join(sorted(servers)) or "none"
${action}
FLOTILLA_SERVERS`;
}
