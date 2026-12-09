// `flotilla cloud move <from> <to>` moves the coordinators and work items of one home box to another, and
// their boats' ownership (`flotilla.home`) with them. A fake Boat API holds two home boxes, each a temporary
// $HOME the box steps really run in (tar, node, the upload to the other box), and the boats on the account.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileStore } from "../src/accounts.ts";
import { openAuditLog } from "../src/audit.ts";
import { BoatClient } from "../src/boat.ts";
import { CLOUD_LABEL, CLOUD_NAME_LABEL, CLOUD_ROLE_LABEL } from "../src/cloud.ts";
import {
  cloudMove,
  cloudMoveKitCommand,
  cloudMoveReport,
  cloudServiceRestoreScript,
  cloudServiceStartScript,
  cloudServiceStopScript,
  planMove,
  resolveHomeBox,
  type HomeState,
} from "../src/cloud-move.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Fleet } from "../src/fleet.ts";

const run = promisify(execFile);
const NOW = () => new Date("2026-12-08T10:15:00.000Z");
const STAMP = "20261208T101500Z";

/** The same numbers every run, so the ids a move makes are the same every run. */
function seeded(seed = 7): () => number {
  let x = seed;
  return () => (x = (x * 48271) % 2147483647) / 2147483647;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function writeTree(dir: string, files: Record<string, string>): void {
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
}

/** Every file under a directory and what it holds. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const coordFile = (id: string, name: string, createdAt: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ info: { id, name, createdAt, ...extra }, memory: { sessionId: `sess-${id}`, cwd: "/home/user" }, log: [{ role: "user", text: `hello ${name}` }] }) + "\n";

interface BoatSpec {
  name: string;
  labels: Record<string, string>;
  state?: string;
  /** Files in the boat's own $HOME (a launching boat's config). */
  files?: Record<string, string>;
}

interface WorldOptions {
  from: Record<string, string>;
  to: Record<string, string>;
  boats?: Record<string, BoatSpec>;
  fromService?: { active: boolean; enabled: boolean };
  toService?: { active: boolean; enabled: boolean };
  fromState?: string;
  /** Damages what is uploaded to the new box. */
  corruptUpload?: boolean;
  /** Ids whose labels Boat refuses to change. */
  refuseLabels?: string[];
  /** A box whose stop script stops the service and then fails (as when `systemctl disable` fails). */
  failStop?: string;
  /** Box steps that fail as a command (exit 1), by verb. */
  failVerbs?: string[];
  /** The apply runs on the box, but its answer is lost on the way back (Boat answers 502). */
  loseApplyAnswer?: boolean;
  /** The apply is cut off on the box: it leaves its lock, and Boat answers 502. */
  cutOffApply?: boolean;
  /** Boat answers 500 to the status step. */
  failStatus?: boolean;
  cloud?: (store: ReturnType<typeof fileStore>) => Config["cloud"];
}

