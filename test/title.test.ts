// The browser tab is the home box's name (RYS-10321): on a cloud home box every page's title starts with the
// box's name ("zach-home", "zach-home — Sign in", "zach-home" on the tree, "zach-home — Style sheet"), HTML-escaped;
// run locally with no box name, the pages keep their own ("Flotilla", "Work tree"). The logo lockup stays as it is.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Sandbox } from "../src/boat.ts";
import { CLOUD_LABEL, CLOUD_NAME_ENV, CLOUD_NAME_LABEL, cloudEnvContent, cloudNameLine, homeBoxName } from "../src/cloud.ts";
import { defaultConfig } from "../src/config.ts";
import { lockupHtml } from "../src/style.ts";
import { LOCAL_TITLES, escapeHtml, pageTitle, treeTitle, withTitle } from "../src/title.ts";
import { buildTree, treeHtml, type Tree } from "../src/tree.ts";
import { serveUi } from "../src/ui/server.ts";

const TOKEN = "title-test-token-0123456789";
const titleOf = (page: string): string => {
  const all = [...page.matchAll(/<title>([^<]*)<\/title>/g)];
  assert.equal(all.length, 1, "a page has one title");
  return all[0][1];
};

/** Every page the server sends, by what it is called, with the tree's data as `/api/tree` gives it. */
async function pages(opts: { box?: string | Promise<string | undefined> }) {
  const open = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {}, ...opts });
  const locked = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {}, authToken: TOKEN, ...opts });
  try {
    const get = async (base: string, path: string, status = 200) => {
      const res = await fetch(new URL(path, base));
      assert.equal(res.status, status, path);
      return res.text();
    };
    return {
      board: await get(open.url, "/"),
      tree: await get(open.url, "/tree"),
      style: await get(open.url, "/style"),
      signIn: await get(locked.url, "/", 401),
      treeSignIn: await get(locked.url, "/tree", 401),
      api: (await (await fetch(new URL("/api/tree", open.url))).json()) as Tree,
    };
  } finally {
    await open.close();
    await locked.close();
  }
}

test("on a cloud home box every page's tab starts with the box's name; the lockup stays as it is", async () => {
  const p = await pages({ box: "zach-home" });
  assert.equal(titleOf(p.board), "zach-home");
  assert.equal(titleOf(p.signIn), "zach-home — Sign in");
  assert.equal(titleOf(p.treeSignIn), "zach-home — Sign in");
  assert.equal(titleOf(p.tree), "zach-home");
  assert.equal(titleOf(p.style), "zach-home — Style sheet");
  // The tree's data names the box, so the page's script titles the tab with it as the tree changes.
  assert.equal(p.api.meta.box, "zach-home");
  // The top of each page is the lockup, as before; the box's name is the tab's, not the page's heading.
  for (const page of [p.board, p.signIn, p.tree, p.style]) assert.ok(page.includes(lockupHtml()));
  assert.match(p.board, /<h1><span class="lockup">/);
  assert.match(p.style, /<h1>Flotilla style sheet<\/h1>/, "the style sheet keeps its name: it is Flotilla's, on any box");
});

test("run locally with no box name, the pages keep their own titles", async () => {
  const p = await pages({});
  assert.equal(titleOf(p.board), "Flotilla");
  assert.equal(titleOf(p.signIn), "Flotilla — Sign in");
  assert.equal(titleOf(p.tree), "Work tree");
  assert.equal(titleOf(p.style), "Flotilla style sheet");
  assert.equal(p.api.meta.box, undefined);
  assert.equal("box" in p.api.meta, false);
  assert.deepEqual(
    Object.fromEntries((Object.keys(LOCAL_TITLES) as (keyof typeof LOCAL_TITLES)[]).map((k) => [k, pageTitle(k)])),
    { board: "Flotilla", signIn: "Flotilla — Sign in", tree: "Work tree", style: "Flotilla style sheet" },
  );
  // A blank name is no name.
  assert.equal(pageTitle("board", "  "), "Flotilla");
  assert.equal(treeTitle(undefined, ""), "Work tree");
});

