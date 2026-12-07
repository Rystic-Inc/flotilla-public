import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountsFor, describeAccount, findHarness, isPlan, kindsOf, launchChoices, loadCatalog, matchModels, parseCatalog, planLaunch } from "../src/catalog.ts";
import type { Config } from "../src/config.ts";

const RAW = JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8"));
const CATALOG = parseCatalog(RAW);
const ref = { fromEnv: "X" };
const config: Pick<Config, "accounts" | "agents"> = {
  accounts: {
    anthropic: { vendor: "anthropic", env: { ANTHROPIC_API_KEY: ref } },
    personal: { vendor: "anthropic", env: { CLAUDE_CODE_OAUTH_TOKEN: ref } },
    openai: { vendor: "openai", env: { OPENAI_API_KEY: ref } },
    google: { vendor: "google", env: { GEMINI_API_KEY: ref, GOOGLE_GENERATIVE_AI_API_KEY: ref } },
    npm: { vendor: "npm", env: { NPM_TOKEN: ref } },
  },
  agents: {
    claude: { harness: "claude", model: "claude-sonnet-5-5", effort: "high", accounts: ["anthropic"] },
    "neon-signin": { harness: "antigravity", model: "gemini-4-neon", accounts: [] },
  },
};
const plan = (ask: Parameters<typeof planLaunch>[0], ready?: (n: string) => boolean) => planLaunch(ask, config, CATALOG, ready);

test("the catalog names harnesses as Boat's prompt API does, single-vendor ones first", () => {
  assert.deepEqual(CATALOG.map((h) => h.id), ["codex", "claude", "mistral", "antigravity", "pi"]);
  assert.equal(findHarness(CATALOG, "claude-code")!.id, "claude");
  assert.equal(findHarness(CATALOG, "agy")!.id, "antigravity");
  const neon = findHarness(CATALOG, "antigravity")!.models[0];
  assert.equal(neon.harness, "antigravity");
  assert.deepEqual([neon.id, neon.label, neon.credentials, neon.efforts, neon.defaultEffort], ["gemini-4-neon", "Gemini 4 Neon", ["gemini-api-key"], ["low", "medium", "high", "xhigh"], "high"]);
  assert.equal(findHarness(CATALOG, "pi")!.multi, true);
});

test("an account is known by the variables it sets on a boat", () => {
  assert.deepEqual(kindsOf(config.accounts.personal).map((k) => k.id), ["claude-subscription"]);
  assert.equal(describeAccount(config.accounts.personal), "Claude subscription");
  assert.equal(describeAccount(config.accounts.google), "Google Gemini API key");
  assert.equal(describeAccount(config.accounts.npm), "NPM_TOKEN");
  assert.equal(isPlan(config.accounts.personal), true);
  assert.equal(isPlan(config.accounts.anthropic), false);
  assert.equal(isPlan({ vendor: "openai", env: {}, plan: true }), true);
});

test("a word finds a model by id, then by the end of an id or its label, then by a part", () => {
  const pi = findHarness(CATALOG, "pi")!;
  assert.deepEqual(matchModels(pi, "grok-4.7").map((m) => m.id), ["grok-4.7"]);
  assert.deepEqual(matchModels(pi, "gemini-4-neon").map((m) => m.id), ["google:gemini-4-neon"]);
  assert.deepEqual(matchModels(pi, "Gemini 4 Neon").map((m) => m.id), ["google:gemini-4-neon"]);
  assert.deepEqual(matchModels(pi, "gemini").map((m) => m.id), ["google:gemini-4-neon", "google:gemini-3.5-flash-lite"]);
  assert.deepEqual(matchModels(pi, "nothing"), []);
});

test("a model alone picks its harness and an account that can run it", () => {
  assert.deepEqual(plan({ model: "neon" }), { harness: "antigravity", model: "gemini-4-neon", accounts: ["google"] });
  assert.deepEqual(plan({ model: "gpt-5.4-mini" }), { harness: "codex", model: "gpt-5.4-mini", accounts: ["openai"] });
  assert.deepEqual(plan({ model: "fable" }), { harness: "claude", model: "claude-fable-5-2", accounts: ["anthropic"] });
  assert.throws(() => plan({ model: "llama-9" }), /no harness has a model matching "llama-9"/);
  assert.throws(() => plan({}), /needs an agent, a harness or a model/);
});

