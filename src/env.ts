// Secrets never live in flotilla's config: a config names where each one is,
// and it is read at the moment a boat needs it.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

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

// A `fromCommand` runs on this machine, so a config.json from someone else is
// code. A command runs only when it is one flotilla writes itself (an OS secret
// store lookup) or one this person approved, recorded outside the config.

/** Where approved commands are kept: this machine only, never in config.json. */
export function trustFilePath(): string {
  return expandHome(process.env.FLOTILLA_TRUST_FILE ?? "~/.config/flotilla/trusted-commands.json");
}

/** The secret-store lookups flotilla writes itself (src/accounts.ts); their fixed shapes leave no room for other code. */
const BUILTIN_COMMANDS = [
  /^security find-generic-password -s flotilla:[a-z0-9-]+:[A-Za-z0-9_]+ -w$/,
  /^secret-tool lookup service flotilla account [a-z0-9-]+ variable [A-Za-z0-9_]+$/,
];

/**
 * The Windows DPAPI lookup, only for a file in flotilla's own secrets directory named `<account>.<VAR>.dpapi`.
 * PowerShell also ends a quoted string at curly quotes and expands `$(...)`, so the path may hold only plain
 * ASCII path characters: any other path is a command the person must approve.
 */
const WIN_DPAPI_BUILTIN = /^powershell -NoProfile -NonInteractive -Command "\[Net\.NetworkCredential\]::new\('', \(ConvertTo-SecureString \(Get-Content -Raw -LiteralPath '([A-Za-z0-9 _.:\\/-]+)'\)\.Trim\(\)\)\)\.Password"$/;

/** The directory windowsStore (src/accounts.ts) keeps its `.dpapi` files in. */
export function dpapiSecretsDir(): string {
  return join(dirname(expandHome(process.env.FLOTILLA_CONFIG ?? "~/.config/flotilla/config.json")), "secrets");
}

function isBuiltinDpapi(command: string): boolean {
  const m = WIN_DPAPI_BUILTIN.exec(command);
  if (!m) return false;
  const path = m[1];
  return dirname(path) === dpapiSecretsDir() && /^[a-z0-9-]+\.[A-Za-z0-9_]+\.dpapi$/.test(basename(path));
}

export function isBuiltinCommand(command: string): boolean {
  return BUILTIN_COMMANDS.some((re) => re.test(command)) || isBuiltinDpapi(command);
}

function readTrusted(): string[] {
  const path = trustFilePath();
  if (!existsSync(path)) return [];
  if (process.platform !== "win32" && (statSync(path).mode & 0o022) !== 0) {
    throw new Error(`${path} can be changed by other users; run \`chmod 600 ${path}\` before flotilla trusts it`);
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { commands?: unknown };
  return Array.isArray(parsed.commands) ? parsed.commands.filter((c): c is string => typeof c === "string") : [];
}

function writeTrusted(commands: string[]): void {
  const path = trustFilePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ commands }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

export function isTrustedCommand(command: string): boolean {
  return isBuiltinCommand(command) || readTrusted().includes(command);
}

/** Records that this person approved running exactly `command` on this machine. */
export function trustCommand(command: string): void {
  if (isBuiltinCommand(command)) return;
  const commands = readTrusted();
  if (!commands.includes(command)) writeTrusted([...commands, command]);
}

/** Forgets an approval; true when there was one. */
export function untrustCommand(command: string): boolean {
  const commands = readTrusted();
  if (!commands.includes(command)) return false;
  writeTrusted(commands.filter((c) => c !== command));
  return true;
}

/** Thrown instead of running a `fromCommand` nobody on this machine approved. */
export class UntrustedCommandError extends Error {
  readonly command: string;
  constructor(command: string) {
    super(
      `the config asks to run a command on this machine that you have not approved: ${JSON.stringify(command)}. ` +
        "config.json is code; approve it only if you would run it yourself: " +
        `\`flotilla trust-command ${shellQuote(command)}\`, or \`flotilla trust-command\` to review every command in your config`,
    );
    this.name = "UntrustedCommandError";
    this.command = command;
  }
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/** Every `fromCommand` anywhere in a config, once each. */
export function commandsIn(value: unknown, out = new Set<string>()): string[] {
  if (Array.isArray(value)) for (const v of value) commandsIn(v, out);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.fromCommand === "string") out.add(o.fromCommand);
    for (const v of Object.values(o)) commandsIn(v, out);
  }
  return [...out];
}

export function resolveSecret(ref: SecretRef, env: Record<string, string>): string {
  if ("fromEnv" in ref) {
    const v = env[ref.fromEnv];
    if (!v) throw new Error(`${ref.fromEnv} is not set in the environment or the configured env files`);
    return v;
  }
  if ("fromFile" in ref) return readFileSync(expandHome(ref.fromFile), "utf8").trim();
  if ("fromCommand" in ref) {
    if (!isTrustedCommand(ref.fromCommand)) throw new UntrustedCommandError(ref.fromCommand);
    if (process.platform === "win32") {
      return execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", ref.fromCommand], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    }
    return execFileSync("/bin/sh", ["-c", ref.fromCommand], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  }
  throw new Error("a secret must be {fromEnv}, {fromFile} or {fromCommand}");
}
