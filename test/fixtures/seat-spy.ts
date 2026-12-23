// Preloaded only in the CLI children. Keep both kinds of turn open, without an SDK or a real boat.
import { appendFileSync } from "node:fs";
import { CloudCoordinator, Coordinator } from "../../src/coordinator.ts";
import { CoordinatorChannel } from "../../src/ui/server.ts";

const record = (action: string) => appendFileSync(process.env.SEAT_LOG!, action + "\n");
const resume = CoordinatorChannel.prototype.resumeCut;
CoordinatorChannel.prototype.resumeCut = function (opts) {
  record("resumeCut");
  return resume.call(this, opts);
};
Coordinator.prototype.send = async function* () {
  record("send");
  await new Promise(() => {});
};
CloudCoordinator.prototype.follow = async function* () {
  record("follow");
  await new Promise(() => {});
};
