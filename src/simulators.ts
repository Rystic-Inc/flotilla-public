// Optional BYOK Rystic simulators for boats: catalog, stack file generation,
// headless CLI installation, env/gateway wiring, per-harness MCP registration,
// house rules, and dashboard URL helpers.
import type { Account, Config } from "./config.ts";
import { simLogoDataUri } from "./sim-logos.ts";

/** Plain display label recording which simulators a boat runs (not used for billing). */
export const FLOTILLA_SIMS_LABEL = "flotilla.sims";

/** Where the generated stack file and running instance metadata live on a boat. */
export const RYSTIC_STACK_FILE = ".flotilla/rystic.yaml";
export const RYSTIC_SIMS_STATE_FILE = ".flotilla/sims.json";
export const RYSTIC_SIMS_ENV_FILE = ".flotilla/sims-env.sh";
/** Names the simulators whose claimed hosts the boat could not read; empty when it read them all. */
export const NO_PROXY_WARNING_FILE = ".flotilla/noproxy-warning";
export const RYSTIC_PROJECT = "flotilla";

/** Defaults from the headless Linux CLI contract. */
export const DEFAULT_INSTALL_URL = "https://www.rystic.ai/install.sh";
export const DEFAULT_RYSTIC_HOSTS = [
  "lease.rystic.ai",
  "www.rystic.ai",
  "release-assets.githubusercontent.com",
] as const;

/** Optional BYOK Rystic simulator configuration (off by default). */
export interface RysticConfig {
  /** Turn Rystic simulators on or off. Off by default; requires a `rystic` account key to turn on. */
  enabled?: boolean;
  /** Account name holding the user's Rystic API key (`RYSTIC_TOKEN`). Defaults to the first `rystic` account. */
  account?: string;
  /** Install script URL (default: https://www.rystic.ai/install.sh). */
  installUrl?: string;
  /** Override RYSTIC_CLI_ENDPOINT for the CLI release resolver. */
  cliEndpoint?: string;
  /** Simulator runner on boats: "native" (default, no Docker required) or "docker". */
  runner?: "native" | "docker";
}

/** True only when Rystic simulators have been explicitly turned on. */
export function isRysticEnabled(config?: Pick<Config, "rystic">): boolean {
  return Boolean(config?.rystic?.enabled);
}

/** Finds the configured `rystic` account name holding `RYSTIC_TOKEN`, if any. */
export function findRysticAccount(config?: Pick<Config, "accounts" | "rystic">): string | undefined {
  if (!config) return undefined;
  const named = config.rystic?.account;
  if (named && config.accounts[named] && "RYSTIC_TOKEN" in config.accounts[named].env) return named;
  for (const [name, account] of Object.entries(config.accounts)) {
    if (account.vendor === "rystic" || "RYSTIC_TOKEN" in account.env) return name;
  }
  return undefined;
}

export interface SimulatorSpec {
  /** Short canonical id used in labels, CLI flags, pack config and rystic.yaml service names. */
  id: string;
  /** Product name understood by `rystic pull` and `rystic.yaml` (e.g. `stripe-twin`). */
  product: string;
  /** Human-readable service name shown in the UI and rules. */
  label: string;
  /** Label for the state UI link (e.g. "Stripe dashboard"). */
  uiLabel: string;
  /** Primary vendor hosts routed to this simulator when `intercept` is true. */
  hosts: string[];
  /** Whether the rystic gateway intercepts vendor hosts for this simulator. */
  intercept: boolean;
  /** Shown in the primary checkbox row on the launch form (the rest sit under "More"). */
  featured?: boolean;
  /** Alternative names accepted by normalizeSims (in addition to `id` and `product`). */
  aliases?: string[];
  /** Model vendor if this simulator intercepts an AI provider's host (never enabled by default). */
  modelVendor?: string;
}

export interface SimulatorView {
  id: string;
  product: string;
  label: string;
  uiLabel: string;
  hosts: string[];
  intercept: boolean;
  featured: boolean;
  modelVendor?: string;
  logo?: string;
}

export interface RunningSimulator {
  id: string;
  product: string;
  label: string;
  uiLabel: string;
  port: number;
  localUrl: string;
  status: string;
}

export interface SimulatorUi {
  id: string;
  label: string;
  uiLabel: string;
  port: number;
  url: string;
}

