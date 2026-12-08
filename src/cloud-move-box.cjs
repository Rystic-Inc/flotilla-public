// The part of `flotilla cloud move` that runs on a home box (src/cloud-move.ts sends it there).
// It goes to the box whole and runs as `node - <verb> <base64 JSON>`, so it needs only Node and tar,
// and it works on the box's files under $HOME whatever flotilla version the box runs.
//
//   state   what the box holds: its install id, accounts, coordinators and work items (ids only),
//           and the moves it has taken in (moved-in.json)
//   pack    packs the state to move (coordinators, work.json, usage.json, the coordinators'
//           conversations) and PUTs it, as base64 text, to an upload URL on the other box
//   apply   takes that upload in: adds every coordinator and work item in it but the ones it is told
//           are here already, under the ids it is told to, copies conversations no file here has, and
//           keeps the usage ledger beside this box's own. On any failure it removes what it added. It
//           holds a lock while it runs, and records the move in moved-in.json as its last step.
//   status  whether the apply of one move took effect here (its moved-in.json entry), is running or was
//           cut off (its lock is still there), or never took effect
//   retire  moves the coordinators and work.json of the box they left aside, so they run in one place
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const HOME = process.env.HOME || "/home/user";
const FLOTILLA = path.join(HOME, ".config/flotilla");
const CONFIG = path.join(FLOTILLA, "config.json");
const COORDINATORS = path.join(FLOTILLA, "coordinators");
const WORK = path.join(FLOTILLA, "work.json");
const USAGE = path.join(FLOTILLA, "usage.json");
/** Every move this box has taken in: which box each came from, and the ids its coordinators and items have here. */
const MOVED_IN = path.join(FLOTILLA, "moved-in.json");
/** Where the Claude Agent SDK keeps the conversations of coordinators run from the home directory. */
const CONVERSATIONS = ".claude/projects/-home-user";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ITEM_RE = /^w[a-z0-9]{1,16}$/;
const STAMP_RE = /^[0-9A-Za-z]{1,24}$/;

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const boxName = (s) => (typeof s === "string" && ID_RE.test(s) ? s : "other-box");
const lockOf = (stamp) => path.join(HOME, `.flotilla/move-${stamp}.lock`);

function stampOf(a) {
  if (!STAMP_RE.test(String(a.stamp))) throw new Error(`bad stamp ${JSON.stringify(a.stamp)}`);
  return a.stamp;
}

