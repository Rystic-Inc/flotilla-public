// A pack's image: a saved Boat snapshot with the pack's repositories cloned
// and its dependencies installed, so a new boat starts ready instead of
// cloning. It is built on a boat that never holds a key in its environment.
import type { Config, Pack } from "./config.ts";
import { reposScript, type Fleet } from "./fleet.ts";
import { isRysticEnabled, normalizeSims, pullSimulatorsScript, type RysticConfig } from "./simulators.ts";

export const imageName = (pack: string) => `flotilla-${pack}`;

export const PACK_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PACK_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export const PACK_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PACK_DIR_RE = /^[A-Za-z0-9._/~-]+$/;

export interface PackInput {
  name: string;
  repos?: string[];
  dir?: string;
  setup?: string;
  env?: Record<string, string> | string[] | string;
  rules?: string;
  accounts?: string[];
  networkAllow?: string[];
  default?: boolean;
  /** When true, update an existing starter workspace while preserving advanced config fields. */
  replace?: boolean;
}

/** Normalizes `owner/name` or a GitHub URL to `owner/name` and rejects invalid shapes. */
export function normalizeRepo(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  if (!PACK_REPO_RE.test(cleaned)) {
    throw new Error(`repository ${JSON.stringify(raw)} must be owner/name (e.g. my-org/api)`);
  }
  return cleaned;
}

/** Parses `KEY=value` lines/entries or a plain object into validated env pairs. */
export function parsePackEnv(input: Record<string, string> | string[] | string | undefined): Record<string, string> {
  if (!input) return {};
  const out: Record<string, string> = {};
  if (typeof input === "string" || Array.isArray(input)) {
    const lines = typeof input === "string" ? input.split(/\r?\n/) : input;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) throw new Error(`env entry ${JSON.stringify(line)} must be KEY=value`);
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1);
      if (!PACK_ENV_KEY_RE.test(key)) throw new Error(`invalid env variable name ${JSON.stringify(key)}`);
      out[key] = val;
    }
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    const key = k.trim();
    if (!PACK_ENV_KEY_RE.test(key)) throw new Error(`invalid env variable name ${JSON.stringify(k)}`);
    out[key] = String(v ?? "");
  }
  return out;
}

/** Creates or updates a starter workspace (pack) in `config.packs`. */
export function savePack(config: Config, input: PackInput): Pack {
  const name = input.name.trim();
  if (!PACK_NAME_RE.test(name)) {
    throw new Error(`starter workspace name ${JSON.stringify(input.name)} must be lower-case letters, digits and dashes, at most 40`);
  }
  if (name === "none") {
    throw new Error(`"none" is reserved for launching a blank machine; choose another workspace name`);
  }
  const existing = config.packs[name];
  if (existing && !input.replace) {
    throw new Error(`starter workspace ${name} already exists; edit it or pass --replace`);
  }
  const next: Pack = existing ? { ...existing } : {};

  if (input.repos !== undefined) {
    const repos = [...new Set(input.repos.map((r) => r.trim()).filter(Boolean).map(normalizeRepo))];
    if (repos.length) next.repos = repos;
    else delete next.repos;
  }
  if (input.dir !== undefined) {
    const dir = input.dir.trim().replace(/^~?\/+|\/+$/g, "");
    if (dir) {
      if (!PACK_DIR_RE.test(dir) || dir.split("/").includes("..")) {
        throw new Error(`directory ${JSON.stringify(input.dir)} must be a relative path under ~ with no ".."`);
      }
      next.dir = dir;
    } else {
      delete next.dir;
    }
  }
  if (input.setup !== undefined) {
    const setup = input.setup.trim();
    if (setup) next.setup = setup;
    else delete next.setup;
  }
  if (input.env !== undefined) {
    const env = parsePackEnv(input.env);
    if (Object.keys(env).length) next.env = env;
    else delete next.env;
  }
  if (input.rules !== undefined) {
    const rules = input.rules.trim();
    if (rules) next.rules = rules;
    else delete next.rules;
  }
  if (input.accounts !== undefined) {
    const accounts = [...new Set(input.accounts.map((a) => a.trim()).filter(Boolean))];
    for (const a of accounts) {
      if (!config.accounts[a]) {
        throw new Error(`unknown account ${a}; known: ${Object.keys(config.accounts).join(", ") || "none"}`);
      }
    }
    if (accounts.length) next.accounts = accounts;
    else delete next.accounts;
  }
  if (input.networkAllow !== undefined) {
    const hosts = [...new Set(input.networkAllow.map((h) => h.trim()).filter(Boolean))];
    if (hosts.length) next.networkAllow = hosts;
    else delete next.networkAllow;
  }

  config.packs[name] = next;
  if (input.default === true) config.defaultPack = name;
  else if (input.default === false && config.defaultPack === name) delete config.defaultPack;
  return next;
}