test("a box name found after the page starts (asked of Boat) titles the pages from then on", async () => {
  let name: (n: string | undefined) => void = () => {};
  const box = new Promise<string | undefined>((r) => (name = r));
  const ui = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {}, box });
  try {
    const title = async () => titleOf(await (await fetch(new URL("/", ui.url))).text());
    assert.equal(await title(), "Flotilla", "until the name is known, the page is titled as run locally");
    name("zach-home");
    await box;
    assert.equal(await title(), "zach-home");
  } finally {
    await ui.close();
  }
  // A name that cannot be read leaves the titles as they are.
  const failed = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {}, box: Promise.reject(new Error("no Boat")) });
  try {
    await new Promise((r) => setImmediate(r));
    assert.equal(titleOf(await (await fetch(new URL("/", failed.url))).text()), "Flotilla");
  } finally {
    await failed.close();
  }
});

test("the box's name is HTML-escaped in every title", async () => {
  const evil = `</title><script>alert("x")</script>&'`;
  const escaped = "&lt;/title&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;";
  assert.equal(escapeHtml(evil), escaped);
  const p = await pages({ box: evil });
  assert.equal(titleOf(p.board), escaped);
  assert.equal(titleOf(p.signIn), `${escaped} — Sign in`);
  assert.equal(titleOf(p.tree), escaped);
  assert.equal(titleOf(p.style), `${escaped} — Style sheet`);
  for (const page of [p.board, p.signIn, p.tree, p.style]) assert.ok(!page.includes("<script>alert"), "the name never becomes markup");
  // withTitle puts the title in place of the page's own, and only there.
  assert.equal(withTitle("<head><title>Flotilla</title></head><p><title>x</title></p>", "a & b"), "<head><title>a &amp; b</title></head><p><title>x</title></p>");
});

test("a saved tree (`flotilla tree --html`) is titled as its page titles it: after the box it is from, with its goal", () => {
  const tree = buildTree({ coordinators: [{ id: "c1", name: "Ada", goal: { text: "Ship <the> README" }, createdAt: 1 }], boats: [], items: [], box: "zach-home" });
  assert.equal(tree.meta.box, "zach-home");
  assert.equal(titleOf(treeHtml(tree)), "zach-home");
  // From a page run locally: no box.
  const local = buildTree({ coordinators: [], boats: [], items: [] });
  assert.equal(local.meta.box, undefined);
  assert.equal(titleOf(treeHtml(local)), "Work tree");
  assert.equal(titleOf(treeHtml()), "Work tree");
  assert.equal(titleOf(treeHtml(undefined, "zach-home")), "zach-home");
  assert.equal(treeTitle("Work tree", "zach-home"), "zach-home");
  assert.equal(treeTitle("Ship it"), "Work tree: Ship it");
  // A secret in a goal is redacted before it is put in the title.
  const secret = "ghp_" + "a".repeat(36);
  const leaky = { ...tree, meta: { ...tree.meta, h1: `Use ${secret}` } };
  assert.ok(!titleOf(treeHtml(leaky)).includes(secret));
  // The page's script titles the tab the same way as the tree changes.
  const page = treeHtml();
  assert.match(page, /var box = str\(meta\.box\)\.trim\(\);\n\s*document\.title = box \|\| \(D\.h1 === DATA\.h1 \? "Work tree" : "Work tree: " \+ D\.h1\);/);
});

