// The page's boats list: every launch made through the page shows in it, whoever asked for it and
// however it ends, and one boat that is slow to read does not hold the list back. Plus the markup
// the page's script relies on.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BoatClient } from "../src/boat.ts";
import { parseCatalog } from "../src/catalog.ts";
import { defaultConfig } from "../src/config.ts";
import { Fleet, type BoatInfo } from "../src/fleet.ts";
import { serveUi } from "../src/ui/server.ts";
import { faviconLinks, withStyle } from "../src/style.ts";
import { WorkStore } from "../src/work.ts";

const CATALOG = parseCatalog(JSON.parse(readFileSync(new URL("./fixtures/provider-models.json", import.meta.url), "utf8")));
const PAGE = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");

/** A Boat API in memory. `forbidProxy` is a key that may not set up the AI proxy; `holdProxy` keeps a launch waiting before any sandbox exists. */
function fakeBoat(opts: { forbidProxy?: boolean; holdProxy?: boolean } = {}) {
  const boxes = new Map<string, any>();
  let n = 0;
  let release = () => {};
  const held = opts.holdProxy ? new Promise<void>((r) => (release = r)) : Promise.resolve();
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "") + u.search;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/ai-proxy") {
      await held;
      if (opts.forbidProxy) return json(403, { code: "api_key_action_forbidden", message: "This API key cannot perform account.admin." });
      return json(200, { enabled: true });
    }
    if (path === "/credential-profiles") return method === "GET" ? json(200, { profiles: [] }) : json(201, { profile: { id: `prof_${body.name}`, name: body.name, connected: [] } });
    if (/^\/credential-profiles\//.test(path)) return json(200, { ok: true });
    if (path === "/environments") return method === "GET" ? json(200, { environments: [] }) : json(200, { environments: [{ id: `env_${body.name}`, name: body.name, safeForThirdParties: true, proxyAiCredentials: false, credentialProfileId: null }] });
    if (/^\/environments\//.test(path)) return json(200, { environment: {} });
    if (path === "/sandboxes" && method === "POST") {
      const id = `bx_${++n}`;
      boxes.set(id, { id, name: body.name, state: "ready", labels: body.labels });
      return json(202, { id });
    }
    if (path.startsWith("/sandboxes?") && method === "GET") return json(200, { sandboxes: [...boxes.values()], pageInfo: { hasMore: false } });
    const m = /^\/sandboxes\/([^/?]+)(\/[a-z]+)?/.exec(path);
    if (m && !m[2] && method === "GET") return json(200, boxes.get(m[1]));
    if (m && !m[2] && method === "PATCH") return Object.assign(boxes.get(m[1]) ?? {}, body), json(200, {});
    if (m && !m[2] && method === "DELETE") return boxes.delete(m[1]), json(200, {});
    if (m && m[2] === "/events") return json(200, { events: [] });
    if (m && m[2] === "/commands") return json(200, { exitCode: 0, stdout: "0\nok\n", stderr: "" });
    return json(404, { path });
  }) as typeof fetch;
  return { boxes, fetchImpl, release: () => release() };
}

/**
 * Stands in for the Agent SDK on one coordinator turn: it calls fleet_launch for each of `launches`
 * the way the model does, through the turn's own MCP server, and records what each call came back with.
 */
