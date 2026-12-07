// `flotilla mcp`: the fleet as an MCP stdio server, so any agent that speaks
// MCP can be the coordinator. FLOTILLA_COORDINATOR names it: its boats carry
// that name, and other coordinators' boats are not its to steer.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Fleet } from "./fleet.ts";
import { asActor } from "./audit.ts";
import { redact } from "./redact.ts";
import { coordinatorText, fleetToolsFor, type FleetTool } from "./tools.ts";
import { limitedTools, readTurnLimits, type TurnLimits } from "./turn-limits.ts";

export async function serveMcp(
  fleet: Fleet,
  tools: FleetTool[] = fleetToolsFor(fleet.config),
  coordinator = process.env.FLOTILLA_COORDINATOR || undefined,
  limits: () => TurnLimits = () => readTurnLimits(),
): Promise<void> {
  const server = new McpServer({ name: "flotilla", version: "0.1.0" });
  // On a cloud coordinator's boat the page writes each turn's limits ([relay] and [check-in] turns, the day's spend).
  for (const tool of limitedTools(tools, limits)) {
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
