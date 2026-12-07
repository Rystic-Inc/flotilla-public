// What can run where: Boat's live list of harnesses and models, and which of
// your accounts each model can run on. A launch is worked out from whatever
// part of harness, model and account was given.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Account, Config } from "./config.ts";
import { expandHome } from "./env.ts";

/** One kind of credential a boat can hold, named as Boat's catalog names it. */
export interface CredentialKind {
  id: string;
  label: string;
  vendor: string;
  /** The variables a boat needs for it; the first is the one a person supplies. */
  env: string[];
  /** `none` for a credential that is not a model account. */
  billing: "key" | "plan" | "none";
  /** Where a person gets one. */
  how: string;
  /** A command on this machine that prints it, for a credential the machine already holds. */
  source?: string;
  /** False for a kind that has not been run on a boat yet. */
  tried: boolean;
  /** The harnesses its variable is known to work on, when that is fewer than Boat lists it for. */
  harnesses?: string[];
  /** Outbound hosts its service answers on, added to the allow-list of a boat that gets it. */
  hosts?: string[];
}

export const CREDENTIALS: CredentialKind[] = [
  { id: "anthropic-api-key", label: "Anthropic API key", vendor: "anthropic", env: ["ANTHROPIC_API_KEY"], billing: "key", how: "Create a key at https://console.anthropic.com/settings/keys", tried: true },
  {
    id: "claude-subscription",
    label: "Claude subscription (Pro or Max)",
    vendor: "anthropic",
    env: ["CLAUDE_CODE_OAUTH_TOKEN"],
    billing: "plan",
    how: "In a terminal signed in to that plan, run `claude setup-token` and copy the token it prints",
    tried: true,
    // The token is Claude Code's own; other harnesses take a subscription only through Boat's sign-in.
    harnesses: ["claude"],
  },
  { id: "openai-api-key", label: "OpenAI API key", vendor: "openai", env: ["OPENAI_API_KEY"], billing: "key", how: "Create a key at https://platform.openai.com/api-keys", tried: true },
  {
    id: "gemini-api-key",
    label: "Google Gemini API key",
    vendor: "google",
    env: ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
    billing: "key",
    how: "Create a key at https://aistudio.google.com/apikey (Gemini 4 Neon needs billing enabled on the key's project)",
    tried: true,
  },
  {
    id: "github-token",
    label: "GitHub token",
    vendor: "github",
    env: ["GH_TOKEN", "GITHUB_TOKEN"],
    billing: "none",
    how: "Create a fine-grained personal access token at https://github.com/settings/personal-access-tokens/new scoped to the repositories boats should touch (or pass --from-command \"gh auth token\" to reuse your gh CLI login)",
    tried: true,
  },
  {
    id: "rystic",
    label: "Rystic API key",
    vendor: "rystic",
    env: ["RYSTIC_TOKEN"],
    billing: "none",
    how: "Create an API key (rys_…) at https://www.rystic.ai/account/api-keys",
    tried: true,
  },
  {
    id: "linear-api-key",
    label: "Linear API key",
    vendor: "linear",
    env: ["LINEAR_API_KEY"],
    billing: "none",
    how: "Create a personal API key in Linear under Settings → Security & access → Personal API keys (https://linear.app/settings/account/security); scope it with least-privilege permissions for what boats need",
    hosts: ["api.linear.app"],
    tried: true,
  },
  {
    id: "sentry",
    label: "Sentry auth token",
    vendor: "sentry",
    env: ["SENTRY_AUTH_TOKEN"],
    billing: "none",
    how: "Create an auth token at https://sentry.io/settings/account/api/auth-tokens/ with the minimum scopes boats need",
    hosts: ["sentry.io", "*.sentry.io"],
    tried: true,
  },
  {
    id: "vercel",
    label: "Vercel token",
    vendor: "vercel",
    env: ["VERCEL_TOKEN"],
    billing: "none",
    how: "Create an access token at https://vercel.com/account/tokens scoped to the team and projects boats need",
    hosts: ["api.vercel.com"],
    tried: true,
  },
  { id: "openrouter-api-key", label: "OpenRouter API key", vendor: "openrouter", env: ["OPENROUTER_API_KEY"], billing: "key", how: "Create a key at https://openrouter.ai/keys", tried: false },
  { id: "xai-api-key", label: "xAI API key", vendor: "xai", env: ["XAI_API_KEY"], billing: "key", how: "Create a key at https://console.x.ai", tried: false },
  { id: "mistral-api-key", label: "Mistral API key", vendor: "mistral", env: ["MISTRAL_API_KEY"], billing: "key", how: "Create a key at https://console.mistral.ai/api-keys", tried: false },
  { id: "deepseek-api-key", label: "DeepSeek API key", vendor: "deepseek", env: ["DEEPSEEK_API_KEY"], billing: "key", how: "Create a key at https://platform.deepseek.com/api_keys", tried: false },
];

