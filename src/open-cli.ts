// `flotilla open`: the open queue across every coordinator, settled from a terminal (or from Claude Code
// driving one). With a home box configured (or --remote), everything goes through its page, where the
// coordinators run; on its own, this machine's queue is read and changed here, and an approval or answer
// goes through this machine's page (`flotilla up`), which wakes the coordinator.
import { existsSync } from "node:fs";
import { CONFIG_PATH, loadConfig, type Config } from "./config.ts";
import { chatTarget, unreachable } from "./home-cli.ts";
import { OpenConflict, OpenNotFound, OpenStore, ageText, isOpenFilter, isOverdue, openSummary, rulingsFirst, snoozeUntil, type OpenItem } from "./open.ts";
import { RemoteClient, configuredHomeBoat, isRemoteSelected, resolveRemoteTarget, type RemoteOpenAnswer } from "./remote.ts";

type Values = Record<string, string | boolean | string[] | undefined>;

export const OPEN_HELP = `flotilla open [ls] [--all] [--status open|snoozed|done|dismissed|all] [--coordinator <id>] [--json]
flotilla open approve <id>                 approve the recommendation; its coordinator is woken with it
flotilla open reply <id> "<text>"          answer in your own words; its coordinator is woken with it
flotilla open snooze <id> <4h|1d|ISO time> hide it until then; it is open again after
flotilla open dismiss <id> [reason]        close it without waking anyone`;

/** The open items as a table: rulings first, each with its recommendation on the line under it. */
export function openTable(items: OpenItem[], names: Map<string, string> | Record<string, string>, opts: { now?: number; status?: boolean } = {}): string {
  const now = opts.now ?? Date.now();
  const nameOf = (id: string): string => {
    const n = names instanceof Map ? names.get(id) : names[id];
    return n ? `${n} (${id})` : id;
  };
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const rows = rulingsFirst(items).map((i) => ({
    i,
    age: `${ageText(Date.parse(i.createdAt), now)}${isOverdue(i, now) ? "!" : ""}`,
    who: clip(nameOf(i.coordinator), 24),
  }));
  const w = { age: Math.max(3, ...rows.map((r) => r.age.length)), who: Math.max(11, ...rows.map((r) => r.who.length)) };
  const status = opts.status ? (s: string) => `${s.padEnd(9)} ` : () => "";
  const lead = 9 + 9 + (opts.status ? 10 : 0) + w.age + 1 + w.who + 1;
  const out = [`${"id".padEnd(8)} ${"kind".padEnd(8)} ${status("status")}${"age".padEnd(w.age)} ${"coordinator".padEnd(w.who)} title`];
  for (const { i, age, who } of rows) {
    out.push(`${i.id.padEnd(8)} ${i.kind.padEnd(8)} ${status(i.status)}${age.padEnd(w.age)} ${who.padEnd(w.who)} ${i.title}`);
    // In full: approving it hands the coordinator all of it, as the person's own word.
    out.push(`${"".padEnd(lead)}recommend: ${i.recommendation.replace(/\s+/g, " ")}`);
    if (i.status === "snoozed" && i.snoozeUntil) out.push(`${"".padEnd(lead)}snoozed until ${i.snoozeUntil}`);
    if ((i.status === "done" || i.status === "dismissed") && i.resolution) out.push(`${"".padEnd(lead)}${i.status}: ${clip(i.resolution.replace(/\s+/g, " "), 300)}`);
  }
  return out.join("\n") + "\n";
}

/** Where `flotilla open` reads and changes the queue: the home box's page, or this machine's file (and page). */
type Where =
  | { remote: true; client: RemoteClient; target: { url: string; home: boolean } }
  | { remote: false; store: OpenStore; page: () => RemoteClient; target: { url: string; home: boolean }; names: () => Promise<Map<string, string>> };

function whereFor(config: Config | undefined, flags: { remote?: boolean; local?: boolean; port?: number }, env = process.env): Where {
  if (!flags.local && (flags.remote || (config && (configuredHomeBoat(config) || isRemoteSelected(config, { env }))))) {
    const target = resolveRemoteTarget(config ?? { envFiles: [] }, { remote: true, env });
    if (target) return { remote: true, client: new RemoteClient(target), target: { url: target.url, home: true } };
  }
  const target = chatTarget(config ?? { envFiles: [] }, { local: true, ...(flags.port !== undefined ? { port: flags.port } : {}), env });
  return {
    remote: false,
    store: new OpenStore(),
    page: () => new RemoteClient(target),
    target,
    // The coordinators' names, read only to show them: their module brings in the Agent SDK.
    names: async () => (await import("./coordinator.ts").then((m) => new m.CoordinatorStore().names()).catch(() => new Map<string, string>())),
  };
}