/** A JSON file: `missing` when there is none, an error when it cannot be read. */
function readJson(file, missing) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return missing;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${e.message})`);
  }
}

/** A file's text, or undefined when there is none. */
function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
}

/** Writes a file whole, through a temporary file renamed over it, readable by its owner only. */
function writeWhole(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.move-tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The coordinators in a directory as CoordinatorStore reads them: a file named for its id; a broken one is passed over. */
function coordinatorFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of names.filter((n) => n.endsWith(".json")).sort()) {
    let d;
    try {
      d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch {
      continue;
    }
    const i = d && d.info;
    if (!i || !ID_RE.test(String(i.id)) || `${i.id}.json` !== f) continue;
    out.push(d);
  }
  return out;
}

function itemsOf(work) {
  return Array.isArray(work && work.items) ? work.items.filter((i) => i && typeof i.id === "string") : [];
}

function movesIn() {
  const m = readJson(MOVED_IN, { moves: [] });
  return Array.isArray(m.moves) ? m.moves.filter((x) => x && typeof x === "object") : [];
}

function state() {
  const config = readJson(CONFIG, {});
  const work = readJson(WORK, { items: [] });
  const home = typeof config.home === "string" && config.home.trim() ? config.home.trim() : undefined;
  let conversations = 0;
  try {
    conversations = fs.readdirSync(path.join(HOME, CONVERSATIONS)).length;
  } catch {
    // None kept here.
  }
  return {
    ...(home ? { home } : {}),
    accounts: Object.keys(config.accounts || {}),
    coordinators: coordinatorFiles(COORDINATORS).map(({ info: i }) => ({
      id: i.id,
      name: typeof i.name === "string" ? i.name : "",
      createdAt: Number(i.createdAt) || 0,
      ...(typeof i.account === "string" ? { account: i.account } : {}),
      ...(i.cloud && typeof i.cloud === "object"
        ? {
            cloud: {
              ...(typeof i.cloud.boat === "string" ? { boat: i.cloud.boat } : {}),
              ...(typeof i.cloud.sandboxId === "string" ? { sandboxId: i.cloud.sandboxId } : {}),
            },
          }
        : {}),
    })),
    items: itemsOf(work).map((i) => ({
      id: i.id,
      createdAt: Number(i.createdAt) || 0,
      boats: Array.isArray(i.boats) ? i.boats.filter((b) => typeof b === "string") : [],
      ...(typeof i.coordinator === "string" ? { coordinator: i.coordinator } : {}),
    })),
    movedIn: movesIn().map((m) => ({
      ...(typeof m.fromBox === "string" ? { fromBox: m.fromBox } : {}),
      ...(typeof m.fromHome === "string" ? { fromHome: m.fromHome } : {}),
      coordinators: m.coordinators && typeof m.coordinators === "object" ? m.coordinators : {},
      items: m.items && typeof m.items === "object" ? m.items : {},
    })),
    usage: fs.existsSync(USAGE),
    conversations,
  };
}

async function pack(a) {
  const stamp = stampOf(a);
  fs.mkdirSync(path.join(HOME, ".flotilla"), { recursive: true });
  // tar needs at least one name, and this one says where the state came from.
  const marker = `.flotilla/move-${stamp}.from`;
  fs.writeFileSync(path.join(HOME, marker), JSON.stringify({ from: a.from, at: new Date().toISOString() }) + "\n");
  const parts = [".config/flotilla/coordinators", ".config/flotilla/work.json", ".config/flotilla/usage.json", CONVERSATIONS].filter((p) =>
    fs.existsSync(path.join(HOME, p)),
  );
  const tgz = path.join(HOME, `.flotilla/move-${stamp}.tgz`);
  try {
    execFileSync("tar", ["-czf", tgz, "-C", HOME, marker, ...parts], { env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    // Bytes, not a string, so no content type is added that the upload URL's grant does not cover.
    const body = Buffer.from(fs.readFileSync(tgz).toString("base64"), "utf8");
    let res;
    try {
      res = await fetch(a.url, { method: a.method || "PUT", headers: a.headers || {}, body });
    } catch (e) {
      throw new Error(`could not send the state to the other box's upload URL (${e.message})`);
    }
    if (!res.ok) throw new Error(`the other box's upload URL answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    return { bytes: body.length, sha256: sha256(body), parts };
  } finally {
    fs.rmSync(tgz, { force: true });
    fs.rmSync(path.join(HOME, marker), { force: true });
  }
}

async function apply(a) {
  const stamp = stampOf(a);
  const from = boxName(a.from);
  const upload = path.join(HOME, `.flotilla/move-${stamp}.tgz.b64`);
  const lock = lockOf(stamp);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  // While this runs (and if it is cut off), `status` says so, and nothing is put back on the other box.
  fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
  const staging = path.join(HOME, `.flotilla/move-${stamp}`);
  const tgz = `${staging}.tgz`;
  const added = [];
  const restore = [];
  const keep = (file) => restore.push({ file, text: readText(file) });
  try {
    // Boat writes an uploaded file in its own time, and may write it as root: wait until all of it is there.
    const deadline = Date.now() + (Number(a.waitSeconds) || 120) * 1000;
    for (;;) {
      let size = -1;
      try {
        size = fs.statSync(upload).size;
      } catch {
        // Not there yet.
      }
      if (size === a.bytes) break;
      if (Date.now() > deadline) throw new Error(`the state sent from ${from} did not arrive whole at ${upload}: expected ${a.bytes} bytes, found ${size < 0 ? "none" : size}`);
      await sleep(1000);
    }
    try {
      fs.accessSync(upload, fs.constants.R_OK);
    } catch {
      execFileSync("sudo", ["chown", `${process.getuid()}:${process.getgid()}`, upload]);
    }
    const text = fs.readFileSync(upload, "utf8");
    if (sha256(Buffer.from(text, "utf8")) !== a.sha256) throw new Error(`the state sent from ${from} arrived damaged (its sha256 does not match)`);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tgz, Buffer.from(text, "base64"), { mode: 0o600 });
    execFileSync("tar", ["-xzf", tgz, "-C", staging], { stdio: ["ignore", "ignore", "pipe"] });
    const sent = (p) => path.join(staging, p);
    const skip = { coordinators: new Set(a.skip?.coordinators || []), items: new Set(a.skip?.items || []) };
    const coordTo = (id) => (a.coordinators && a.coordinators[id] && a.coordinators[id].to) || id;
    const noCoordinator = new Set(a.noCoordinator || []);
    const record = { coordinators: {}, items: {} };

    // Work items are put together first and written near the end, so a failure before then leaves work.json as it was.
    const ours = readJson(WORK, { items: [] });
    const items = itemsOf(ours);
    const taken = new Set(items.map((i) => i.id));
    for (const i of itemsOf(readJson(sent(".config/flotilla/work.json"), { items: [] }))) {
      if (skip.items.has(i.id)) continue;
      const id = (a.items && a.items[i.id]) || i.id;
      if (!ITEM_RE.test(String(id)) || taken.has(id)) throw new Error(`work item id ${id} is taken on this box`);
      taken.add(id);
      const moved = { ...i, id };
      if (i.coordinator && !noCoordinator.has(i.id)) moved.coordinator = coordTo(i.coordinator);
      else delete moved.coordinator;
      if (Array.isArray(i.history)) moved.history = i.history.map((h) => (h && typeof h.by === "string" && coordTo(h.by) !== h.by ? { ...h, by: coordTo(h.by) } : h));
      items.push(moved);
      record.items[i.id] = id;
    }

    for (const s of coordinatorFiles(sent(".config/flotilla/coordinators"))) {
      const old = s.info.id;
      if (skip.coordinators.has(old)) continue;
      const id = coordTo(old);
      if (!ID_RE.test(String(id))) throw new Error(`bad coordinator id ${JSON.stringify(id)}`);
      const name = a.coordinators && a.coordinators[old] && a.coordinators[old].name;
      fs.mkdirSync(COORDINATORS, { recursive: true, mode: 0o700 });
      const file = path.join(COORDINATORS, `${id}.json`);
      try {
        fs.writeFileSync(file, JSON.stringify({ ...s, info: { ...s.info, id, ...(name ? { name } : {}) } }) + "\n", { mode: 0o600, flag: "wx" });
      } catch (e) {
        throw new Error(e.code === "EEXIST" ? `coordinator id ${id} is taken on this box` : e.message);
      }
      added.push(file);
      // Its own files (images in its chat) are kept under a directory named for its id.
      const files = sent(`.config/flotilla/coordinators/${old}`);
      if (fs.existsSync(files)) {
        const dir = path.join(COORDINATORS, id);
        if (fs.existsSync(dir)) throw new Error(`${dir} is there already`);
        fs.cpSync(files, dir, { recursive: true, errorOnExist: true, force: false });
        added.push(dir);
      }
      record.coordinators[old] = id;
    }

    // The conversations are copied where no file of the same name is: a session id names one conversation.
    let copied = 0;
    let kept = 0;
    const walk = (rel) => {
      for (const e of fs.readdirSync(sent(path.join(CONVERSATIONS, rel)), { withFileTypes: true })) {
        const r = path.join(rel, e.name);
        if (e.isDirectory()) walk(r);
        else if (e.isFile()) {
          const to = path.join(HOME, CONVERSATIONS, r);
          if (fs.existsSync(to)) {
            kept++;
            continue;
          }
          fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
          fs.copyFileSync(sent(path.join(CONVERSATIONS, r)), to, fs.constants.COPYFILE_EXCL);
          added.push(to);
          copied++;
        }
      }
    };
    if (fs.existsSync(sent(CONVERSATIONS))) walk("");

    // The other box's usage ledger is kept beside this one's, not merged into it; the same ledger is kept once.
    let usage;
    const ledger = readText(sent(".config/flotilla/usage.json"));
    if (ledger !== undefined) {
      usage = `usage-${from}.json`;
      const there = readText(path.join(FLOTILLA, usage));
      if (there !== undefined && there !== ledger) usage = `usage-${from}-${stamp}.json`;
      if (there !== ledger) {
        const to = path.join(FLOTILLA, usage);
        fs.copyFileSync(sent(".config/flotilla/usage.json"), to, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(to, 0o600);
        added.push(to);
      }
    }

    // A box with no install id gets the one its boats are labelled with, as flotilla would give it one.
    let homeSet = false;
    if (a.home) {
      const c = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
      const now = typeof c.home === "string" ? c.home.trim() : "";
      if (now && now !== a.home) throw new Error(`this box's install id is ${now}, not ${a.home}`);
      if (!now) {
        keep(CONFIG);
        const { home: _none, ...rest } = c;
        writeWhole(CONFIG, JSON.stringify({ home: a.home, ...rest }, null, 2) + "\n");
        homeSet = true;
      }
    }

    keep(WORK);
    writeWhole(WORK, JSON.stringify({ ...ours, items }, null, 1) + "\n");
    const result = { coordinators: Object.keys(record.coordinators).length, items: Object.keys(record.items).length, conversations: { copied, kept }, ...(usage ? { usage } : {}), homeSet };
    // Last: the record that the move took effect here, which `status` and the next move read.
    const moves = movesIn();
    keep(MOVED_IN);
    moves.push({ stamp, at: new Date().toISOString(), from, ...(a.fromBox ? { fromBox: a.fromBox } : {}), ...(a.fromHome ? { fromHome: a.fromHome } : {}), ...record, result });
    writeWhole(MOVED_IN, JSON.stringify({ moves }, null, 1) + "\n");
    return result;
  } catch (e) {
    for (const p of added.reverse()) fs.rmSync(p, { recursive: true, force: true });
    for (const { file, text } of restore.reverse()) {
      if (text === undefined) fs.rmSync(file, { force: true });
      else writeWhole(file, text);
    }
    throw e;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(tgz, { force: true });
    fs.rmSync(upload, { force: true });
    fs.rmSync(lock, { force: true });
  }
}