/** Removes a starter workspace (pack) from `config.packs` and clears `defaultPack` if it pointed to it. */
export function removePack(config: Config, name: string): void {
  if (!config.packs[name]) {
    throw new Error(`no starter workspace named ${name}; known: ${Object.keys(config.packs).join(", ") || "none"}`);
  }
  delete config.packs[name];
  if (config.defaultPack === name) delete config.defaultPack;
}

/** Sets or clears `config.defaultPack` (`null` or `"none"` clears it). */
export function setDefaultPack(config: Config, name: string | null): void {
  if (!name || name === "none") {
    delete config.defaultPack;
    return;
  }
  if (!config.packs[name]) {
    throw new Error(`no starter workspace named ${name}; known: ${Object.keys(config.packs).join(", ") || "none"}`);
  }
  config.defaultPack = name;
}

/** Where the builder reads tokens from; each file is removed before anything is cloned or pulled. */
const TOKEN_FILE = "/tmp/flotilla-gh";
const RYSTIC_TOKEN_FILE = "/tmp/flotilla-rystic";

/**
 * A pack as the image builder reads it. `prepareWithGitHubToken` is an
 * explicit opt-in to leave the GitHub token in the shell while `prepare` runs
 * (e.g. installing private dependencies); otherwise it is unset first, so a
 * dependency's install script cannot read it.
 */
export type BuildPack = Pack & { prepareWithGitHubToken?: boolean };

/** The builder's script: clone the repositories, pull any pack simulators, run `prepare`, and leave no token behind. */
export function buildScript(pack: BuildPack, withToken: boolean, opts: { withRysticToken?: boolean; rystic?: RysticConfig } = {}): string {
  const sims = normalizeSims(pack.sims);
  return [
    "set -e",
    // Tokens live only in this shell: nothing below writes them to disk.
    ...(withToken ? [`export GH_TOKEN="$(cat ${TOKEN_FILE})"`, `rm -f ${TOKEN_FILE}`, "gh auth setup-git"] : []),
    ...(opts.withRysticToken ? [`export RYSTIC_TOKEN="$(cat ${RYSTIC_TOKEN_FILE})"`, `rm -f ${RYSTIC_TOKEN_FILE}`] : []),
    // In a subshell, so the prepare script starts in the home directory.
    ...(pack.repos?.length ? ["(", reposScript(pack), ")"] : []),
    ...(sims.length ? ["(", pullSimulatorsScript(sims, opts.rystic), ")"] : []),
    ...(opts.withRysticToken ? ["unset RYSTIC_TOKEN"] : []),
    ...(withToken && pack.prepare && !pack.prepareWithGitHubToken ? ["unset GH_TOKEN GITHUB_TOKEN"] : []),
    ...(pack.prepare ? ["set +e", pack.prepare, "set -e"] : []),
    // A credential in a remote's address or in gh's / rystic's own config would be frozen into the image.
    `! grep -rIl --include=config -E "https://[^/@ ]+@github.com" ~ 2>/dev/null | grep -q . || { echo "a git remote holds a credential"; exit 1; }`,
    "test ! -e ~/.config/gh/hosts.yml || { echo 'gh is signed in on the builder'; exit 1; }",
    ...(sims.length
      ? [
          "test ! -e ~/.rystic/credentials.json || { echo 'rystic credentials are on the builder'; exit 1; }",
          "test ! -e ~/.rystic/rystic-license.json || { echo 'rystic license is on the builder'; exit 1; }",
        ]
      : []),
    "echo image ready",
  ].join("\n");
}