function launchingQuery(launches: Record<string, unknown>[], goal: string | null = "Boats launched") {
  const results: { isError?: boolean; content: { text: string }[] }[] = [];
  const goals: typeof results = [];
  const run = ((arg: { prompt: AsyncIterable<unknown>; options: { mcpServers: { flotilla: { instance: { connect(t: unknown): Promise<void> } } } } }) =>
    (async function* () {
      await arg.prompt[Symbol.asyncIterator]().next();
      yield { type: "system", session_id: "s1" };
      const [here, there] = InMemoryTransport.createLinkedPair();
      await arg.options.mcpServers.flotilla.instance.connect(here);
      const client = new Client({ name: "test", version: "0" });
      await client.connect(there);
      if (goal !== null) {
        yield { type: "assistant", message: { id: "m0", content: [{ type: "tool_use", name: "mcp__flotilla__goal_set", input: { goal } }] } };
        goals.push((await client.callTool({ name: "goal_set", arguments: { goal } })) as (typeof goals)[number]);
      }
      yield { type: "assistant", message: { id: "m1", content: launches.map((input) => ({ type: "tool_use", name: "mcp__flotilla__fleet_launch", input })) } };
      results.push(...((await Promise.all(launches.map((input) => client.callTool({ name: "fleet_launch", arguments: input })))) as typeof results));
      await client.close();
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  return { run, results, goals };
}

async function page(fake: ReturnType<typeof fakeBoat>, opts: Partial<Parameters<typeof serveUi>[1]> = {}) {
  const config = { ...defaultConfig("me-"), coordinator: { apiKey: { fromCommand: "echo k" } } };
  const fleet = new Fleet(config, new BoatClient({ apiKey: "k", fetch: fake.fetchImpl }), { ANTHROPIC_API_KEY: "sk-ant" }, async () => CATALOG);
  fleet.pollMs = 1;
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {}, coordinators: join(mkdtempSync(join(tmpdir(), "flotilla-page-")), "coordinators"), ...opts });
  const post = async (path: string, body: unknown = {}) => {
    const res = await fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const boats = async () => (await (await fetch(`${ui.url}/api/boats`)).json()) as (BoatInfo & { error?: string })[];
  const coordinator = (((await (await fetch(`${ui.url}/api/coordinators`)).json()) as any).coordinators as { id: string }[])[0].id;
  /** What a page that has this coordinator's chat open has been sent. */
  const chat = async () => {
    const stop = new AbortController();
    const res = await fetch(`${ui.url}/api/coordinators/${coordinator}/stream`, { signal: stop.signal });
    const reader = res.body!.getReader();
    setTimeout(() => stop.abort(), 60);
    let text = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    } catch {
      // Aborted: everything kept was sent at once.
    }
    return text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  };
  return { fleet, ui, post, boats, coordinator, chat };
}

/** Polls until `read` gives something, as the page polls its boats list. */
async function until<T>(read: () => Promise<T | undefined | false>, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got) return got;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("a boat a coordinator is launching is in the boats list from the start, under that coordinator, before Boat has a sandbox for it", async () => {
  const fake = fakeBoat({ holdProxy: true });
  const q = launchingQuery([{ name: "alpha", agent: "claude", pack: "none" }]);
  const p = await page(fake, { runCoordinator: q.run });
  try {
    assert.deepEqual(await p.boats(), []);
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "launch a boat" });

    // The launch is held before it makes a sandbox: Boat lists nothing, and the page lists the boat as starting.
    const starting = await until(async () => (await p.boats()).find((b) => b.name === "alpha"), "alpha to be listed while it launches");
    assert.equal(fake.boxes.size, 0);
    assert.deepEqual([starting.state, starting.id, starting.coordinator, starting.harness], ["launching", "", p.coordinator, "claude"]);

    fake.release();
    const up = await until(async () => (await p.boats()).find((b) => b.name === "alpha" && b.id), "alpha to come up");
    assert.notEqual(up.state, "launching");
    assert.equal(up.coordinator, p.coordinator);
    assert.equal((await p.boats()).length, 1);
    assert.equal(q.results[0].isError, undefined);
    assert.equal((await p.chat()).some((e) => e.kind === "note"), false);
  } finally {
    await p.ui.close();
  }
});

