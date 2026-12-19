// List prices, for turning token counts into an estimate. They are a snapshot:
// override or extend them with `prices` in the config, and trust the vendor's
// invoice over anything computed here.
import type { ModelUsage } from "./reader.ts";

/** US dollars per million tokens. */
interface Rates {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface Price extends Rates {
  /** Overrides without these fields retain their flat prices. */
  cacheWrite1h?: number;
  long?: Rates;
}

// Latest update: Astra 6.3 and Sol 6.2 Standard rates (30m writes) and Claude
// write lifetimes. Other base prices are from the 2026-11-28 snapshot.
export const PRICES_AS_OF = "2026-12-17";

const anthropic = (input: number, output: number, cacheRead = input / 10): Price => ({ input, output, cacheRead, cacheWrite: input * 1.25, cacheWrite1h: input * 2 });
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
  "gpt-6.2-sol": {
    input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10,
    long: { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 15 },
  },
  "gpt-6.3-astra": {
    input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40,
    long: { input: 16, cacheRead: 0.8, cacheWrite: 20, output: 60 },
  },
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

const ALIASES: Record<string, string> = { fable: "claude-fable-5-2", opus: "claude-opus-5-5", "opus-5-5": "claude-opus-5-5", "opus-5": "claude-opus-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" };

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

/** List-price dollars. The three lifetime amounts are subsets of cacheWrite. */
export interface CostBreakdown {
  input: number;
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheWriteUnknown: number;
  cacheRead: number;
  output: number;
}

type PricedUsage = Omit<ModelUsage, "harness" | "requests">;

/** Price each row before combining models or tiers. Never infer a request's
 * tier from a day's tokens, or a write's lifetime from the launch settings. */
export function estimate(u: PricedUsage, overrides?: Record<string, Price>) {
  const price = priceFor(u.model, overrides);
  if (!price) return undefined;
  const p = u.contextTier === "long" && price.long ? price.long : price;
  const five = u.cacheWrite5m ?? 0;
  const hour = u.cacheWrite1h ?? 0;
  const rest = u.cacheWrite - five - hour;
  const input = u.input * p.input;
  const cacheRead = u.cacheRead * p.cacheRead;
  const cacheWrite1h = hour * (price.cacheWrite1h ?? p.cacheWrite);
  const cacheWrite = (five + rest) * p.cacheWrite + cacheWrite1h;
  const output = u.output * p.output;
  const costBreakdown: CostBreakdown = {
    input: input / 1e6, cacheRead: cacheRead / 1e6, output: output / 1e6,
    cacheWrite: cacheWrite / 1e6, cacheWrite5m: five * p.cacheWrite / 1e6, cacheWrite1h: cacheWrite1h / 1e6,
    cacheWriteUnknown: vendorOf(u.model) === "anthropic" ? rest * p.cacheWrite / 1e6 : 0,
  };
  return {
    cost: (input + cacheRead + cacheWrite + output) / 1e6,
    costBreakdown,
    lowerBound: Boolean(price.long && !u.contextTier && (u.input || u.cacheRead || u.cacheWrite || u.output)),
  };
}

/** The estimate in dollars, or undefined when the model has no price. */
export function costOf(u: PricedUsage, overrides?: Record<string, Price>): number | undefined {
  return estimate(u, overrides)?.cost;
}