/** Two home boxes, rystic-home (bx_from) and zach-home (bx_to), with the boats on the account. */
async function world(o: WorldOptions) {
  const root = mkdtempSync(join(tmpdir(), "flotilla-cloud-move-"));
  const homes = new Map<string, string>();
  const sandboxes = new Map<string, any>();
  const services = new Map<string, { active: boolean; enabled: boolean }>();
  const events: string[] = [];
  const calls: { method: string; path: string; body?: any }[] = [];
  const grant = `grant-${randomBytes(6).toString("hex")}`;
  const homeBox = (id: string, name: string, state: string, files: Record<string, string>, service: { active: boolean; enabled: boolean }) => {
    homes.set(id, join(root, id));
    writeTree(join(root, id), files);
    mkdirSync(join(root, id, ".flotilla"), { recursive: true });
    services.set(id, { ...service });
    sandboxes.set(id, { id, name: `test-${name}`, state, labels: { [CLOUD_LABEL]: "1", [CLOUD_ROLE_LABEL]: "cloud-home", [CLOUD_NAME_LABEL]: name, "flotilla.port": "4517" } });
  };
  homeBox("bx_from", "rystic-home", o.fromState ?? "running", o.from, o.fromService ?? { active: true, enabled: true });
  homeBox("bx_to", "zach-home", "running", o.to, o.toService ?? { active: true, enabled: true });
  for (const [id, b] of Object.entries(o.boats ?? {})) {
    sandboxes.set(id, { id, name: `test-${b.name}`, state: b.state ?? "running", labels: { flotilla: "1", "flotilla.name": b.name, ...b.labels } });
    homes.set(id, join(root, id));
    writeTree(join(root, id), b.files ?? {});
  }

  // Boat's upload URL: whoever holds it puts one file on the box.
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://upload.test");
      const id = u.pathname.split("/")[2];
      const path = u.searchParams.get("path") ?? "";
      if (req.method !== "PUT" || u.searchParams.get("sig") !== grant || !homes.has(id) || !path.startsWith("/home/user/")) {
        res.statusCode = 403;
        return res.end("forbidden");
      }
      let body = Buffer.concat(chunks).toString("utf8");
      if (o.corruptUpload) body = (body[0] === "A" ? "B" : "A") + body.slice(1);
      const target = join(homes.get(id)!, path.slice("/home/user/".length));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
      events.push(`${id}:uploaded`);
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const archived = new Set(["archived", "stopped"]);

  const fetchImpl: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = u.pathname.replace(/^\/api\/v1/, "");
    calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const id = path.split("/")[2];
    const sb = id ? sandboxes.get(id) : undefined;
    if (path === "/sandboxes" && method === "GET") {
      const [k, v] = (u.searchParams.get("label") ?? "").split("=");
      const wantArchived = u.searchParams.get("state") === "archived";
      return json({ sandboxes: [...sandboxes.values()].filter((s) => (!k || s.labels?.[k] === v) && archived.has(s.state) === wantArchived) });
    }
    if (!sb) return json({ error: "not found" }, 404);
    if (/^\/sandboxes\/[^/]+$/.test(path) && method === "GET") return json({ sandbox: sb });
    if (/^\/sandboxes\/[^/]+$/.test(path) && method === "PATCH") {
      if (o.refuseLabels?.includes(id)) return json({ code: "conflict", message: "labels are locked" }, 409);
      sb.labels = body.labels;
      events.push(`${id}:labelled`);
      return json({ sandbox: sb });
    }
    if (/^\/sandboxes\/[^/]+\/files\/upload-url$/.test(path) && method === "POST") {
      return json({ url: `${origin}/put/${id}?path=${encodeURIComponent(body.path)}&sig=${grant}`, method: "PUT" });
    }
    if (/^\/sandboxes\/[^/]+\/commands$/.test(path) && method === "POST") {
      const command = String(body.command);
      const svc = services.get(id);
      // flotilla's service is pretended; everything else runs for real in the box's $HOME.
      if (command.includes("echo restored")) {
        if (command.includes("systemctl enable")) svc!.enabled = true;
        if (command.includes("systemctl start")) svc!.active = true;
        events.push(`${id}:restore`);
        return json({ exitCode: 0, stdout: "restored\n", stderr: "" });
      }
      if (command.includes("systemctl stop")) {
        const was = `active=${svc!.active ? "active" : "inactive"} enabled=${svc!.enabled ? "enabled" : "disabled"}`;
        svc!.active = false;
        if (command.includes("systemctl disable")) svc!.enabled = false;
        events.push(`${id}:stop${command.includes("systemctl disable") ? "+disable" : ""}`);
        if (o.failStop === id) return json({ exitCode: 1, stdout: `${was}\n`, stderr: "Failed to disable unit: Access denied" });
        return json({ exitCode: 0, stdout: `${was}\n`, stderr: "" });
      }
      if (command.includes("echo started")) {
        svc!.active = true;
        svc!.enabled = true;
        events.push(`${id}:start`);
        return json({ exitCode: 0, stdout: "started\n", stderr: "" });
      }
      const verb = /^# flotilla cloud move: (\w+)\n/.exec(command)?.[1];
      if (!verb) return json({ error: `unexpected command ${command.slice(0, 80)}` }, 500);
      events.push(`${id}:${verb}`);
      if (o.failVerbs?.includes(verb)) return json({ exitCode: 1, stdout: "", stderr: `flotilla cloud move: ${verb} could not go on` });
      if (verb === "status" && o.failStatus) return json({ error: "internal" }, 500);
      if (verb === "apply" && o.cutOffApply) {
        writeTree(homes.get(id)!, { [`.flotilla/move-${STAMP}.lock`]: "4242\n" });
        return json({ error: "bad gateway" }, 502);
      }
      let answer: Response;
      try {
        const r = await run("bash", ["-c", command], { env: { ...process.env, HOME: homes.get(id)! }, maxBuffer: 64 * 1024 * 1024 });
        answer = json({ exitCode: 0, stdout: r.stdout, stderr: r.stderr });
      } catch (e: any) {
        answer = json({ exitCode: typeof e.code === "number" ? e.code : 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message) });
      }
      if (verb === "apply" && o.loseApplyAnswer) return json({ error: "bad gateway" }, 502);
      return answer;
    }
    return json({ error: `unexpected ${method} ${path}` }, 500);
  };

  const store = fileStore(join(root, "secrets"));
  const config = defaultConfig("test-");
  const cloud = o.cloud?.(store);
  if (cloud) config.cloud = cloud;
  const fleet = new Fleet(config, new BoatClient({ apiKey: "boat_admin_key", apiUrl: "https://boat.test/api/v1", fetch: fetchImpl, audit: openAuditLog() }), {
    BOAT_API_KEY: "boat_admin_key",
  });
  fleet.pollMs = 1;
  const logs: string[] = [];
  const move = (from: string | undefined, to: string | undefined, opts: Parameters<typeof cloudMove>[3] = {}) =>
    cloudMove(fleet, from, to, { now: NOW, random: seeded(), log: (l) => logs.push(l), uploadWaitSeconds: 5, ...opts });
  return {
    root,
    from: homes.get("bx_from")!,
    to: homes.get("bx_to")!,
    home: (id: string) => homes.get(id)!,
    sandboxes,
    services,
    events,
    calls,
    grant,
    fleet,
    logs,
    move,
    opts: o,
    cleanup: () => {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const FL = ".config/flotilla";
const CONVOS = ".claude/projects/-home-user";

/**
 * rystic-home (install hfrom1) has coordinators Jetty (abcd) and Quay (efgh), and Wake (wxyz), which was
 * copied to zach-home by hand. zach-home (install hto1) has its own coordinator with the id efgh, named
 * Jetty, and its own work item w2222222; it has Wake and its item too.
 */
function standard(): WorldOptions {
  return {
    from: {
      [`${FL}/config.json`]: JSON.stringify({ home: "hfrom1", accounts: { anthropic: { vendor: "anthropic", env: {} } } }),
      [`${FL}/coordinators/abcd.json`]: coordFile("abcd", "Jetty", 1000, { account: "anthropic", goal: { text: "Checkout shipped", setAt: 1001 } }),
      [`${FL}/coordinators/abcd/images/0123.png`]: "PNG-BYTES",
      [`${FL}/coordinators/efgh.json`]: coordFile("efgh", "Quay", 2000),
      [`${FL}/coordinators/wxyz.json`]: coordFile("wxyz", "Wake", 3000, { cloud: { boat: "coord-wxyz", sandboxId: "bx_c" } }),
      [`${FL}/work.json`]: JSON.stringify({
        items: [
          { id: "w1111111", coordinator: "abcd", group: "Checkout", title: "Cart", state: "now", boats: ["rys-b1"], history: [{ at: 1, to: "now", by: "abcd" }], createdAt: 1100, updatedAt: 1100 },
          { id: "w2222222", coordinator: "efgh", group: "Docs", title: "Guide", state: "left", boats: ["rys-b2"], history: [{ at: 2, to: "left", by: "efgh" }], createdAt: 2100, updatedAt: 2100 },
          { id: "w3333333", coordinator: "wxyz", group: "Wake", title: "Wake item", state: "now", boats: [], history: [], createdAt: 3100, updatedAt: 3100 },
        ],
      }),
      [`${FL}/usage.json`]: JSON.stringify({ entries: [{ box: "rystic" }] }),
      [`${CONVOS}/sess-abcd.jsonl`]: '{"from":"rystic"}\n',
      [`${CONVOS}/sess-efgh.jsonl`]: '{"from":"rystic"}\n',
      [`${CONVOS}/sess-wxyz.jsonl`]: '{"from":"rystic, older"}\n',
    },
    to: {
      [`${FL}/config.json`]: JSON.stringify({ home: "hto1", accounts: { anthropic: { vendor: "anthropic", env: {} } } }),
      [`${FL}/coordinators/efgh.json`]: coordFile("efgh", "Jetty", 5000),
      [`${FL}/coordinators/wxyz.json`]: coordFile("wxyz", "Wake", 3000, { cloud: { boat: "coord-wxyz", sandboxId: "bx_c" } }),
      [`${FL}/work.json`]: JSON.stringify({
        items: [
          { id: "w2222222", coordinator: "efgh", group: "Zach", title: "Zach's own", state: "now", boats: ["zach-b5"], history: [], createdAt: 6000, updatedAt: 6000 },
          { id: "w3333333", coordinator: "wxyz", group: "Wake", title: "Wake item", state: "now", boats: [], history: [], createdAt: 3100, updatedAt: 3100 },
        ],
      }),
      [`${FL}/usage.json`]: JSON.stringify({ entries: [{ box: "zach" }] }),
      [`${CONVOS}/sess-wxyz.jsonl`]: '{"from":"zach, newer"}\n',
    },
    boats: {
      bx_b1: { name: "rys-b1", labels: { "flotilla.home": "hfrom1", "flotilla.coordinator": "abcd", "flotilla.item": "w1111111", "flotilla.by": "zach@example.com", "flotilla.model": "opus-5-5" } },
      bx_b2: {
        name: "rys-b2",
        labels: { "flotilla.home": "hfrom1", "flotilla.coordinator": "efgh", "flotilla.item": "w2222222", "flotilla.keyId": "key_b2", "flotilla.pack": "web" },
        files: { [`${FL}/config.json`]: JSON.stringify({ home: "hfrom1", boat: { namePrefix: "test-" } }, null, 2) },
      },
      // Launched by rys-b2 in permissive mode: it launches boats too, with a config but no key label.
      bx_b3: { name: "rys-b3", labels: { "flotilla.home": "hfrom1", "flotilla.parent": "rys-b2" }, files: { [`${FL}/config.json`]: JSON.stringify({ home: "hfrom1" }) } },
      bx_b4: { name: "rys-hand", labels: { "flotilla.home": "hfrom1" } },
      bx_b5: { name: "zach-b5", labels: { "flotilla.home": "hto1", "flotilla.coordinator": "efgh" } },
      bx_b6: { name: "other-b6", labels: { "flotilla.home": "hother", "flotilla.coordinator": "abcd" } },
      bx_b7: { name: "rys-old", state: "archived", labels: { "flotilla.home": "hfrom1", "flotilla.coordinator": "abcd" } },
      bx_b8: { name: "wake-b8", labels: { "flotilla.home": "hfrom1", "flotilla.coordinator": "wxyz" } },
      // Wake runs in a boat of its own.
      bx_c: {
        name: "coord-wxyz",
        labels: { "flotilla.home": "hfrom1", "flotilla.role": "coordinator", "flotilla.keyId": "key_c" },
        files: { [`${FL}/config.json`]: JSON.stringify({ home: "hfrom1" }) },
      },
    },
  };
}

test("cloud move adds the old box's coordinators and items to the new one under free ids, relabels their boats, and leaves one box running them", async () => {
  const t = await world({ ...standard(), cloud: () => ({ sandboxId: "bx_from", name: "rystic-home" }) });
  try {
    const before = { to: tree(t.to), b5: structuredClone(t.sandboxes.get("bx_b5").labels), b6: structuredClone(t.sandboxes.get("bx_b6").labels) };
    const r = await t.move("rystic-home", "zach-home");
    assert.equal(r.action, "moved");
    assert.deepEqual(r.from, { name: "rystic-home", sandboxId: "bx_from", home: "hfrom1" });
    assert.deepEqual(r.to, { name: "zach-home", sandboxId: "bx_to", home: "hto1", homeSet: false });
    assert.equal(r.started, true);

    // Coordinators: abcd keeps its id but zach-home has a Jetty; efgh's id is zach-home's Jetty's, so it gets a new one; Wake is there already.
    const quay = r.coordinators.find((c) => c.id === "efgh")!;
    assert.notEqual(quay.to, "efgh");
    assert.match(quay.to, /^[a-z][a-z0-9]{3}$/);
    assert.deepEqual(
      r.coordinators.map((c) => ({ ...c, to: c.id === "efgh" ? "NEW" : c.to })),
      [
        { id: "abcd", name: "Jetty", to: "abcd", newName: "Jetty 2", already: false },
        { id: "efgh", name: "Quay", to: "NEW", already: false },
        { id: "wxyz", name: "Wake", to: "wxyz", already: true },
      ],
    );
    const guide = r.items.find((i) => i.id === "w2222222")!;
    assert.match(guide.to, /^w[0-9a-f]{6}$/);
    assert.deepEqual(r.items, [
      { id: "w1111111", to: "w1111111", coordinator: "abcd", already: false },
      { id: "w2222222", to: guide.to, coordinator: quay.to, already: false },
      { id: "w3333333", to: "w3333333", already: true },
    ]);

    // On zach-home: the moved coordinators, their files and conversations; its own are as they were.
    const coords = join(t.to, FL, "coordinators");
    const jetty2 = readJson(join(coords, "abcd.json"));
    assert.equal(jetty2.info.name, "Jetty 2");
    assert.deepEqual(jetty2.info.goal, { text: "Checkout shipped", setAt: 1001 });
    assert.deepEqual(jetty2.memory, { sessionId: "sess-abcd", cwd: "/home/user" });
    assert.deepEqual(jetty2.log, [{ role: "user", text: "hello Jetty" }]);
    assert.equal(readFileSync(join(coords, "abcd/images/0123.png"), "utf8"), "PNG-BYTES");
    const movedQuay = readJson(join(coords, `${quay.to}.json`));
    assert.equal(movedQuay.info.id, quay.to);
    assert.equal(movedQuay.info.name, "Quay");
    assert.equal(movedQuay.memory.sessionId, "sess-efgh");
    assert.equal(readFileSync(join(coords, "efgh.json"), "utf8"), before.to[`${FL}/coordinators/efgh.json`], "zach-home's own efgh is untouched");
    assert.equal(readFileSync(join(coords, "wxyz.json"), "utf8"), before.to[`${FL}/coordinators/wxyz.json`], "the copy of Wake on zach-home is kept");
    assert.equal(statSync(join(coords, "abcd.json")).mode & 0o777, 0o600);

    const work = readJson(join(t.to, FL, "work.json")).items;
    assert.deepEqual(work.map((i: any) => [i.id, i.coordinator, i.title]), [
      ["w2222222", "efgh", "Zach's own"],
      ["w3333333", "wxyz", "Wake item"],
      ["w1111111", "abcd", "Cart"],
      [guide.to, quay.to, "Guide"],
    ]);
    assert.deepEqual(work[3].history, [{ at: 2, to: "left", by: quay.to }], "who moved it follows the coordinator's new id");
    assert.equal(statSync(join(t.to, FL, "work.json")).mode & 0o777, 0o600);

    assert.equal(readFileSync(join(t.to, CONVOS, "sess-abcd.jsonl"), "utf8"), '{"from":"rystic"}\n');
    assert.equal(readFileSync(join(t.to, CONVOS, "sess-efgh.jsonl"), "utf8"), '{"from":"rystic"}\n');
    assert.equal(readFileSync(join(t.to, CONVOS, "sess-wxyz.jsonl"), "utf8"), '{"from":"zach, newer"}\n', "a conversation zach-home has is kept");
    assert.deepEqual(r.conversations, { copied: 2, kept: 1 });
    assert.equal(readFileSync(join(t.to, FL, "usage-rystic-home.json"), "utf8"), JSON.stringify({ entries: [{ box: "rystic" }] }));
    assert.equal(readFileSync(join(t.to, FL, "usage.json"), "utf8"), before.to[`${FL}/usage.json`], "zach-home's own ledger is untouched");
    assert.equal(r.usage, "~/.config/flotilla/usage-rystic-home.json");
    assert.equal(readFileSync(join(t.to, FL, "config.json"), "utf8"), before.to[`${FL}/config.json`]);
    assert.deepEqual(readdirSync(join(t.to, ".flotilla")), [], "nothing is left over from the upload");

    // Boats: the moved coordinators' and items' boats are zach-home's now, every other label kept.
    const labels = (id: string) => t.sandboxes.get(id).labels;
    assert.deepEqual(labels("bx_b1"), {
      flotilla: "1",
      "flotilla.name": "rys-b1",
      "flotilla.home": "hto1",
      "flotilla.coordinator": "abcd",
      "flotilla.item": "w1111111",
      "flotilla.by": "zach@example.com",
      "flotilla.model": "opus-5-5",
    });
    assert.deepEqual(labels("bx_b2"), {
      flotilla: "1",
      "flotilla.name": "rys-b2",
      "flotilla.home": "hto1",
      "flotilla.coordinator": quay.to,
      "flotilla.item": guide.to,
      "flotilla.keyId": "key_b2",
      "flotilla.pack": "web",
    });
    assert.equal(labels("bx_b3")["flotilla.home"], "hto1", "a boat's boat goes with it");
    assert.equal(labels("bx_b3")["flotilla.parent"], "rys-b2");
    assert.equal(labels("bx_b7")["flotilla.home"], "hto1", "a stopped boat of a moved coordinator goes too");
    assert.equal(labels("bx_b8")["flotilla.home"], "hto1", "Wake's boats go with it though Wake was copied by hand");
    assert.equal(labels("bx_b8")["flotilla.coordinator"], "wxyz");
    assert.equal(labels("bx_b4")["flotilla.home"], "hfrom1", "a boat of the old box that works for nothing that moved stays its");
    assert.deepEqual(labels("bx_b5"), before.b5);
    assert.deepEqual(labels("bx_b6"), before.b6, "another install's boat is never touched, whatever coordinator id it carries");
    assert.deepEqual(r.boats.map((b) => b.name), ["coord-wxyz", "rys-b1", "rys-b2", "rys-b3", "rys-old", "wake-b8"]);
    assert.equal(labels("bx_c")["flotilla.home"], "hto1", "a cloud coordinator's own boat goes with it");
    assert.deepEqual(r.boatsLeft, [{ id: "bx_b4", name: "rys-hand" }]);
    assert.deepEqual(r.boatsFailed, []);
    // Boats that launch boats (rys-b2 with a launch key, rys-b3 without one, Wake's boat) have their own config:
    // it names zach-home's install now, so the boats they launch are zach-home's.
    for (const id of ["bx_b2", "bx_b3", "bx_c"]) assert.equal(readJson(join(t.home(id), FL, "config.json")).home, "hto1", id);
    assert.deepEqual(readJson(join(t.home("bx_b2"), FL, "config.json")).boat, { namePrefix: "test-" }, "the rest of it is kept");
    assert.ok(r.warnings.some((w) => /coord-wxyz runs a coordinator, whose flotilla tools read its config when they start/.test(w)));
    // The move is recorded on zach-home, with the ids rystic-home's coordinators and items have there.
    const journal = readJson(join(t.to, FL, "moved-in.json")).moves;
    assert.equal(journal.length, 1);
    assert.deepEqual(
      { ...journal[0], at: "AT" },
      {
        stamp: STAMP,
        at: "AT",
        from: "rystic-home",
        fromBox: "bx_from",
        fromHome: "hfrom1",
        coordinators: { abcd: "abcd", efgh: quay.to },
        items: { w1111111: "w1111111", w2222222: guide.to },
        result: { coordinators: 2, items: 2, conversations: { copied: 2, kept: 1 }, usage: "usage-rystic-home.json", homeSet: false },
      },
    );

    // rystic-home: flotilla stopped and disabled, its copy moved aside, its own ledger and conversations left.
    const aside = join(t.from, FL, "moved", `to-zach-home-${STAMP}`);
    assert.equal(r.retired, `~/${FL}/moved/to-zach-home-${STAMP}`);
    assert.ok(existsSync(join(aside, "coordinators/abcd.json")));
    assert.ok(existsSync(join(aside, "work.json")));
    assert.match(readFileSync(join(aside, "README"), "utf8"), /Moved to home box zach-home/);
    assert.equal(existsSync(join(t.from, FL, "coordinators")), false);
    assert.equal(existsSync(join(t.from, FL, "work.json")), false);
    assert.ok(existsSync(join(t.from, FL, "usage.json")));
    assert.ok(existsSync(join(t.from, CONVOS, "sess-abcd.jsonl")));
    assert.deepEqual(readdirSync(join(t.from, ".flotilla")), []);

    // Order: the old box stops first and never starts again; the new one stops while the state goes in, then starts.
    assert.deepEqual(t.services.get("bx_from"), { active: false, enabled: false });
    assert.deepEqual(t.services.get("bx_to"), { active: true, enabled: true });
    const at = (e: string) => t.events.indexOf(e);
    assert.ok(at("bx_from:stop+disable") >= 0 && at("bx_from:stop+disable") < at("bx_to:stop"));
    assert.ok(at("bx_to:stop") < at("bx_from:pack"));
    assert.ok(at("bx_from:pack") < at("bx_to:uploaded") && at("bx_to:uploaded") < at("bx_to:apply"));
    assert.ok(at("bx_to:apply") < at("bx_b1:labelled"));
    assert.ok(t.events.filter((e) => e.endsWith(":labelled")).every((e) => at(e) < at("bx_from:retire")));
    assert.ok(at("bx_from:retire") < at("bx_to:start"));
    assert.equal(t.events.at(-1), "bx_to:start");
    assert.equal(t.events.filter((e) => e.startsWith("bx_from:start") || e.startsWith("bx_from:restore")).length, 0);

    // The upload URL is a grant to write on zach-home: the command carrying it stays out of the audit log.
    const audit = readdirSync(process.env.FLOTILLA_AUDIT_DIR!).map((f) => readFileSync(join(process.env.FLOTILLA_AUDIT_DIR!, f), "utf8")).join("\n");
    assert.equal(audit.includes(t.grant), false);
    assert.equal(audit.includes("flotilla cloud move: pack"), false);
    assert.ok(audit.includes("flotilla cloud move: apply"), "the other steps are audited");

    assert.ok(r.warnings.some((w) => /this machine's cloud block still names rystic-home/.test(w)));
    const report = cloudMoveReport(r);
    assert.equal(report[0], "moved home box rystic-home (bx_from) to zach-home (bx_to)");
    assert.ok(report.includes("  coordinators:  2, and 1 already on zach-home (its copy is kept)"));
    assert.ok(report.includes("    Jetty 2 (abcd): was Jetty (abcd); zach-home has a Jetty"));
    assert.ok(report.includes(`    Quay (${quay.to}): was (efgh); id efgh is another coordinator's on zach-home`));
    assert.ok(report.includes("  work items:    2, and 1 already on zach-home"));
    assert.ok(report.includes(`    w2222222 is ${guide.to} on zach-home (w2222222 is another item's there)`));
    assert.ok(report.includes("  boats:         6 boats labelled zach-home's (flotilla.home hto1): coord-wxyz, rys-b1, rys-b2, rys-b3, rys-old, wake-b8"));
    assert.ok(report.includes("  left with rystic-home: rys-hand (they work for no coordinator or item that moves)"));
    assert.ok(report.includes("  conversations: 2 files copied, 1 already on zach-home"));
    assert.ok(report.includes("  usage ledger:  rystic-home's is kept on zach-home as ~/.config/flotilla/usage-rystic-home.json"));
    assert.ok(report.includes(`  rystic-home:   flotilla stopped and disabled; its copy is moved aside to ~/${FL}/moved/to-zach-home-${STAMP}`));
    assert.ok(report.includes("  zach-home:     flotilla started again"));

    // Moving again finds nothing left on rystic-home, and changes nothing.
    const callsBefore = t.calls.length;
    const again = await t.move("rystic-home", "zach-home");
    assert.equal(again.action, "nothing");
    assert.equal(t.calls.slice(callsBefore).filter((c) => c.method === "PATCH" || /systemctl/.test(String(c.body?.command ?? ""))).length, 0);
    assert.deepEqual(cloudMoveReport(again), ["nothing to move: home box rystic-home (bx_from) holds no coordinators or work items, and its boats (rys-hand) work for none"]);
  } finally {
    t.cleanup();
  }
});

test("cloud move --dry-run reports the move and changes nothing on either box or any boat", async () => {
  const t = await world(standard());
  try {
    const before = { from: tree(t.from), to: tree(t.to), labels: structuredClone([...t.sandboxes.values()].map((s) => s.labels)) };
    const r = await t.move("rystic-home", "zach-home", { dryRun: true });
    assert.equal(r.action, "planned");
    assert.deepEqual(r.boats.map((b) => b.name), ["coord-wxyz", "rys-b1", "rys-b2", "rys-b3", "rys-old", "wake-b8"]);
    assert.equal(r.coordinators.filter((c) => !c.already).length, 2);
    assert.deepEqual(tree(t.from), before.from);
    assert.deepEqual(tree(t.to), before.to);
    assert.deepEqual([...t.sandboxes.values()].map((s) => s.labels), before.labels);
    assert.deepEqual(t.events, ["bx_from:state", "bx_to:state"], "only reads");
    assert.equal(t.calls.filter((c) => c.method === "PATCH" || c.path.endsWith("/upload-url")).length, 0);
    const report = cloudMoveReport(r);
    assert.equal(report[0], "would move home box rystic-home (bx_from) to zach-home (bx_to)");
    assert.ok(report.some((l) => l.includes("6 boats to be labelled zach-home's")));
    assert.ok(report.at(-1)!.includes("nothing was changed"));
  } finally {
    t.cleanup();
  }
});

test("cloud move refuses an unknown box, the same box twice, and a box that is not running, before touching anything", async () => {
  const t = await world(standard());
  try {
    await assert.rejects(t.move("nope-home", "zach-home"), /unknown home box nope-home: the home boxes on this Boat account are (rystic-home \(bx_from, running\), zach-home \(bx_to, running\)|zach-home \(bx_to, running\), rystic-home \(bx_from, running\))/);
    await assert.rejects(t.move("rystic-home", "nope-home"), /unknown home box nope-home/);
    await assert.rejects(t.move("zach-home", "zach-home"), /are the same home box \(zach-home, bx_to\)/);
    await assert.rejects(t.move("zach-home", "bx_to"), /are the same home box/, "a name and the id of one box are the same box");
    await assert.rejects(t.move("rystic-home", undefined), /usage: flotilla cloud move <from> <to>/);
    t.sandboxes.get("bx_from").state = "archived";
    await assert.rejects(t.move("rystic-home", "zach-home"), /home box rystic-home \(bx_from\) is archived; it must be running to move off it \(resume it with `boat resume bx_from`\)/);
    assert.equal(t.calls.filter((c) => c.method !== "GET").length, 0, "no command ran and nothing was changed");
  } finally {
    t.cleanup();
  }
});

test("cloud move refuses two boxes with the same install id: one is a copy of the other", async () => {
  const o = standard();
  o.to[`${FL}/config.json`] = JSON.stringify({ home: "hfrom1", accounts: {} });
  const t = await world(o);
  try {
    await assert.rejects(t.move("rystic-home", "zach-home"), /have the same install id \(hfrom1\)/);
    assert.equal(t.events.filter((e) => !e.endsWith(":state")).length, 0);
  } finally {
    t.cleanup();
  }
});

test("when the new box cannot take the state in, it is left as it was and both boxes' flotilla goes back to how it was", async () => {
  const o = standard();
  // The journal of the move cannot be written on zach-home: the last step fails, after everything else went in.
  o.to[`${FL}/moved-in.json.move-tmp/keep`] = "a directory";
  // rystic-home's flotilla was stopped by hand but still starts at boot; zach-home's runs.
  const t = await world({ ...o, fromService: { active: false, enabled: true } });
  try {
    const before = { from: tree(t.from), to: tree(t.to), labels: structuredClone([...t.sandboxes.values()].map((s) => s.labels)) };
    await assert.rejects(t.move("rystic-home", "zach-home"), (e: Error) => {
      assert.match(e.message, /^adding them on zach-home failed: .*EISDIR/);
      assert.match(e.message, /Nothing was moved; rystic-home's flotilla is back as it was; zach-home's flotilla is back as it was$/);
      return true;
    });
    assert.deepEqual(tree(t.to), before.to, "what went in is taken out again, and work.json is as it was");
    assert.deepEqual(tree(t.from), before.from);
    assert.deepEqual([...t.sandboxes.values()].map((s) => s.labels), before.labels);
    assert.deepEqual(t.services.get("bx_from"), { active: false, enabled: true }, "enabled again, not started: it was not running");
    assert.deepEqual(t.services.get("bx_to"), { active: true, enabled: true });
    assert.equal(t.events.includes("bx_from:retire"), false);
  } finally {
    t.cleanup();
  }
});

test("when the old box's flotilla stops but will not be disabled, it is started again and nothing is moved", async () => {
  const t = await world({ ...standard(), failStop: "bx_from" });
  try {
    const before = { from: tree(t.from), to: tree(t.to) };
    await assert.rejects(
      t.move("rystic-home", "zach-home"),
      /^Error: could not stop flotilla on rystic-home: Failed to disable unit: Access denied\. Nothing was moved; rystic-home's flotilla is back as it was$/,
    );
    assert.deepEqual(t.services.get("bx_from"), { active: true, enabled: true });
    assert.deepEqual(t.events.filter((e) => !e.endsWith(":state")), ["bx_from:stop+disable", "bx_from:restore"], "zach-home is not touched");
    assert.deepEqual(tree(t.from), before.from);
    assert.deepEqual(tree(t.to), before.to);
  } finally {
    t.cleanup();
  }
});

test("a damaged upload is refused by its checksum, and nothing is moved", async () => {
  const t = await world({ ...standard(), corruptUpload: true });
  try {
    const before = tree(t.to);
    await assert.rejects(t.move("rystic-home", "zach-home"), /arrived damaged.*Nothing was moved; rystic-home's flotilla is back as it was/);
    assert.deepEqual(tree(t.to), before);
    assert.deepEqual(t.services.get("bx_from"), { active: true, enabled: true });
    assert.deepEqual(t.services.get("bx_to"), { active: true, enabled: true });
  } finally {
    t.cleanup();
  }
});

test("after a move by hand, cloud move gives the boats over, gives a box with no install id one, and checks the new box's page", async () => {
  const o = standard();
  // Everything of rystic-home's was copied to zach-home by hand; zach-home's config has no install id yet.
  o.to = { ...o.from, [`${FL}/config.json`]: JSON.stringify({ home: "", accounts: { anthropic: { vendor: "anthropic", env: {} } }, boat: { maxBoats: 24 } }) };
  delete o.to[`${CONVOS}/sess-efgh.jsonl`];
  const pages: string[] = [];
  const t = await world({
    ...o,
    cloud: (store) => ({ sandboxId: "bx_to", name: "zach-home", url: "https://zach-home.on.boat.test", authToken: store.put("cloud", "FLOTILLA_CLOUD_TOKEN", "auth-1") }),
  });
  try {
    const r = await t.move("rystic-home", "zach-home", {
      fetch: async (input, init) => {
        pages.push(`${new URL(String(input)).pathname} ${new Headers(init?.headers).get("authorization")}`);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      healthPollMs: 1,
    });
    assert.equal(r.action, "moved");
    assert.ok(r.coordinators.every((c) => c.already));
    assert.ok(r.items.every((i) => i.already));
    assert.deepEqual(r.conversations, { copied: 1, kept: 2 });
    assert.equal(r.to.homeSet, true);
    assert.match(r.to.home, /^h[0-9a-f]{12}$/);
    const config = readJson(join(t.to, FL, "config.json"));
    assert.equal(config.home, r.to.home);
    assert.deepEqual(config.boat, { maxBoats: 24 }, "the rest of its config is kept");
    assert.equal(Object.keys(config)[0], "home", "an empty install id is replaced, first in the file as flotilla writes it");
    for (const id of ["bx_b1", "bx_b2", "bx_b3", "bx_b7", "bx_b8", "bx_c"]) assert.equal(t.sandboxes.get(id).labels["flotilla.home"], r.to.home);
    assert.equal(t.sandboxes.get("bx_b2").labels["flotilla.coordinator"], "efgh", "the same coordinator, so the same id");
    assert.equal(readJson(join(t.to, FL, "work.json")).items.length, 3);
    assert.deepEqual(pages, ["/api/setup Bearer auth-1"], "zach-home's page answered");
    assert.equal(r.warnings.some((w) => /cloud block still names/.test(w)), false);
    const report = cloudMoveReport(r);
    assert.ok(report.includes("  coordinators:  0, and 3 already on zach-home (its copy is kept)"));
    assert.ok(report.some((l) => l.includes(`(flotilla.home ${r.to.home}, a new install id for zach-home)`)));
  } finally {
    t.cleanup();
  }
});

test("a boat Boat will not relabel is reported and stays the old box's; the move still finishes", async () => {
  const t = await world({ ...standard(), refuseLabels: ["bx_b3"] });
  try {
    const r = await t.move("rystic-home", "zach-home");
    assert.equal(r.action, "moved");
    assert.deepEqual(r.boatsFailed.map((b) => b.name), ["rys-b3"]);
    assert.equal(r.boats.some((b) => b.name === "rys-b3"), false);
    assert.equal(t.sandboxes.get("bx_b3").labels["flotilla.home"], "hfrom1");
    assert.ok(r.warnings.some((w) => /Boat would not relabel rys-b3 \(bx_b3\).*still rystic-home's/.test(w)));
    assert.ok(cloudMoveReport(r).some((l) => l.startsWith("  not relabelled: rys-b3 (bx_b3)")));
    assert.equal(r.started, true);
  } finally {
    t.cleanup();
  }
});

test("running the move again after it stopped short adds nothing twice, hands over the rest and finishes", async () => {
  // The first run cannot move rystic-home's copy aside, and Boat will not relabel one boat.
  const t = await world({ ...standard(), failVerbs: ["retire"], refuseLabels: ["bx_b3"] });
  try {
    const first = await t.move("rystic-home", "zach-home");
    assert.equal(first.action, "moved");
    assert.equal(first.retired, undefined);
    assert.ok(first.warnings.some((w) => /could not be moved aside.*Run the move again to finish/.test(w)));
    assert.ok(first.warnings.some((w) => /Boat would not relabel rys-b3.*Run the move again to hand it over/.test(w)));
    const quay = first.coordinators.find((c) => c.id === "efgh")!.to;
    const guide = first.items.find((i) => i.id === "w2222222")!.to;
    const afterFirst = tree(t.to);

    // rystic-home still holds everything; its flotilla is stopped and disabled, so it runs nowhere twice.
    assert.deepEqual(t.services.get("bx_from"), { active: false, enabled: false });
    assert.ok(existsSync(join(t.from, FL, "coordinators/efgh.json")));

    // Boat relabels rys-b3 this time, and rystic-home's copy can be moved aside.
    t.opts.failVerbs = [];
    t.opts.refuseLabels = [];
    const again = await t.move("rystic-home", "zach-home", { now: () => new Date("2026-12-08T11:00:00.000Z") });
    assert.equal(again.action, "moved");
    // Every coordinator and item is on zach-home already, renamed ones under the ids the first run gave them.
    assert.ok(again.coordinators.every((c) => c.already));
    assert.equal(again.coordinators.find((c) => c.id === "efgh")!.to, quay);
    assert.ok(again.items.every((i) => i.already));
    assert.equal(again.items.find((i) => i.id === "w2222222")!.to, guide);
    const after = tree(t.to);
    const added = Object.keys(after).filter((f) => !(f in afterFirst));
    assert.deepEqual(added, [], "no file is added on the second run");
    assert.equal(readJson(join(t.to, FL, "work.json")).items.length, 4);
    assert.deepEqual(again.conversations, { copied: 0, kept: 3 });
    assert.equal(again.usage, "~/.config/flotilla/usage-rystic-home.json", "the same ledger is kept once");
    assert.equal(readJson(join(t.to, FL, "moved-in.json")).moves.length, 2);
    assert.ok(again.retired);
    assert.equal(existsSync(join(t.from, FL, "coordinators")), false);
    // rys-b3, whose parent the first run handed over, goes now.
    assert.equal(t.sandboxes.get("bx_b3").labels["flotilla.home"], "hto1");
    assert.deepEqual(again.boatsFailed, []);
    assert.equal(again.started, true);
  } finally {
    t.cleanup();
  }
});

test("when the answer to the apply is lost but the new box took the state in, the move goes on instead of putting the old box back", async () => {
  const t = await world({ ...standard(), loseApplyAnswer: true });
  try {
    const r = await t.move("rystic-home", "zach-home");
    assert.equal(r.action, "moved");
    assert.ok(t.events.includes("bx_to:status"), "the new box was asked");
    assert.ok(t.logs.some((l) => /did take the state in, so the move goes on/.test(l)));
    assert.deepEqual(r.conversations, { copied: 2, kept: 1 });
    assert.deepEqual(t.services.get("bx_from"), { active: false, enabled: false }, "the old box is not started again");
    assert.deepEqual(t.services.get("bx_to"), { active: true, enabled: true });
    assert.equal(t.events.some((e) => e.endsWith(":restore")), false);
    assert.equal(t.sandboxes.get("bx_b1").labels["flotilla.home"], "hto1");
    assert.ok(r.retired);
  } finally {
    t.cleanup();
  }
});

for (const [what, o] of [
  ["was cut off on the new box", { cutOffApply: true }],
  ["cannot be asked about", { loseApplyAnswer: true, failStatus: true }],
] as const) {
  test(`an apply that ${what} leaves flotilla stopped on both boxes and says how to finish or go back`, async () => {
    const t = await world({ ...standard(), ...o });
    try {
      await assert.rejects(t.move("rystic-home", "zach-home"), (e: Error) => {
        assert.match(e.message, /It is not known whether zach-home took the state in, so flotilla is left stopped on both boxes/);
        assert.match(e.message, /Run the same `flotilla cloud move` again: it adds only what zach-home does not have yet/);
        assert.match(e.message, /boat ssh bx_from 'sudo systemctl enable --now flotilla-cloud\.service'/);
        return true;
      });
      assert.deepEqual(t.services.get("bx_from"), { active: false, enabled: false });
      assert.deepEqual(t.services.get("bx_to"), { active: false, enabled: true });
      assert.equal(t.events.some((e) => e.endsWith(":restore") || e.endsWith(":start")), false);
      assert.equal(t.calls.some((c) => c.method === "PATCH"), false);
    } finally {
      t.cleanup();
    }
  });
}

test("without systemd, the service scripts stop and start the supervisor loop and do not stop themselves", async (t) => {
  // Processes are found by anchored patterns, as the scripts find them, so nothing else on this machine matches.
  const loops = async () => (await run("pgrep", ["-f", "^cloud-supervisor"]).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").filter(Boolean);
  if ((await loops()).length) return t.skip("a flotilla supervisor loop runs on this machine; it is left alone");
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-move-loop-"));
  // A systemctl that fails, so the scripts take their path for a box without systemd; the page is a stand-in that waits.
  writeTree(dir, { "bin/systemctl": "#!/bin/sh\nexit 1\n", "home/.flotilla/cloud-run.sh": "exec -a flotilla-move-test-page sleep 30\n" });
  await run("chmod", ["+x", join(dir, "bin/systemctl")]);
  const env = { ...process.env, HOME: join(dir, "home"), PATH: `${join(dir, "bin")}:${process.env.PATH}` };
  const sh = (script: string) => run("bash", ["-c", script], { env });
  const settle = () => new Promise((r) => setTimeout(r, 300));
  try {
    assert.match((await sh(cloudServiceStartScript())).stdout, /started/);
    await settle();
    assert.equal((await loops()).length, 1, "the loop runs");
    assert.equal((await sh(cloudServiceStopScript(true))).stdout.trim(), "active=active enabled=loop", "the stop script lives to say how it was");
    await settle();
    assert.deepEqual(await loops(), [], "the loop is stopped");
    assert.match((await sh(cloudServiceRestoreScript({ active: true, enabled: true, loop: true }))).stdout, /restored/);
    await settle();
    assert.equal((await loops()).length, 1, "and runs again");
    assert.equal((await sh(cloudServiceStopScript(false))).stdout.trim(), "active=active enabled=loop");
  } finally {
    await run("pkill", ["-f", "^cloud-supervisor"]).catch(() => {});
    await run("pkill", ["-f", "^flotilla-move-test-page"]).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the kit command points a launching boat's config at the new install, and leaves any other config alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-move-kit-"));
  const sh = async (files: Record<string, string>) => {
    rmSync(dir, { recursive: true, force: true });
    writeTree(dir, files);
    return (await run("bash", ["-c", cloudMoveKitCommand("hold1", "hnew2")], { env: { ...process.env, HOME: dir } })).stdout.trim();
  };
  try {
    assert.equal(await sh({}), "none");
    assert.equal(await sh({ [`${FL}/config.json`]: JSON.stringify({ home: "hother" }) }), "unchanged");
    assert.equal(readJson(join(dir, FL, "config.json")).home, "hother");
    assert.equal(await sh({ [`${FL}/config.json`]: JSON.stringify({ home: "hold1", boat: { maxBoats: 3 } }) }), "updated");
    assert.deepEqual(readJson(join(dir, FL, "config.json")), { home: "hnew2", boat: { maxBoats: 3 } });
    assert.throws(() => cloudMoveKitCommand("h1'; rm -rf ~", "h2"), /bad install id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the plan, worked out from what each box holds ----

const state = (s: Partial<HomeState>): HomeState => ({ accounts: [], coordinators: [], items: [], usage: false, conversations: 0, ...s });
const sb = (id: string, labels: Record<string, string>, extra: Record<string, unknown> = {}) => ({ id, name: `test-${labels["flotilla.name"]}`, state: "running", labels: { flotilla: "1", ...labels }, ...extra });

test("planMove: a cloud coordinator whose id the new box has for another coordinator is refused", () => {
  const p = planMove(
    state({ home: "hA", coordinators: [{ id: "abcd", name: "Reef", createdAt: 1, cloud: { boat: "coord-abcd", sandboxId: "bx_c" } }] }),
    state({ home: "hB", coordinators: [{ id: "abcd", name: "Cove", createdAt: 2 }] }),
    [],
    { fromName: "a", toName: "b" },
  );
  assert.match(p.refusal ?? "", /coordinator Reef \(abcd\) runs in its own boat \(coord-abcd\).*b has another coordinator with the id abcd/);
});

test("planMove: a cloud coordinator's own boat and the boats it launched go with it", () => {
  const p = planMove(
    state({ home: "hA", coordinators: [{ id: "abcd", name: "Reef", createdAt: 1, cloud: { boat: "coord-abcd", sandboxId: "bx_c" } }] }),
    state({ home: "hB" }),
    [
      sb("bx_c", { "flotilla.name": "coord-abcd", "flotilla.role": "coordinator", "flotilla.home": "hA" }),
      sb("bx_w", { "flotilla.name": "w1", "flotilla.parent": "coord-abcd", "flotilla.home": "hA" }),
    ] as any,
    { fromName: "a", toName: "b" },
  );
  assert.equal(p.refusal, undefined);
  assert.deepEqual(p.boats.map((b) => [b.name, b.kit]), [["coord-abcd", true], ["w1", false]]);
});

test("planMove: an old box with no install id moves only unlabelled boats its coordinators and items claim, and not by name alone", () => {
  const p = planMove(
    state({ coordinators: [{ id: "abcd", name: "Reef", createdAt: 1 }], items: [{ id: "w1", createdAt: 1, boats: ["named-only"] }] }),
    state({ home: "hB", accounts: ["anthropic"] }),
    [
      sb("bx_1", { "flotilla.name": "mine", "flotilla.coordinator": "abcd" }),
      sb("bx_2", { "flotilla.name": "named-only" }),
      sb("bx_3", { "flotilla.name": "labelled", "flotilla.coordinator": "abcd", "flotilla.home": "hOther" }),
      sb("bx_4", { "flotilla.name": "run", "flotilla.item": "w1" }),
    ] as any,
    { fromName: "a", toName: "b" },
  );
  assert.deepEqual(p.boats.map((b) => b.name), ["mine", "run"]);
  assert.deepEqual(p.left.map((b) => b.name), ["named-only"]);
  assert.equal(p.boats[0].labels["flotilla.home"], "hB");
});

test("planMove: names and ids are made free on the new box, and an item whose coordinator is gone is not handed to another", () => {
  const p = planMove(
    state({
      home: "hA",
      accounts: ["anthropic", "sub"],
      coordinators: [
        { id: "aaaa", name: "Helm", createdAt: 1, account: "sub" },
        { id: "bbbb", name: "helm 2", createdAt: 2 },
      ],
      items: [{ id: "w1", createdAt: 1, coordinator: "gone", boats: [] }],
    }),
    state({ home: "hB", accounts: ["anthropic"], coordinators: [{ id: "gone", name: "Helm", createdAt: 9 }] }),
    [],
    { fromName: "a", toName: "b", random: seeded(3) },
  );
  assert.deepEqual(p.coordinators.map((c) => c.newName), ["Helm 2", "helm 2 2"]);
  assert.deepEqual(p.items, [{ id: "w1", to: "w1", already: false }]);
  assert.ok(p.warnings.some((w) => /coordinator Helm 2 \(aaaa\) runs on account sub, which b's config does not have/.test(w)));
  assert.ok(p.warnings.some((w) => /work item w1 was under coordinator gone.*moves under no coordinator/.test(w)));
});

test("resolveHomeBox names a box by its name, its boat name or its id, and an ambiguous name is refused", () => {
  const boxes = [
    { name: "one", sandbox: { id: "bx_1", name: "p-one", state: "running" } },
    { name: "two", sandbox: { id: "bx_2", name: "p-two", state: "running" } },
    { name: "two", sandbox: { id: "bx_3", name: "q-two", state: "archived" } },
  ];
  assert.equal(resolveHomeBox(boxes, "one", "p-").sandbox.id, "bx_1");
  assert.equal(resolveHomeBox(boxes, "bx_3", "p-").sandbox.id, "bx_3");
  assert.throws(() => resolveHomeBox(boxes, "two", "p-"), /2 home boxes are named two \(bx_2, bx_3\); name one by its id/);
});

test("the service scripts stop (and disable) flotilla, start it at boot again, and put it back as it was", () => {
  const stop = cloudServiceStopScript(true);
  assert.match(stop, /systemctl is-active flotilla-cloud\.service/);
  assert.match(stop, /sudo systemctl stop flotilla-cloud\.service/);
  assert.match(stop, /sudo systemctl disable flotilla-cloud\.service/);
  assert.doesNotMatch(cloudServiceStopScript(false), /disable/);
  const start = cloudServiceStartScript();
  assert.match(start, /sudo systemctl enable flotilla-cloud\.service/);
  assert.match(start, /sudo systemctl restart flotilla-cloud\.service/);
  assert.match(start, /systemctl is-active --quiet flotilla-cloud\.service/);
  assert.equal(cloudServiceRestoreScript({ active: false, enabled: true }), "set -e\nsudo systemctl enable flotilla-cloud.service 2>&1\necho restored");
  assert.equal(cloudServiceRestoreScript({ active: true, enabled: false }), "set -e\nsudo systemctl start flotilla-cloud.service\necho restored");
  assert.match(cloudServiceRestoreScript({ active: true, enabled: true, loop: true }), /cloud-supervisor/);
});

test("BoatClient.uploadUrl gives an absolute URL with its method and headers", async () => {
  const boat = new BoatClient({
    apiKey: "k",
    apiUrl: "https://boat.test/api/v1",
    fetch: async () => json({ url: "/uploads/abc?sig=s", method: "POST", headers: { "x-one": "1" } }),
  });
  assert.deepEqual(await boat.uploadUrl("bx_1", "/home/user/f"), { url: "https://boat.test/uploads/abc?sig=s", method: "POST", headers: { "x-one": "1" } });
});

test("cloud move carries the old box's packs, the accounts they name with their secret files, the default pack and the person, keeping what the new box has", async () => {
  const s = standard();
  const secret = (acct: string, v: string) => ({ fromFile: `~/${FL}/secrets/${acct}.${v}` });
  s.from[`${FL}/config.json`] = JSON.stringify({
    home: "hfrom1",
    person: "zach@example.com",
    defaultPack: "web",
    accounts: {
      anthropic: { vendor: "anthropic", env: {} },
      github: { vendor: "github", env: { GH_TOKEN: secret("github", "GH_TOKEN"), GITHUB_TOKEN: secret("github", "GITHUB_TOKEN") } },
      linear: { vendor: "linear", env: { LINEAR_API_KEY: secret("linear", "LINEAR_API_KEY") } },
      // Read from a variable on the old box, not a file: it cannot be carried.
      sentry: { vendor: "sentry", env: { SENTRY_AUTH_TOKEN: { fromEnv: "SENTRY_AUTH_TOKEN" } } },
    },
    packs: {
      web: { repos: ["org/web"], accounts: ["anthropic", "github", "linear"], networkAllow: ["cdn.sheetjs.com"], envFiles: ["~/.env"] },
      data: { repos: ["org/data"], accounts: ["github", "sentry"], networkAllow: ["*.amazonaws.com"] },
    },
  });
  s.from[`${FL}/secrets/github.GH_TOKEN`] = "ghp_from_box\n";
  s.from[`${FL}/secrets/github.GITHUB_TOKEN`] = "ghp_from_box\n";
  s.from[`${FL}/secrets/linear.LINEAR_API_KEY`] = "lin_from_box\n";
  // zach-home has its own web pack and its own Linear key; no default pack and no person.
  s.to[`${FL}/config.json`] = JSON.stringify({
    home: "hto1",
    accounts: { anthropic: { vendor: "anthropic", env: {} }, linear: { vendor: "linear", env: { LINEAR_API_KEY: secret("linear", "LINEAR_API_KEY") } } },
    packs: { web: { repos: ["org/web"], rules: "zach's rules", accounts: ["anthropic"], networkAllow: ["registry.rystic.ai"] } },
  });
  s.to[`${FL}/secrets/linear.LINEAR_API_KEY`] = "lin_zach_own\n";
  const t = await world({ ...s, cloud: () => ({ sandboxId: "bx_from", name: "rystic-home" }) });
  try {
    const r = await t.move("rystic-home", "zach-home");
    assert.equal(r.action, "moved");
    const cfg = readJson(join(t.to, FL, "config.json")) as Config;
    // The pack zach-home had keeps its own settings and takes the old box's accounts and hosts.
    assert.equal(cfg.packs.web.rules, "zach's rules");
    assert.deepEqual(cfg.packs.web.accounts, ["anthropic", "github", "linear"]);
    assert.deepEqual(cfg.packs.web.networkAllow, ["registry.rystic.ai", "cdn.sheetjs.com"]);
    // The pack it lacked comes whole, without env files, naming only accounts it holds now.
    assert.deepEqual(cfg.packs.data, { repos: ["org/data"], accounts: ["github"], networkAllow: ["*.amazonaws.com"] });
    assert.equal("envFiles" in cfg.packs.web, false);
    // GitHub came with its secret files (0600); zach-home's own Linear key is left as it was.
    assert.deepEqual(cfg.accounts.github.env.GH_TOKEN, secret("github", "GH_TOKEN"));
    assert.equal(readFileSync(join(t.to, FL, "secrets/github.GH_TOKEN"), "utf8"), "ghp_from_box\n");
    assert.equal(statSync(join(t.to, FL, "secrets/github.GITHUB_TOKEN")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(t.to, FL, "secrets/linear.LINEAR_API_KEY"), "utf8"), "lin_zach_own\n");
    assert.equal(cfg.accounts.sentry, undefined);
    assert.equal(cfg.defaultPack, "web");
    assert.equal(cfg.person, "zach@example.com");
    assert.equal(cfg.home, "hto1");
    assert.deepEqual(r.carried, { packs: ["data"], joined: ["web"], accounts: ["github"], dropped: { data: ["sentry"] }, defaultPack: "web", person: "zach@example.com" });
    assert.ok(r.warnings.some((w) => /pack data on rystic-home names sentry, which zach-home does not hold/.test(w)), r.warnings.join("\n"));
    assert.ok(cloudMoveReport(r).some((l) => /config: +1 pack added \(data\); web took rystic-home's accounts and hosts; 1 account added with its secrets \(github\); default pack web; person zach@example\.com/.test(l)));
    // Nothing of it is left in the staging area or beside the old box's files.
    assert.equal(existsSync(join(t.from, `.flotilla/move-${STAMP}.carry.json`)), false);
    assert.deepEqual(readdirSync(join(t.to, ".flotilla")).filter((f) => f.startsWith("move-")), []);
  } finally {
    t.cleanup();
  }
});
