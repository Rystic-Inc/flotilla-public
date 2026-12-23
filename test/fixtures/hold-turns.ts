// Preloaded only in the CLI subprocesses in cli-seats.test.ts. Leave real seats,
// chat persistence, restart detection and the HTTP listener in place.
import { appendFileSync } from "node:fs";
import { CloudCoordinator, Coordinator } from "../../src/coordinator.ts";
import { CoordinatorChannel } from "../../src/ui/server.ts";

const record = (event: string) => appendFileSync(process.env.TEST_CALLS!, event + "\n");
const resumeCut = CoordinatorChannel.prototype.resumeCut;
CoordinatorChannel.prototype.resumeCut = function (opts) {
  record("resumeCut");
  return resumeCut.call(this, opts);
};

// Keep the first page's turns open, without ever running an agent. Both
// processes record calls synchronously, even just before process.exit().
for (const backend of [Coordinator.prototype, CloudCoordinator.prototype]) {
  backend.send = async function* (text: string) {
    record("send " + text.slice(0, 40));
    await new Promise(() => {});
  };
  backend.steer = (text) => (record("steer " + text), true);
}
CloudCoordinator.prototype.follow = async function* () {
  record("follow");
  await new Promise(() => {});
};

// Boat has one worker and one cloud coordinator with an existing conversation.
// A worker command addressing it directly would bypass both coordinator backends.
const worker = { id: "bx_worker", name: "worker", state: "running", labels: { flotilla: "1", "flotilla.home": "test" } };
const box = {
  id: "bx_cloud", name: "coord-c123", state: "running",
  labels: { flotilla: "1", "flotilla.home": "test", "flotilla.role": "coordinator", "flotilla.convo": "chat" },
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  if (url.pathname.endsWith("/sandboxes")) return Response.json({ sandboxes: [box, worker] });
  if (url.pathname.endsWith("/events")) return Response.json({ events: [] });
  if (url.pathname.endsWith("/commands")) return Response.json({ exitCode: 0, stdout: "" });
  if (url.pathname.endsWith("/usage") || url.pathname.endsWith("/ai-usage")) return Response.json({}, { status: 404 });
  if (init?.method === "DELETE" || url.pathname.endsWith("/interrupt")) {
    record(`${init?.method} ${url.pathname}`);
    return Response.json({});
  }
  if (/\/(prompt|steer)$/.test(url.pathname)) {
    record(url.pathname);
    return Response.json({ promptId: "p1", conversationId: "chat" });
  }
  throw new Error(`unexpected fetch: ${url.pathname}`);
};
