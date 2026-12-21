// `flotilla mcp`: the fleet as an MCP stdio server, so any agent that speaks
// MCP can be the coordinator. FLOTILLA_COORDINATOR names it: its boats carry
// that name, and other coordinators' boats are not its to steer.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Fleet } from "./fleet.ts";
import { asActor } from "./audit.ts";
import { coordinatorSender } from "./senders.ts";
import { redact } from "./redact.ts";
import { goalFile, goalNotMet, goalText, openForGoal } from "./goal.ts";
import { notifierFor } from "./notify.ts";
import { GOAL_FIRST, coordinatorText, fleetToolsFor, goalTool, notifyOnRuling, type FleetTool } from "./tools.ts";
import type { WorkItem } from "./work.ts";

export async function serveMcp(fleet: Fleet, tools: FleetTool[] = fleetToolsFor(fleet.config), coordinator = process.env.FLOTILLA_COORDINATOR || undefined): Promise<void> {
  const server = new McpServer({ name: "flotilla", version: "0.1.0" });
  // A coordinator running on a boat sets its goal here, and the page reads the call from its turn. Its
  // launches wait for one, as a page coordinator's do; a file keeps it over a restart of this server.
  // Met is refused while its plan has work open, as the page refuses it, and a met goal has ended: its file goes.
  if (coordinator && !tools.some((t) => t.name === "goal_set")) tools = goalGated(tools, goalFile(coordinator, homedir()), () => fleet.work.list({ coordinator }));
  // A ruling recorded here messages the person, as the page's coordinators' do, when this machine has Slack set up.
  // Not on a boat (every boat flotilla launches has FLOTILLA_DEPTH): a cloud coordinator's rulings are sent by its
  // home box, which records them from its turns, so the person is not told twice.
  const notifier = fleet.onBoat || process.env.FLOTILLA_DEPTH !== undefined ? undefined : notifierFor(fleet.config);
  if (notifier) tools = notifyOnRuling(tools, notifier, coordinator ? () => coordinator : undefined);
  // Its messages to boats are the coordinator's; with none named, a boat's agent's own (it runs on the boat), else an agent's on this machine.
  const sender = coordinator ? coordinatorSender(coordinator) : process.env.FLOTILLA_BOAT?.trim() || "Coordinator";
  for (const tool of tools) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.shape }, async (args: unknown) => {
      try {
        return { content: [{ type: "text" as const, text: coordinatorText(await asActor(coordinator ? `coordinator:${coordinator}` : "mcp", () => tool.run(fleet, args ?? {}, { coordinator, sender }))) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `error: ${redact((e as Error).message)}` }], isError: true };
      }
    });
  }
  await server.connect(new StdioServerTransport());
  // Older cloud MCP processes cannot consume live routing updates. Make
  // the settings page report them as missed instead of claiming success.
  if (coordinator && process.env.FLOTILLA_DEPTH === "0") {
    const dir = join(homedir(), ".flotilla");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "routing-v1.ready"), "1\n", { mode: 0o600 });
  }
}

/**
 * The tools with goal_set first, and fleet_launch refused until a goal is set (`marker` is written once one is). A goal
 * met has ended: its marker is removed, so the next launch waits for the next goal. With `plan` (the coordinator's work
 * items), goal_set refuses met while an item serving the goal is not done as GitHub has it.
 */
export function goalGated(tools: FleetTool[], marker: string, plan?: () => WorkItem[]): FleetTool[] {
  const set = goalTool((a) => {
    if (a.met) return rmSync(marker, { force: true });
    mkdirSync(join(marker, ".."), { recursive: true });
    writeFileSync(marker, "set\n");
  });
  return [
    {
      ...set,
      run: async (fleet, args, ctx) => {
        const a = (args ?? {}) as { goal?: unknown; met?: unknown };
        const goal = goalText(a.goal);
        const open = a.met === true && goal && plan ? openForGoal(plan(), goal) : [];
        if (open.length) throw new Error(goalNotMet(open));
        return set.run(fleet, args, ctx);
      },
    },
    ...tools.map((t) =>
      t.name !== "fleet_launch"
        ? t
        : {
            ...t,
            run: async (fleet: Fleet, args: unknown, ctx?: Parameters<FleetTool["run"]>[2]) => {
              if (!existsSync(marker)) throw new Error(GOAL_FIRST);
              return t.run(fleet, args, ctx);
            },
          },
    ),
  ];
}
