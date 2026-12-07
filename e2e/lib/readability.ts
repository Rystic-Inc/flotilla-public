// The readability check: a fresh model, with no tools and no context, gets only the
// exported tree HTML and answers the parent ticket's questions as JSON.
import { parseReply, READABILITY_QUESTIONS, type ReadabilityReply } from "./checks.ts";

/** Dollars per million tokens (input, output) for the models the check may use. */
const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
};

export function readabilityPrompt(html: string): string {
  return [
    "Below is a web page, as HTML, that shows a person the work their AI agents are doing.",
    "Read it as that person would read the page in a browser, and answer these questions from it alone:",
    ...Object.entries(READABILITY_QUESTIONS).map(([k, q]) => `- ${k}: ${q}`),
    "",
    "Answer with one JSON object and nothing else, in this shape:",
    '{"waitsOnMe":[{"name":"…","what":"…"}],"finished":[{"name":"…","pr":12}],"running":[{"name":"…"}],"notStarted":[{"name":"…"}],"goal":"…"}',
    "Use an empty list when nothing fits. `pr` is the pull request number, or null when the work finished without one.",
    "",
    "<page>",
    html,
    "</page>",
  ].join("\n");
}

export async function askReadability(
  html: string,
  opts: { apiKey: string; model: string; fetch?: typeof fetch },
): Promise<{ reply: ReadabilityReply | null; raw: string; usd: number; error?: string }> {
  const f = opts.fetch ?? fetch;
  const res = await f("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: opts.model, max_tokens: 2000, messages: [{ role: "user", content: readabilityPrompt(html) }] }),
  });
  const json = (await res.json()) as any;
  if (!res.ok) return { reply: null, raw: "", usd: 0, error: `Anthropic API ${res.status}: ${json?.error?.message ?? ""}` };
  const raw = ((json.content ?? []) as any[]).filter((c) => c.type === "text").map((c) => c.text).join("");
  const [pin, pout] = PRICES[opts.model] ?? [2, 10];
  const usd = ((json.usage?.input_tokens ?? 0) * pin + (json.usage?.output_tokens ?? 0) * pout) / 1e6;
  const reply = parseReply(raw);
  return { reply, raw, usd, ...(reply ? {} : { error: "the reply was not JSON" }) };
}