export const SIMULATORS: readonly SimulatorSpec[] = [
  { id: "stripe", product: "stripe-twin", label: "Stripe", uiLabel: "Stripe dashboard", hosts: ["api.stripe.com", "billing.stripe.com", "buy.stripe.com"], intercept: true, featured: true },
  { id: "slack", product: "slack-twin", label: "Slack", uiLabel: "Slack workspace", hosts: ["slack.com", "slack-files.com"], intercept: true, featured: true },
  { id: "github-pulls", product: "github-pulls-twin", label: "GitHub", uiLabel: "GitHub", hosts: ["api.github.com", "github.com"], intercept: true, featured: true, aliases: ["github"] },
  { id: "linear", product: "linear-twin", label: "Linear", uiLabel: "Linear workspace", hosts: ["api.linear.app"], intercept: true, featured: true },
  { id: "resend", product: "resend-twin", label: "Resend", uiLabel: "Resend dashboard", hosts: ["api.resend.com"], intercept: true, featured: true },
  { id: "clerk", product: "clerk-twin", label: "Clerk", uiLabel: "Clerk dashboard", hosts: ["api.clerk.com", "clerk.accounts.dev"], intercept: true, featured: true },
  { id: "posthog", product: "posthog-twin", label: "PostHog", uiLabel: "PostHog", hosts: ["us.posthog.com", "us.i.posthog.com", "eu.posthog.com"], intercept: true, featured: true },
  { id: "s3", product: "s3-twin", label: "Amazon S3", uiLabel: "S3 console", hosts: ["s3.amazonaws.com", "s3.us-east-1.amazonaws.com"], intercept: true, featured: true, aliases: ["aws-s3"] },
  { id: "shopify", product: "shopify-twin", label: "Shopify", uiLabel: "Shopify admin", hosts: ["myshopify.com"], intercept: true },
  { id: "paypal", product: "paypal-twin", label: "PayPal", uiLabel: "PayPal", hosts: ["api-m.paypal.com", "api-m.sandbox.paypal.com"], intercept: true },
  { id: "jira", product: "jira-twin", label: "Jira", uiLabel: "Jira", hosts: ["atlassian.net"], intercept: true },
  { id: "notion", product: "notion-twin", label: "Notion", uiLabel: "Notion", hosts: ["api.notion.com"], intercept: true },
  { id: "airtable", product: "airtable-twin", label: "Airtable", uiLabel: "Airtable", hosts: ["api.airtable.com"], intercept: true },
  { id: "dropbox", product: "dropbox-twin", label: "Dropbox", uiLabel: "Dropbox", hosts: ["api.dropboxapi.com", "content.dropboxapi.com"], intercept: true },
  { id: "gmail", product: "gmail-twin", label: "Gmail", uiLabel: "Gmail", hosts: ["gmail.googleapis.com"], intercept: true },
  { id: "google-drive", product: "google-drive-twin", label: "Google Drive", uiLabel: "Google Drive", hosts: ["www.googleapis.com"], intercept: true, aliases: ["drive", "gdrive"] },
  { id: "okta", product: "okta-twin", label: "Okta", uiLabel: "Okta", hosts: ["okta.com"], intercept: true },
  { id: "quickbooks", product: "quickbooks-twin", label: "QuickBooks", uiLabel: "QuickBooks", hosts: ["quickbooks.api.intuit.com", "sandbox-quickbooks.api.intuit.com"], intercept: true },
  { id: "lob", product: "lob-twin", label: "Lob", uiLabel: "Lob", hosts: ["api.lob.com"], intercept: true },
  { id: "kalshi", product: "kalshi-twin", label: "Kalshi", uiLabel: "Kalshi", hosts: ["api.elections.kalshi.com", "demo-api.kalshi.co"], intercept: true },
  { id: "modal", product: "modal-twin", label: "Modal", uiLabel: "Modal", hosts: [], intercept: false },
  { id: "word", product: "word-twin", label: "Word", uiLabel: "Word", hosts: [], intercept: false },
  // Model-vendor simulators: never enabled unless chosen explicitly so the agent's own model traffic is untouched.
  { id: "anthropic", product: "anthropic-twin", label: "Anthropic", uiLabel: "Anthropic", hosts: ["api.anthropic.com"], intercept: true, modelVendor: "anthropic" },
  { id: "gemini", product: "gemini-twin", label: "Gemini", uiLabel: "Gemini", hosts: ["generativelanguage.googleapis.com"], intercept: true, modelVendor: "google" },
];