test("a coordinator's launch that fails on the AI-proxy check stays in the boats list as failed with the reason, and is said in its chat", async () => {
  const fake = fakeBoat({ forbidProxy: true });
  const q = launchingQuery([{ name: "alpha", agent: "claude", pack: "none" }, { name: "beta", agent: "claude", pack: "none" }]);
  const p = await page(fake, { runCoordinator: q.run });
  try {
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "launch two boats" });
    const failed = await until(async () => {
      const list = (await p.boats()).filter((b) => b.state === "failed");
      return list.length === 2 && list;
    }, "both failed launches to be listed");

    // No sandbox was ever made, so nothing but the page's own record can show these boats.
    assert.equal(fake.boxes.size, 0);
    assert.deepEqual(failed.map((b) => b.name).sort(), ["alpha", "beta"]);
    for (const b of failed) {
      assert.equal(b.id, "");
      assert.equal(b.coordinator, p.coordinator);
      assert.match(b.error ?? "", /AI credentials proxy could not be configured/);
    }
    // The model was told too, and the chat says it outright rather than leaving it to a folded step.
    assert.deepEqual(q.results.map((r) => r.isError), [true, true]);
    const notes = (await p.chat()).filter((e) => e.kind === "note");
    assert.deepEqual(notes.map((e) => e.tone), ["error", "error"]);
    assert.match(notes.map((e) => e.text).sort()[0], /^Launching alpha failed: .*AI credentials proxy/);

    // Its card is cleared from the list by the page's Dismiss, with no boat to stop behind it.
    assert.deepEqual((await p.post("/api/boats/alpha/stop")).body, { stopped: "alpha" });
    assert.deepEqual((await p.boats()).map((b) => b.name), ["beta"]);
  } finally {
    await p.ui.close();
  }
});

test("a launch from the form is refused in the answer when it cannot start, and listed as failed with the reason when it fails later", async () => {
  const fake = fakeBoat({ forbidProxy: true });
  const p = await page(fake);
  try {
    // Refused before it starts: the page shows this in the form, which stays open.
    const refused = await p.post("/api/boats", { name: "Not A Name", agent: "claude", pack: "none" });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /lower-case letters, digits and dashes/);
    assert.deepEqual(await p.boats(), []);

    // Accepted, then failed on the AI-proxy check: the boat stays listed, failed, with why.
    const accepted = await p.post("/api/boats", { name: "gamma", agent: "claude", pack: "none" });
    assert.deepEqual([accepted.status, accepted.body.boat, accepted.body.launching], [202, "gamma", true]);
    const failed = await until(async () => (await p.boats()).find((b) => b.name === "gamma" && b.state === "failed"), "gamma to be listed as failed");
    assert.equal(failed.coordinator, undefined);
    assert.match(failed.error ?? "", /AI credentials proxy could not be configured.*Boat admin key/);
  } finally {
    await p.ui.close();
  }
});

test("a coordinator's launch under a name the fleet already has leaves that boat as it is", async () => {
  const fake = fakeBoat();
  const q = launchingQuery([{ name: "alpha", agent: "claude", pack: "none" }]);
  const p = await page(fake, { runCoordinator: q.run });
  try {
    await p.fleet.launch({ name: "alpha", agent: "claude", pack: "none" });
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "launch alpha again" });
    await until(async () => q.results.length === 1, "the launch to be refused");
    assert.equal(q.results[0].isError, true);
    assert.match(q.results[0].content[0].text, /already in the fleet/);

    const list = await p.boats();
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].name, list[0].id, list[0].error], ["alpha", "bx_1", undefined]);
    assert.notEqual(list[0].state, "failed");
    assert.notEqual(list[0].state, "launching");
  } finally {
    await p.ui.close();
  }
});

test("the boats list is not held back by a boat whose history is slow or cannot be read", async () => {
  const boats: BoatInfo[] = ["fast", "slow", "broken"].map((name) => ({ id: `bx_${name}`, name, state: "idle", harness: "claude", accounts: [] }));
  const reads = new Map<string, number>();
  const fleet = {
    config: defaultConfig(),
    hooks: {},
    list: async () => boats.map((b) => ({ ...b })),
    find: async (name: string) => boats.find((b) => b.name === name)!,
    history: (name: string) => {
      reads.set(name, (reads.get(name) ?? 0) + 1);
      if (name === "slow") return new Promise(() => {});
      if (name === "broken") return Promise.reject(new Error("HTTP 409 sandbox_not_ready"));
      return Promise.resolve([
        { kind: "prompt", id: "p", at: 1, text: "say hi" },
        { kind: "response", id: "r", at: 2, text: "Hi.", tools: [] },
      ]);
    },
  } as unknown as Fleet;
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {}, glanceWaitMs: 40 });
  try {
    const started = Date.now();
    const lists = (await Promise.all([1, 2, 3].map(async () => (await fetch(`${ui.url}/api/boats`)).json()))) as (BoatInfo & { glance?: { events: number } })[][];
    assert.ok(Date.now() - started < 1500, `the list took ${Date.now() - started}ms`);
    for (const list of lists) {
      // Every boat is listed; only the one that could be read in time carries what its agent last did.
      assert.deepEqual(list.map((b) => b.name), ["fast", "slow", "broken"]);
      assert.equal(list[0].glance?.events, 2);
      assert.equal(list[1].glance, undefined);
      assert.equal(list[2].glance, undefined);
    }
    // Three polls at once made one read of the slow boat, not three.
    assert.equal(reads.get("slow"), 1);
  } finally {
    await ui.close();
  }
});

