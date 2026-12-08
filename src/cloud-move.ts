// `flotilla cloud move <from> <to>`: moves the coordinators and work items of one home box to another,
// and the ownership of their boats with them. What it does, in order:
//   1. finds both home boxes by the name `cloud up` gave them, and refuses when either is unknown or both are one;
//   2. stops (and disables) flotilla on the old box, then stops it on the new one, so neither changes its files;
//   3. sends the old box's coordinators, work.json, usage ledger and coordinator conversations straight to the
//      new box (through a Boat upload URL), where they are added under ids no coordinator or item there has;
//   4. labels the moved coordinators' boats with the new box's install id (`flotilla.home`), keeping every
//      other label, so the new box lists them and the old one no longer does;
//   5. moves the old box's copy aside, so the coordinators run in one place only, and starts flotilla on the new box.
// If anything fails before the new box has taken the state in, both boxes are left running as they were.
import { readFileSync } from "node:fs";
import { quietly } from "./audit.ts";
import { BoatError, type Sandbox } from "./boat.ts";
import { CLOUD_LABEL, CLOUD_NAME_LABEL, CLOUD_SERVICE_NAME, CLOUD_SUPERVISOR_LOOP, LIVE_STATES, waitForRemoteHealth } from "./cloud.ts";
import { newHomeId } from "./config.ts";
import { newCoordinatorId } from "./coordinator.ts";
import { loadEnv, resolveSecret } from "./env.ts";
import { BOAT_LABELS, toInfo, type Fleet } from "./fleet.ts";

/** The program run on a home box for each step (src/cloud-move-box.cjs), sent with the command. */
const BOX_PROGRAM = readFileSync(new URL("./cloud-move-box.cjs", import.meta.url), "utf8");

export type BoxVerb = "state" | "pack" | "apply" | "retire" | "kit";

/** The command that runs one step of the move on a box: the program goes in on stdin, its input as base64 JSON. */
export function cloudMoveBoxCommand(verb: BoxVerb, input: unknown = {}): string {
  const program = Buffer.from(BOX_PROGRAM, "utf8").toString("base64");
  const arg = Buffer.from(JSON.stringify(input), "utf8").toString("base64");
  return `# flotilla cloud move: ${verb}\nprintf '%s' '${program}' | base64 -d | node - ${verb} '${arg}'`;
}

/** A home box: a boat `flotilla cloud up` made, by the name it was given. */
export interface HomeBox {
  name: string;
  sandbox: Sandbox;
}

/**
 * Every home box on the Boat account, running or stopped: the boats labelled `flotilla.cloud=1`, named by
 * their `flotilla.name` label (the name `cloud up` was given), and the one this machine's cloud block names.
 */
export async function listHomeBoxes(fleet: Fleet): Promise<HomeBox[]> {
  const config = fleet.config;
  const found = new Map<string, Sandbox>();
  // Stopped boxes are listed only to say they are stopped; a Boat that will not list them leaves them unknown.
  const stopped = await fleet.boat.list(`${CLOUD_LABEL}=1`, { state: "archived" }).catch(() => []);
  for (const sb of [...(await fleet.boat.list(`${CLOUD_LABEL}=1`)), ...stopped]) {
    if (sb.state !== "deleted" && !found.has(sb.id)) found.set(sb.id, sb);
  }
  const saved = config.cloud?.sandboxId;
  if (saved && !found.has(saved)) {
    try {
      const sb = await fleet.boat.get(saved);
      if (sb.state !== "deleted") found.set(sb.id, sb);
    } catch (e) {
      if (!(e instanceof BoatError && e.status === 404)) throw e;
    }
  }
  const prefix = config.boat.namePrefix;
  const nameOf = (sb: Sandbox): string =>
    sb.labels?.[CLOUD_NAME_LABEL] ||
    (sb.id === saved && config.cloud?.name) ||
    (prefix && sb.name?.startsWith(prefix) ? sb.name.slice(prefix.length) : sb.name);
  return [...found.values()].map((sandbox) => ({ name: nameOf(sandbox), sandbox }));
}

