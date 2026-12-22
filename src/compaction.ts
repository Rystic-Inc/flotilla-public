import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { withFileLock } from "./file-lock.ts";

export type CompactOptions = Pick<Config, "postTurnCompactTokens" | "hardCompactTokens">;

export type CompactionResult = CompactOptions & { boat: string; harness: string; codexServer?: "stopped" | "not-running" };

// CLI, MCP and page may be separate processes in the same home. Reserve a sandbox
// across the async submission or reload, not for the duration of the turn itself.
export function reserveCodex(dir: string, id: string): () => void {
  const path = join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.admission`);
  const locked = (change: () => void) => withFileLock(path, "Codex submissions", change);
  locked(() => {
    if (existsSync(path)) {
      const pid = Number(readFileSync(path, "utf8"));
      let active = Number.isSafeInteger(pid) && pid > 0;
      if (active) {
        try {
          process.kill(pid, 0); // Existence check only. A crashed client leaves no permanent lock.
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
          active = false;
        }
      }
      if (active) throw new Error("boat must be idle: a prompt or compaction update is in progress");
    }
    writeFileSync(path, String(process.pid), { mode: 0o600 });
  });
  return () => locked(() => unlinkSync(path));
}

// Codex applies percentages to the working window (95% of 872,000), not the advertised context.
const CODEX_WINDOWS = new Map([
  ["gpt-6.3-astra", 828_400],
  ["gpt-6.2-sol", 828_400],
]);

function validate(options: CompactOptions, allowZero = false) {
  for (const key of ["postTurnCompactTokens", "hardCompactTokens"] as const) {
    const n = options[key];
    if (n !== undefined && (!Number.isSafeInteger(n) || n < (allowZero ? 0 : 1))) {
      throw new Error(`${key} must be a ${allowZero ? "nonnegative" : "positive"} integer`);
    }
  }
}

function validateOverrides(options: CompactOptions, harness: string, model?: string) {
  validate(options);
  if (options.postTurnCompactTokens !== undefined) {
    const window = harness === "codex" && CODEX_WINDOWS.get(model ?? "");
    if (!window) throw new Error(`no post-turn compaction setting for ${harness} ${model ?? ""}`);
    if (options.postTurnCompactTokens < window / 100 || options.postTurnCompactTokens > window) {
      throw new Error(`postTurnCompactTokens must be between ${window / 100} and ${window} for ${model}`);
    }
  }
  if (options.hardCompactTokens !== undefined) {
    if (harness === "claude" && options.hardCompactTokens < 100_000) throw new Error("Claude requires hardCompactTokens of at least 100000");
    if (harness !== "claude" && harness !== "codex") throw new Error(`no hard compaction setting for ${harness}`);
  }
}

function defaults(config: Config): Required<CompactOptions> {
  const old = config.autoCompactTokens;
  const legacy = old === undefined ? undefined : Number.isSafeInteger(old) && old > 0 ? old : 0;
  const limits = {
    postTurnCompactTokens: config.postTurnCompactTokens ?? legacy ?? 315_000,
    hardCompactTokens: config.hardCompactTokens ?? legacy ?? 400_000,
  };
  validate(limits, true);
  return limits;
}

/** The SDK coordinator loads no user settings, so give it the same defaults as a Claude boat. */
export function claudeCompactEnv(config: Config): Record<string, string> {
  return claudeEnv(defaults(config).hardCompactTokens);
}

function claudeEnv(tokens: number): Record<string, string> {
  if (!tokens) return {};
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(tokens),
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
}

/** Launches inherit each limit separately. A live edit must instead leave omitted keys untouched. */
export function compactConfigScript(config: Config, harness: string, model?: string, options: CompactOptions = {}): string {
  validateOverrides(options, harness, model);
  const limits = defaults(config);
  return editScript(harness, model, {
    postTurnCompactTokens: options.postTurnCompactTokens ?? limits.postTurnCompactTokens,
    hardCompactTokens: options.hardCompactTokens ?? limits.hardCompactTokens,
  });
}

export function compactPatchScript(harness: string, model: string | undefined, options: CompactOptions): string {
  validateOverrides(options, harness, model);
  const script = editScript(harness, model, options, true);
  if (!script) throw new Error(`supply a compaction limit supported by ${harness}`);
  return script;
}

function editScript(harness: string, model: string | undefined, { hardCompactTokens, postTurnCompactTokens }: CompactOptions, live = false): string {
  if (harness === "claude" && hardCompactTokens) {
    const env = live ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(hardCompactTokens) } : claudeEnv(hardCompactTokens);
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
  const limits: Record<string, number> = {};
  if (hardCompactTokens) limits.model_auto_compact_token_limit = hardCompactTokens;
  if (window && postTurnCompactTokens) {
    limits.model_post_turn_compact_threshold_percent = Math.max(1, Math.min(100, Math.round((postTurnCompactTokens / window) * 100)));
  }
  if (!Object.keys(limits).length) return "";
  // Managed settings outrank the image's --config arguments. Never run user Python startup code as root.
  return String.raw`sudo -n /usr/bin/python3 -I -S - <<'FLOTILLA_COMPACT'
import os, re, stat, tempfile, tomllib
from pathlib import Path

path = Path("/etc/codex/managed_config.toml")
path.parent.mkdir(parents=True, exist_ok=True)
if path.is_symlink():
    raise ValueError("refusing to replace a symlink")
metadata = path.stat() if path.exists() else None
text = path.read_text() if metadata else ""
before = tomllib.loads(text)
limits = ${JSON.stringify(limits)}
# Prepend missing keys above every table. Keep unrelated settings and comments.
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
    try:
        tmp.write(text)
        tmp.flush()
        if metadata:
            os.fchown(tmp.fileno(), metadata.st_uid, metadata.st_gid)
        os.fchmod(tmp.fileno(), stat.S_IMODE(metadata.st_mode) if metadata else 0o644)
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
FLOTILLA_COMPACT`;
}

// Boat starts the server again on the next prompt. Match only its own child, not a
// standalone Codex or review session. A pidfd cannot signal a recycled PID.
export const stopCodexServer = String.raw`python3 -I - <<'FLOTILLA_STOP_CODEX'
import os, pwd, select, signal
from pathlib import Path

uid = pwd.getpwnam("user").pw_uid
target = None
for proc in Path("/proc").glob("[0-9]*"):
    try:
        if proc.stat().st_uid != uid or (proc / "cmdline").read_bytes().split(b"\0")[1:2] != [b"app-server"]:
            continue
        fd = os.pidfd_open(int(proc.name))
        try:
            args = (proc / "cmdline").read_bytes().split(b"\0")
            if proc.stat().st_uid != uid or args[1:2] != [b"app-server"] or (proc / "exe").readlink().name != "codex":
                continue
            parent = (proc / "status").read_text().split("PPid:", 1)[1].split()[0]
            if (proc.parent / parent / "exe").readlink().name != "ascii-agents-server":
                continue
            if target is not None:
                raise RuntimeError("ambiguous Codex app-server")
            target = fd
        finally:
            if fd != target:
                os.close(fd)
    except (FileNotFoundError, ProcessLookupError):
        continue

if target is None:
    print("not-running")
else:
    fd = target
    signal.pidfd_send_signal(fd, signal.SIGTERM)
    if not select.select([fd], [], [], 10)[0]:
        raise TimeoutError("Codex app-server did not stop")
    print("stopped")
FLOTILLA_STOP_CODEX`;