/** The credential kinds an account holds, told by the variables it sets on a boat. */
export function kindsOf(account: Account): CredentialKind[] {
  return CREDENTIALS.filter((k) => k.env[0] in account.env);
}

/** True for an account that is a subscription: its tokens are not billed one by one. */
export function isPlan(account: Account | undefined): boolean {
  return Boolean(account && (account.claudeConfigDir || account.plan || kindsOf(account).some((k) => k.billing === "plan")));
}

/** True for an account holding only non-model service credentials (e.g. GitHub, Linear, Sentry). */
export function isServiceAccount(account: Account | undefined): boolean {
  if (!account) return false;
  const ks = kindsOf(account);
  return ks.length > 0 && ks.every((k) => k.billing === "none");
}

/** Outbound hosts these accounts' services answer on: each account's own `hosts`, else its kind's. */
export function hostsOfAccounts(names: string[], config: Pick<Config, "accounts">): string[] {
  const out: string[] = [];
  for (const name of names) {
    const account = config.accounts[name];
    if (!account) continue;
    const hosts = account.hosts ?? kindsOf(account).flatMap((k) => k.hosts ?? []);
    if (hosts.length) out.push(...hosts);
  }
  return [...new Set(out)];
}

/** How an account reads in a menu: "Claude subscription", "OpenAI API key", or its variables. */
export function describeAccount(account: Account): string {
  const kinds = kindsOf(account);
  return kinds.length ? kinds.map((k) => k.label.replace(" (Pro or Max)", "")).join(" + ") : Object.keys(account.env).join(", ") || "no credentials";
}

export interface CatalogModel {
  /** The harness it is listed under. */
  harness: string;
  id: string;
  label: string;
  /** For a harness that reaches several vendors: which one this model goes through. */
  provider?: string;
  /** Credential kind ids, any one of which runs it. */
  credentials: string[];
  efforts: string[];
  defaultEffort?: string;
}

export interface Harness {
  /** The name Boat's prompt API and flotilla's config use: claude, codex, antigravity, pi… */
  id: string;
  label: string;
  aliases: string[];
  order: number;
  default?: string;
  /** True for a harness that reaches several vendors' models. */
  multi: boolean;
  models: CatalogModel[];
}

export type Catalog = Harness[];

/** Short names for the harnesses Boat describes at length. */
const HARNESS_LABELS: Record<string, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity (Gemini)", kimi: "Kimi Code", mistral: "Mistral Vibe" };

/** Boat's `/api/provider-models` answer as a catalog, most specific harnesses first. */
export function parseCatalog(raw: unknown): Catalog {
  const out: Catalog = [];
  for (const [key, v] of Object.entries((raw ?? {}) as Record<string, any>)) {
    if (!v || typeof v !== "object" || !Array.isArray(v.models)) continue;
    const id = String(v.cli?.name ?? key);
    const models: CatalogModel[] = v.models.map((m: any) => ({
      harness: id,
      id: String(m.id),
      label: String(m.label ?? m.id),
      ...(m.provider ? { provider: String(m.provider) } : {}),
      // Antigravity lists no credential: it runs on a Gemini key, or a Google sign-in made on the boat.
      credentials: Array.isArray(m.credentialIds) && m.credentialIds.length ? m.credentialIds.map(String) : id === "antigravity" ? ["gemini-api-key"] : [],
      efforts: Array.isArray(m.reasoningEffort?.supported) ? m.reasoningEffort.supported.map(String) : [],
      ...(m.reasoningEffort?.default ? { defaultEffort: String(m.reasoningEffort.default) } : {}),
    }));
    out.push({
      id,
      label: HARNESS_LABELS[id] ?? String(v.cli?.description ?? id).split(" — ")[0],
      aliases: [...new Set([id, key, ...((v.cli?.aliases ?? []) as string[])])],
      order: Number(v.cli?.order ?? 99),
      ...(v.default ? { default: String(v.default) } : {}),
      multi: models.some((m) => m.provider),
      models,
    });
  }
  return out.sort((a, b) => Number(a.multi) - Number(b.multi) || a.order - b.order);
}