/** The one home box a name (or sandbox id) names; an error naming the boxes there are when it names none, or several. */
export function resolveHomeBox(boxes: HomeBox[], ref: string, prefix = ""): HomeBox {
  const hits = boxes.filter((b) => b.sandbox.id === ref || b.name === ref || (prefix !== "" && b.sandbox.name === prefix + ref));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`${hits.length} home boxes are named ${ref} (${hits.map((h) => h.sandbox.id).join(", ")}); name one by its id`);
  const known = boxes.map((b) => `${b.name} (${b.sandbox.id}, ${b.sandbox.state})`).join(", ");
  throw new Error(`unknown home box ${ref}: ${known ? `the home boxes on this Boat account are ${known}` : "there is no home box on this Boat account"}`);
}

/** What a home box holds, as `state` on the box reads it. */
export interface HomeState {
  /** Its install id (`home` in its config.json); unset on a box from before install ids. */
  home?: string;
  accounts: string[];
  coordinators: { id: string; name: string; createdAt: number; account?: string; cloud?: { boat?: string; sandboxId?: string } }[];
  items: { id: string; createdAt: number; coordinator?: string; boats: string[] }[];
  usage: boolean;
  conversations: number;
}

export interface MovedCoordinator {
  id: string;
  name: string;
  /** Its id on the new box: its own, or a new one when another coordinator there has that id. */
  to: string;
  /** Its name on the new box, when a coordinator there already has its name. */
  newName?: string;
  /** The same coordinator (same id, made at the same time) is on the new box already, say from a move by hand; that copy is kept. */
  already: boolean;
}

export interface MovedItem {
  id: string;
  /** Its id on the new box: its own, or a new one when another item there has that id. */
  to: string;
  /** The coordinator it is under on the new box. */
  coordinator?: string;
  /** The same item is on the new box already; that copy is kept. */
  already: boolean;
}

export interface MovedBoat {
  id: string;
  name: string;
  state: string;
  /** Its labels after the move: the same, with the new box's install id and the coordinator's and item's ids there. */
  labels: Record<string, string>;
  /** It launches boats itself, from a config holding the old box's install id, which is pointed at the new box's. */
  kit: boolean;
}

export interface MovePlan {
  /** The new box's install id; made here when it has none. */
  toHome: string;
  setHome: boolean;
  coordinators: MovedCoordinator[];
  items: MovedItem[];
  boats: MovedBoat[];
  /** Boats of the old box that work for no coordinator or item that moves; they stay its. */
  left: { id: string; name: string }[];
  warnings: string[];
  /** Why the move cannot be made as things stand. */
  refusal?: string;
}

const COORD_ROLE = "coordinator";

function newItemId(taken: Set<string>, random: () => number): string {
  for (;;) {
    const id = "w" + Array.from({ length: 6 }, () => "0123456789abcdef"[Math.floor(random() * 16) % 16]).join("");
    if (!taken.has(id)) return id;
  }
}

/**
 * What moving `from` onto `to` does, worked out from what each box holds and the boats on the Boat account:
 * - every coordinator and work item of `from` is added to `to` under its own id, or a new one when `to` has
 *   another with that id; one `to` has already (the same id, made at the same time) is left as `to` has it;
 * - a coordinator whose name `to` has already is called "<name> 2" (or the next number free);
 * - the boats it moves are `from`'s (labelled with its install id; with none, when `from` has none) that work
 *   for one of its coordinators or items, are a cloud coordinator's own boat, are named in one of its items, or
 *   were launched by such a boat. Each keeps its labels, with `to`'s install id and its coordinator's and
 *   item's ids on `to`. `from`'s other boats are left as they are.
 */