const BY_TOKEN = new Map<string, SimulatorSpec>();
for (const s of SIMULATORS) {
  BY_TOKEN.set(s.id, s);
  BY_TOKEN.set(s.product, s);
  for (const alias of s.aliases ?? []) BY_TOKEN.set(alias, s);
}

/** Finds a simulator by id, product name (`stripe-twin`), or alias (`github`). */
export function findSimulator(name: string): SimulatorSpec | undefined {
  const key = name.trim().toLowerCase();
  if (!key) return undefined;
  return BY_TOKEN.get(key) ?? (key.endsWith("-twin") ? BY_TOKEN.get(key.slice(0, -5)) : undefined);
}

/** Validates, resolves aliases, and deduplicates a list of simulator names. */
export function normalizeSims(names?: readonly string[]): string[] {
  if (!names?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const spec = findSimulator(trimmed);
      if (!spec) {
        const known = SIMULATORS.map((s) => s.id).join(", ");
        throw new Error(`unknown simulator ${JSON.stringify(trimmed)}; known: ${known}`);
      }
      if (!seen.has(spec.id)) {
        seen.add(spec.id);
        out.push(spec.id);
      }
    }
  }
  return out;
}

/** Parses the `flotilla.sims` display label back into simulator ids. */
export function parseSimulatorLabel(value: string | undefined): string[] {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "0" || trimmed.toLowerCase() === "false") return [];
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Simulator metadata for the page's launch form, including inline SVG data-URI logos. */
export function simulatorCatalog(): SimulatorView[] {
  return SIMULATORS.map((s) => ({
    id: s.id,
    product: s.product,
    label: s.label,
    uiLabel: s.uiLabel,
    hosts: [...s.hosts],
    intercept: s.intercept,
    featured: Boolean(s.featured),
    ...(s.modelVendor ? { modelVendor: s.modelVendor } : {}),
    ...(simLogoDataUri(s.id) ? { logo: simLogoDataUri(s.id) } : {}),
  }));
}

/** Outbound hosts added ONLY to a boat launched with Rystic simulators. */
export function simulatorHosts(cfg?: RysticConfig): string[] {
  const hosts = new Set<string>(DEFAULT_RYSTIC_HOSTS);
  for (const raw of [cfg?.installUrl, cfg?.cliEndpoint]) {
    if (!raw) continue;
    try {
      hosts.add(new URL(raw).hostname);
    } catch {
      // Ignore malformed overrides here; the CLI surfaces them if used.
    }
  }
  if (cfg?.runner === "docker") hosts.add("registry.rystic.ai");
  return [...hosts];
}

/**
 * Warnings when a chosen simulator intercepts the same vendor the boat's own
 * model account calls (e.g. simulating Anthropic on a Claude boat).
 */
export function modelVendorConflicts(sims: readonly string[], accounts: readonly Account[]): string[] {
  const vendors = new Set(accounts.map((a) => a.vendor));
  const warnings: string[] = [];
  for (const id of sims) {
    const spec = findSimulator(id);
    if (spec?.modelVendor && vendors.has(spec.modelVendor)) {
      warnings.push(
        `simulator ${spec.label} intercepts ${spec.hosts.join(", ")}, which is the same vendor as this boat's ${spec.modelVendor} model account`,
      );
    }
  }
  return warnings;
}

const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** A host as a NO_PROXY entry (`*.example.com` becomes `.example.com`), or undefined when it is not a plain host name. */
function noProxyEntry(host: string): string | undefined {
  const entry = host.trim().toLowerCase().replace(/^\*\./, ".");
  return /^\.?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(entry) ? entry : undefined;
}

/** Whether two hosts (or `.suffix` entries) name the same host, or one sits under the other. */
function overlaps(a: string, b: string): boolean {
  const x = a.replace(/^\./, "");
  const y = b.replace(/^\./, "");
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}

const interceptSpecs = (sims: readonly string[]) =>
  normalizeSims(sims)
    .map((id) => findSimulator(id)!)
    .filter((s) => s.intercept);