function status(a) {
  const stamp = stampOf(a);
  const entry = movesIn().find((m) => m.stamp === stamp);
  if (entry) return { applied: entry.result || {} };
  // A lock left behind is an apply that is running or was cut off: what it did is not known.
  return { applied: null, cutOff: fs.existsSync(lockOf(stamp)) };
}

function retire(a) {
  const stamp = stampOf(a);
  const to = boxName(a.to);
  const dir = path.join(FLOTILLA, "moved", `to-${to}-${stamp}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const moved = [];
  for (const name of ["coordinators", "work.json"]) {
    const p = path.join(FLOTILLA, name);
    if (!fs.existsSync(p)) continue;
    fs.renameSync(p, path.join(dir, name));
    moved.push(name);
  }
  fs.writeFileSync(
    path.join(dir, "README"),
    `Moved to home box ${to} by \`flotilla cloud move\` at ${new Date().toISOString()}.\nThe coordinators and work items here run on ${to} now; this copy is kept as it was when they left.\n`,
  );
  return { dir: `~/${path.relative(HOME, dir)}`, moved };
}

const VERBS = { state, pack, apply, status, retire };

async function main() {
  const [verb, arg] = process.argv.slice(2);
  const run = VERBS[verb];
  if (!run) throw new Error(`unknown verb ${JSON.stringify(verb)}`);
  const a = arg ? JSON.parse(Buffer.from(arg, "base64").toString("utf8")) : {};
  process.stdout.write(JSON.stringify(await run(a)) + "\n");
}

main().catch((e) => {
  process.stderr.write(`flotilla cloud move: ${e.message}\n`);
  process.exit(1);
});