export function planMove(
  from: HomeState,
  to: HomeState,
  boats: Sandbox[],
  opts: { fromName: string; toName: string; random?: () => number; newHome?: () => string },
): MovePlan {
  const random = opts.random ?? Math.random;
  const warnings: string[] = [];
  let refusal: string | undefined;
  const toHome = to.home ?? (opts.newHome ?? newHomeId)();

  const theirs = new Map(to.coordinators.map((c) => [c.id, c]));
  const takenIds = new Set([...to.coordinators, ...from.coordinators].map((c) => c.id));
  const takenNames = new Set(to.coordinators.map((c) => c.name.trim().toLowerCase()));
  const coordinators: MovedCoordinator[] = [];
  for (const c of [...from.coordinators].sort((a, b) => a.createdAt - b.createdAt)) {
    const t = theirs.get(c.id);
    if (t && t.createdAt === c.createdAt) {
      coordinators.push({ id: c.id, name: c.name, to: c.id, already: true });
      continue;
    }
    let id = c.id;
    if (t) {
      if (c.cloud) {
        refusal ??= `coordinator ${c.name} (${c.id}) runs in its own boat (${c.cloud.boat ?? `coord-${c.id}`}), which gives that id to the boats it launches, and ${opts.toName} has another coordinator with the id ${c.id}; remove one of them first`;
      }
      id = newCoordinatorId(takenIds, random);
      takenIds.add(id);
    }
    const name = c.name.trim();
    let newName: string | undefined;
    if (name && takenNames.has(name.toLowerCase())) {
      for (let n = 2; !newName; n++) if (!takenNames.has(`${name} ${n}`.toLowerCase())) newName = `${name} ${n}`;
    }
    takenNames.add((newName ?? name).toLowerCase());
    if (c.account && !to.accounts.includes(c.account)) {
      warnings.push(`coordinator ${newName ?? c.name} (${id}) runs on account ${c.account}, which ${opts.toName}'s config does not have`);
    }
    coordinators.push({ id: c.id, name: c.name, to: id, ...(newName ? { newName } : {}), already: false });
  }
  const coordTo = new Map(coordinators.map((c) => [c.id, c.to]));

  const theirItems = new Map(to.items.map((i) => [i.id, i]));
  const takenItems = new Set([...to.items, ...from.items].map((i) => i.id));
  const ourCoords = new Set(from.coordinators.map((c) => c.id));
  const items: MovedItem[] = [];
  for (const i of from.items) {
    const t = theirItems.get(i.id);
    if (t && t.createdAt === i.createdAt) {
      items.push({ id: i.id, to: i.id, already: true });
      continue;
    }
    let id = i.id;
    if (t) {
      id = newItemId(takenItems, random);
      takenItems.add(id);
    }
    let coordinator: string | undefined;
    if (i.coordinator && ourCoords.has(i.coordinator)) coordinator = coordTo.get(i.coordinator);
    else if (i.coordinator && theirs.has(i.coordinator)) {
      // Its coordinator is gone from `from`, and on `to` that id is another's: the item would become that coordinator's.
      warnings.push(`work item ${id} was under coordinator ${i.coordinator}, which ${opts.fromName} no longer has and which is another coordinator on ${opts.toName}, so it moves under no coordinator`);
    } else coordinator = i.coordinator;
    items.push({ id: i.id, to: id, ...(coordinator ? { coordinator } : {}), already: false });
  }
  const itemTo = new Map(items.map((i) => [i.id, i.to]));

  const L = BOAT_LABELS;
  const seen = new Set<string>();
  const all = boats.filter((s) => !seen.has(s.id) && seen.add(s.id) && s.state !== "deleted").map((s) => ({ s, b: toInfo(s) }));
  const ours = all.filter(({ b }) => (from.home ? b.home === from.home : !b.home));
  // An unlabelled boat may be any install's, so a boat named in an item is taken as `from`'s only when labelled with its id.
  const runs = new Set(from.home ? from.items.flatMap((i) => i.boats) : []);
  const cloudIds = new Set(from.coordinators.flatMap((c) => (c.cloud?.sandboxId ? [c.cloud.sandboxId] : [])));
  const cloudNames = new Set(from.coordinators.flatMap((c) => (c.cloud ? [c.cloud.boat ?? `coord-${c.id}`] : [])));
  const claimed = new Set(
    ours
      .filter(
        ({ s, b }) =>
          (b.coordinator !== undefined && coordTo.has(b.coordinator)) ||
          (b.item !== undefined && itemTo.has(b.item)) ||
          runs.has(b.name) ||
          (b.role === COORD_ROLE && (cloudIds.has(s.id) || cloudNames.has(b.name))),
      )
      .map(({ s }) => s),
  );
  // A boat's boats go with it, when its name says which boat launched them.
  for (let grew = true; grew; ) {
    grew = false;
    for (const { s, b } of ours) {
      if (claimed.has(s) || !b.parent) continue;
      const named = all.filter((x) => x.b.name === b.parent);
      if (named.length === 1 && claimed.has(named[0].s)) {
        claimed.add(s);
        grew = true;
      }
    }
  }
  const moved: MovedBoat[] = [];
  const left: { id: string; name: string }[] = [];
  for (const { s, b } of ours) {
    if (!claimed.has(s)) {
      left.push({ id: s.id, name: b.name });
      continue;
    }
    // Labels replace the whole set, so every label the boat has goes back with the changed ones.
    const labels: Record<string, string> = { ...(s.labels ?? {}), [L.home]: toHome };
    if (b.coordinator && coordTo.has(b.coordinator)) labels[L.coordinator] = coordTo.get(b.coordinator)!;
    if (b.item && itemTo.has(b.item)) labels[L.item] = itemTo.get(b.item)!;
    moved.push({ id: s.id, name: b.name, state: s.state, labels, kit: b.role === COORD_ROLE || Boolean(b.launchKeyId) });
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return {
    toHome,
    setHome: !to.home,
    coordinators,
    items,
    boats: moved.sort(byName),
    left: left.sort(byName),
    warnings,
    ...(refusal ? { refusal } : {}),
  };
}

const SYSTEMD = "command -v systemctl >/dev/null && systemctl list-units >/dev/null 2>&1";

/** How flotilla's service on a box was before it was stopped: running or not, and started at boot or not. */
export interface ServiceWas {
  active: boolean;
  enabled: boolean;
  /** The box has no systemd: its supervisor is a shell loop. */
  loop?: boolean;
}

/** Stops flotilla's service on a home box, and with `disable` keeps it from starting at the box's next boot or resume. Prints how it was. */
export function cloudServiceStopScript(disable: boolean): string {
  const S = CLOUD_SERVICE_NAME;
  return [
    "set -e",
    `if ${SYSTEMD}; then`,
    `  echo "active=$(systemctl is-active ${S} 2>/dev/null || true) enabled=$(systemctl is-enabled ${S} 2>/dev/null || true)"`,
    `  sudo systemctl stop ${S}`,
    ...(disable ? [`  sudo systemctl disable ${S} 2>&1`] : []),
    "else",
    '  if pgrep -f cloud-supervisor >/dev/null 2>&1; then echo "active=active enabled=loop"; else echo "active=inactive enabled=loop"; fi',
    "  pkill -f cloud-supervisor 2>/dev/null || true",
    "  pkill -f 'flotilla ui --port' 2>/dev/null || true",
    "fi",
  ].join("\n");
}

/** Starts flotilla's service on a home box again, set to start at boot, and waits until systemd says it is running. */
export function cloudServiceStartScript(): string {
  const S = CLOUD_SERVICE_NAME;
  return [
    "set -e",
    `if ${SYSTEMD}; then`,
    `  sudo systemctl enable ${S} 2>&1`,
    `  sudo systemctl restart ${S}`,
    "  sleep 3",
    `  for _ in $(seq 1 20); do if systemctl is-active --quiet ${S}; then echo started; exit 0; fi; sleep 1; done`,
    `  systemctl status ${S} --no-pager 2>&1 | tail -n 15 >&2 || true`,
    "  exit 1",
    "else",
    "  pkill -f cloud-supervisor 2>/dev/null || true",
    `  ${CLOUD_SUPERVISOR_LOOP}`,
    "  echo started",
    "fi",
  ].join("\n");
}

/** Puts flotilla's service on a home box back as it was before `cloudServiceStopScript`. */
export function cloudServiceRestoreScript(was: ServiceWas): string {
  const S = CLOUD_SERVICE_NAME;
  if (was.loop) return was.active ? `pkill -f cloud-supervisor 2>/dev/null || true\n${CLOUD_SUPERVISOR_LOOP}\necho restored` : "echo restored";
  return [
    "set -e",
    ...(was.enabled ? [`sudo systemctl enable ${S} 2>&1`] : []),
    ...(was.active ? [`sudo systemctl start ${S}`] : []),
    "echo restored",
  ].join("\n");
}

function parseWas(stdout: string): ServiceWas {
  const m = /active=(\S*) enabled=(\S*)/.exec(stdout);
  if (!m) return { active: true, enabled: true };
  return { active: m[1] === "active", enabled: m[2] === "enabled" || m[2] === "loop", ...(m[2] === "loop" ? { loop: true } : {}) };
}

const tail = (r: { stdout: string; stderr: string }) => (r.stderr.trim() || r.stdout.trim()).split("\n").slice(-5).join(" | ").slice(-500) || "no output";

/** The JSON a box step printed last. */
function lastJson<T>(stdout: string, what: string): T {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as T;
  } catch {
    throw new Error(`${what} printed no result (${stdout.trim().slice(-200) || "nothing"})`);
  }
}