test("the page's markup has every element its script looks up, and the launch form sits in the New boat popover", () => {
  const ids = new Set([...PAGE.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const script = PAGE.slice(PAGE.indexOf("<script>"));
  const looked = new Set([...script.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)].map((m) => m[1]));
  assert.ok(looked.size > 80, "the script's lookups were not found");
  assert.deepEqual([...looked].filter((id) => !ids.has(id)), []);

  // One button opens the form; the form and every launch option are inside the popover it controls.
  assert.match(PAGE, /<button[^>]*id="newBoatBtn"[^>]*aria-controls="launchPop"/);
  const pop = PAGE.slice(PAGE.indexOf('id="launchPop"'), PAGE.indexOf("</header>"));
  for (const id of ["launch", "launchTask", "harness", "model", "effort", "account", "launchName", "simsBar", "size", "pack", "packNote", "ttl", "network", "launchCoord", "launchErr", "launchBtn"]) {
    assert.ok(pop.includes(`id="${id}"`), `#${id} is not in the New boat popover`);
  }
  assert.match(pop, /id="launchErr"[^>]*role="alert"/);

  // A pattern the browser cannot compile is skipped without a word, so a bad name would reach the server.
  const patterns = [...PAGE.matchAll(/\spattern="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(patterns.length >= 3);
  for (const pattern of patterns) assert.doesNotThrow(() => new RegExp(`^(?:${pattern})$`, "v"), `pattern ${pattern}`);

  // Coordinator dropdowns truncate long legacy names with ellipsis and expose the full name via title.
  assert.match(PAGE, /#boatCoord\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(PAGE, /#launchCoord\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(PAGE, /function updateBoatCoordTitle\(\)/);
  assert.match(PAGE, /function updateLaunchCoordTitle\(\)/);
  assert.match(PAGE, /opt\.title\s*=\s*full/);
});

test("the page loads nothing from outside itself, as its content security policy requires", async () => {
  // As served: the style sheet (src/ui/style.css) is put in the page's head, not linked.
  const served = withStyle(PAGE);
  assert.ok(served.includes("--paper:"), "the style sheet is in the page");
  const head = served.slice(0, served.indexOf("<script>"));
  assert.equal(/<script[^>]+src=/i.test(served), false);
  // The only links are the favicons (src/style.ts), from this server or from the page itself: no style sheet or script.
  const links = [...served.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  assert.deepEqual(links, faviconLinks().split("\n"));
  for (const l of links) assert.match(l, /^<link rel="(?:icon|apple-touch-icon)" href="(?:\/[a-z-]+\.(?:ico|png)"|data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+")/);
  // Up to the script: the styles and the markup.
  assert.equal(/@import|url\(|\ssrc="(?!data:)/i.test(head), false);
  assert.equal(/\son[a-z]+="/i.test(head), false, "an inline event handler attribute");

  const fake = fakeBoat();
  const p = await page(fake);
  try {
    const res = await fetch(p.ui.url);
    const csp = res.headers.get("content-security-policy") ?? "";
    for (const part of ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) {
      assert.ok(csp.includes(part), `the page's policy lost ${part}`);
    }
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(await res.text(), served);
  } finally {
    await p.ui.close();
  }
});

test("boat row controls use an accessible lock icon with tooltip and a tell form wired to fleet_tell", async () => {
  const row = PAGE.slice(PAGE.indexOf('id="tellRow"'), PAGE.indexOf("</section>", PAGE.indexOf('id="tellRow"')));
  assert.match(row, /<form[^>]*id="tellForm"/);
  assert.match(row, /<button[^>]*type="submit"[^>]*id="tellBtn"/);
  assert.match(row, /<button[^>]*id="netBtn"[^>]*aria-label="[^"]+"[^>]*aria-describedby="netTip"/);
  assert.match(row, /<svg[^>]*class="lock-icon"/);
  assert.match(row, /<span[^>]*id="netTip"[^>]*role="tooltip"/);

  // /api/boats/:name/tell rejects empty text, calls fleet_tell, and refreshes an open activity stream right away.
  const events: any[] = [];
  const told: string[] = [];
  const boats: BoatInfo[] = [{ id: "bx_1", name: "alpha", state: "ready", harness: "claude", accounts: [], network: "open" }];
  const fleet = {
    config: defaultConfig(),
    hooks: {},
    list: async () => boats.map((b) => ({ ...b })),
    find: async (name: string) => boats.find((b) => b.name === name)!,
    guard: async (name: string) => boats.find((b) => b.name === name)!,
    history: async () => [...events],
    tell: async (_name: string, text: string) => {
      told.push(text);
      events.push({ kind: "prompt", id: `ev_${told.length}`, at: Date.now(), text });
      return { how: "prompted" as const, promptId: "p1", conversationId: "c1" };
    },
  } as unknown as Fleet;
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {} });
  try {
    const post = async (path: string, body: unknown) => {
      const res = await fetch(ui.url + path, { method: "POST", headers: { "content-type": "application/json", "x-flotilla": "1" }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const empty = await post("/api/boats/alpha/tell", { text: "   " });
    assert.equal(empty.status, 400);
    assert.equal(told.length, 0);

    // Open the boat activity SSE stream and verify tell triggers an immediate refresh (< 500ms, well below the 2s poll).
    const stop = new AbortController();
    const streamRes = await fetch(`${ui.url}/api/boats/alpha/stream`, { signal: stop.signal });
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    await reader.read(); // ": open\n\n"

    const started = Date.now();
    const ok = await post("/api/boats/alpha/tell", { text: "check the tests" });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { delivered: "as a new turn", prompt_id: "p1" });
    assert.deepEqual(told, ["check the tests"]);

    let buf = "";
    const chunk = await Promise.race([
      (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return buf;
          buf += decoder.decode(value);
          if (buf.includes("check the tests")) return buf;
        }
      })(),
      new Promise<string>((_, rej) => setTimeout(() => rej(new Error("stream did not refresh after tell")), 800)),
    ]);
    stop.abort();
    assert.ok(Date.now() - started < 800);
    assert.match(chunk, /check the tests/);
  } finally {
    await ui.close();
  }
});

test("coordinator boat groups are collapsible, keyboard-accessible, persisted, and stay collapsed unless a boat in them is selected", () => {
  const script = PAGE.slice(PAGE.indexOf("<script>"));
  // Group headers are native buttons with a chevron, aria-expanded, aria-controls, and a boat count.
  assert.match(script, /el\("button",\s*"group group-toggle"/);
  assert.match(script, /head\.type\s*=\s*"button"/);
  assert.match(script, /head\.setAttribute\("aria-expanded",\s*String\(!collapsed\)\)/);
  assert.match(script, /head\.setAttribute\("aria-controls",\s*listId\)/);
  assert.match(script, /el\("span",\s*"chev"/);
  assert.match(script, /list\.hidden\s*=\s*collapsed/);

  // Collapsed state is persisted in localStorage keyed by coordinator id.
  assert.match(script, /COLLAPSED_GROUPS_KEY\s*=\s*"flotilla\.collapsedGroups"/);
  assert.match(script, /localStorage\.getItem\(COLLAPSED_GROUPS_KEY\)/);
  assert.match(script, /localStorage\.setItem\(COLLAPSED_GROUPS_KEY/);

  // Selecting a boat expands its group if collapsed and updates .boat selection inside nested group containers.
  const selectFn = script.slice(script.indexOf("function select("), script.indexOf("function watchSelected("));
  assert.match(selectFn, /isGroupCollapsed\(/);
  assert.match(selectFn, /setGroupCollapsed\([^,]+,\s*false\)/);
  assert.match(selectFn, /querySelectorAll\("\.boat"\)/);

  // Focus on a group toggle survives list redraws, and newly revealed boats in collapsed groups don't force them open.
  assert.match(script, /closest\?\.\("#boats \.group-toggle"\)/);
  assert.match(script, /!card\.closest\("\[hidden\]"\)/);

  // CSS rotates the chevron on aria-expanded and styles collapsed count badge.
  const style = PAGE.slice(PAGE.indexOf("<style>"), PAGE.indexOf("</style>"));
  assert.match(style, /\.group\[aria-expanded="true"\]\s+\.chev/);
  assert.match(style, /\.bgroup\.collapsed\s+\.group\s+\.gs/);
});

test("a coordinator's launch before it has set a goal is refused, and its goal is on the page before the first boat", async () => {
  const fake = fakeBoat();
  const q = launchingQuery([{ name: "alpha", agent: "claude", pack: "none" }], null);
  const p = await page(fake, { runCoordinator: q.run });
  try {
    const goal = async () => (((await (await fetch(`${p.ui.url}/api/coordinators`)).json()) as any).coordinators as any[])[0].goal;
    assert.equal(await goal(), null);
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "launch a boat" });
    await until(async () => q.results.length === 1, "the launch to be refused");
    assert.equal(q.results[0].isError, true);
    assert.match(q.results[0].content[0].text, /set your goal with goal_set before launching/);
    assert.deepEqual(await p.boats(), []);
    assert.equal(fake.boxes.size, 0);
  } finally {
    await p.ui.close();
  }
});

test("a coordinator's goal_set is its goal on the page before its boat launches", async () => {
  const fake = fakeBoat({ holdProxy: true });
  const q = launchingQuery([{ name: "alpha", agent: "claude", pack: "none" }], "Checkout shipped");
  const p = await page(fake, { runCoordinator: q.run });
  try {
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "Build the Stripe checkout" });
    await until(async () => (await p.boats()).find((b) => b.name === "alpha"), "alpha to be listed while it launches");
    assert.equal(fake.boxes.size, 0, "no sandbox yet");
    const c = (((await (await fetch(`${p.ui.url}/api/coordinators`)).json()) as any).coordinators as any[])[0];
    assert.equal(c.goal.text, "Checkout shipped");
    assert.equal(q.goals[0].isError, undefined);
    fake.release();
    await until(async () => (await p.boats()).find((b) => b.name === "alpha" && b.id), "alpha to come up");
  } finally {
    await p.ui.close();
  }
});

test("an Outcome line from the person sets the goal from its text, or leaves a long one for the coordinator to shorten", async () => {
  const fake = fakeBoat();
  const q = launchingQuery([], null);
  const p = await page(fake, { runCoordinator: q.run });
  try {
    const view = async () => (((await (await fetch(`${p.ui.url}/api/coordinators`)).json()) as any).coordinators as any[])[0];
    const r = await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "Build the checkout.\nOutcome: #3 Checkout shipped" });
    assert.equal(r.body.goal.text, "Checkout shipped");
    assert.equal(r.body.outcome, "#3");
    await until(async () => !(await view()).busy, "the turn to end");
    // The same line again changes nothing, met or not.
    const first = (await view()).goal;
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "Is Outcome: #3 Checkout shipped there yet?\nOutcome: #3 Checkout shipped" });
    assert.deepEqual((await view()).goal, first);
    await until(async () => !(await view()).busy, "the turn to end");
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "Outcome: 4 Every pricing page on the site shows annual plans beside monthly" });
    const c = await view();
    assert.equal(c.outcome, "4");
    assert.equal(c.goal, null, "a new outcome too long for a goal leaves none until the coordinator shortens it");
  } finally {
    await p.ui.close();
  }
});

/** Stands in for the Agent SDK: each turn makes these tool calls in order through the turn's own MCP server, one assistant message each. */
function callingQuery(turns: { name: string; arguments: Record<string, unknown> }[][]) {
  let n = 0;
  const run = ((arg: { prompt: AsyncIterable<unknown>; options: { mcpServers: { flotilla: { instance: { connect(t: unknown): Promise<void> } } } } }) =>
    (async function* () {
      await arg.prompt[Symbol.asyncIterator]().next();
      yield { type: "system", session_id: "s1" };
      const [here, there] = InMemoryTransport.createLinkedPair();
      await arg.options.mcpServers.flotilla.instance.connect(here);
      const client = new Client({ name: "test", version: "0" });
      await client.connect(there);
      for (const [i, call] of (turns[n++] ?? []).entries()) {
        yield { type: "assistant", message: { id: `m${n}-${i}`, content: [{ type: "tool_use", name: `mcp__flotilla__${call.name}`, input: call.arguments }] } };
        await client.callTool(call);
      }
      await client.close();
      yield { type: "result", subtype: "success", modelUsage: {} };
    })()) as any;
  return run;
}

test("a coordinator's goal is the last item of its plan, in the group Goal, left until it is met", async () => {
  const run = callingQuery([
    [
      { name: "goal_set", arguments: { goal: "Words shipped" } },
      { name: "work_add", arguments: { items: [{ title: "Word count", group: "Count" }, { title: "Word list", group: "List" }] } },
    ],
    [{ name: "goal_set", arguments: { goal: "Words shipped", met: true } }],
    [{ name: "goal_set", arguments: { goal: "Words shipped", met: true } }],
    [{ name: "goal_set", arguments: { goal: "Glossary shipped" } }],
  ]);
  const p = await page(fakeBoat(), { runCoordinator: run });
  // The page and the coordinator's work tools share the fleet's store; this one is the test's own.
  const work = (p.fleet.work = new WorkStore(join(mkdtempSync(join(tmpdir(), "flotilla-goal-work-")), "work.json")));
  try {
    const idle = async () => !(((await (await fetch(`${p.ui.url}/api/coordinators`)).json()) as any).coordinators[0].busy);
    const plan = () => work.list({ coordinator: p.coordinator }).map((i) => [i.group, i.title, i.state, i.goal]);
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "Ship the word tools" });
    await until(async () => (await idle()) && work.list().length === 3, "the plan to be recorded");
    assert.deepEqual(plan(), [
      ["Count", "Word count", "left", "Words shipped"],
      ["List", "Word list", "left", "Words shipped"],
      ["Goal", "Words shipped", "left", "Words shipped"],
    ]);

    // Met means what it names exists: not while the plan still has work open for it.
    const view = async () => ((await (await fetch(`${p.ui.url}/api/coordinators`)).json()) as any).coordinators[0];
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "is it done?" });
    await until(async () => (await idle()) && (await p.chat()).filter((e) => e.kind === "done").length === 2, "the second turn to end");
    assert.equal((await view()).goal.met, undefined);
    assert.equal(work.list().at(-1)?.state, "left");

    for (const i of work.list({ coordinator: p.coordinator })) if (i.group !== "Goal") work.update(i.id, { state: "done" }, "flotilla");
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "and now?" });
    await until(async () => (await idle()) && work.list().at(-1)?.state === "done", "the goal to be met");
    assert.equal((await view()).goal.met, true);
    assert.deepEqual(plan().at(-1), ["Goal", "Words shipped", "done", "Words shipped"]);

    // A new scope is a new goal: its end step is left again, and the plan's items follow it.
    await p.post(`/api/coordinators/${p.coordinator}/ask`, { text: "now the glossary" });
    await until(async () => (await idle()) && work.list().at(-1)?.title === "Glossary shipped", "the goal to change");
    assert.deepEqual(plan(), [
      ["Count", "Word count", "done", "Glossary shipped"],
      ["List", "Word list", "done", "Glossary shipped"],
      ["Goal", "Glossary shipped", "left", "Glossary shipped"],
    ]);
  } finally {
    await p.ui.close();
  }
});