const hostEntries = (hosts: readonly string[]) => [...new Set(hosts.map(noProxyEntry).filter((h): h is string => Boolean(h)))];

/**
 * The NO_PROXY entries for the hosts a boat reaches for real (its allow-list:
 * GitHub, model, account and allowed hosts). The Rystic gateway refuses any
 * host a simulator claims unless that simulator runs, so these skip it. Each
 * exact host also goes as `.host`, which Node's `https` needs for subdomains.
 * A host a chosen simulator claims stays on the gateway; the boat drops the
 * rest of its claims by the simulator's own description (`noProxyScript`).
 */
export function boatDirectHosts(sims: readonly string[], hosts: readonly string[]): string[] {
  const specs = interceptSpecs(sims);
  if (!specs.length) return [];
  const claimed = specs.flatMap((s) => s.hosts);
  const entries = hostEntries(hosts).flatMap((h) => (h.startsWith(".") ? [h] : [h, `.${h}`]));
  return [...new Set(entries)].filter((h) => !claimed.some((c) => overlaps(h, c)));
}

/** Warnings when a chosen simulator claims a host the boat itself reaches for real, such as GitHub for git and gh. */
export function simulatedBoatHosts(sims: readonly string[], hosts: readonly string[]): string[] {
  const entries = hostEntries(hosts);
  const warnings: string[] = [];
  for (const spec of interceptSpecs(sims)) {
    if (spec.modelVendor) continue;
    const taken = entries.filter((h) => spec.hosts.some((c) => overlaps(h, c)));
    if (taken.length) {
      const own = spec.id === "github-pulls" ? "this boat's own calls there, git and gh included," : "this boat's own calls there";
      warnings.push(`simulator ${spec.label} intercepts ${taken.join(", ")}, so ${own} reach the simulator, not the real service`);
    }
  }
  return warnings;
}

// Run on the boat: reads each chosen simulator's claimed hosts from the CLI's gateway catalog (`describe --shipyard`,
// else plain `describe` on an older CLI), drops the direct hosts they cover, appends the rest to NO_PROXY, and names
// in the warning file each simulator whose claims it could not read.
const NO_PROXY_JS = [
  "const {execFileSync}=require('child_process'),fs=require('fs');",
  "const [file,list,warnFile,...products]=process.argv.slice(1);",
  "const run=(args)=>{let out;try{out=execFileSync('rystic',args,{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:60000,maxBuffer:64<<20});}catch(e){out=e.stdout;}try{return JSON.parse(String(out||'')).data;}catch{return null;}};",
  "const arr=(x)=>Array.isArray(x)?x:[];",
  "const hostsOf=(r)=>[...arr(r.service_hosts),...arr(r.route_hosts),...arr(r.shared_hosts),...arr(r.regional_hosts&&r.regional_hosts.hosts)];",
  "const shipyard=(ps)=>{const d=run(['describe','--shipyard',...ps,'--json']);return d&&Array.isArray(d.shipyard)?d.shipyard:[];};",
  "const read=(r)=>r&&(Array.isArray(r.service_hosts)||Array.isArray(r.route_hosts));",
  "const reports=shipyard(products);",
  "const claimed=[],unread=[],partial=[];",
  "for(const p of products){const mine=(rs)=>rs.find((x)=>x&&x.product===p);let r=mine(reports);if(!read(r))r=mine(shipyard([p]));",
  "if(!read(r)){const d=run(['describe',p,'--json']);r=d&&Array.isArray(d.twins)?d.twins[0]:null;if(read(r))partial.push(p);}",
  "if(read(r))claimed.push(...hostsOf(r));else unread.push(p);}",
  "const bare=(h)=>String(h).toLowerCase().replace(/^\\*?\\./,'');",
  "const over=(a,b)=>{a=bare(a);b=bare(b);return a===b||a.endsWith('.'+b)||b.endsWith('.'+a);};",
  "const keep=list.split(',').filter((h)=>h&&!claimed.some((c)=>over(h,c)));",
  "if(keep.length){const s=keep.join(',');fs.appendFileSync(file,['NO_PROXY','no_proxy'].map((v)=>'export '+v+'=\"${'+v+':+$'+v+',}'+s+'\"\\n').join(''));}",
  "const lines=[];",
  "if(partial.length)lines.push('read the hosts '+partial.join(', ')+' claim from plain rystic describe, which leaves out regional and shared hosts; a newer rystic CLI lists them');",
  "if(unread.length)lines.push('could not read the hosts '+unread.join(', ')+' claim from rystic describe, so NO_PROXY may let some of them skip the simulator');",
  "fs.writeFileSync(warnFile,lines.map((l)=>l+'\\n').join(''));",
].join("");