export interface CloudMoveOptions {
  /** Work out and report the move, changing nothing. */
  dryRun?: boolean;
  log?: (line: string) => void;
  /** How long the new box waits for the state sent to it to arrive whole (default 120 s). */
  uploadWaitSeconds?: number;
  random?: () => number;
  now?: () => Date;
  /** For the page health check, when this machine's cloud block names the new box. */
  fetch?: typeof fetch;
  healthTimeoutMs?: number;
  healthPollMs?: number;
}

export interface CloudMoveResult {
  /** `moved`; `planned` for a dry run; `nothing` when the old box holds nothing to move. */
  action: "moved" | "planned" | "nothing";
  from: { name: string; sandboxId: string; home?: string };
  to: { name: string; sandboxId: string; home: string; homeSet: boolean };
  coordinators: MovedCoordinator[];
  items: MovedItem[];
  /** Boats given to the new box (to be given, on a dry run). */
  boats: { id: string; name: string }[];
  /** Boats whose labels Boat would not change: they are still the old box's. */
  boatsFailed: { id: string; name: string; error: string }[];
  /** The old box's boats that work for nothing that moved; they stay its. */
  boatsLeft: { id: string; name: string }[];
  conversations?: { copied: number; kept: number };
  /** The file the old box's usage ledger is kept in on the new box. */
  usage?: string;
  /** Where the old box's copy of the coordinators and work items was moved aside. */
  retired?: string;
  /** Whether flotilla's service started again on the new box. */
  started?: boolean;
  warnings: string[];
}

