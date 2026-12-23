// Preloaded in the CLI processes only. Keep their real page, channels and files,
// but hold each turn open instead of calling the SDK or following a real boat.
import { appendFileSync } from "node:fs";
import { CloudCoordinator, Coordinator } from "../../src/coordinator.ts";
import { CoordinatorChannel } from "../../src/ui/server.ts";

const record = (event: string) => appendFileSync(process.env.TEST_CALLS!, event + "\n");

const resumeCut = CoordinatorChannel.prototype.resumeCut;
CoordinatorChannel.prototype.resumeCut = function (opts) {
  record("resumeCut");
  return resumeCut.call(this, opts);
};
for (const backend of [Coordinator.prototype, CloudCoordinator.prototype]) {
  backend.send = async function* (text: string) {
    record(`send ${this.id}: ${text.split("\n")[0]}`);
    await new Promise(() => {});
  };
  backend.steer = function () {
    record(`steer ${this.id}`);
    return true;
  };
}
CloudCoordinator.prototype.follow = async function* () {
  record(`follow ${this.id}`);
  await new Promise(() => {});
};

// The page uses a real loopback socket. Boat is an offline fake; record any
// prompt or steer that goes straight to a sandbox instead of through a seat.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  if (url.pathname === "/api/v1/sandboxes") {
    const labels = { flotilla: "1", "flotilla.home": "test", "flotilla.convo": "existing", "flotilla.role": "coordinator", "flotilla.coordinatorIdentity": "cdfy" };
    return Response.json({ sandboxes: [{ id: "bx_cloud", name: "coord-cdfy", state: "ready", labels }] });
  }
  if (/\/(prompt|steer)$/.test(url.pathname)) {
    record(`${init?.method} ${url.pathname}`);
    return Response.json({ promptId: "turn", conversationId: "existing" });
  }
  if (url.pathname.endsWith("/commands")) return Response.json({ exitCode: 0, stdout: '{"messages":[]}' });
  return new Response(null, { status: 404 });
};