/** The shell line that keeps the boat's direct hosts, less what `products` claim, off the gateway through NO_PROXY in the simulators' env file. */
export function noProxyScript(direct: readonly string[], products: readonly string[]): string {
  if (!direct.length) return "";
  const args = [`"$HOME/${RYSTIC_SIMS_ENV_FILE}"`, shellQuote(direct.join(",")), `"$HOME/${NO_PROXY_WARNING_FILE}"`, ...products.map(shellQuote)];
  return `node -e ${shellQuote(NO_PROXY_JS)} ${args.join(" ")}`;
}

/** Generates `~/.flotilla/rystic.yaml` for the chosen simulators. */
export function stackFileYaml(sims: readonly string[], runner: "native" | "docker" = "native"): string {
  const specs = normalizeSims(sims).map((id) => findSimulator(id)!);
  const lines = [
    "version: 1",
    `project: ${RYSTIC_PROJECT}`,
    "services:",
  ];
  for (const s of specs) {
    lines.push(`  ${s.id}:`);
    lines.push(`    product: ${s.product}`);
    lines.push(`    runner: ${runner}`);
    lines.push("    port: 0");
    if (s.intercept) lines.push("    intercept: true");
  }
  return lines.join("\n") + "\n";
}

/** Idempotent shell snippet that installs the Linux rystic CLI headless and symlinks it onto PATH. */
export function installRysticScript(cfg?: RysticConfig): string {
  const url = cfg?.installUrl ?? DEFAULT_INSTALL_URL;
  const envParts = ["RYSTIC_NO_LOGIN=1", 'RYSTIC_BIN="$HOME/.local/bin"'];
  if (cfg?.cliEndpoint) envParts.push(`RYSTIC_CLI_ENDPOINT=${shellQuote(cfg.cliEndpoint)}`);
  return [
    'export PATH="$HOME/.local/bin:$PATH"',
    "if ! command -v rystic >/dev/null 2>&1; then",
    `  curl -fsSL ${shellQuote(url)} | ${envParts.join(" ")} sh`,
    "fi",
    'if [ -x "$HOME/.local/bin/rystic" ] && [ ! -e /usr/local/bin/rystic ]; then',
    '  sudo ln -sf "$HOME/.local/bin/rystic" /usr/local/bin/rystic 2>/dev/null || true',
    "fi",
    "command -v rystic >/dev/null 2>&1",
  ].join("\n");
}

/** Pulls the chosen simulators' native binaries (or images) into RYSTIC_HOME; used by pack image builds and launch. */
export function pullSimulatorsScript(sims: readonly string[], cfg?: RysticConfig): string {
  const specs = normalizeSims(sims).map((id) => findSimulator(id)!);
  const runner = cfg?.runner ?? "native";
  const pulls = specs.map((s) =>
    runner === "native"
      ? `[ -f "\${RYSTIC_HOME:-$HOME/.rystic}/twins/${s.product}/current" ] || rystic pull ${s.product}`
      : `rystic pull --runner docker ${s.product}`,
  );
  return [installRysticScript(cfg), ...pulls].join("\n");
}

/**
 * Generates a small Node snippet that merges one MCP server entry into a JSON
 * config file, tolerating a missing or 0-byte file and preserving all other keys.
 */
function mergeJsonMcpLine(fileExpr: string, rootKey: string, entryJson: string): string {
  const js = [
    `const fs=require('fs'),p=require('path');`,
    `const f=${fileExpr};`,
    `fs.mkdirSync(p.dirname(f),{recursive:true});`,
    `const raw=fs.existsSync(f)?fs.readFileSync(f,'utf8').trim():'';`,
    `const d=raw?JSON.parse(raw):{};`,
    `if(!d[${JSON.stringify(rootKey)}]||typeof d[${JSON.stringify(rootKey)}]!=='object')d[${JSON.stringify(rootKey)}]={};`,
    `d[${JSON.stringify(rootKey)}].rystic=${entryJson};`,
    `fs.writeFileSync(f,JSON.stringify(d,null,2)+'\\n');`,
  ].join("");
  return `node -e ${shellQuote(js)} "$RYSTIC_CMD"`;
}

