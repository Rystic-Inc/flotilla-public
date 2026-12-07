// Secrets never live in flotilla's config: a config names where each one is,
// and it is read at the moment a boat needs it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type SecretRef = { fromEnv: string } | { fromFile: string } | { fromCommand: string };

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}

/** Parses `NAME=value` lines, with an optional `export` and single or double quotes. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.length >= 2 && value[0] === "'" && value.at(-1) === "'") {
      value = value.slice(1, -1).replaceAll("'\\''", "'");
    } else if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"') {
      value = value.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
    }
    out[m[1]] = value;
  }
  return out;
}

/** The process environment, filled in from env files for names it does not set. */
export function loadEnv(files: string[], base: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(expandHome(file), "utf8");
    } catch {
      continue;
    }
    Object.assign(env, parseEnvFile(text));
  }
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  return env;
}

export function resolveSecret(ref: SecretRef, env: Record<string, string>): string {
  if ("fromEnv" in ref) {
    const v = env[ref.fromEnv];
    if (!v) throw new Error(`${ref.fromEnv} is not set in the environment or the configured env files`);
    return v;
  }
  if ("fromFile" in ref) return readFileSync(expandHome(ref.fromFile), "utf8").trim();
  if ("fromCommand" in ref) {
    if (process.platform === "win32") {
      return execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", ref.fromCommand], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    }
    return execFileSync("/bin/sh", ["-c", ref.fromCommand], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  }
  throw new Error("a secret must be {fromEnv}, {fromFile} or {fromCommand}");
}
