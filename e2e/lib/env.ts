// Keys for a run come from the environment, or from an env file of NAME=value lines
// (~/.config/flotilla/e2e.env by default). Values are never printed; only names are.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

export const DEFAULT_ENV_FILE = `${homedir()}/.config/flotilla/e2e.env`;

/** Parses NAME=value lines (optionally `export`ed, optionally quoted). Comments and blanks are skipped. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[m[1]] = value;
  }
  return out;
}

/** Fills process.env from the file for names not already set. Returns the names it set. */
export function loadEnvFile(path = DEFAULT_ENV_FILE, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!existsSync(path)) return [];
  const set: string[] = [];
  for (const [k, v] of Object.entries(parseEnvFile(readFileSync(path, "utf8")))) {
    if (env[k] === undefined || env[k] === "") {
      env[k] = v;
      set.push(k);
    }
  }
  return set;
}

/** Every secret value the run knows, so logs and the report can be scrubbed of them. */
export function secretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env)
    .filter(([k, v]) => v && v.length >= 12 && /(KEY|TOKEN|SECRET|PASSWORD)/.test(k))
    .map(([, v]) => v as string);
}

const SHAPES = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /lin_api_[A-Za-z0-9]{20,}/g,
  /sk-[A-Za-z0-9]{32,}/g,
];

/** Replaces known secret values and well-known token shapes with [redacted]. */
export function scrub(text: string, secrets: string[] = secretValues()): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  for (const re of SHAPES) out = out.replace(re, "[redacted]");
  return out;
}