/** `flotilla open …`. */
export async function openCommand(positionals: string[], values: Values, flags: { remote?: boolean; local?: boolean }): Promise<void> {
  const out = (s: string) => void process.stdout.write(s);
  const str = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const config = existsSync(CONFIG_PATH) ? loadConfig() : undefined;
  const port = str("port") !== undefined ? Number(str("port")) : undefined;
  const where = whereFor(config, { ...flags, ...(port !== undefined ? { port } : {}) });
  const [sub = "ls", ...args] = positionals;
  const need = (what: string, v: string | undefined): string => {
    if (!v) throw new Error(`open ${sub} needs ${what}\n${OPEN_HELP}`);
    return v;
  };
  try {
    switch (sub) {
      case "ls":
      case "list": {
        const asked = str("status") ?? (values.all ? "all" : "open");
        if (!isOpenFilter(asked)) throw new Error("--status takes open, snoozed, done, dismissed or all");
        const coordinator = str("coordinator");
        // Every status is read, so the line under the table can say what is snoozed.
        const { items: every, names } = where.remote
          ? await where.client.openItems({ status: "all", ...(coordinator ? { coordinator } : {}) }).then((r) => ({ items: r.items, names: r.coordinators }))
          : { items: where.store.list({ status: "all", ...(coordinator ? { coordinator } : {}) }), names: await where.names() };
        const items = every.filter((i) => asked === "all" || i.status === asked);
        if (values.json) return out(JSON.stringify(rulingsFirst(items), null, 2) + "\n");
        const place = where.remote ? " on the home box" : "";
        if (!items.length) out(asked === "open" ? `nothing open${place}: no ruling or follow-up waits on you.\n` : `no ${asked === "all" ? "" : `${asked} `}items${place}.\n`);
        else out(openTable(items, names, { status: asked !== "open" }));
        if (asked === "open") {
          const sum = openSummary(items);
          const snoozed = every.filter((i) => i.status === "snoozed").length;
          const notes = [
            ...(sum.overdue ? [`${sum.overdue} ruling${sum.overdue === 1 ? " has" : "s have"} waited over 4h (marked !)`] : []),
            ...(snoozed ? [`${snoozed} snoozed (flotilla open --all)`] : []),
          ];
          if (notes.length) out(notes.join(" · ") + "\n");
          if (items.length) out(`approve: flotilla open approve <id> · answer: flotilla open reply <id> "…" · flotilla open snooze <id> 4h · flotilla open dismiss <id> [reason]\n`);
        }
        return;
      }
      case "approve":
      case "reply": {
        const id = need("an item id", args[0]);
        let text = "";
        if (sub === "reply") {
          text = args.slice(1).join(" ").trim();
          if (!text && !process.stdin.isTTY) text = (await readStdin()).trim();
          if (!text) throw new Error(`open reply needs your answer: flotilla open reply ${id} "…"`);
        }
        // Waking a coordinator is the page's: on this machine, the page `flotilla up` runs.
        const client = where.remote ? where.client : where.page();
        let r: RemoteOpenAnswer;
        try {
          r = sub === "approve" ? await client.approveOpen(id) : await client.replyOpen(id, text);
        } catch (e) {
          if ((e as Error).message === "fetch failed") throw unreachable(where.target, (e as Error).cause ?? e);
          throw e;
        }
        const how = r.joined ? "; it was working and reads it in that turn" : r.coordinator.busy ? "; it is working and reads it once that turn ends" : "";
        out(`${sub === "approve" ? "approved" : "answered"} ${r.item.id} (${r.item.title}): it is done, and ${r.coordinator.name} (${r.coordinator.id}) is woken with ${sub === "approve" ? "the approval" : "your answer"}${how}\n`);
        out(`  follow it: flotilla chat ${r.coordinator.id}\n`);
        return;
      }
      case "snooze": {
        const id = need("an item id", args[0]);
        const spec = need("how long or until when (4h, 1d, 2026-12-11T09:00Z)", args.slice(1).join(" ").trim() || undefined);
        const item = where.remote
          ? (await where.client.snoozeOpen(id, spec)).item
          : (() => {
              const had = where.store.get(id);
              if (!had) throw new OpenNotFound(`no open item ${id}`);
              if (had.status === "done" || had.status === "dismissed") throw new OpenConflict(`${id} is already ${had.status}`);
              return where.store.snooze(id, snoozeUntil(spec, where.store.now()), "person");
            })();
        out(`snoozed ${item.id} (${item.title}) until ${item.snoozeUntil}; it is open again after\n`);
        return;
      }
      case "dismiss": {
        const id = need("an item id", args[0]);
        const reason = args.slice(1).join(" ").trim() || undefined;
        const item = where.remote ? (await where.client.dismissOpen(id, reason)).item : where.store.resolve(id, "dismissed", "person", reason);
        out(`dismissed ${item.id} (${item.title})${reason ? `: ${reason}` : ""}; no coordinator was woken\n`);
        return;
      }
      default:
        throw new Error(`unknown open command ${sub}\n${OPEN_HELP}`);
    }
  } catch (e) {
    if ((e as Error).message === "fetch failed") throw unreachable(where.target, (e as Error).cause ?? e);
    throw e;
  }
}

/** All of stdin, as text (for `flotilla open reply <id>` with the answer piped in). */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
