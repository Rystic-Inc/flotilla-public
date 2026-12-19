// Token use: Boat meters proxied sandboxes directly (`/ai-usage`,
// `/sandboxes/{id}/ai-usage`); on-boat records are read only where Boat's
// proxy is off, and those numbers are labeled as estimates.
import type { AiUsageRow } from "../boat.ts";

/** Tokens one model used on one boat. New transcript rows exclude reads and writes from input. */
export interface ModelUsage {
  harness: string;
  model: string;
  requests: number;
  input: number;
  cacheRead: number;
  /** All writes, including any known lifetime subsets below. */
  cacheWrite: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  /** One row per Codex request tier. Absent for old snapshots and daily proxy meters. */
  contextTier?: "short" | "long";
  output: number;
  /** Boat AI credential id when metered by Boat's proxy (e.g. `claude-subscription`, `anthropic-api-key`). */
  credential?: string;
  /** Failed AI requests, when metered by Boat's proxy. */
  errors?: number;
}

/**
 * Runs on the boat and prints one JSON line: `{"usage": ModelUsage[]}`.
 * Each harness counts cached tokens differently; this puts them on one footing.
 */
export const BOAT_USAGE_SCRIPT = String.raw`
import glob, json, os, re, sys
from collections import defaultdict

HOME = os.path.expanduser("~")
rows = defaultdict(lambda: {"requests": 0, "input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0})

def add(harness, model, input=0, cache_read=0, cache_write=0, output=0, tier=""):
    r = rows[(harness, model or "unknown", tier)]
    if tier:
        r["contextTier"] = tier
    r["requests"] += 1
    r["input"] += max(0, int(input or 0))
    r["cacheRead"] += max(0, int(cache_read or 0))
    r["cacheWrite"] += max(0, int(cache_write or 0))
    r["output"] += max(0, int(output or 0))
    return r

def lines(path):
    try:
        with open(path, errors="replace") as f:
            for line in f:
                try:
                    yield json.loads(line)
                except ValueError:
                    pass
    except OSError:
        return

# Claude Code writes one line per content block, repeating the message's usage.
seen = set()
for path in glob.glob(HOME + "/.claude/projects/**/*.jsonl", recursive=True):
    for d in lines(path):
        m = d.get("message") if isinstance(d.get("message"), dict) else None
        u = m.get("usage") if m else None
        if d.get("type") != "assistant" or not isinstance(u, dict) or m.get("model") == "<synthetic>":
            continue
        key = m.get("id") or d.get("uuid")
        if key in seen:
            continue
        seen.add(key)
        creation = u.get("cache_creation")
        creation = creation if isinstance(creation, dict) else {}
        five = max(0, int(creation.get("ephemeral_5m_input_tokens") or 0))
        hour = max(0, int(creation.get("ephemeral_1h_input_tokens") or 0))
        # The total includes both lifetimes. A remainder has no known TTL.
        written = max(int(u.get("cache_creation_input_tokens") or 0), five + hour)
        r = add("claude", m.get("model"), u.get("input_tokens"), u.get("cache_read_input_tokens"), written, u.get("output_tokens"))
        if five or hour:
            r["cacheWrite5m"] = r.get("cacheWrite5m", 0) + five
            r["cacheWrite1h"] = r.get("cacheWrite1h", 0) + hour

# Classify the entire request before removing cache reads and writes from
# input_tokens. Neither cache rate is a surcharge on top of normal input.
seen = set()
for path in glob.glob(HOME + "/.codex/sessions/**/rollout-*.jsonl", recursive=True):
    model = None
    for d in lines(path):
        p = d.get("payload") if isinstance(d.get("payload"), dict) else {}
        if d.get("type") == "turn_context" and p.get("model"):
            model = p["model"]
        u = p.get("usage") if d.get("type") == "token_usage_record" else None
        if not isinstance(u, dict) or p.get("response_id") in seen:
            continue
        seen.add(p.get("response_id"))
        total = int(u.get("input_tokens") or 0)
        cached = int(u.get("cached_input_tokens") or 0)
        written = int(u.get("cache_write_input_tokens") or 0)
        tier = "long" if total > 272000 else "short"
        add("codex", model, total - cached - written, cached, written, u.get("output_tokens"), tier)

# Antigravity names the model with its effort level on the end.
for path in glob.glob(HOME + "/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl"):
    for d in lines(path):
        if d.get("type") == "PLANNER_RESPONSE" and "input_tokens" in d:
            model = re.sub(r"-(minimal|low|medium|high|xhigh|max)$", "", str(d.get("model") or ""))
            add("antigravity", model, d.get("input_tokens"), d.get("cache_read_tokens"), 0, d.get("output_tokens"))

for path in glob.glob(HOME + "/.pi/agent/sessions/**/*.jsonl", recursive=True):
    for d in lines(path):
        m = d.get("message") if isinstance(d.get("message"), dict) else None
        u = m.get("usage") if m else None
        if isinstance(u, dict) and "input" in u:
            add("pi", m.get("model"), u.get("input"), u.get("cacheRead"), u.get("cacheWrite"), u.get("output"))

print(json.dumps({"usage": [dict(harness=h, model=m, **r) for (h, m, tier), r in sorted(rows.items())]}))
`;