/**
 * Registers `rystic mcp` as a stdio MCP server for the boat's coding-agent
 * harness without clobbering existing MCP servers (such as Boat's `computer`).
 */
export function mcpConfigScript(harness: string): string {
  const header = 'RYSTIC_CMD="$(command -v rystic || echo "$HOME/.local/bin/rystic")"';
  switch (harness) {
    case "claude":
      return [
        header,
        '"$RYSTIC_CMD" mcp install --client claude-code --scope user --force >/dev/null 2>&1 || ' +
          mergeJsonMcpLine('process.env.HOME+"/.claude.json"', "mcpServers", '{type:"stdio",command:process.argv[1],args:["mcp"]}'),
        '(cd "$HOME" && "$RYSTIC_CMD" mcp install --client claude-code --scope project --force >/dev/null 2>&1) || ' +
          mergeJsonMcpLine('process.env.HOME+"/.mcp.json"', "mcpServers", '{type:"stdio",command:process.argv[1],args:["mcp"]}'),
      ].join("\n");
    case "codex": {
      const tomlFallback = [
        'mkdir -p "$HOME/.codex"',
        'grep -qs "^\\[mcp_servers\\.rystic\\]" "$HOME/.codex/config.toml" 2>/dev/null || printf \'\\n[mcp_servers.rystic]\\ncommand = "%s"\\nargs = ["mcp"]\\n\' "$RYSTIC_CMD" >> "$HOME/.codex/config.toml"',
      ].join(" && ");
      return [
        header,
        `"$RYSTIC_CMD" mcp install --client codex --scope user --force >/dev/null 2>&1 || { ${tomlFallback}; }`,
      ].join("\n");
    }
    case "antigravity":
      return [
        header,
        mergeJsonMcpLine('process.env.HOME+"/.gemini/config/mcp_config.json"', "mcpServers", '{command:process.argv[1],args:["mcp"]}'),
      ].join("\n");
    case "pi":
      return [
        header,
        mergeJsonMcpLine('process.env.HOME+"/.pi/agent/mcp.json"', "mcpServers", '{transport:"stdio",command:process.argv[1],args:["mcp"],lifecycle:"eager"}'),
      ].join("\n");
    case "opencode":
      return [
        header,
        mergeJsonMcpLine('process.env.HOME+"/.config/opencode/opencode.json"', "mcp", '{type:"local",command:[process.argv[1],"mcp"],enabled:true}'),
      ].join("\n");
    case "prime":
      return [
        header,
        mergeJsonMcpLine('process.env.HOME+"/.prime/agent/settings.json"', "mcpServers", '{type:"stdio",command:process.argv[1],args:["mcp"]}'),
      ].join("\n");
    case "kimi":
      return [
        header,
        mergeJsonMcpLine('process.env.HOME+"/.kimi-code/mcp.json"', "mcpServers", '{command:process.argv[1],args:["mcp"]}'),
      ].join("\n");
    default:
      return [
        header,
        mergeJsonMcpLine('process.env.HOME+"/.mcp.json"', "mcpServers", '{type:"stdio",command:process.argv[1],args:["mcp"]}'),
      ].join("\n");
  }
}

/**
 * Full boat startup script for simulators: installs the rystic CLI if missing,
 * pulls any missing simulator binaries, starts the stack with `rystic up`,
 * captures `rystic env` into `~/.flotilla/env.sh` with `direct` hosts kept off
 * the gateway, and registers `rystic mcp` for the boat's harness.
 */
