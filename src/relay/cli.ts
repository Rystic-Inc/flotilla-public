import type { Fleet } from "../fleet.ts";
import { attachRelay, checkRelayTarget } from "./bridge.ts";
import { HOSTED_URL, Relaycast, clearRelayState, coordinatorDelivery, loadRelayState, saveRelayState, type RelayMembership, type RelayState } from "./relaycast.ts";
import { localSender } from "../senders.ts";

export async function relayCommand(fleet: Fleet, args: string[], state: RelayState | RelayMembership | null = loadRelayState() ?? null): Promise<void> {
  const [verb, ...rest] = args;
  const out = (s: string) => void process.stdout.write(s + "\n");
  if (verb === "up") {
    let existing = state;
    if (!existing) {
      const ws = await Relaycast.createWorkspace(`flotilla-${fleet.config.boat.namePrefix.replace(/-+$/, "") || "fleet"}`, HOSTED_URL);
      const cast = new Relaycast({ url: HOSTED_URL, workspaceKey: ws.workspaceKey });
      existing = { url: HOSTED_URL, ...ws, coordinatorToken: await cast.registerCoordinator(), since: 0 };
      saveRelayState(existing);
      out(`created relay workspace ${ws.workspaceId} at ${HOSTED_URL}`);
    }
    out("relay is up; boats launched from now on join it. Deliveries need `flotilla ui` or `flotilla relay bridge` running.");
    return;
  }
  const relay = attachRelay(fleet, state);
  switch (verb) {
    case "status":
      return out(JSON.stringify(await relay.hub.status(), null, 2));
    case "bridge":
      if (relay.mode === "relay" && !relay.cast) throw new Error("this flotilla holds no relay workspace key, so it cannot bridge; the bridge runs where `flotilla relay up` was run");
      relay.startBridge((line) => process.stderr.write(line + "\n"));
      out(`${relay.mode === "mailbox" ? "mailbox " : ""}bridge running; Ctrl+C to stop`);
      await new Promise(() => {});
      return;
    case "send": {
      const [to, ...words] = rest;
      const text = words.join(" ");
      if (!to || !text) throw new Error("usage: flotilla relay send <agent> <text>");
      if (relay.cast && relay.state) {
        checkRelayTarget(await fleet.list(), to);
        await relay.cast.send(relay.state.coordinatorToken, to, text);
      } else {
        await fleet.tell(to, coordinatorDelivery(text, true), { sender: localSender() });
      }
      return out(`sent to ${to}`);
    }
    case "down":
      if (relay.mode === "mailbox") return out("Agent Relay is not set up; boats already use the built-in mailbox");
      clearRelayState();
      return out("forgot the relay workspace; boats launched from now on use the built-in mailbox (running boats keep their relay tokens until they stop)");
    default:
      throw new Error("usage: flotilla relay up|status|bridge|send <agent> <text>|down");
  }
}
