// Read-only prerequisites for a native Relay runtime inside a Boat VM.
// Run with: node e2e/relay-runtime-preflight.ts
// This does not enroll a machine, validate credentials, or start an agent.
// Only presence flags and parsed version numbers leave this process.
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const PROVIDER_VARIABLES = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME",
] as const;
const CONTROL_VARIABLES = [
  "RELAY_WORKSPACE_KEY", "AGENT_RELAY_WORKSPACE_KEY", "RELAY_API_KEY",
  "CLOUD_API_ACCESS_TOKEN", "CLOUD_API_REFRESH_TOKEN", "RELAY_LAUNCH_CREDENTIAL",
] as const;

export interface ProbeContext {
  platform: string;
  arch: string;
  env: Record<string, string | undefined>;
  find(name: string): string | undefined;
  run(executable: string, args: string[]): { status: number | null; stdout: string; stderr: string };
}

export function relayRuntimePreflight(context: ProbeContext) {
  const programs = ["claude", "codex", "agent-relay-probe", "agent-relay-desktop-probe", "systemctl"];
  const paths = new Map(programs.map((name) => [name, context.find(name)]));
  const binaries = Object.fromEntries(programs.map((name) => {
    const executable = paths.get(name);
    if (!executable) return [name, { present: false, version: null }];
    if (name === "systemctl") return [name, { present: true, version: null }];
    const result = context.run(executable, ["--version"]);
    // Never return raw command output: it may contain credentials or paths.
    const version = result.status === 0
      ? result.stdout.match(/\b\d+\.\d+\.\d+(?:\.\d+)?\b/u)?.[0] ?? null : null;
    return [name, { present: true, version }];
  }));
  const systemctl = paths.get("systemctl");
  let userManager: "running" | "degraded" | "starting" | "unavailable" = "unavailable";
  if (context.platform === "linux" && systemctl) {
    const result = context.run(systemctl, ["--user", "is-system-running"]);
    const state = result.stdout.trim();
    if (["running", "degraded", "starting"].includes(state)) {
      userManager = state as typeof userManager;
    }
  }
  const providerEnvironment = Object.fromEntries(PROVIDER_VARIABLES.map((name) => [name, Boolean(context.env[name])]));
  const controlCredentialEnvironment = Object.fromEntries(CONTROL_VARIABLES.map((name) => [name, Boolean(context.env[name])]));
  const relayPresent = Boolean(paths.get("agent-relay-probe") || paths.get("agent-relay-desktop-probe"));
  return {
    schemaVersion: 1,
    platform: context.platform,
    arch: context.arch,
    binaries,
    userManager,
    providerEnvironment,
    controlCredentialEnvironment,
    linuxPrerequisitesPresent: context.platform === "linux" && relayPresent
      && Boolean(paths.get("claude") || paths.get("codex")),
    // A successful preflight must never imply a successful spawn or secure enrollment.
    validationRequired: [
      "VM-scoped bootstrap and credential isolation",
      "Coordinator identity bound as the authenticated spawn requester",
      "Harness model and effort configuration",
      "Provider proxy access from the daemon and its child processes",
      "Native follow-up delivery and tool approvals",
      "Credential refresh and recovery after sandbox stop/resume",
      "Transcript, turn-status, and interrupt integration",
    ],
  };
}

function executableOnPath(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const file = join(directory, name);
    try { accessSync(file, constants.X_OK); return file; } catch { /* try the next directory */ }
  }
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = relayRuntimePreflight({
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    find: executableOnPath,
    run(executable, args) {
      const result = spawnSync(executable, args, {
        encoding: "utf8", timeout: 5000, maxBuffer: 16_384,
        // The version/status checks need no provider or Relay credentials.
        env: { PATH: process.env.PATH, HOME: process.env.HOME,
          XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
          DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS },
      });
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