test("a harness alone gets its default model, or the first one an account here can run", () => {
  assert.deepEqual(plan({ agent: "codex" }), { harness: "codex", model: "gpt-5.6-terra", accounts: ["openai"] });
  assert.deepEqual(plan({ harness: "claude-code" }), { harness: "claude", model: "sonnet", accounts: ["anthropic"] });
  // pi's default is a Claude model; with only the Google key at hand it starts on a Gemini one.
  assert.deepEqual(plan({ harness: "pi" }, (n) => n === "google"), { harness: "pi", model: "google:gemini-4-neon", accounts: ["google"] });
});

test("your own default for a harness, model and effort, comes before Boat's", () => {
  const mine = { ...config, defaults: { claude: { model: "opus-5-5", effort: "xhigh" }, codex: { model: "gpt-6.2-astra", effort: "xhigh" }, antigravity: { effort: "xhigh" } } };
  const p = (ask: Parameters<typeof planLaunch>[0], ready?: (n: string) => boolean) => planLaunch(ask, mine, CATALOG, ready);
  assert.deepEqual(p({ harness: "claude" }), { harness: "claude", model: "opus-5-5", effort: "xhigh", accounts: ["anthropic"] });
  assert.deepEqual(p({ agent: "codex" }), { harness: "codex", model: "gpt-6.2-astra", effort: "xhigh", accounts: ["openai"] });
  // The effort goes with any model of the harness that takes it, and is left off one that does not.
  assert.deepEqual(p({ model: "sonnet" }), { harness: "claude", model: "sonnet", effort: "xhigh", accounts: ["anthropic"] });
  assert.deepEqual(p({ model: "haiku" }), { harness: "claude", model: "claude-haiku-5-5", accounts: ["anthropic"] });
  assert.deepEqual(p({ harness: "antigravity", model: "gemini-3.8-flash" }), { harness: "antigravity", model: "gemini-3.8-flash", accounts: ["google"] });
  // What is asked for wins, and a preset is a choice already made.
  assert.equal(p({ harness: "claude", effort: "low" }).effort, "low");
  assert.deepEqual(p({ agent: "claude" }), { agent: "claude", harness: "claude", model: "claude-sonnet-5-5", effort: "high", accounts: ["anthropic"] });
  assert.equal(p({ agent: "neon-signin" }).effort, undefined);
  // A default no account can run falls back to Boat's.
  assert.equal(planLaunch({ harness: "codex" }, { ...mine, defaults: { codex: { model: "openai.gpt-5.5" } } }, CATALOG).model, "gpt-5.6-terra");

  const choices = launchChoices(mine, CATALOG, () => undefined);
  assert.deepEqual(choices.harnesses.filter((h) => h.effort).map((h) => [h.id, h.default, h.effort]), [["codex", "gpt-6.2-astra", "xhigh"], ["claude", "opus-5-5", "xhigh"], ["antigravity", "gemini-4-neon", "xhigh"]]);
});

test("an account whose secret is at hand is taken before one whose secret is missing", () => {
  assert.deepEqual(plan({ model: "sonnet" }, (n) => n !== "anthropic").accounts, ["personal"]);
  assert.deepEqual(accountsFor(findHarness(CATALOG, "claude")!.models[0], config, (n) => n !== "anthropic"), ["personal", "anthropic"]);
});

test("a preset fills what is not asked for, and what is asked for wins", () => {
  assert.deepEqual(plan({ agent: "claude" }), { agent: "claude", harness: "claude", model: "claude-sonnet-5-5", effort: "high", accounts: ["anthropic"] });
  assert.deepEqual(plan({ agent: "claude", accounts: ["personal"] }).accounts, ["personal"]);
  // Another model drops the preset's effort, which was chosen for the preset's model.
  assert.deepEqual(plan({ agent: "claude", model: "haiku" }), { agent: "claude", harness: "claude", model: "claude-haiku-5-5", accounts: ["anthropic"] });
  // A preset with no accounts means signing in on the boat, so none is added.
  assert.deepEqual(plan({ agent: "neon-signin" }).accounts, []);
  assert.throws(() => plan({ agent: "nope" }), /no agent named nope; presets: claude, neon-signin; harnesses: codex, claude/);
});

