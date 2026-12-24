// The page's boats list: every launch made through the page shows in it, whoever asked for it and
// however it ends, and one boat that is slow to read does not hold the list back. Plus the markup
// the page's script relies on.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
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

// ---- The coordinator column: switcher, resizable width, composer ----

const SCRIPT = PAGE.slice(PAGE.indexOf("<script>"), PAGE.indexOf("</script>"));
const STYLE = PAGE.slice(PAGE.indexOf("<style>"), PAGE.indexOf("</style>"));
/** The script from `from` up to (not including) `to`, each found after the one before. */
const cut = (from: string, to: string) => {
  const a = SCRIPT.indexOf(from);
  assert.ok(a >= 0, `the page's script has no ${from}`);
  const b = SCRIPT.indexOf(to, a);
  assert.ok(b > a, `the page's script has no ${to} after ${from}`);
  return SCRIPT.slice(a, b);
};
const COORD_COL = PAGE.slice(PAGE.indexOf('<section id="coordCol">'), PAGE.indexOf("</section>", PAGE.indexOf('<section id="coordCol">')));

/** Enough of the DOM for the page's coordinator column: elements with classes, children, text and handlers. */
function fakeDom() {
  const doc: any = { activeElement: null, handlers: {} as Record<string, ((ev: any) => void)[]> };
  doc.addEventListener = (type: string, fn: (ev: any) => void) => void (doc.handlers[type] ??= []).push(fn);
  doc.querySelector = () => null;
  const matches = (e: any, sel: string) => sel.split(".").filter(Boolean).every((c) => e.classList.contains(c));
  function fake(tag: string, cls = "", text?: string): any {
    const e: any = { tag, className: cls, children: [], parent: null, dataset: {}, attrs: {}, style: {}, hidden: false, title: "", value: "", own: text ?? "", handlers: {} };
    e.classList = {
      contains: (c: string) => e.className.split(" ").includes(c),
      add: (c: string) => void (e.classList.contains(c) || (e.className = `${e.className} ${c}`.trim())),
      remove: (c: string) => void (e.className = e.className.split(" ").filter((x: string) => x && x !== c).join(" ")),
      toggle: (c: string, on?: boolean) => ((on ?? !e.classList.contains(c)) ? e.classList.add(c) : e.classList.remove(c)),
    };
    e.append = (...cs: any[]) => { for (const c of cs) { const n = typeof c === "string" ? fake("#text", "", c) : c; n.parent = e; e.children.push(n); } };
    e.replaceChildren = (...cs: any[]) => { e.children = []; e.append(...cs); };
    e.setAttribute = (k: string, v: unknown) => void (e.attrs[k] = String(v));
    e.getAttribute = (k: string) => e.attrs[k] ?? null;
    e.removeAttribute = (k: string) => void delete e.attrs[k];
    e.addEventListener = (type: string, fn: (ev: any) => void) => void (e.handlers[type] ??= []).push(fn);
    e.querySelector = (sel: string): any => { for (const c of e.children) { if (matches(c, sel)) return c; const deep = c.querySelector(sel); if (deep) return deep; } return null; };
    e.closest = (sel: string) => { for (let n = e; n; n = n.parent) if (matches(n, sel)) return n; return null; };
    e.contains = (n: any) => { for (; n; n = n.parent) if (n === e) return true; return false; };
    e.focus = () => void (doc.activeElement = e);
    e.select = () => {};
    e.scrollIntoView = () => {};
    Object.defineProperty(e, "textContent", { get: () => e.own + e.children.map((c: any) => c.textContent).join(""), set: (v: string) => { e.own = String(v); e.children = []; } });
    return e;
  }
  const ids: Record<string, any> = {};
  const $ = (id: string) => (ids[id] ??= fake("div", "", undefined));
  doc.createElement = (tag: string) => fake(tag);
  doc.createElementNS = (_: string, tag: string) => fake(tag);
  return { doc, fake, $, ids };
}

