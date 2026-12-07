// `flotilla mcp`: the fleet as an MCP stdio server, so any agent that speaks
// MCP can be the coordinator. FLOTILLA_COORDINATOR names it: its boats carry
// that name, and other coordinators' boats are not its to steer.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Fleet } from "./fleet.ts";
import { asActor } from "./audit.ts";
import { redact } from "./redact.ts";
import { GOAL_FIRST, coordinatorText, fleetToolsFor, goalTool, type FleetTool } from "./tools.ts";

export async function serveMcp(fleet: Fleet, tools: FleetTool[] = fleetToolsFor(fleet.config), coordinator = process.env.FLOTILLA_COORDINATOR || undefined): Promise<void> {
  const server = new McpServer({ name: "flotilla", version: "0.1.0" });
  // A coordinator running on a boat sets its goal here, and the page reads the call from its turn. Its
  // launches wait for one, as a page coordinator's do; a file keeps it over a restart of this server.
  if (coordinator && !tools.some((t) => t.name === "goal_set")) tools = goalGated(tools, join(homedir(), ".flotilla", `goal-${coordinator}`));
  for (const tool of tools) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.shape }, async (args: unknown) => {
      try {
        return { content: [{ type: "text" as const, text: coordinatorText(await asActor(coordinator ? `coordinator:${coordinator}` : "mcp", () => tool.run(fleet, args ?? {}, { coordinator }))) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `error: ${redact((e as Error).message)}` }], isError: true };
      }
    });
  }
  await server.connect(new StdioServerTransport());
}

/** The tools with goal_set first, and fleet_launch refused until a goal is set (`marker` is written once one is). */
export function goalGated(tools: FleetTool[], marker: string): FleetTool[] {
  return [
    goalTool(() => {
      mkdirSync(join(marker, ".."), { recursive: true });
      writeFileSync(marker, "set\n");
    }),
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
