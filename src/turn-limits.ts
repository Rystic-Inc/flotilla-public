// The limits on a coordinator turn the person did not start, for a cloud
// coordinator. Its tools run in `flotilla mcp` on its own boat, so the page
// writes the running turn's limits into a file there before each turn, and
// `flotilla mcp` reads it on every tool call.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FleetTool } from "./tools.ts";

/**
 * The tools a coordinator turn nobody started ([relay] wakes, [check-in]s) may
 * use: they read the fleet or reach the person, and change nothing. Boat output
 * is untrusted, so a turn it starts must not act on the fleet with the person's
 * authority; anything else waits until the person writes in.
 */
export const UNATTENDED_TOOLS: ReadonlySet<string> = new Set([
  "fleet_list",
  "fleet_options",
  "fleet_simulators",
  "fleet_read",
  "fleet_wait",
  "fleet_wait_any",
  "relay_messages",
  "notify_person",
]);

/** Where on a cloud coordinator's boat, under its home, the running turn's limits are kept. */
export const TURN_LIMITS_FILE = ".config/flotilla/turn-limits.json";

export interface TurnLimits {
  /** A turn nobody started: only UNATTENDED_TOOLS run. */
  unattended?: boolean;
  /** Set when the day's spend limit is reached: why fleet_launch is refused. */
  spendBlock?: string;
}

/** The shell command that writes a turn's limits on the coordinator's boat (or clears them, when there are none). */
export function turnLimitsCommand(limits: TurnLimits): string {
  if (!limits.unattended && !limits.spendBlock) return `rm -f ~/${TURN_LIMITS_FILE}`;
  const b64 = Buffer.from(JSON.stringify(limits)).toString("base64");
  return `umask 077 && mkdir -p ~/.config/flotilla && printf %s '${b64}' | base64 -d > ~/${TURN_LIMITS_FILE}.tmp && mv ~/${TURN_LIMITS_FILE}.tmp ~/${TURN_LIMITS_FILE}`;
}

/** The running turn's limits; a file that cannot be read limits the turn as one nobody started. */
export function readTurnLimits(home = homedir()): TurnLimits {
  const path = join(home, TURN_LIMITS_FILE);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return {
      ...(raw.unattended === undefined || raw.unattended === false ? {} : { unattended: true }),
      ...(typeof raw.spendBlock === "string" && raw.spendBlock ? { spendBlock: raw.spendBlock } : {}),
    };
  } catch {
    return { unattended: true };
  }
}

export function unattendedRefusal(tool: string, notify: boolean): string {
  return (
    `${tool} is not allowed during an unattended turn (a [relay] or [check-in] turn the person did not start). Do not retry it: ` +
    (notify ? "if it needs doing, tell the person with notify_person (name the boat, what you would do and why)" : "if it needs doing, say so in your reply") +
    " and they can ask you to do it."
  );
}

/** The tools with the running turn's limits (read at each call) applied. */
export function limitedTools(tools: FleetTool[], read: () => TurnLimits = () => readTurnLimits()): FleetTool[] {
  const notify = tools.some((t) => t.name === "notify_person");
  return tools.map((t) => ({
    ...t,
    run: async (fleet, args, ctx) => {
      const limits = read();
      if (limits.unattended && !UNATTENDED_TOOLS.has(t.name)) throw new Error(unattendedRefusal(t.name, notify));
      if (limits.spendBlock && t.name === "fleet_launch") {
        throw new Error(`${limits.spendBlock}, so coordinators cannot launch boats. Tell the person: they can launch from the page (it asks first) or raise the limit in Setup.`);
      }
      return t.run(fleet, args, ctx);
    },
  }));
}