/** The shell command that runs the script on a boat. */
export function usageCommand(): string {
  return `python3 - <<'FLOTILLA_USAGE_EOF'\n${BOAT_USAGE_SCRIPT}\nFLOTILLA_USAGE_EOF`;
}

export function parseUsageOutput(stdout: string): ModelUsage[] {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  const parsed = JSON.parse(line) as { usage?: ModelUsage[] };
  if (!Array.isArray(parsed.usage)) throw new Error("the usage reader printed no usage list");
  return parsed.usage;
}

/** Vendor inferred from a Boat AI credential id (e.g. `claude-subscription` -> `anthropic`). */
export function vendorOfCredential(credential?: string): "anthropic" | "openai" | "google" | "other" {
  if (!credential) return "other";
  const c = credential.toLowerCase();
  if (c.startsWith("anthropic") || c.startsWith("claude")) return "anthropic";
  if (c.startsWith("openai") || c.startsWith("chatgpt") || c.startsWith("codex")) return "openai";
  if (c.startsWith("gemini") || c.startsWith("google")) return "google";
  return "other";
}

/** True when a Boat AI credential id is a subscription login rather than a pay-per-token API key. */
export function isSubscriptionCredential(credential?: string): boolean {
  return Boolean(credential && credential.toLowerCase().endsWith("-subscription"));
}

/**
 * Turns Boat's per-day AI usage rows and proxy dollar total into per-UTC-day
 * buckets (`{ dollars, usage }`) ready for the ledger.
 */
export function boatAiByDay(
  rows: AiUsageRow[],
  totalDollars: number,
  harness: string,
  fallbackDay: string,
): Record<string, { dollars: number; usage: ModelUsage[] }> {
  const byDay = new Map<string, { requests: number; rowDollars: number; usage: ModelUsage[] }>();
  const allHaveRowDollars = rows.length > 0 && rows.every((r) => typeof r.dollars === "number");
  let totalRequests = 0;

  for (const r of rows) {
    const day = r.day || fallbackDay;
    let bucket = byDay.get(day);
    if (!bucket) byDay.set(day, (bucket = { requests: 0, rowDollars: 0, usage: [] }));
    const model = r.model || r.credential || "unknown";
    const existing = bucket.usage.find((u) => u.harness === harness && u.model === model && u.credential === (r.credential || undefined));
    if (existing) {
      existing.requests += r.requests;
      existing.input += r.inputTokens;
      existing.cacheRead += r.cacheReadTokens;
      existing.cacheWrite += r.cacheWriteTokens;
      existing.output += r.outputTokens;
      if (r.errors) existing.errors = (existing.errors ?? 0) + r.errors;
    } else {
      bucket.usage.push({
        harness,
        model,
        requests: r.requests,
        input: r.inputTokens,
        cacheRead: r.cacheReadTokens,
        cacheWrite: r.cacheWriteTokens,
        output: r.outputTokens,
        ...(r.credential ? { credential: r.credential } : {}),
        ...(r.errors ? { errors: r.errors } : {}),
      });
    }
    bucket.requests += r.requests;
    if (typeof r.dollars === "number") bucket.rowDollars += r.dollars;
    totalRequests += r.requests;
  }

  const out: Record<string, { dollars: number; usage: ModelUsage[] }> = {};
  if (byDay.size === 0) {
    if (totalDollars > 0) out[fallbackDay] = { dollars: totalDollars, usage: [] };
    return out;
  }

  const roundUsd = (n: number) => Math.round(n * 1e6) / 1e6;
  const rate = totalRequests > 0 ? totalDollars / totalRequests : 0;
  let assigned = 0;
  const entries = [...byDay.entries()];
  for (let i = 0; i < entries.length; i++) {
    const [day, b] = entries[i];
    let dollars: number;
    if (allHaveRowDollars) {
      dollars = roundUsd(b.rowDollars);
    } else if (totalRequests > 0) {
      // Last day absorbs rounding remainder so the days sum exactly to Boat's `dollars`.
      dollars = i === entries.length - 1 ? roundUsd(Math.max(0, totalDollars - assigned)) : roundUsd(b.requests * rate);
      assigned += dollars;
    } else {
      dollars = i === 0 ? roundUsd(totalDollars) : 0;
    }
    out[day] = { dollars, usage: b.usage };
  }
  return out;
}