/** Moves the coordinators and work items of home box `fromRef` onto home box `toRef`; see the top of this file. */
export async function cloudMove(fleet: Fleet, fromRef: string | undefined, toRef: string | undefined, opts: CloudMoveOptions = {}): Promise<CloudMoveResult> {
  if (!fromRef || !toRef) throw new Error("usage: flotilla cloud move <from> <to> [--dry-run]");
  const log = opts.log ?? (() => {});
  const boxes = await listHomeBoxes(fleet);
  const from = resolveHomeBox(boxes, fromRef, fleet.config.boat.namePrefix);
  const to = resolveHomeBox(boxes, toRef, fleet.config.boat.namePrefix);
  if (from.sandbox.id === to.sandbox.id) {
    throw new Error(`${fromRef} and ${toRef} are the same home box (${from.name}, ${from.sandbox.id}); name the box to move from and a different box to move to`);
  }
  for (const b of [from, to]) {
    if (!LIVE_STATES.has(b.sandbox.state)) {
      throw new Error(`home box ${b.name} (${b.sandbox.id}) is ${b.sandbox.state}; it must be running to move ${b === from ? "off" : "onto"} it (resume it with \`boat resume ${b.sandbox.id}\`)`);
    }
  }
  const fromId = from.sandbox.id;
  const toId = to.sandbox.id;
  const newHome = newHomeId();

  const readState = async (box: HomeBox): Promise<HomeState> => {
    const r = await fleet.boat.exec(box.sandbox.id, cloudMoveBoxCommand("state"), 60);
    if (r.exitCode !== 0) throw new Error(`could not read what home box ${box.name} holds: ${tail(r)}`);
    return lastJson<HomeState>(r.stdout, `reading home box ${box.name}`);
  };
  let stoppedUnlisted: string | undefined;
  const listBoats = async (): Promise<Sandbox[]> => {
    const stopped = await fleet.boat.list(`${BOAT_LABELS.mark}=1`, { state: "archived" }).catch((e) => {
      stoppedUnlisted = (e as Error).message;
      return [];
    });
    return [...(await fleet.boat.list(`${BOAT_LABELS.mark}=1`)), ...stopped];
  };
  const plan = async () => {
    const [f, t, boats] = await Promise.all([readState(from), readState(to), listBoats()]);
    if (f.home && f.home === t.home) {
      throw new Error(`${from.name} and ${to.name} have the same install id (${f.home}), so they list the same boats; one is a copy of the other, and there is nothing to move`);
    }
    const p = planMove(f, t, boats, { fromName: from.name, toName: to.name, random: opts.random, newHome: () => newHome });
    if (p.refusal) throw new Error(`not moving ${from.name} to ${to.name}: ${p.refusal}`);
    if (stoppedUnlisted) p.warnings.push(`Boat would not list stopped boats (${stoppedUnlisted}), so only running boats were looked at; a stopped boat of ${from.name}'s stays its`);
    return { f, p };
  };

  log(`Reading what ${from.name} (${fromId}) and ${to.name} (${toId}) hold...`);
  let { f, p } = await plan();
  const result = (action: CloudMoveResult["action"], extra: Partial<CloudMoveResult> = {}): CloudMoveResult => ({
    action,
    from: { name: from.name, sandboxId: fromId, ...(f.home ? { home: f.home } : {}) },
    to: { name: to.name, sandboxId: toId, home: p.toHome, homeSet: p.setHome },
    coordinators: p.coordinators,
    items: p.items,
    boats: p.boats.map(({ id, name }) => ({ id, name })),
    boatsFailed: [],
    boatsLeft: p.left,
    warnings: [...p.warnings],
    ...extra,
  });
  if (opts.dryRun) return result("planned");
  if (!p.coordinators.length && !p.items.length && !p.boats.length) return result("nothing");

  const stamp = (opts.now ?? (() => new Date()))().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  log(`Stopping flotilla on ${from.name}; its in-flight coordinator turns end...`);
  const stopFrom = await fleet.boat.exec(fromId, cloudServiceStopScript(true), 120);
  if (stopFrom.exitCode !== 0) {
    // The script says how the service was before it does anything: when it got that far, the service goes back to that.
    const back = /active=\S* enabled=\S*/.test(stopFrom.stdout)
      ? await fleet.boat.exec(fromId, cloudServiceRestoreScript(parseWas(stopFrom.stdout)), 120).catch((e) => ({ exitCode: -1, stdout: "", stderr: (e as Error).message }))
      : undefined;
    const note = !back ? "" : back.exitCode === 0 ? `; ${from.name}'s flotilla is back as it was` : `; ${from.name}'s flotilla could not be put back (${tail(back)})`;
    throw new Error(`could not stop flotilla on ${from.name}: ${tail(stopFrom)}. Nothing was moved${note}`);
  }
  const fromWas = parseWas(stopFrom.stdout);
  let toWas: ServiceWas | undefined;
  let applied: { coordinators: number; items: number; conversations: { copied: number; kept: number }; usage?: string; homeSet: boolean };
  try {
    log(`Stopping flotilla on ${to.name} while the state goes in...`);
    const stopTo = await fleet.boat.exec(toId, cloudServiceStopScript(false), 120);
    if (stopTo.exitCode !== 0) throw new Error(`could not stop flotilla on ${to.name}: ${tail(stopTo)}`);
    toWas = parseWas(stopTo.stdout);
    // Read again now that neither box's flotilla is changing its files: this plan is the one carried out.
    ({ f, p } = await plan());

    log(`Sending ${from.name}'s coordinators, work items, conversations and usage ledger to ${to.name}...`);
    const grant = await fleet.boat.uploadUrl(toId, `/home/user/.flotilla/move-${stamp}.tgz.b64`);
    // The upload URL is a grant to write on the new box, so this command is left out of the audit log.
    const packed = await quietly(() => fleet.boat.exec(fromId, cloudMoveBoxCommand("pack", { stamp, from: from.name, ...grant }), 900));
    if (packed.exitCode !== 0) throw new Error(`packing the state on ${from.name} failed: ${tail(packed)}`);
    const sent = lastJson<{ bytes: number; sha256: string }>(packed.stdout, `packing the state on ${from.name}`);

    log(`Adding them to ${to.name} (${sent.bytes} bytes)...`);
    const added = await fleet.boat.exec(
      toId,
      cloudMoveBoxCommand("apply", {
        stamp,
        from: from.name,
        bytes: sent.bytes,
        sha256: sent.sha256,
        waitSeconds: opts.uploadWaitSeconds ?? 120,
        coordinators: p.coordinators.filter((c) => !c.already).map((c) => ({ id: c.id, to: c.to, ...(c.newName ? { name: c.newName } : {}) })),
        items: p.items.filter((i) => !i.already).map((i) => ({ id: i.id, to: i.to, ...(i.coordinator ? { coordinator: i.coordinator } : {}) })),
        renamed: Object.fromEntries(p.coordinators.filter((c) => c.to !== c.id).map((c) => [c.id, c.to])),
        ...(p.setHome ? { home: p.toHome } : {}),
      }),
      900,
    );
    if (added.exitCode !== 0) throw new Error(`adding them on ${to.name} failed: ${tail(added)}`);
    applied = lastJson(added.stdout, `adding the state on ${to.name}`);
  } catch (e) {
    // The new box took nothing in: both boxes go back to how they were.
    const back: string[] = [];
    for (const [box, was] of [[from, fromWas], [to, toWas]] as const) {
      if (!was) continue;
      const r = await fleet.boat.exec(box.sandbox.id, cloudServiceRestoreScript(was), 120).catch((err) => ({ exitCode: -1, stdout: "", stderr: (err as Error).message }));
      back.push(r.exitCode === 0 ? `${box.name}'s flotilla is back as it was` : `${box.name}'s flotilla could not be put back (${tail(r)}); start it with \`sudo systemctl enable --now ${CLOUD_SERVICE_NAME}\` there`);
    }
    throw new Error(`${(e as Error).message}. Nothing was moved; ${back.join("; ")}`);
  }

  // From here the coordinators and work items are on the new box: what fails now is reported, not undone.
  const warnings = [...p.warnings];
  const failed: CloudMoveResult["boatsFailed"] = [];
  if (p.boats.length) log(`Giving ${p.boats.length} boat${p.boats.length === 1 ? "" : "s"} to ${to.name} (flotilla.home ${p.toHome})...`);
  await Promise.all(
    p.boats.map(async (b) => {
      try {
        await fleet.boat.setLabels(b.id, b.labels);
      } catch (e) {
        failed.push({ id: b.id, name: b.name, error: (e as Error).message });
        return;
      }
      // A boat that launches boats gives them the install id in its own config: that goes to the new box's too.
      if (b.kit && f.home && LIVE_STATES.has(b.state)) {
        const r = await fleet.boat.exec(b.id, cloudMoveBoxCommand("kit", { from: f.home, to: p.toHome }), 60).catch((e) => ({ exitCode: -1, stdout: "", stderr: (e as Error).message }));
        if (r.exitCode !== 0) warnings.push(`${b.name} launches boats, and its config could not be pointed at ${to.name} (${tail(r)}); the boats it launches from now on are ${from.name}'s`);
      } else if (b.kit && f.home) {
        warnings.push(`${b.name} launches boats and is ${b.state}, so its config still names ${from.name}; the boats it launches once resumed are ${from.name}'s`);
      }
    }),
  );
  for (const b of failed) warnings.push(`Boat would not relabel ${b.name} (${b.id}): ${b.error}; it is still ${from.name}'s`);

  log(`Moving ${from.name}'s copy of the coordinators and work items aside...`);
  let retired: string | undefined;
  const ret = await fleet.boat.exec(fromId, cloudMoveBoxCommand("retire", { stamp, to: to.name }), 60).catch((e) => ({ exitCode: -1, stdout: "", stderr: (e as Error).message }));
  if (ret.exitCode === 0) retired = /"dir":"([^"]+)"/.exec(ret.stdout)?.[1];
  if (!retired) warnings.push(`${from.name}'s copy of the coordinators and work items could not be moved aside (${tail(ret)}); its flotilla is stopped and disabled, so they do not run there unless it is started`);

  log(`Starting flotilla on ${to.name}...`);
  const start = await fleet.boat.exec(toId, cloudServiceStartScript(), 120).catch((e) => ({ exitCode: -1, stdout: "", stderr: (e as Error).message }));
  const started = start.exitCode === 0;
  if (!started) warnings.push(`flotilla did not start on ${to.name}: ${tail(start)}. See \`journalctl -u ${CLOUD_SERVICE_NAME}\` there`);

  // When this machine's cloud block is the new box, its page is asked too.
  const cloud = fleet.config.cloud;
  if (started && cloud?.sandboxId === toId && cloud.url && cloud.authToken) {
    try {
      const env = loadEnv(fleet.config.envFiles);
      const authToken = resolveSecret(cloud.authToken, env).trim();
      const hostToken = cloud.hostToken ? resolveSecret(cloud.hostToken, env).trim() : undefined;
      log(`Waiting for ${to.name}'s page at ${cloud.url}...`);
      await waitForRemoteHealth(cloud.url, authToken, hostToken, opts.fetch ?? fetch, opts.healthTimeoutMs, opts.healthPollMs);
    } catch (e) {
      warnings.push(`${to.name}'s page did not answer: ${(e as Error).message}`);
    }
  }
  if (cloud?.sandboxId === fromId) {
    warnings.push(`this machine's cloud block still names ${from.name} (${fromId}), whose flotilla is stopped now: \`--remote\` and \`cloud open\` reach it, not ${to.name}, until the cloud block names ${to.name}`);
  }

  return result("moved", {
    to: { name: to.name, sandboxId: toId, home: p.toHome, homeSet: applied.homeSet },
    boats: p.boats.filter((b) => !failed.some((x) => x.id === b.id)).map(({ id, name }) => ({ id, name })),
    boatsFailed: failed,
    conversations: applied.conversations,
    ...(applied.usage ? { usage: `~/.config/flotilla/${applied.usage}` } : {}),
    ...(retired ? { retired } : {}),
    started,
    warnings,
  });
}