test("the server knows it runs on a home box, and the box's name, from the box's cloud.env, else from its Boat label", async () => {
  const asked: string[] = [];
  const boat = (labels: Record<string, string> | Error) => ({
    get: async (id: string): Promise<Sandbox> => {
      asked.push(id);
      if (labels instanceof Error) throw labels;
      return { id, name: "flotilla-zach-home", state: "running", labels } as Sandbox;
    },
  });
  const home = { [CLOUD_LABEL]: "1", [CLOUD_NAME_LABEL]: "zach-home" };
  // Run locally: no name, and Boat is not asked, whatever else the environment holds.
  assert.equal(await homeBoxName({}, boat(home)), undefined);
  assert.equal(await homeBoxName({ [CLOUD_NAME_ENV]: "zach-home", BOAT_ID: "bx_1" }, boat(home)), undefined);
  assert.deepEqual(asked, []);
  // On a home box: the name its cloud.env gives.
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", [CLOUD_NAME_ENV]: "zach-home" }, boat(home)), "zach-home");
  assert.deepEqual(asked, []);
  // A box whose cloud.env does not name it yet asks Boat for its own label.
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", BOAT_ID: "bx_zach" }, boat(home)), "zach-home");
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", [CLOUD_NAME_ENV]: "Not A Name!", BOX_ID: "bx_zach" }, boat(home)), "zach-home");
  assert.deepEqual(asked, ["bx_zach", "bx_zach"]);
  // ...and stays unnamed when Boat cannot say, the sandbox is no home box, or its label is no home box name.
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", BOAT_ID: "bx_zach" }, boat(new Error("403"))), undefined);
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", BOAT_ID: "bx_zach" }, boat({ [CLOUD_NAME_LABEL]: "zach-home" })), undefined);
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", BOAT_ID: "bx_zach" }, boat({ ...home, [CLOUD_NAME_LABEL]: "<b>" })), undefined);
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", BOAT_ID: "../admin" }, boat(home)), undefined);
  assert.equal(await homeBoxName({ FLOTILLA_CLOUD_HOME: "1", BOAT_ID: "bx_zach" }), undefined);

  // `cloud up` writes the name in the box's cloud.env, beside what says it is a home box.
  const env = cloudEnvContent({ port: 4517, publicOrigin: "https://bx-4517.on.boat.dev", name: "zach-home" });
  assert.deepEqual(env.split("\n").slice(-2), ["export FLOTILLA_CLOUD_HOME=1", "export FLOTILLA_CLOUD_NAME=zach-home"]);
  assert.equal(cloudNameLine("zach-home"), "export FLOTILLA_CLOUD_NAME=zach-home");
  assert.equal(cloudNameLine("x'; rm -rf ~"), undefined, "only a name `cloud up` takes goes in a shell file");
  assert.doesNotMatch(cloudEnvContent({ port: 4517, publicOrigin: "https://x" }), /FLOTILLA_CLOUD_NAME/);
});

test("on a home box the tree's heading is the box's name; locally it stays the goals", () => {
  const page = readFileSync(new URL("../src/ui/tree.html", import.meta.url), "utf8");
  assert.match(page, /box: str\(D\.box\)\.trim\(\),/);
  assert.match(page, /document\.getElementById\("h1"\)\.textContent = D\.box \|\| D\.h1;/);
  assert.match(page, /var D = \{ h1: meta\.h1 \|\| DATA\.h1, box: meta\.box,/);
});

test("the tree says so when it has nothing to draw, and how to show hidden work", () => {
  const page = readFileSync(new URL("../src/ui/tree.html", import.meta.url), "utf8");
  assert.match(page, /if \(!tops\.length\) \{ holder\.appendChild\(emptyState\(D\.tops\.length > 0\)\); return; \}/);
  assert.match(page, /Untick Hide met goals to see met goals\./);
  assert.match(page, /Tick Show finished work to see finished work\./);
});

test("the board links to the work tree, the live tree links back, and a saved tree has no board link", async () => {
  const p = await pages({ box: "zach-home" });
  assert.match(p.board, /<a class="pagelink" id="treeLink" href="\/tree"/);
  assert.match(p.tree, /<a class="pagelink" id="boardLink" href="\/"/);
  const saved = treeHtml(buildTree({ coordinators: [], boats: [], items: [] } as any));
  assert.doesNotMatch(saved, /id="boardLink"/);
  assert.doesNotMatch(saved, /<!-- boardlink -->/);
});
