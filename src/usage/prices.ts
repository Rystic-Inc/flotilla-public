// List prices, for turning token counts into an estimate. They are a snapshot:
// override or extend them with `prices` in the config, and trust the vendor's
// invoice over anything computed here.
import type { ModelUsage } from "./reader.ts";

/** US dollars per million tokens. */
export interface Price {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export const PRICES_AS_OF = "2026-11-28";

const anthropic = (input: number, output: number, cacheRead = input / 10): Price => ({ input, output, cacheRead, cacheWrite: input * 1.25 });
const flat = (input: number, cacheRead: number, output: number): Price => ({ input, output, cacheRead, cacheWrite: input });

export const DEFAULT_PRICES: Record<string, Price> = {
  "claude-fable-5-2": anthropic(8, 40, 0.2),
  "claude-fable-5-1": anthropic(10, 50),
  "claude-fable-5": anthropic(10, 50),
  "claude-opus-5-5": anthropic(4, 20, 0.2),
  "claude-opus-5": anthropic(5, 25),
  "claude-opus-4-8": anthropic(5, 25),
  "claude-sonnet-5-5": anthropic(2, 10, 0.1),
  "claude-sonnet-5": anthropic(2, 10),
  "claude-haiku-5-5": anthropic(0.1, 0.5),
  "claude-haiku-4-5": anthropic(1, 5),
  "gpt-6.2-sol": flat(2, 0.1, 10),
  "gpt-6.3-astra": flat(8, 0.4, 40),
  "gpt-6.2-astra": flat(8, 0.4, 40),
  "gpt-6.1-sol": flat(2, 0.1, 10),
  "gpt-6-astra": flat(10, 1, 50),
  "gpt-6-luna": flat(0.1, 0.01, 0.5),
  "gpt-6-sol": flat(2, 0.2, 10),
  "gpt-5.6-sol": flat(4, 0.4, 20),
  "gpt-5.6-terra": flat(2, 0.2, 12),
  "gpt-5.6-luna": flat(0.2, 0.02, 1.2),
  "gpt-5.5": flat(5, 0.5, 30),
  "gpt-5.4": flat(2.5, 0.25, 15),
  "gpt-5.4-mini": flat(0.75, 0.075, 4.5),
  "gpt-5.3-codex": flat(1.75, 0.175, 14),
  "gemini-4-neon": flat(3, 0.15, 15),
  "gemini-4-carbon": flat(2, 0.1, 10),
  "gemini-4-hydrogen": flat(1.5, 0.075, 7.5),
  "gemini-4-argon": flat(2, 0.1, 10),
  "gemini-3.8-flash": flat(0.75, 0.075, 3.75),
  "gemini-3.6-flash": flat(0.75, 0.075, 3.75),
  "gemini-3.5-flash-lite": flat(0.3, 0.03, 2.5),
  "gemini-3.1-flash-lite": flat(0.25, 0.025, 1.5),
};

const ALIASES: Record<string, string> = { opus: "claude-opus-5-5", "opus-5-5": "claude-opus-5-5", "opus-5": "claude-opus-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" };

/** A model id as the price table names it: no vendor prefix, no date suffix. */
export function canonicalModel(model: string): string {
  const bare = model.replace(/^(google|openai|anthropic|openrouter:[a-z-]+\/?|us\.anthropic\.)[:/]?/, "").replace(/-\d{8}(-v\d+(:\d+)?)?$/, "");
  return ALIASES[bare] ?? bare;
}

export function vendorOf(model: string): "anthropic" | "openai" | "google" | "other" {
  const m = canonicalModel(model);
  if (m.startsWith("claude")) return "anthropic";
  if (m.startsWith("gpt") || /^o\d/.test(m)) return "openai";
  if (m.startsWith("gemini") || m.startsWith("gemma")) return "google";
  return "other";
}

export function priceFor(model: string, overrides: Record<string, Price> = {}): Price | undefined {
  const m = canonicalModel(model);
  return overrides[model] ?? overrides[m] ?? DEFAULT_PRICES[m];
}

/** The estimate in dollars, or undefined when the model has no price. */
export function costOf(u: Pick<ModelUsage, "model" | "input" | "cacheRead" | "cacheWrite" | "output">, overrides?: Record<string, Price>): number | undefined {
  const p = priceFor(u.model, overrides);
  if (!p) return undefined;
  return (u.input * p.input + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite + u.output * p.output) / 1e6;
}
