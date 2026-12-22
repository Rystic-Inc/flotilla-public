import type { Config } from "./config.ts";

export type CompactOptions = Pick<Config, "postTurnCompactTokens" | "hardCompactTokens">;

// Boat requests 1,050,000. Codex caps it at the model's maximum and uses the effective percentage.
const CODEX_WINDOWS = new Map([
  ["gpt-6.3-astra", 872_000 * 0.95],
  ["gpt-6.2-sol", 872_000 * 0.95],
]);

export function compactLimits(config: Config, overrides: CompactOptions = {}): CompactOptions {
  const old = config.autoCompactTokens;
  const legacy = old === undefined || (Number.isSafeInteger(old) && old > 0) ? old : 0;
  const limits = {
    postTurnCompactTokens: overrides.postTurnCompactTokens ?? config.postTurnCompactTokens ?? legacy ?? 315_000,
    hardCompactTokens: overrides.hardCompactTokens ?? config.hardCompactTokens ?? legacy ?? 400_000,
  };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${key} must be a non-negative integer number of tokens`);
  }
  return limits;
}

/** Claude has one auto-compact window, not a separate end-of-turn trigger. */
export function claudeCompactEnv(config: Config, overrides?: CompactOptions): Record<string, string> {
  const { hardCompactTokens } = compactLimits(config, overrides);
  if (!hardCompactTokens) return {};
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.max(100_000, hardCompactTokens)),
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
}

/** Safe to repeat on a new worker or cloud coordinator before the harness gets its first prompt. */
export function compactConfigScript(config: Config, harness: string, model?: string, overrides?: CompactOptions): string {
  if (harness === "claude") {
    const env = claudeCompactEnv(config, overrides);
    if (!Object.keys(env).length) return "";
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
  return codexEdit(model, compactLimits(config, overrides));
}

// Managed settings outrank even Boat's --config. Never replace other policy or expose a partial file.
function codexEdit(model: string | undefined, { postTurnCompactTokens, hardCompactTokens }: CompactOptions): string {
  const window = CODEX_WINDOWS.get(model ?? "");
  const limits = {
    ...(hardCompactTokens ? { model_auto_compact_token_limit: hardCompactTokens } : {}),
    ...(window && postTurnCompactTokens ? {
      model_post_turn_compact_threshold_percent: Math.max(1, Math.min(100, Math.round(postTurnCompactTokens * 100 / window))),
    } : {}),
  };
  if (!Object.keys(limits).length) return "";
  return String.raw`sudo -n python3 -I - <<'FLOTILLA_COMPACT'
import fcntl, os, re, stat, tempfile, tomllib
from pathlib import Path

path = Path("/etc/codex/managed_config.toml")
path.parent.mkdir(parents=True, exist_ok=True)
if path.is_symlink() or path.parent.is_symlink():
    raise ValueError("unexpected Codex settings symlink")
# Lock the directory, not the inode replaced at the end of the edit.
lock = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
fcntl.flock(lock, fcntl.LOCK_EX)
original = path.stat() if path.exists() else None
text = path.read_text() if original else ""
before = tomllib.loads(text)
limits = ${JSON.stringify(limits)}
# Top-level assignments precede table entries of the same name.
for key, value in limits.items():
    line = f"{key} = {value}"
    if key in before:
        pattern = rf"""(?m)^[ \t]*(?:{key}|"{key}"|'{key}')[ \t]*=[ \t]*[^\s#]+"""
        text = re.sub(pattern, line, text, count=1)
    else:
        text = line + "\n" + text
if tomllib.loads(text) != {**before, **limits}:
    raise ValueError("could not safely update Codex settings")
with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
    tmp.write(text)
try:
    if original:
        os.chown(tmp.name, original.st_uid, original.st_gid)
    os.chmod(tmp.name, stat.S_IMODE(original.st_mode) if original else 0o644)
    os.replace(tmp.name, path)
finally:
    Path(tmp.name).unlink(missing_ok=True)
FLOTILLA_COMPACT`;
}

// A live edit patches only the requested keys, even on a boat launched with overrides.
export function liveCompactScript(model: string | undefined, changes: CompactOptions): string {
  const { postTurnCompactTokens, hardCompactTokens } = changes;
  if (postTurnCompactTokens === undefined && hardCompactTokens === undefined) throw new Error("give at least one compaction limit");
  for (const n of [postTurnCompactTokens, hardCompactTokens]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0)) throw new Error("give a positive integer number of tokens");
  }
  if (postTurnCompactTokens && !CODEX_WINDOWS.has(model ?? "")) throw new Error("unknown Codex working window; give only a hard limit");
  return `set -e\n${codexEdit(model, changes)}\n${serverScript()}`;
}

// Snapshot Boat's server across the final idle check. A new PID or new input (including
// a prompt from another client) invalidates the check. Never signal a user's own Codex.
export function serverScript(stamp?: string): string {
  if (stamp !== undefined && !/^\d+:\d+:\d+$/.test(stamp)) throw new Error("could not identify Codex app-server for restart");
  return String.raw`python3 -I - <<'FLOTILLA_SERVER'
import fcntl, os, select, signal, time
from pathlib import Path

proc = Path("/proc")
servers = []
for entry in proc.glob("[0-9]*"):
    try:
        if (entry / "comm").read_text().strip() != "codex":
            continue
        pid = int(entry.name)
        fd = os.pidfd_open(pid)
        args = (entry / "cmdline").read_bytes().split(b"\0")
        if args[0].split(b"/")[-1] != b"codex" or args[1:2] != [b"app-server"]:
            continue
        if args[2:4] != [b"--listen", b"stdio://"]:
            continue
        fields = (entry / "stat").read_text().split()
        if (proc / fields[3] / "comm").read_text().strip() != "ascii-agents-se":
            continue
        servers.append((pid, fd, fields[21], entry))
    except (FileNotFoundError, ProcessLookupError):
        continue
if len(servers) > 1:
    raise RuntimeError("ambiguous Codex app-server")
if not servers:
    print("none")
else:
    pid, fd, start, entry = servers[0]
    def fingerprint():
        read = (entry / "io").read_text().split()[1]
        return f"{pid}:{start}:{read}"
${stamp === undefined ? "    print(fingerprint())" : `    def check():
        if fingerprint() != "${stamp}":
            raise RuntimeError("Codex app-server changed or read new input")
    # Another restart must not resume this process during the check.
    lock = os.open(entry, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    check()
    # Close the read/signal race with other clients. Resume on every path,
    # including a prompt read as the process was stopping.
    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGHUP, signal.SIGINT})
    try:
        signal.pidfd_send_signal(fd, signal.SIGSTOP)
        time.sleep(0.01)
        tasks = list((entry / "task").iterdir())
        if not tasks or not all(b"State:\\tT " in (t / "status").read_bytes() for t in tasks):
            raise RuntimeError("could not pause Codex for the final input check")
        check()
        signal.pidfd_send_signal(fd, signal.SIGTERM)
    finally:
        signal.pidfd_send_signal(fd, signal.SIGCONT)
    exited = select.poll()
    exited.register(fd, select.POLLIN)
    if not exited.poll(10000):
        raise RuntimeError("Codex app-server did not stop")`}
FLOTILLA_SERVER`;
}