export const CATALOG_URL = "https://boat.dev/api/provider-models";
export const CATALOG_CACHE = expandHome("~/.config/flotilla/provider-models.json");
const CATALOG_TTL_MS = 60 * 60_000;
let memo: { at: number; catalog: Catalog } | undefined;

/** The live catalog, an hour old at most; the last copy saved on this machine when Boat cannot be reached. */
export async function loadCatalog(fetchImpl: typeof fetch = fetch, cachePath = CATALOG_CACHE, now = Date.now()): Promise<Catalog> {
  if (memo && now - memo.at < CATALOG_TTL_MS) return memo.catalog;
  try {
    const res = await fetchImpl(CATALOG_URL, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.json();
    const catalog = parseCatalog(raw);
    if (!catalog.length) throw new Error("empty catalog");
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
    writeFileSync(cachePath, JSON.stringify(raw));
    memo = { at: now, catalog };
    return catalog;
  } catch {
    const catalog = existsSync(cachePath) ? parseCatalog(JSON.parse(readFileSync(cachePath, "utf8"))) : [];
    // Kept briefly, so a machine that is offline does not wait on every launch.
    memo = { at: now - CATALOG_TTL_MS + 60_000, catalog };
    return catalog;
  }
}

export function findHarness(catalog: Catalog, name: string): Harness | undefined {
  return catalog.find((h) => h.aliases.includes(name));
}

/** The models a word could mean in one harness: the id itself, else the end of an id, else part of an id or label. */
export function matchModels(harness: Harness, query: string): CatalogModel[] {
  const q = query.toLowerCase();
  const exact = harness.models.filter((m) => m.id.toLowerCase() === q);
  if (exact.length) return exact;
  const tail = harness.models.filter((m) => m.id.toLowerCase().endsWith(`:${q}`) || m.label.toLowerCase() === q);
  if (tail.length) return tail;
  return harness.models.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
}

/** The accounts that can run a model, those whose secret is at hand first. */
export function accountsFor(model: CatalogModel, config: Pick<Config, "accounts">, ready: (name: string) => boolean = () => true): string[] {
  const names = Object.entries(config.accounts)
    .filter(([, a]) => kindsOf(a).some((k) => model.credentials.includes(k.id) && (!k.harnesses || k.harnesses.includes(model.harness))))
    .map(([name]) => name);
  return [...names.filter(ready), ...names.filter((n) => !ready(n))];
}

/** What a model needs, in words: "an Anthropic API key or a Claude subscription". */
export function needsOf(model: CatalogModel): string {
  const labels = model.credentials.map((id) => CREDENTIALS.find((k) => k.id === id)?.label.replace(" (Pro or Max)", "") ?? id.replaceAll("-", " "));
  return labels.length ? labels.join(" or ") : "an account flotilla does not know";
}

export interface LaunchAsk {
  /** A preset's name, or a harness name. */
  agent?: string;
  harness?: string;
  model?: string;
  effort?: string;
  accounts?: string[];
}

export interface LaunchPlan {
  /** The preset used, when there was one. */
  agent?: string;
  harness: string;
  model?: string;
  effort?: string;
  accounts: string[];
}

/**
 * Works a launch out from what was asked. A preset fills what is missing; a
 * model alone picks its harness; a harness alone gets its default model; and
 * the account is the first one that can run the model. A model, effort or
 * account that cannot work together is refused here, before a boat exists.
 */
export function planLaunch(ask: LaunchAsk, config: Pick<Config, "accounts" | "agents" | "defaults">, catalog: Catalog, ready: (name: string) => boolean = () => true): LaunchPlan {
  const preset = ask.agent ? config.agents[ask.agent] : undefined;
  const agentHarness = ask.agent && !preset ? findHarness(catalog, ask.agent)?.id : undefined;
  if (ask.agent && !preset && !agentHarness) {
    throw new Error(`no agent named ${ask.agent}; presets: ${Object.keys(config.agents).join(", ")}${catalog.length ? `; harnesses: ${catalog.map((h) => h.id).join(", ")}` : ""}`);
  }
  for (const name of ask.accounts ?? []) {
    if (!config.accounts[name]) throw new Error(`no account named ${name}; known: ${Object.keys(config.accounts).join(", ")}`);
  }
  const wanted = ask.model ?? preset?.model;
  let harnessName = ask.harness ?? agentHarness ?? preset?.harness;

  let harness = harnessName ? findHarness(catalog, harnessName) : undefined;
  let model: CatalogModel | undefined;
  if (!harnessName) {
    if (!wanted) throw new Error("launch needs an agent, a harness or a model");
    // A model alone: the first harness that has it, single-vendor harnesses first.
    const hits = catalog.map((h) => ({ h, models: matchModels(h, wanted) })).filter((x) => x.models.length);
    if (!hits.length) throw new Error(`no harness has a model matching ${JSON.stringify(wanted)}; give --harness to use it anyway`);
    const usable = hits.find((x) => x.models.some((m) => accountsFor(m, config, ready).some(ready))) ?? hits[0];
    harness = usable.h;
    harnessName = harness.id;
  }
  if (harness) harnessName = harness.id;
  else if (!ask.accounts && !preset) throw new Error(`${harnessName} is not a harness Boat lists${catalog.length ? ` (${catalog.map((h) => h.id).join(", ")})` : " (its list could not be read)"}; name an account with --account to use it anyway`);

  if (harness && wanted) {
    const hits = matchModels(harness, wanted);
    if (hits.length === 1) model = hits[0];
    else if (hits.length > 1) {
      const runnable = hits.filter((m) => accountsFor(m, config, ready).some(ready));
      if (runnable.length === 1) model = runnable[0];
      else throw new Error(`${JSON.stringify(wanted)} could be ${hits.slice(0, 8).map((m) => m.id).join(", ")}${hits.length > 8 ? "…" : ""} on ${harness.id}; name one`);
    } else {
      // Where else it runs, by the id an account here can use when there is one.
      const elsewhere = catalog
        .filter((h) => h !== harness)
        .map((h) => {
          const found = matchModels(h, wanted);
          const runnable = found.find((m) => accountsFor(m, config, ready).some(ready));
          return { h, m: runnable ?? found[0], runnable: Boolean(runnable) };
        })
        .filter((x) => x.m);
      if (elsewhere.length) {
        const best = elsewhere.some((x) => x.runnable) ? elsewhere.filter((x) => x.runnable) : elsewhere;
        throw new Error(`${wanted} is not a ${harness.label} model; it runs on ${best.map((x) => `${x.h.id} (${x.m.id})`).join(", ")}`);
      }
      // Boat passes an id it does not list straight to the harness, so an unlisted one is allowed.
    }
  } else if (harness && !wanted) {
    const runnable = harness.models.filter((m) => accountsFor(m, config, ready).some(ready));
    const mine = config.defaults?.[harness.id]?.model;
    model = runnable.find((m) => m.id === mine) ?? runnable.find((m) => m.id === harness!.default) ?? runnable[0] ?? harness.models.find((m) => m.id === harness!.default);
  }

  // A preset is a choice already made, so the harness's default effort is for launches without one.
  const usual = preset ? undefined : config.defaults?.[harnessName!]?.effort;
  const effort = ask.effort ?? (ask.model && ask.model !== preset?.model ? undefined : preset?.effort) ?? (usual && model?.efforts.includes(usual) ? usual : undefined);
  if (effort && model && !model.efforts.includes(effort)) {
    throw new Error(model.efforts.length ? `${model.id} takes effort ${model.efforts.join(", ")}, not ${effort}` : `${model.id} takes no effort setting`);
  }

  const pickModelAccounts = (): string[] => {
    const fits = model ? accountsFor(model, config, ready) : [];
    const fromPreset = preset?.accounts;
    // A preset's accounts stand unless a different model was asked for that they cannot run.
    if (fromPreset && (!model || !fromPreset.length || fromPreset.some((a) => fits.includes(a) || !kindsOf(config.accounts[a] ?? { vendor: "", env: {} }).length))) return fromPreset;
    if (fits.length) return [fits[0]];
    if (model) throw new Error(`no account can run ${model.id}: it needs ${needsOf(model)}. Add one with \`flotilla account add\``);
    return [];
  };
  let accounts = ask.accounts;
  if (!accounts) {
    accounts = pickModelAccounts();
  } else if (accounts.length) {
    const serviceAsked = accounts.filter((a) => isServiceAccount(config.accounts[a]));
    const nonService = accounts.filter((a) => !isServiceAccount(config.accounts[a]));
    if (!nonService.length) {
      // Only service accounts (e.g. --account linear) were named: keep the model's default account and attach them.
      accounts = model || preset ? [...new Set([...pickModelAccounts(), ...serviceAsked])] : [...new Set(accounts)];
    } else if (model) {
      const known = nonService.filter((a) => kindsOf(config.accounts[a]).length);
      const fits = accountsFor(model, config);
      if (known.length && !known.some((a) => fits.includes(a))) {
        const have = known.map((a) => `${a} is ${describeAccount(config.accounts[a])}`).join("; ");
        throw new Error(`${model.id} needs ${needsOf(model)}, and ${have}${fits.length ? `. Accounts that fit: ${fits.join(", ")}` : ". Add one with `flotilla account add`"}`);
      }
      accounts = [...new Set(accounts)];
    } else {
      accounts = [...new Set(accounts)];
    }
  }

  return { ...(preset ? { agent: ask.agent } : {}), harness: harnessName!, model: model?.id ?? wanted, ...(effort ? { effort } : {}), accounts };
}

export interface ModelChoice {
  id: string;
  label: string;
  group: string;
  efforts: string[];
  defaultEffort?: string;
  /** Accounts that can run it, the one to offer first at the head. */
  accounts: string[];
  /** What it needs, when no account can run it. */
  needs?: string;
}

export interface LaunchChoices {
  /** `default` is the model to offer first; `effort` the effort to offer first on models that take it. */
  harnesses: { id: string; label: string; default?: string; effort?: string; models: ModelChoice[] }[];
  accounts: { name: string; label: string; vendor: string; billing: "key" | "plan" | "none"; ready: boolean; why?: string; note?: string; hosts?: string[] }[];
}

const GROUPS: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", openrouter: "OpenRouter", llmgateway: "llmgateway", mistral: "Mistral", xai: "xAI", opencode: "OpenCode", "opencode-go": "OpenCode Go" };

/** Everything the page's launch form offers: each harness's models, runnable ones first, with the accounts for each. */
export function launchChoices(config: Pick<Config, "accounts" | "defaults">, catalog: Catalog, check: (name: string) => string | undefined): LaunchChoices {
  const why = new Map(Object.keys(config.accounts).map((name) => [name, check(name)]));
  const ready = (name: string) => why.get(name) === undefined;
  return {
    harnesses: catalog.map((h) => {
      const models = h.models.map((m): ModelChoice => {
        const accounts = accountsFor(m, config, ready);
        return {
          id: m.id,
          label: m.label,
          group: GROUPS[m.provider ?? ""] ?? m.provider ?? "",
          efforts: m.efforts,
          ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
          accounts,
          ...(accounts.some(ready) ? {} : { needs: accounts.length ? `${accounts[0]}'s credential, which is missing` : needsOf(m) }),
        };
      });
      const runnable = models.filter((m) => !m.needs);
      const mine = config.defaults?.[h.id];
      return {
        id: h.id,
        label: h.label,
        default: (runnable.find((m) => m.id === mine?.model) ?? runnable.find((m) => m.id === h.default) ?? runnable[0])?.id,
        ...(mine?.effort ? { effort: mine.effort } : {}),
        models: [...runnable, ...models.filter((m) => m.needs)],
      };
    }),
    accounts: Object.entries(config.accounts).map(([name, a]) => {
      const hosts = hostsOfAccounts([name], config);
      return {
        name,
        label: describeAccount(a),
        vendor: a.vendor,
        billing: isPlan(a) ? "plan" : isServiceAccount(a) ? "none" : "key",
        ready: ready(name),
        ...(why.get(name) ? { why: why.get(name) } : {}),
        ...(a.note ? { note: a.note } : {}),
        ...(hosts.length ? { hosts } : {}),
      };
    }),
  };
}