test("a model on the wrong harness is refused with where it does run", () => {
  assert.throws(() => plan({ agent: "claude", model: "gemini-4-neon" }), /gemini-4-neon is not a Claude Code model; it runs on antigravity \(gemini-4-neon\), pi \(google:gemini-4-neon\)/);
  assert.throws(() => plan({ harness: "pi", model: "gemini" }), /"gemini" could be google:gemini-4-neon, google:gemini-3.5-flash-lite on pi; name one/);
  // An id Boat does not list is passed through.
  assert.deepEqual(plan({ harness: "codex", model: "gpt-9-preview", accounts: ["openai"] }).model, "gpt-9-preview");
});

test("an account that cannot run the model is refused with the ones that can", () => {
  assert.throws(() => plan({ model: "neon", accounts: ["openai"] }), /gemini-4-neon needs Google Gemini API key, and openai is OpenAI API key\. Accounts that fit: google/);
  assert.throws(() => plan({ harness: "mistral" }), /no account can run mistral-large-4: it needs Mistral API key or mistral vibe subscription\. Add one with `flotilla account add`/);
  assert.throws(() => plan({ model: "sonnet", accounts: ["nope"] }), /no account named nope/);
  // An account flotilla cannot classify rides along.
  assert.deepEqual(plan({ model: "sonnet", accounts: ["anthropic", "npm"] }).accounts, ["anthropic", "npm"]);
});

test("an effort the model does not take is refused", () => {
  assert.equal(plan({ model: "neon", effort: "xhigh" }).effort, "xhigh");
  assert.throws(() => plan({ model: "gemini-3.8-flash", harness: "antigravity", effort: "low" }), /gemini-3.8-flash takes effort medium, high, not low/);
});

test("a harness Boat does not list needs its account named", () => {
  assert.throws(() => plan({ harness: "kimi" }), /kimi is not a harness Boat lists/);
  assert.deepEqual(plan({ harness: "kimi", model: "k3", accounts: ["npm"] }), { harness: "kimi", model: "k3", accounts: ["npm"] });
  assert.deepEqual(planLaunch({ agent: "claude" }, config, []), { agent: "claude", harness: "claude", model: "claude-sonnet-5-5", effort: "high", accounts: ["anthropic"] });
});

test("the launch form's choices put runnable models first and say what the rest need", () => {
  const choices = launchChoices(config, CATALOG, (n) => (n === "openai" ? "OPENAI_API_KEY is not set" : undefined));
  const claude = choices.harnesses.find((h) => h.id === "claude")!;
  assert.equal(claude.default, "sonnet");
  assert.deepEqual(claude.models.map((m) => [m.id, m.needs]).slice(-2), [["us.anthropic.claude-sonnet-5", "claude bedrock"], ["deepseek-flash", "DeepSeek API key"]]);
  assert.deepEqual(claude.models[0].accounts, ["anthropic", "personal"]);
  const codex = choices.harnesses.find((h) => h.id === "codex")!;
  assert.equal(codex.default, undefined);
  assert.equal(codex.models[0].needs, "openai's credential, which is missing");
  const pi = choices.harnesses.find((h) => h.id === "pi")!;
  assert.deepEqual(pi.models.filter((m) => !m.needs).map((m) => [m.id, m.group]), [["claude-sonnet-5", "Anthropic"], ["google:gemini-4-neon", "Google"], ["google:gemini-3.5-flash-lite", "Google"]]);
  // A subscription token is Claude Code's own, so pi's Claude models are offered on the key alone.
  assert.deepEqual(pi.models[0].accounts, ["anthropic"]);
  assert.deepEqual(choices.accounts.find((a) => a.name === "personal"), { name: "personal", label: "Claude subscription", vendor: "anthropic", billing: "plan", ready: true });
  assert.deepEqual(choices.accounts.find((a) => a.name === "openai")!.why, "OPENAI_API_KEY is not set");
});

test("the catalog is fetched once, saved, and read from the saved copy when Boat cannot be reached", async () => {
  const cache = join(mkdtempSync(join(tmpdir(), "flotilla-catalog-")), "pm.json");
  let calls = 0;
  const ok = (async () => (calls++, new Response(JSON.stringify(RAW)))) as unknown as typeof fetch;
  const down = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  assert.deepEqual(await loadCatalog(down, cache, 1), []);
  assert.equal((await loadCatalog(ok, cache, 10 * 3600_000)).length, 5);
  assert.equal((await loadCatalog(ok, cache, 10 * 3600_000 + 5)).length, 5);
  assert.equal(calls, 1);
  assert.equal((await loadCatalog(down, cache, 20 * 3600_000)).length, 5);
});
