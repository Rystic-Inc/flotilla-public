// Loaded only in the second CLI process. Record even an attempted send or follow
// before the CLI can exit on EADDRINUSE, without starting an agent or using Boat.
import { writeSync } from "node:fs";
import { CloudCoordinator, Coordinator } from "../../src/coordinator.ts";

Coordinator.prototype.send = async function* () { writeSync(1, "local send\n"); };
CloudCoordinator.prototype.send = async function* () { writeSync(1, "cloud send\n"); };
CloudCoordinator.prototype.follow = async function* () { writeSync(1, "cloud follow\n"); };

const request = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "127.0.0.1") return request(input, init);
  return Response.json({ sandboxes: [] });
};
