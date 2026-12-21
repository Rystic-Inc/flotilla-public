import type { Config } from "./config.ts";

// Boat overrides Codex's token limit on the command line, but not its post-turn threshold.
const CODEX_WINDOWS = new Map([
  ["gpt-6.3-astra", 1_050_000],
  ["gpt-6.2-sol", 1_050_000],
]);

function compactTokens({ autoCompactTokens = 400_000 }: Config): number {
  return Number.isSafeInteger(autoCompactTokens) && autoCompactTokens > 0 ? autoCompactTokens : 0;
}

/** The SDK coordinator loads no user settings, so give it the same defaults as a Claude boat. */
export function claudeCompactEnv(config: Config): Record<string, string> {
  const tokens = compactTokens(config);
  if (!tokens) return {};
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(tokens),
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
  };
}

/** Safe to repeat on a new worker or cloud coordinator before the harness gets its first prompt. */
export function compactConfigScript(config: Config, harness: string, model?: string): string {
  const tokens = compactTokens(config);
  if (!tokens) return "";
  if (harness === "claude") {
    return String.raw`python3 - <<'FLOTILLA_COMPACT'
import json
from pathlib import Path

path = Path.home() / ".claude/settings.json"
path.parent.mkdir(parents=True, exist_ok=True)
text = path.read_text() if path.exists() else ""
settings = json.loads(text) if text.strip() else {}
settings.setdefault("env", {}).update(${JSON.stringify(claudeCompactEnv(config))})
path.write_text(json.dumps(settings, indent=2) + "\n")
FLOTILLA_COMPACT`;
  }
  if (harness !== "codex") return "";
  const window = CODEX_WINDOWS.get(model ?? "");
  const limits = {
    model_auto_compact_token_limit: tokens,
    ...(window ? { model_post_turn_compact_threshold_percent: Math.min(100, Math.round((tokens / window) * 100)) } : {}),
  };
  return String.raw`python3 - <<'FLOTILLA_COMPACT'
import re, tomllib
from pathlib import Path

path = Path.home() / ".codex/config.toml"
path.parent.mkdir(parents=True, exist_ok=True)
text = path.read_text() if path.exists() else ""
before = tomllib.loads(text)
limits = ${JSON.stringify(limits)}
# Prepend missing keys above every table and Boat's managed block. An existing
# top-level assignment always precedes any table entry with the same name.
for key, value in limits.items():
    line = f"{key} = {value}"
    if key in before:
        pattern = rf"""(?m)^[ \t]*(?:{key}|"{key}"|'{key}')[ \t]*=[ \t]*[^\s#]+"""
        text = re.sub(pattern, line, text, count=1)
    else:
        text = line + "\n" + text
if tomllib.loads(text) != {**before, **limits}:
    raise ValueError("could not safely update Codex settings")
path.write_text(text)
FLOTILLA_COMPACT`;
}