/**
 * Builds a pack's image and records it in the config. The builder is a boat
 * with no account environment that is deleted when the snapshot is saved.
 */
export async function buildImage(fleet: Fleet, packName: string, save: (config: Config) => void, log: (line: string) => void = () => {}): Promise<string> {
  const pack = fleet.config.packs[packName];
  if (!pack) throw new Error(`no pack named ${packName}; known: ${Object.keys(fleet.config.packs).join(", ") || "none"}`);
  const sims = normalizeSims(pack.sims);
  if (!pack.repos?.length && !pack.prepare && !sims.length) throw new Error(`pack ${packName} has no repos, no sims and no prepare script, so there is nothing to put in an image`);
  if (sims.length && !isRysticEnabled(fleet.config)) {
    throw new Error(`pack ${packName} lists simulators (${sims.join(", ")}), but Rystic simulators are off; turn them on with \`flotilla rystic on\` first`);
  }
  const token = fleet.accountEnv(pack.accounts ?? []).GH_TOKEN;
  const rysticToken = sims.length ? fleet.rysticToken() : undefined;
  if (sims.length && !rysticToken) {
    throw new Error(`pack ${packName} lists simulators (${sims.join(", ")}), which require a Rystic API key; run \`flotilla rystic on\` first`);
  }
  const name = imageName(packName);
  log(`starting a builder boat (${fleet.config.boat.type})…`);
  const files = [
    ...(token ? [{ path: TOKEN_FILE, content: token }] : []),
    ...(rysticToken ? [{ path: RYSTIC_TOKEN_FILE, content: rysticToken }] : []),
  ];
  const builder = await fleet.boat.create({
    name: `${fleet.config.boat.namePrefix}build-${packName}`,
    type: fleet.config.boat.type,
    ttlSeconds: 3 * 3600,
    noEnv: true,
    labels: { "flotilla.build": packName },
    files,
  });
  try {
    await fleet.boat.waitReady(builder.id);
    const parts = [
      pack.repos?.length ? `cloning ${pack.repos.join(", ")}` : "",
      sims.length ? `pulling simulators (${sims.join(", ")})` : "",
      pack.prepare ? "running the prepare script" : "",
    ].filter(Boolean);
    log(`${parts.join(", ")}; this can take several minutes…`);
    const built = await fleet.runScript(builder.id, buildScript(pack, Boolean(token), { withRysticToken: Boolean(rysticToken), rystic: fleet.config.rystic }), 3600);
    if (built.exitCode !== 0) throw new Error(`the image build failed:\n${built.tail.trim()}`);
    log(built.tail.trim().split("\n").slice(-12).join("\n"));
    log(`saving the snapshot ${name}…`);
    await fleet.boat.saveSnapshot(builder.id, name);
    const deadline = Date.now() + 30 * 60_000;
    for (;;) {
      const s = await fleet.boat.savedSnapshot(name);
      if (s?.status === "ready") break;
      if (s?.status === "failed") throw new Error(`saving the snapshot failed${s.error ? `: ${s.error}` : ""}`);
      if (Date.now() > deadline) throw new Error(`the snapshot was still ${s?.status ?? "missing"} after 30 minutes`);
      await new Promise((r) => setTimeout(r, fleet.pollMs));
    }
  } finally {
    await fleet.boat.delete(builder.id).catch((e) => log(`could not delete the builder ${builder.id}: ${(e as Error).message}`));
  }
  pack.image = name;
  save(fleet.config);
  return name;
}