/** The switcher's code from the page, run on fake coordinators and boats. */
function switcher(coords: any[], boats: any[], current: string | null) {
  const { doc, fake, $ } = fakeDom();
  const store = new Map<string, string>();
  const opened: string[] = [], renamed: string[] = [], closed: string[] = [];
  $("coordPop").hidden = true; $("coordBusy").hidden = true;
  $("ask").placeholder = "Message the coordinator…";
  const ctx: any = {
    $, document: doc, navigator: { platform: "MacIntel" }, coords, boats, current,
    el: (tag: string, cls?: string, text?: string) => fake(tag, cls ?? "", text),
    plural: (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`,
    recall: (k: string) => store.get(k) ?? null,
    remember: (k: string, v: string) => void store.set(k, v),
    note: () => {}, api: async () => ({}), location: { hash: "" }, setTimeout: () => 1, clearTimeout: () => {},
    closeLaunch: () => {}, closeNewCoord: () => {},
    openCoord: (id: string) => { opened.push(id); ctx.current = id; ctx.renderTabs(); },
    renameCoord: (id: string) => void renamed.push(id), closeCoord: (id: string) => void closed.push(id),
  };
  ctx.coordOf = (id: string) => ctx.coords.find((c: any) => c.id === id);
  const code = [
    cut("const CHIP_MAX", '$("coordBusy")'),
    cut("function boatStatus(", "let boatsShown"),
    cut("function coordState(", "function showCloudCoordError("),
    cut("const ASK_IDLE", "function openCoord("),
    cut("function showAskTarget(", "// The message box grows"),
  ].join("\n");
  runInNewContext(code, ctx);
  const rows = () => $("coordList").children.filter((r: any) => !r.hidden);
  const ids_ = () => rows().map((r: any) => r.dataset.id);
  const key = (target: any, key: string, more: object = {}) => {
    const ev = { key, target, prevented: false, preventDefault() { ev.prevented = true; }, ...more };
    for (const fn of $("coordPop").handlers.keydown ?? []) fn(ev);
    return ev;
  };
  const docKey = (key: string, more: object = {}) => {
    const ev = { key, code: "", prevented: false, preventDefault() { ev.prevented = true; }, ...more };
    for (const fn of doc.handlers.keydown ?? []) fn(ev);
    return ev;
  };
  return { ctx, $, doc, store, opened, renamed, closed, rows, ids: ids_, key, docKey };
}

test("the coordinator column has one switcher, not a tab per coordinator, and leaves retired coordinators out until asked", () => {
  // The markup: a button across the column that opens a list with a search, rows and a footer; no tab cloud.
  assert.doesNotMatch(PAGE, /id="coordTabs"|class="ctabs"|role="tablist" aria-label="Coordinators"/);
  assert.match(COORD_COL, /<button type="button" class="cbtn" id="coordBtn" aria-haspopup="dialog" aria-expanded="false" aria-controls="coordPop"/);
  const pop = COORD_COL.slice(COORD_COL.indexOf('id="coordPop"'));
  assert.match(COORD_COL, /class="pop cpop" id="coordPop" role="dialog"[^>]*hidden/);
  assert.ok(pop.indexOf('id="coordSearch"') < pop.indexOf('id="coordList"') && pop.indexOf('id="coordList"') < pop.indexOf('id="coordFoot"'), "search, then the list, then the footer");
  assert.match(pop, /<input type="search" id="coordSearch"[^>]*aria-label="Find a coordinator by name or goal"/);
  assert.match(pop, /id="coordFoot" hidden><span id="coordRetiredN"><\/span><button type="button" class="linkbtn" id="coordRetiredBtn">Show retired<\/button>/);
  assert.match(STYLE, /\.cswitch \{ flex:none; padding:8px 14px;/);
  assert.match(STYLE, /\.cbtn \{[^}]*width:100%;[^}]*padding:7px 10px;/);
  assert.match(STYLE, /\.cpop \{ top:calc\(100% \+ 4px\); right:0; width:auto;/, "the list hangs under the button, as wide as it");
  assert.match(STYLE, /\.crow\.on \{ outline:2px solid var\(--ink\);/);
  assert.match(STYLE, /\.crow:hover \.x, \.crow:focus-within \.x \{ opacity:1; \}/, "a row's × shows on hover or focus");

  // Henry's 16, 11 of them retired; the five left: working, on you, idle (open), ended, and a cloud one starting.
  const retired = Array.from({ length: 11 }, (_, i) => ({ id: `r${i + 1}`, name: `old-${i + 1}`, retired: true, busy: false, mode: "local", account: "anthropic", goal: { text: "Shipped long ago", met: true } }));
  const coords = [
    ...retired,
    { id: "w", name: "checkout", busy: true, mode: "local", account: "anthropic", goal: { text: "Ship the new checkout flow with refunds and receipts on every plan", met: false } },
    { id: "y", name: "docs", busy: false, mode: "local", account: "anthropic", goal: { text: "Docs site live", met: false } },
    { id: "i", name: "search", busy: false, mode: "local", account: "anthropic", goal: null },
    { id: "e", name: "billing", busy: false, mode: "cloud", ended: true, restartCommand: "flotilla restart billing", cloud: { boat: "billing-co" }, goal: { text: "Invoices", met: true } },
    { id: "s", name: "infra", busy: false, starting: true, mode: "cloud", cloud: { boat: "infra-co", model: "fable" }, goal: { text: "Terraform plan", met: false } },
  ];
  const boats = [
    ...Array.from({ length: 18 }, (_, i) => ({ name: `w${i}`, state: "ready", coordinator: "w", glance: { status: "working" } })),
    { name: "y1", state: "ready", coordinator: "y", glance: { status: "needs_you" } },
    { name: "y2", state: "stopped", coordinator: "i", glance: { status: "needs_you" } },
    { name: "i1", state: "ready", coordinator: "i", glance: { status: "done" } },
  ];
  const s = switcher(coords, boats, "i");
  s.ctx.renderTabs();

  // Retired ones are left out by default; the rest are working and starting first, then on you, then idle, then ended.
  assert.deepEqual(s.ids(), ["w", "s", "y", "i", "e"]);
  assert.equal(s.$("coordFoot").hidden, false);
  assert.equal(s.$("coordRetiredN").textContent, "11 retired hidden");
  assert.equal(s.$("coordRetiredBtn").textContent, "Show retired");
  const row = (id: string) => s.$("coordList").children.find((r: any) => r.dataset.id === id);
  const state = (id: string) => row(id).querySelector(".st");
  /** A chip's box kind and its label, as the page's chip() draws them. */
  const box = (svg: any) => { const g = svg.children.find((c: any) => c.tag === "g"); return [g.attrs.class, g.children.find((c: any) => c.tag === "text").textContent]; };
  assert.deepEqual(["w", "s", "y", "e"].map((id) => box(state(id))), [["run", "working"], ["run", "starting"], ["wait", "on you"], ["fail", "ended"]]);
  assert.equal(state("e").attrs["aria-label"], "flotilla restart billing", "ended says how to restart it, as the tab did");
  assert.equal(state("i").textContent, "idle", "idle is a word, not a box");
  assert.equal(state("i").className, "idle st");
  // On you is a boat the boats list draws as on you: a stopped boat that once needed you is not.
  assert.equal(state("i").textContent, "idle");
  // A filled square for working, hollow otherwise; the open one outlined; its goal the tree's goal box, cut to fit 190px.
  assert.deepEqual(["w", "s", "y", "i", "e"].map((id) => row(id).querySelector(".sq").className), ["sq", "sq", "sq off", "sq off", "sq off"]);
  assert.deepEqual(s.rows().filter((r: any) => r.classList.contains("on")).map((r: any) => r.dataset.id), ["i"]);
  const goal = row("w").querySelector(".l2").children[0];
  assert.equal(box(goal)[0], "goal");
  assert.ok(Number(goal.attrs.width) <= 192, `the goal pill is ${goal.attrs.width}px`);
  assert.match(box(goal)[1], /^Ship the new checkout flow.*…$/);
  assert.equal(box(row("e").querySelector(".l2").children[0])[0], "goalmet");
  assert.equal(row("w").querySelector(".l2").querySelector(".n").textContent, "18 boats");
  assert.equal(row("e").querySelector(".l1").children[1].attrs["aria-label"], "cloud coordinator");
  // Click opens, double-click renames, × closes; the tooltips are the tabs' own.
  const pick = row("y").querySelector(".pick"), x = row("y").querySelector(".x");
  assert.equal(pick.title, "docs · goal: Docs site live · 1 boat · runs on anthropic. Double-click to rename.");
  assert.equal(row("e").querySelector(".x").title, "Close billing and stop its cloud boat");
  assert.equal(x.title, "Close docs"); assert.equal(x.attrs["aria-label"], "Close docs");
  x.onclick(); assert.deepEqual(s.closed, ["y"]);
  pick.ondblclick(); assert.deepEqual(s.renamed, ["y"]);

  // The button: the open one, its state (none when idle), its boats, a caret; and the composer says who a message goes to.
  const btn = s.$("coordBtn");
  assert.equal(btn.disabled, false);
  assert.deepEqual(btn.children.map((c: any) => c.className), ["nm", "n", "caret"]);
  assert.equal(btn.textContent, "search2 boats▾");
  assert.equal(s.$("askToName").textContent, "search");
  assert.equal(s.$("askTo").hidden, false);
  assert.equal(s.$("askBtn").attrs["aria-label"], "Send to search");
  assert.equal(s.$("ask").placeholder, "Message search…");

  // A poll with nothing new does not rebuild the list; opening another moves the outline and the button, not the rows.
  const first = s.$("coordList").children[0];
  s.ctx.renderTabs();
  assert.equal(s.$("coordList").children[0], first, "a poll rebuilt the list");
  pick.onclick({ detail: 1 });
  assert.deepEqual(s.opened, ["y"]);
  assert.equal(s.$("coordList").children[0], first, "opening one rebuilt the list, so a double-click would miss it");
  assert.deepEqual(s.rows().filter((r: any) => r.classList.contains("on")).map((r: any) => r.dataset.id), ["y"]);
  assert.deepEqual(box(btn.children.find((c: any) => c.attrs?.class === "chip")), ["wait", "on you"]);
  assert.equal(s.$("askBtn").attrs["aria-label"], "Send to docs");
  // A rename reaches the button, the list and the composer; the busy placeholder is kept while it works.
  s.ctx.showBusy(true);
  assert.match(s.$("ask").placeholder, /^The coordinator is working\. Write to it anyway/);
  coords[12].name = "docs-site"; s.ctx.renderTabs();
  assert.equal(s.$("askToName").textContent, "docs-site");
  assert.match(s.$("ask").placeholder, /^The coordinator is working/);
  s.ctx.showBusy(false);
  assert.equal(s.$("ask").placeholder, "Message docs-site…");

  // Show retired: greyed, after the others, and remembered; Hide retired takes them away again.
  s.$("coordRetiredBtn").onclick();
  assert.deepEqual(s.ids(), ["w", "s", "y", "i", "e", ...retired.map((c) => c.id)]);
  assert.ok(retired.every((c) => row(c.id).classList.contains("retired")));
  assert.equal(s.$("coordRetiredN").textContent, "11 retired shown");
  assert.equal(s.$("coordRetiredBtn").textContent, "Hide retired");
  assert.equal(s.store.get("showRetired"), "1");
  s.$("coordRetiredBtn").onclick();
  assert.equal(s.store.get("showRetired"), "0");
  assert.equal(s.ids().length, 5);

  // The search keeps those whose name or goal has every word of it.
  s.$("coordSearch").value = "terraform"; s.$("coordSearch").oninput();
  assert.deepEqual(s.ids(), ["s"]);
  s.$("coordSearch").value = "SHIP refunds"; s.$("coordSearch").oninput();
  assert.deepEqual(s.ids(), ["w"]);
  s.$("coordSearch").value = "nothing like it"; s.$("coordSearch").oninput();
  assert.deepEqual(s.ids(), []);
  assert.equal(s.$("coordNone").hidden, false);
  assert.equal(s.$("coordNone").textContent, "No coordinator matches.");

  // Cmd+K opens it with the search empty and focused; Down and Up move; Enter in the search opens the first row kept.
  assert.equal(s.docKey("k").prevented, false, "k alone is typing");
  const k = s.docKey("k", { metaKey: true });
  assert.equal(k.prevented, true);
  assert.equal(s.$("coordPop").hidden, false);
  assert.equal(btn.attrs["aria-expanded"], "true");
  assert.equal(s.$("coordSearch").value, "");
  assert.equal(s.doc.activeElement, s.$("coordSearch"));
  assert.equal(s.ids().length, 5);
  s.key(s.$("coordSearch"), "ArrowDown");
  assert.equal(s.doc.activeElement, row("w").querySelector(".pick"));
  s.key(s.doc.activeElement, "ArrowDown");
  assert.equal(s.doc.activeElement, row("s").querySelector(".pick"));
  s.key(s.doc.activeElement, "ArrowUp"); s.key(s.doc.activeElement, "ArrowUp");
  assert.equal(s.doc.activeElement, s.$("coordSearch"), "Up from the first row goes back to the search");
  s.key(row("w").querySelector(".pick"), "c");
  assert.equal(s.doc.activeElement, s.$("coordSearch"), "typing on a row goes on with the search");
  s.$("coordSearch").value = "bill"; s.$("coordSearch").oninput();
  const enter = s.key(s.$("coordSearch"), "Enter");
  assert.equal(enter.prevented, true);
  assert.deepEqual(s.opened, ["y", "e"]);
  assert.equal(s.$("coordPop").hidden, true, "a key closes the list at once");
  assert.equal(s.doc.activeElement, s.$("ask"), "and the cursor is in the message box");
  assert.equal(s.ctx.current, "e");
  // Ctrl+K too (off macOS); only one handler on the page takes the K.
  assert.equal(s.docKey("k", { ctrlKey: true }).prevented, true);
  assert.equal([...SCRIPT.matchAll(/=== "k"|!== "k"|"KeyK"/g)].length, 2, "the Cmd+K handler is the page's only K");
  // Escape and a click elsewhere close it, as they close the New coordinator panel.
  assert.match(SCRIPT, /else if \(!\$\("coordPop"\)\.hidden\) \{ ev\.preventDefault\(\); closeSwitcher\(true\); \}/);
  assert.match(SCRIPT, /if \(!\$\("coordPop"\)\.hidden && !\$\("coordSwitch"\)\.contains\(ev\.target\)\) closeSwitcher\(false\);/);

  // A retired coordinator opened from the address stays on the button while the list leaves it out.
  const r = switcher(coords, boats, "r3");
  r.ctx.renderTabs();
  assert.equal(r.$("coordBtn").querySelector(".nm").textContent, "old-3");
  assert.ok(!r.ids().includes("r3"));
  // With none at all the button says so and does not open; with only retired ones the list says why it is empty.
  const none = switcher([], [], null);
  none.ctx.renderTabs();
  assert.equal(none.$("coordBtn").disabled, true);
  assert.equal(none.$("askTo").hidden, true);
  assert.equal(none.docKey("k", { metaKey: true }).prevented, false);
  const allRetired = switcher(retired, [], null);
  allRetired.ctx.renderTabs();
  assert.deepEqual([allRetired.ids(), allRetired.$("coordNone").textContent], [[], "Every coordinator is retired."]);
  // With no coordinator asked for, the page opens the newest that is not retired.
  assert.match(SCRIPT, /openCoord\(want \?\? \(coords\.findLast\(\(c\) => !c\.retired\) \?\? coords\.at\(-1\)\)\.id\)/);
});

test("both side columns resize at a shared grip on their inner edge, and together keep the middle column 360px", () => {
  // A focusable vertical separator on each side column's inner edge (the boats column's right, the coordinator column's
  // left), 9px to grab and centred on the rule, with a grip shown on hover and drag.
  const boatsCol = PAGE.slice(PAGE.indexOf('<section id="boatsCol">'), PAGE.indexOf("</section>", PAGE.indexOf('<section id="boatsCol">')));
  assert.match(boatsCol, /^<section id="boatsCol">\s*<div class="col-grip" id="boatsGrip" role="separator" aria-orientation="vertical" aria-controls="boatsCol" aria-label="Boats column width" tabindex="0" title="[^"]*Double-click to reset it\."><\/div>/);
  assert.match(COORD_COL, /^<section id="coordCol">\s*<div class="col-grip" id="coordGrip" role="separator" aria-orientation="vertical" aria-controls="coordCol" aria-label="Coordinator column width" tabindex="0" title="[^"]*Double-click to reset it\."><\/div>/);
  assert.match(STYLE, /\.col-grip \{ position:absolute; top:0; bottom:0; width:9px;[^}]*cursor:col-resize;[^}]*user-select:none;/);
  assert.match(STYLE, /#boatsGrip \{ right:-5px; \} #coordGrip \{ left:-5px; \}/);
  assert.match(STYLE, /#boatsCol, #coordCol \{ position:relative; \}/);
  assert.match(STYLE, /\.col-grip:hover::before, \.col-grip\.drag::before, \.col-grip:focus-visible::before \{ opacity:1; \}/);
  assert.match(STYLE, /html\.col-resizing, html\.col-resizing \* \{ cursor:col-resize !important; user-select:none !important; \}/, "no text selection while dragging");
  // The widths are variables on main, their defaults the old clamps; the stacked phone layout has no grips.
  assert.match(STYLE, /main \{ --boats-w:clamp\(220px,18vw,280px\); --coord-w:clamp\(320px,26vw,400px\); display:grid; grid-template-columns:var\(--boats-w\) minmax\(0,1fr\) var\(--coord-w\);/);
  const phone = STYLE.slice(STYLE.indexOf("@media (max-width: 760px)"));
  assert.match(phone.slice(0, phone.indexOf("\n  }")), /\.col-grip \{ display:none; \}/);
  // One piece of code works both grips: the handlers are not copied per column.
  assert.equal(SCRIPT.split("setPointerCapture(").length - 1, 1);
  assert.match(SCRIPT, /\{ col: "boatsCol", grip: "boatsGrip", prop: "--boats-w", key: "boatsWidth", min: 200, share: 0\.4, dir: 1,/);
  assert.match(SCRIPT, /\{ col: "coordCol", grip: "coordGrip", prop: "--coord-w", key: "coordWidth", min: 320, share: 0\.6, dir: -1,/);

  // The range: the least width; at most the column's share of the window, and less if the middle column, beside the other
  // side column as it is, would drop under 360.
  const ctx: any = {};
  runInNewContext(cut("const MIDDLE_MIN", "// The two side columns") + "\nthis.clampColumnWidth = clampColumnWidth;", ctx);
  const b = (min: number, share: number, win: number, other: number) => ({ ...ctx.columnWidthBounds(min, share, win, win, other) });
  assert.deepEqual(b(200, 0.4, 1600, 400), { min: 200, max: 640 }, "the boats column: 40% of the window");
  assert.deepEqual(b(200, 0.4, 1200, 560), { min: 200, max: 280 }, "the boats column: the middle keeps 360");
  assert.deepEqual(b(320, 0.6, 1600, 280), { min: 320, max: 960 }, "the coordinator column: 60% of the window");
  assert.deepEqual(b(320, 0.6, 1600, 640), { min: 320, max: 600 }, "the coordinator column: the middle keeps 360 beside a wide boats column");
  assert.deepEqual(b(320, 0.6, 700, 220), { min: 320, max: 320 });
  assert.deepEqual(b(200, 0.4, 700, 320), { min: 200, max: 200 });
  assert.equal(ctx.clampColumnWidth(100, b(200, 0.4, 1600, 400)), 200);
  assert.equal(ctx.clampColumnWidth(5000, b(200, 0.4, 1600, 400)), 640);
  assert.equal(ctx.clampColumnWidth(500.4, b(320, 0.6, 1600, 280)), 500);

  // The grips themselves: drag with the pointer captured, Left and Right by 16px, kept with remember() under each
  // column's own key, reset by a double-click.
  const { doc, $ } = fakeDom();
  const store = new Map<string, string>([["coordWidth", "480"]]);
  const props = new Map<string, string>();
  const main = $("workspace");
  main.clientWidth = 1600;
  main.style = { setProperty: (k: string, v: string) => void props.set(k, v), removeProperty: (k: string) => void props.delete(k) };
  // A laid-out column is as wide as its variable says, or its default at a 1600px window.
  const width = (prop: string, css: number) => parseInt(props.get(prop) ?? String(css), 10);
  $("boatsCol").getBoundingClientRect = () => ({ width: width("--boats-w", 280) });
  $("coordCol").getBoundingClientRect = () => ({ width: width("--coord-w", 400) });
  const middle = () => main.clientWidth - width("--boats-w", 280) - width("--coord-w", 400);
  const captured: string[] = [];
  for (const id of ["boatsGrip", "coordGrip"]) $(id).setPointerCapture = (p: number) => void captured.push(`${id}:${p}`);
  const root: any = { classes: new Set<string>(), clientWidth: 1600 };
  root.classList = { add: (c: string) => root.classes.add(c), remove: (c: string) => root.classes.delete(c) };
  doc.documentElement = root;
  const win: any = { innerWidth: 1600, handlers: {} };
  win.addEventListener = (type: string, fn: () => void) => void (win.handlers[type] = fn);
  runInNewContext(cut("const MIDDLE_MIN", "(async () => {"), {
    $, document: doc, window: win,
    recall: (k: string) => store.get(k) ?? null, remember: (k: string, v: string) => void store.set(k, v),
  });
  const fire = (id: string, type: string, ev: any = {}) => {
    const e = { pointerId: 7, button: 0, prevented: false, preventDefault() { e.prevented = true; }, ...ev };
    for (const fn of $(id).handlers[type] ?? []) fn(e);
    return e;
  };
  const selecting = () => { const e = { prevented: false, preventDefault() { e.prevented = true; } }; for (const fn of doc.handlers.selectstart ?? []) fn(e); return !e.prevented; };
  const aria = (id: string) => ["aria-valuemin", "aria-valuemax", "aria-valuenow"].map((k) => $(id).attrs[k]);
  assert.equal(props.get("--coord-w"), "480px", "a kept width is put back on load");
  assert.equal(props.has("--boats-w"), false, "with none kept, the default");
  assert.deepEqual(aria("boatsGrip"), ["200", "640", "280"]);
  assert.deepEqual(aria("coordGrip"), ["320", "960", "480"]);

  // The boats grip is on the column's right edge, so dragging right widens it; up to 40% of the window.
  const down = fire("boatsGrip", "pointerdown", { clientX: 280 });
  assert.equal(down.prevented, true);
  assert.deepEqual(captured, ["boatsGrip:7"]);
  assert.ok(root.classes.has("col-resizing") && $("boatsGrip").classList.contains("drag"));
  assert.equal(selecting(), false, "no text selection while dragging");
  fire("boatsGrip", "pointermove", { clientX: 400 });
  assert.equal(props.get("--boats-w"), "400px");
  fire("boatsGrip", "pointermove", { clientX: 600, pointerId: 8 });
  assert.equal(props.get("--boats-w"), "400px", "another pointer does not drag it");
  fire("boatsGrip", "pointermove", { clientX: 1300 });
  assert.equal(props.get("--boats-w"), "640px", "no wider than 40% of the window");
  assert.equal(store.has("boatsWidth"), false, "kept when the drag ends, not on every move");
  fire("boatsGrip", "pointerup");
  assert.equal(store.get("boatsWidth"), "640");
  assert.ok(!root.classes.has("col-resizing") && !$("boatsGrip").classList.contains("drag"));
  assert.equal(selecting(), true);
  assert.equal(store.get("coordWidth"), "480", "each column keeps its own width");
  // The coordinator column now has less room: the middle keeps 360 whichever is dragged.
  assert.deepEqual(aria("coordGrip"), ["320", "600", "480"]);
  fire("coordGrip", "pointerdown", { clientX: 1120 });
  fire("coordGrip", "pointermove", { clientX: 1000 });
  assert.equal(props.get("--coord-w"), "600px", "dragging the coordinator grip left widens it, as far as the middle allows");
  fire("coordGrip", "pointermove", { clientX: 200 });
  assert.equal(props.get("--coord-w"), "600px");
  fire("coordGrip", "pointercancel");
  assert.equal(store.get("coordWidth"), "600");
  assert.equal(middle(), 360);
  assert.deepEqual(aria("boatsGrip"), ["200", "640", "640"]);
  // Pinned between the two, the boats column cannot grow; Left narrows it by 16px, and the coordinator column may take that.
  assert.equal(fire("boatsGrip", "keydown", { key: "ArrowRight" }).prevented, true);
  assert.equal(props.get("--boats-w"), "640px");
  fire("boatsGrip", "keydown", { key: "ArrowLeft" });
  assert.equal(props.get("--boats-w"), "624px");
  assert.equal(store.get("boatsWidth"), "624");
  fire("coordGrip", "keydown", { key: "ArrowLeft" }); fire("coordGrip", "keydown", { key: "ArrowLeft" });
  assert.equal(props.get("--coord-w"), "616px");
  assert.equal(middle(), 360);
  assert.equal(fire("coordGrip", "keydown", { key: "Enter" }).prevented, false);
  for (let i = 0; i < 40; i++) fire("boatsGrip", "keydown", { key: "ArrowLeft" });
  assert.equal(props.get("--boats-w"), "200px", "no narrower than 200");
  for (let i = 0; i < 40; i++) fire("coordGrip", "keydown", { key: "ArrowRight" });
  assert.equal(props.get("--coord-w"), "320px", "no narrower than 320");
  for (let i = 0; i < 30; i++) fire("boatsGrip", "keydown", { key: "ArrowRight" });
  for (let i = 0; i < 30; i++) fire("coordGrip", "keydown", { key: "ArrowLeft" });
  assert.deepEqual([props.get("--boats-w"), props.get("--coord-w"), middle()], ["640px", "600px", 360]);
  // A narrower window narrows the kept widths, keeping the middle, without forgetting them.
  win.innerWidth = 1200; main.clientWidth = 1200; win.handlers.resize();
  assert.ok(middle() >= 360, `the middle is ${middle()}px`);
  assert.deepEqual([store.get("boatsWidth"), store.get("coordWidth")], ["640", "600"]);
  win.innerWidth = 1600; main.clientWidth = 1600; win.handlers.resize();
  assert.deepEqual([props.get("--boats-w"), props.get("--coord-w")], ["640px", "600px"]);
  // A double-click puts one column back to its default and leaves the other.
  fire("boatsGrip", "dblclick");
  assert.equal(props.has("--boats-w"), false);
  assert.equal(store.get("boatsWidth"), "");
  assert.equal(props.get("--coord-w"), "600px");
  fire("coordGrip", "dblclick");
  assert.equal(props.has("--coord-w"), false);
  assert.equal(store.get("coordWidth"), "");
});

test("the composer: the box across the column, then who it goes to and a square send button; Enter sends, Shift+Enter is a new line", () => {
  const composer = COORD_COL.slice(COORD_COL.indexOf('id="askComposer"'));
  assert.ok(composer.indexOf('id="askThumbs"') < composer.indexOf('id="askErr"') && composer.indexOf('id="askErr"') < composer.indexOf('<textarea id="ask"'));
  assert.match(composer, /<div class="ask-box">\s*<textarea id="ask" rows="3" placeholder="Message the coordinator…"[^>]*><\/textarea>\s*<div class="send-row">/, "the box first, the row under it");
  assert.match(composer, /<span class="to" id="askTo" hidden><span class="soft">to<\/span> <b id="askToName"><\/b><\/span>\s*<button class="primary" id="askBtn" aria-label="Send" title="Send \(Enter\)">→<\/button>\s*<\/div>/);
  // No keys are shown beside the button, and nothing in the column or its code names the old ones.
  assert.doesNotMatch(PAGE, /askKeys|SEND_KEYS|\.send-row \.keys/);
  assert.doesNotMatch(COORD_COL, /⌘↵|Ctrl\+↵|Cmd\+Enter|⌘Enter/);
  assert.doesNotMatch(cut("async function ask()", "// The message box grows"), /⌘|Ctrl\+↵|\btitle\b[^\n]*Send \(/, "the script leaves the button's title as the markup has it");
  assert.match(STYLE, /\.ask-box \{ display:flex; flex-direction:column; gap:8px; padding:10px 14px 12px; \}/);
  assert.match(STYLE, /#ask \{ display:block; width:100%;/);
  assert.match(STYLE, /#askBtn, #tellBtn \{ flex:none; align-self:center; width:34px; height:30px; padding:0;/);
  assert.match(STYLE, /\.send-row \.to \{[^}]*text-overflow:ellipsis;/);
  assert.match(STYLE, /\.composer \{ flex:none;/, "the composer keeps its height at the foot of the column");
  // Everything wired to the box and the button still is.
  assert.match(SCRIPT, /\$\("askBtn"\)\.onclick = ask;/);
  assert.match(SCRIPT, /\$\("ask"\)\.addEventListener\("paste"/);
  assert.match(SCRIPT, /for \(const zone of \[\$\("askComposer"\), \$\("chat"\)\]\)/);
  assert.match(SCRIPT, /ASK_BUSY = "The coordinator is working\. Write to it anyway: it reads your message after the step it is on\.";/);
  // The launch form keeps its Cmd+Enter, and the switcher its Enter.
  assert.match(SCRIPT, /\$\("launchTask"\)\.onkeydown = \(ev\) => \{ if \(ev\.key === "Enter" && \(ev\.metaKey \|\| ev\.ctrlKey\)\) \{ ev\.preventDefault\(\); \$\("launch"\)\.requestSubmit\(\); \} \};/);
  assert.match(cut("function coordState(", "function showCloudCoordError("), /"Enter"/);
  // The chat's own code (from frameQueue to the image limits, which test/chat-replay.test.ts runs on its own) needs
  // nothing of the composer's: showBusy there finds the idle placeholder on the box itself.
  const chatCode = cut("function frameQueue(", "const ALLOWED_IMAGE_TYPES");
  assert.doesNotMatch(chatCode, /\bMAC\b|SEND_KEYS|showAskTarget\(|askKeys|askTo|onkeydown/);
  assert.match(chatCode, /function showBusy\(busy\) \{[^}]*\$\("ask"\)\.placeholder = busy \? ASK_BUSY : \$\("ask"\)\.dataset\.idle \|\| ASK_IDLE;/);

  // The keys, run: Enter sends what is in the box (and adds no line); Shift+Enter, an input method's Enter and any other
  // key are the box's own; an empty box sends nothing.
  const { $ } = fakeDom();
  const sent: any[] = [];
  const ctx: any = {
    $, current: "c1", pendingImages: [], coordOf: () => undefined,
    api: (path: string, body: any) => { sent.push([path, body]); return new Promise(() => {}); },
    growAsk: () => {}, renderThumbs: () => {}, setAskError: () => {}, note: () => {}, loadCoords: () => {},
  };
  runInNewContext(cut("async function ask()", "// Who a message goes to"), ctx);
  const box = $("ask");
  const key = (value: string, key: string, more: object = {}) => {
    box.value = value; sent.length = 0;
    const ev = { key, keyCode: key === "Enter" ? 13 : 65, shiftKey: false, isComposing: false, metaKey: false, ctrlKey: false, prevented: false, preventDefault() { ev.prevented = true; }, ...more };
    box.onkeydown(ev);
    return { prevented: ev.prevented, sent: JSON.parse(JSON.stringify(sent)), left: box.value };
  };
  assert.deepEqual(key("hello", "Enter"), { prevented: true, sent: [["/api/coordinators/c1/ask", { text: "hello" }]], left: "" });
  assert.deepEqual(key("  two\nlines  ", "Enter"), { prevented: true, sent: [["/api/coordinators/c1/ask", { text: "two\nlines" }]], left: "" });
  assert.deepEqual(key("hello", "Enter", { shiftKey: true }), { prevented: false, sent: [], left: "hello" }, "Shift+Enter is a new line");
  assert.deepEqual(key("にほ", "Enter", { isComposing: true }), { prevented: false, sent: [], left: "にほ" }, "an Enter that picks a character");
  assert.deepEqual(key("にほ", "Enter", { keyCode: 229 }), { prevented: false, sent: [], left: "にほ" }, "the same, where isComposing is missing");
  assert.deepEqual(key("", "Enter"), { prevented: true, sent: [], left: "" }, "an empty box sends nothing, and gets no line");
  assert.deepEqual(key(" \n ", "Enter"), { prevented: true, sent: [], left: " \n " });
  assert.deepEqual(key("hello", "a"), { prevented: false, sent: [], left: "hello" });
  assert.equal(key("hello", "Enter", { metaKey: true }).sent.length, 1, "Cmd+Enter still sends");
  assert.equal(key("hello", "Enter", { ctrlKey: true }).sent.length, 1, "Ctrl+Enter still sends");
  ctx.pendingImages = [{ mediaType: "image/png", data: "AAAA", url: "blob:x" }];
  assert.deepEqual(key("", "Enter"), { prevented: true, sent: [["/api/coordinators/c1/ask", { text: "", images: [{ mediaType: "image/png", data: "AAAA" }] }]], left: "" }, "an image alone is sent");
});

test("the boat bar is laid out as the composer: the field across the column, the boat's controls under it, and a square send button at the right", async () => {
  const row = PAGE.slice(PAGE.indexOf('<div id="tellRow">'), PAGE.indexOf("</section>", PAGE.indexOf('<div id="tellRow">')));
  assert.match(row, /^<div id="tellRow">\s*<form class="tell-form" id="tellForm">\s*<input id="tell" placeholder="Message this boat's agent…" disabled>\s*<\/form>\s*<div class="tell-actions">\s*<div class="boat-actions">/, "the field first, alone in its form");
  const actions = row.slice(row.indexOf('<div class="boat-actions">'));
  const at = (id: string) => actions.indexOf(`id="${id}"`);
  assert.ok(at("boatCoord") > 0 && at("boatCoord") < at("netWrap") && at("netWrap") < at("intBtn") && at("intBtn") < at("stopBtn") && at("stopBtn") < at("tellBtn"), "the coordinator, the lock, Interrupt, Stop, then send");
  assert.match(actions, /id="stopBtn"[^>]*>Stop<\/button>\s*<\/div>\s*<button type="submit" form="tellForm" class="primary" id="tellBtn" aria-label="Send" title="Send \(Enter\)" disabled>→<\/button>\s*<\/div>\s*<\/div>\s*$/);
  // The field is the form's one field and the button its submit button, so Enter in the field sends (or does nothing
  // while the button is disabled), as it did when the button was inside the form.
  const form = row.slice(0, row.indexOf("</form>"));
  assert.equal(form.match(/<(?:input|select|textarea|button)\b/g)?.length, 1);
  assert.doesNotMatch(PAGE, /Tell this boat's agent…|>Tell<\/button>/);
  // The layout: the composer's padding and gap; the send button pushed to the right end, wherever the controls wrap.
  assert.match(STYLE, /#tellRow \{ flex:none; display:flex; flex-direction:column; gap:8px; padding:10px 14px 12px; border-top:1px solid var\(--ink\); \}/);
  assert.match(STYLE, /\.tell-form #tell \{ display:block; width:100%; min-width:0; \}/);
  assert.match(STYLE, /\.tell-actions \{ display:flex; align-items:center; gap:10px; min-width:0; \}/);
  assert.match(STYLE, /\.tell-actions #tellBtn \{ margin-left:auto; \}/);
  assert.match(STYLE, /\.boat-actions \{ display:flex; flex-wrap:wrap; gap:8px; align-items:center; flex:0 1 auto; min-width:0; \}/);
  assert.match(STYLE, /#askBtn, #tellBtn \{ flex:none; align-self:center; width:34px; height:30px; padding:0; font-size:15px; line-height:1; \}/);
  assert.match(STYLE, /#tell\.nudge \{ animation:tell-nudge/);
  assert.doesNotMatch(STYLE, /\.row \{|#tellRow \{ flex-wrap/);
  // The script leaves the arrow alone: sending shows on aria-busy, and the label names the boat.
  assert.doesNotMatch(SCRIPT, /\$\("tellBtn"\)\.textContent/);

  // Run: the button is named for the selected boat, disabled with none or one not ready; an empty field nudges; a send
  // marks the button busy and disabled until the boat has it.
  const { $ } = fakeDom();
  const sent: any[] = [];
  let deliver: () => void = () => {};
  const ctx: any = {
    $, boat: null, selected: null, noteShown: "", note: () => {}, loadBoats: async () => {},
    api: (path: string, body: any) => { sent.push([path, { ...body }]); return new Promise((ok) => (deliver = () => ok({ delivered: "now" }))); },
  };
  ctx.selectedBoat = () => ctx.boat;
  runInNewContext(cut("let telling = false", "\nfunction selectedSims(") + cut("async function sendTell()", "function fillBoatNet("), ctx);
  const btn = $("tellBtn");
  const show = () => [btn.disabled, btn.getAttribute("aria-label"), btn.getAttribute("aria-busy"), $("tell").placeholder];
  ctx.fillBoatActions();
  assert.deepEqual(show(), [true, "Send", null, "Select a boat to tell its agent something…"]);
  ctx.boat = { id: "", name: "beta", state: "launching" }; ctx.fillBoatActions();
  assert.deepEqual(show(), [true, "Send to beta", null, "beta is starting; it can be told something once it is ready"]);
  ctx.boat = { id: "bx_1", name: "alpha", state: "ready" }; ctx.selected = "alpha"; ctx.fillBoatActions();
  assert.deepEqual(show(), [false, "Send to alpha", null, "Message alpha's agent…"]);
  const submit = () => { const ev = { prevented: false, preventDefault() { ev.prevented = true; } }; $("tellForm").onsubmit(ev); return ev.prevented; };
  $("tell").value = "  ";
  assert.equal(submit(), true);
  assert.deepEqual([sent.length, $("tell").classList.contains("nudge")], [0, true], "an empty field is nudged, not sent");
  $("tell").value = "run the tests";
  submit();
  assert.deepEqual(sent, [["/api/boats/alpha/tell", { text: "run the tests" }]]);
  assert.deepEqual(show().slice(0, 3), [true, "Send to alpha", "true"]);
  assert.equal($("tell").value, "");
  deliver();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(show(), [false, "Send to alpha", null, "Message alpha's agent…"]);
});

test("the message box grows a line at a time from 3 lines to 8 and then scrolls, taking room from the chat, which stays at its end", () => {
  // Where the browser can, CSS alone: field-sizing between 3 and 8 lines (plus 7+7 padding and 1+1 border).
  assert.match(STYLE, /#ask \{[^}]*padding:7px 10px; line-height:1\.45; min-height:calc\(3lh \+ 16px\); max-height:calc\(8lh \+ 16px\); overflow-y:auto; \}/);
  assert.match(STYLE, /@supports \(field-sizing: content\) \{ #ask \{ field-sizing:content; \} \}/);
  assert.match(SCRIPT, /if \(win\.CSS\?\.supports\?\.\("field-sizing", "content"\)\) return \(\) => \{\};/);
  // Sending and putting the text back after a failure size it too; a chat read to its end stays there as the composer changes.
  const ask = cut("async function ask()", '$("askBtn").onclick');
  assert.match(ask, /\$\("ask"\)\.value = "";\n\s*growAsk\(\);/);
  assert.match(ask, /\$\("ask"\)\.value = text;\n\s*growAsk\(\);/);
  assert.match(SCRIPT, /new ResizeObserver\(\(\) => \{ if \(chatPinned\) \$\("chat"\)\.scrollTop = \$\("chat"\)\.scrollHeight; \}\)\.observe\(\$\("askComposer"\)\);/);

  const make = (supports: boolean) => {
    const frames: (() => void)[] = [];
    const listeners: Record<string, () => void> = {};
    const ta: any = { style: {} as Record<string, string>, scrollTop: 0, content: 34, clientWidth: 300, addEventListener: (t: string, fn: () => void) => void (listeners[t] = fn) };
    // Its scrollHeight is its content at "auto" (padding included), as a browser measures it.
    Object.defineProperty(ta, "scrollHeight", { get: () => ta.content });
    const chat: any = { scrollTop: 900, clientHeight: 100, scrollHeight: 1000 };
    const win: any = {
      CSS: { supports: (p: string, v: string) => supports && p === "field-sizing" && v === "content" },
      requestAnimationFrame: (fn: () => void) => frames.push(fn),
      getComputedStyle: () => ({ lineHeight: "20px", paddingTop: "7px", paddingBottom: "7px", borderTopWidth: "1px", borderBottomWidth: "1px" }),
    };
    const ctx: any = { ta, chat, win };
    runInNewContext(cut("function autoGrow(", "const growAsk") + "\nthis.grow = autoGrow(ta, chat, win);", ctx);
    const run = () => { const fs = frames.splice(0); for (const f of fs) f(); return fs.length; };
    return { ta, chat, frames, listeners, run, grow: ctx.grow as () => void };
  };
  // CSS sizes it: no listener, no frame, nothing measured.
  const css = make(true);
  css.grow();
  assert.deepEqual([Object.keys(css.listeners), css.frames.length, css.ta.style.height], [[], 0, undefined]);

  // Elsewhere: keystrokes only ask for a frame; one measure per frame, however many keys came in it.
  const js = make(false);
  for (let i = 0; i < 5; i++) js.listeners.input();
  assert.equal(js.ta.style.height, undefined, "measured in the keystroke");
  assert.equal(js.frames.length, 1);
  js.ta.content = 5 * 20 + 14;
  assert.equal(js.run(), 1);
  assert.equal(js.ta.style.height, "116px", "five lines");
  js.listeners.input(); js.ta.content = 30 * 20 + 14; js.run();
  assert.equal(js.ta.style.height, "176px", "no taller than eight lines; past that it scrolls inside");
  js.ta.content = 34; js.grow(); js.run();
  assert.equal(js.ta.style.height, "76px", "back to three lines once sent or cleared");
  // A chat at its end is kept there; one scrolled up is left where it was.
  js.chat.scrollTop = 900; js.listeners.input(); js.run();
  assert.equal(js.chat.scrollTop, 1000, "scrolled to the end");
  js.chat.scrollTop = 200; js.listeners.input(); js.run();
  assert.equal(js.chat.scrollTop, 200);
});