export function startSimulatorsScript(sims: readonly string[], harness: string, envFile: string, sourceEnv: string, cfg?: RysticConfig, direct: readonly string[] = []): string {
  const specs = normalizeSims(sims).map((id) => findSimulator(id)!);
  const intercepts = specs.some((s) => s.intercept);
  // Reported only once the shells and MCP are set up, so a warning never leaves the boat half-wired.
  const warnUnread = intercepts && direct.length ? [`[ ! -s "$HOME/${NO_PROXY_WARNING_FILE}" ] || { cat "$HOME/${NO_PROXY_WARNING_FILE}" >&2; exit 3; }`] : [];
  return [
    "set -e",
    pullSimulatorsScript(sims, cfg),
    `mkdir -p "$HOME/.flotilla"`,
    `rystic up -d -f "$HOME/${RYSTIC_STACK_FILE}" --json > "$HOME/${RYSTIC_SIMS_STATE_FILE}"`,
    ...(intercepts
      ? [
          `rystic env --project ${RYSTIC_PROJECT} > "$HOME/${RYSTIC_SIMS_ENV_FILE}"`,
          `chmod 600 "$HOME/${RYSTIC_SIMS_ENV_FILE}"`,
          ...(direct.length ? [noProxyScript(direct, specs.filter((s) => s.intercept).map((s) => s.product))] : []),
          `touch "$HOME/${envFile}"`,
          `grep -qs '${RYSTIC_SIMS_ENV_FILE}' "$HOME/${envFile}" || printf '\\n[ -r "$HOME/${RYSTIC_SIMS_ENV_FILE}" ] && . "$HOME/${RYSTIC_SIMS_ENV_FILE}"\\n' >> "$HOME/${envFile}"`,
          sourceEnv,
        ]
      : []),
    mcpConfigScript(harness),
    ...warnUnread,
  ].join("\n");
}

/** House rules section telling the agent what is simulated, what is not, and how to control simulators. */
export function simulatorRules(sims: readonly string[]): string {
  const specs = normalizeSims(sims).map((id) => findSimulator(id)!);
  if (!specs.length) return "";
  const listed = specs
    .map((s) => (s.hosts.length ? `${s.label} (${s.hosts.join(", ")})` : `${s.label} (local simulator)`))
    .join(", ");
  const hasIntercept = specs.some((s) => s.intercept);
  const lines = [
    "## Simulated services (Rystic)",
    "",
    `These services are simulated locally on this boat by Rystic: ${listed}.`,
    hasIntercept
      ? "Your shell environment is already configured via `rystic env` so HTTPS calls to those vendors' API hosts land on the local simulators automatically — no real API keys for those services are needed (use any test-format key the SDK expects, e.g. `sk_test_sim` for Stripe)."
      : "Connect directly to the local simulator ports listed by `rystic ps --project flotilla` — no real API keys for those services are needed.",
    "Services not listed above are NOT simulated; do not assume other external vendors are mocked.",
    "You have the `rystic` MCP server (`rystic mcp`) registered to inspect simulator state, seed data, advance the simulated clock, inject faults, and reset simulators between test runs. You can also run `rystic ps --project flotilla` or `rystic doctor` from the shell.",
  ];
  return lines.join("\n");
}

/** Parses JSON from `rystic up --json` or `rystic ps --json` into running simulator descriptors. */
export function parseRunningSimulators(raw: string): RunningSimulator[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed?.data?.instances)
    ? parsed.data.instances
    : Array.isArray(parsed?.instances)
      ? parsed.instances
      : [];
  const out: RunningSimulator[] = [];
  for (const row of rows) {
    const port = Number(row?.port ?? 0);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const spec = findSimulator(String(row?.product ?? "")) ?? findSimulator(String(row?.name ?? ""));
    const id = spec?.id ?? String(row?.name ?? row?.product ?? `port-${port}`);
    out.push({
      id,
      product: spec?.product ?? String(row?.product ?? id),
      label: spec?.label ?? id,
      uiLabel: spec?.uiLabel ?? `${id} UI`,
      port,
      localUrl: String(row?.url ?? `http://127.0.0.1:${port}`),
      status: String(row?.status ?? "running"),
    });
  }
  return out;
}

/**
 * Turns a Boat hosted-port URL (e.g. `https://sub-42001.on.boat.dev?_token=abc`)
 * into the simulator's state UI URL (`https://sub-42001.on.boat.dev/_rystic/ui?_token=abc`).
 */
export function dashboardUrl(hostedBaseUrl: string, uiPath = "/_rystic/ui"): string {
  const u = new URL(hostedBaseUrl);
  u.pathname = uiPath.startsWith("/") ? uiPath : `/${uiPath}`;
  return u.toString();
}
