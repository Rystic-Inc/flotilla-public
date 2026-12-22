import { z } from "zod";
import type { CompactionOptions, Config } from "./config.ts";

// Codex's working window (max_context_window × effective_context_window_percent),
// not the API's advertised context length. Both entries use 872,000 × 95%.
const CODEX_WINDOWS = new Map([
  ["gpt-6.3-astra", 828_400],
  ["gpt-6.2-sol", 828_400],
]);

export const compactArgs = z.object({
  turn_end_compact_tokens: z.number().int().nonnegative().optional().describe("Codex turn-end target in tokens"),
  hard_compact_tokens: z.number().int().nonnegative().optional().describe("Codex in-turn limit or Claude Code window in tokens"),
});
export type CompactArgs = z.infer<typeof compactArgs>;

export function compactOverrides(input: unknown): CompactionOptions {
  const args = compactArgs.parse(input);
  return {
    turnEndCompactTokens: args.turn_end_compact_tokens,
    hardCompactTokens: args.hard_compact_tokens,
  };
}

function tokens(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer in tokens`);
  return value;
}

function limits(config: Config, overrides: CompactionOptions = {}) {
  const { autoCompactTokens: legacy } = config;
  return {
    turnEndCompactTokens: tokens(overrides.turnEndCompactTokens ?? config.turnEndCompactTokens ?? legacy ?? 315_000, "turnEndCompactTokens"),
    hardCompactTokens: tokens(overrides.hardCompactTokens ?? config.hardCompactTokens ?? legacy ?? 400_000, "hardCompactTokens"),
  };
}

function claudeEnv(hard: number) {
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(hard),
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
}

/** The SDK coordinator loads no user settings, so give it the same defaults as a Claude boat. */
export function claudeCompactEnv(config: Config): Record<string, string> {
  const { hardCompactTokens } = limits(config);
  return hardCompactTokens ? claudeEnv(hardCompactTokens) : {};
}

/** Safe to repeat before the first prompt. Overrides apply to this boat, not to boats it launches. */
export function compactConfigScript(config: Config, harness: string, model?: string, overrides?: CompactionOptions): string {
  return editScript(limits(config, overrides), harness, model, true);
}

/** On a live boat, never replace an omitted setting with this machine's default. */
export function compactUpdate(options: CompactionOptions, harness: string, model?: string) {
  const { turnEndCompactTokens, hardCompactTokens } = options;
  for (const value of [turnEndCompactTokens, hardCompactTokens]) {
    if (value !== undefined && !tokens(value, "compaction limit")) throw new Error("Live limits must be positive token counts");
  }
  const applied = {
    ...(harness === "codex" && CODEX_WINDOWS.has(model ?? "") && turnEndCompactTokens ? { turnEndCompactTokens } : {}),
    ...((harness === "codex" || harness === "claude") && hardCompactTokens ? { hardCompactTokens } : {}),
  };
  const script = editScript(applied, harness, model, false);
  if (!script) throw new Error(`No applicable compaction limit for ${harness} ${model ?? ""}; specify a supported limit`);
  return { applied, script };
}

function editScript({ hardCompactTokens: hard, turnEndCompactTokens: end }: CompactionOptions, harness: string, model: string | undefined, launch: boolean): string {
  if (harness === "claude" && hard) {
    if (hard < 100_000) throw new Error("Claude Code requires a compaction window of at least 100000 tokens");
    const env = launch ? claudeEnv(hard) : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(hard) };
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
  const values = {
    ...(hard ? { model_auto_compact_token_limit: hard } : {}),
    ...(window && end ? { model_post_turn_compact_threshold_percent: Math.max(1, Math.min(100, Math.round((end / window) * 100))) } : {}),
  };
  if (!Object.keys(values).length) return "";
  // Managed settings outrank Boat's --config. Never run the user's Python startup or read user TOML as root.
  return String.raw`sudo -n /usr/bin/python3 -I - <<'FLOTILLA_COMPACT'
import os, re, stat, tempfile, tomllib
from pathlib import Path

path = Path("/etc/codex/managed_config.toml")
path.parent.mkdir(parents=True, exist_ok=True)
if path.is_symlink():
    raise ValueError("expected a regular managed config file")
old = path.stat() if path.exists() else None
text = path.read_text() if old else ""
before = tomllib.loads(text)
limits = ${JSON.stringify(values)}
# Only top-level assignments may change, never profile settings or other tables.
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
    try:
        tmp.write(text)
        tmp.flush()
        if old:
            os.fchown(tmp.fileno(), old.st_uid, old.st_gid)
        os.fchmod(tmp.fileno(), stat.S_IMODE(old.st_mode) if old else 0o644)
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
FLOTILLA_COMPACT`;
}

// Stop only Boat's own app-server, not a user's codex exec or a second, unrelated server.
// A pidfd cannot be redirected to a new process if the server exits during inspection.
export const stopCodexServer = String.raw`python3 -I - <<'FLOTILLA_RELOAD'
import os, select, signal
from pathlib import Path

proc = Path("/proc")
for p in proc.glob("[0-9]*"):
    try:
        if p.stat().st_uid != os.getuid() or (p / "comm").read_text().strip() != "codex":
            continue
        fd = os.pidfd_open(int(p.name))
        try:
            args = (p / "cmdline").read_bytes().split(b"\0")
            command = args[1:]
            while command and command[0] in (b"--config", b"-c"):
                command = command[2:]
            if os.path.basename(args[0]) != b"codex" or command[:1] != [b"app-server"]:
                continue
            parent = proc / (p / "stat").read_text().split()[3]
            if os.path.basename((parent / "cmdline").read_bytes().split(b"\0")[0]) != b"ascii-agents-server":
                continue
            signal.pidfd_send_signal(fd, signal.SIGTERM)
            wait = select.poll()
            wait.register(fd, select.POLLIN)
            if not wait.poll(10000):
                raise TimeoutError("Codex app-server did not stop")
        finally:
            os.close(fd)
    except (FileNotFoundError, ProcessLookupError):
        continue
FLOTILLA_RELOAD`;