/** The lines `flotilla cloud move` prints about what it did (or, on a dry run, would do). */
export function cloudMoveReport(r: CloudMoveResult): string[] {
  const from = r.from.name;
  const to = r.to.name;
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const names = (list: { name: string }[]) => list.map((b) => b.name).join(", ");
  if (r.action === "nothing") {
    return [`nothing to move: home box ${from} (${r.from.sandboxId}) holds no coordinators or work items${r.boatsLeft.length ? `, and its boats (${names(r.boatsLeft)}) work for none` : ""}`];
  }
  const moving = r.coordinators.filter((c) => !c.already);
  const there = r.coordinators.filter((c) => c.already);
  const items = r.items.filter((i) => !i.already);
  const lines = [`${r.action === "planned" ? "would move" : "moved"} home box ${from} (${r.from.sandboxId}) to ${to} (${r.to.sandboxId})`];
  lines.push(`  coordinators:  ${moving.length}${there.length ? `, and ${there.length} already on ${to} (its copy is kept)` : ""}`);
  for (const c of moving) {
    const notes = [
      ...(c.to !== c.id ? [`id ${c.id} is another coordinator's on ${to}`] : []),
      ...(c.newName ? [`${to} has a ${c.name}`] : []),
    ];
    lines.push(`    ${c.newName ?? c.name} (${c.to})${notes.length ? `: was ${c.newName ? `${c.name} ` : ""}(${c.id}); ${notes.join("; ")}` : ""}`);
  }
  for (const c of there) lines.push(`    ${c.name} (${c.id}): already on ${to}`);
  lines.push(`  work items:    ${items.length}${r.items.length > items.length ? `, and ${r.items.length - items.length} already on ${to}` : ""}`);
  for (const i of items.filter((x) => x.to !== x.id)) lines.push(`    ${i.id} is ${i.to} on ${to} (${i.id} is another item's there)`);
  lines.push(`  boats:         ${plural(r.boats.length, "boat")} ${r.action === "planned" ? "to be " : ""}labelled ${to}'s (flotilla.home ${r.to.home}${r.to.homeSet ? `, a new install id for ${to}` : ""})${r.boats.length ? `: ${names(r.boats)}` : ""}`);
  if (r.boatsFailed.length) lines.push(`  not relabelled: ${r.boatsFailed.map((b) => `${b.name} (${b.id})`).join(", ")}; they are still ${from}'s`);
  if (r.boatsLeft.length) lines.push(`  left with ${from}: ${names(r.boatsLeft)} (they work for no coordinator or item that moves)`);
  if (r.conversations) lines.push(`  conversations: ${r.conversations.copied} files copied${r.conversations.kept ? `, ${r.conversations.kept} already on ${to}` : ""}`);
  if (r.usage) lines.push(`  usage ledger:  ${from}'s is kept on ${to} as ${r.usage}`);
  if (r.action === "planned") {
    lines.push(`  nothing was changed. Without --dry-run, flotilla on ${from} and ${to} stops (in-flight coordinator turns end), and starts again on ${to} only`);
    return lines;
  }
  lines.push(`  ${from}:${" ".repeat(Math.max(1, 14 - from.length))}flotilla stopped and disabled${r.retired ? `; its copy is moved aside to ${r.retired}` : ""}`);
  lines.push(`  ${to}:${" ".repeat(Math.max(1, 14 - to.length))}${r.started ? "flotilla started again" : "flotilla did NOT start again (see the warning)"}`);
  return lines;
}
