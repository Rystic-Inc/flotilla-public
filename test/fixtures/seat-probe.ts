// Loaded only in a second CLI process. Never let a mistaken resume reach the SDK or Boat.
import { writeSync } from "node:fs";
import { CloudCoordinator, Coordinator } from "../../src/coordinator.ts";
import { CoordinatorChannel } from "../../src/ui/server.ts";

const fetchPage = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === `http://127.0.0.1:${process.env.FLOTILLA_PORT}`) return fetchPage(input, init);
  if (url.pathname === "/api/v1/sandboxes" && init?.method === "GET") {
    return Response.json({ sandboxes: JSON.parse(process.env.TEST_SANDBOXES!) });
  }
  writeSync(2, `seat probe: ${init?.method} ${url.pathname}\n`);
  throw new Error("unexpected external request in CLI test");
};

const resume = CoordinatorChannel.prototype.resumeCut;
CoordinatorChannel.prototype.resumeCut = function (opts) {
  writeSync(2, "seat probe: resumeCut\n");
  return resume.call(this, opts);
};
Coordinator.prototype.send = CloudCoordinator.prototype.send = async function* () {
  writeSync(2, "seat probe: send\n");
};
CloudCoordinator.prototype.follow = async function* () {
  writeSync(2, "seat probe: follow\n");
};
