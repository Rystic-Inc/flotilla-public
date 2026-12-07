// The secrets flotilla has read, and the shapes of well-known tokens, kept out
// of what it writes to its logs and of what boats report to a coordinator.
// A value is shown as [redacted:NAME]; a token known only by its shape as
// [redacted].

/** Shorter values are too likely to be ordinary words to be replaced everywhere. */
const MIN_LENGTH = 8;

/** Env-file variables whose names say they hold a secret; ids, URLs and logins are left as they are. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|TOTP|CODES|CREDENTIAL|PRIVATE|AUTH|COOKIE|SESSION|DSN|WEBHOOK/i;

/** Tokens recognizable by their form, for secrets flotilla never held itself. */
const SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\blin_api_[A-Za-z0-9]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
];

const known = new Map<string, string>();
let ordered: [string, string][] | undefined;

/** Remembers a secret so it is redacted from now on, in plain and JSON-escaped form. */
export function rememberSecret(name: string, value: string | undefined): void {
  if (!value || value.length < MIN_LENGTH) return;
  for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) known.set(form, name);
  ordered = undefined;
}

/** Remembers the variables of an env file whose names say they are secrets. */
export function rememberEnvSecrets(vars: Record<string, string>): void {
  for (const [name, value] of Object.entries(vars)) if (SECRET_NAME.test(name)) rememberSecret(name, value);
}

/** Forgets every remembered secret (for tests). */
export function forgetSecrets(): void {
  known.clear();
  ordered = undefined;
}

/** The text with every remembered secret and every well-known token shape replaced. */
export function redact(text: string): string {
  if (!text) return text;
  ordered ??= [...known.entries()].sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [value, name] of ordered) if (out.includes(value)) out = out.split(value).join(`[redacted:${name}]`);
  for (const shape of SHAPES) out = out.replace(shape, "[redacted]");
  return out;
}

/** A copy of a value with every string in it redacted. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}

/** Writes one timestamped, redacted line to flotilla's log (stderr). */
export function logLine(line: string, write: (s: string) => unknown = (s) => process.stderr.write(s)): void {
  write(`${new Date().toISOString()} ${redact(line)}\n`);
}
