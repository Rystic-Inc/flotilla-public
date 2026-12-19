import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { forgetSecrets, rememberSecret } from "../src/redact.ts";
import { runInNewContext } from "node:vm";
import { buildTree, treeHtml, treeText, treeTops, type Tree, type TreeBoat, type TreeItem } from "../src/tree.ts";
import { WorkStore, type WorkItem } from "../src/work.ts";

let seq = 0;
function item(over: Partial<WorkItem> & { title: string }): WorkItem {
  seq++;
  return {
    id: `w${String(seq).padStart(6, "0")}`,
    coordinator: "c1",
    group: "Wave 1",
    state: "left",
    boats: [],
    history: [{ at: 1000, to: "left", by: "c1", why: "planned" }],
    createdAt: 1000 + seq,
    updatedAt: 1000 + seq,
    ...over,
  };
}
const coord = { id: "c1", name: "Ada", busy: false, goal: { text: "Checkout live", setAt: 500 }, createdAt: 1 };
const items = (t: Tree, owner = 0): TreeItem[] => t.owners[owner].branches.flatMap((b) => b.items);
const byL = (t: Tree, l: string): TreeItem => {
  // A work item before a row of the same name that is not one (a merged pull request's or a boat's).
  const all = t.owners.flatMap((o) => o.branches.flatMap((b) => b.items)).filter((i) => i.l === l);
  const found = all.find((i) => i.id) ?? all[0];
  assert.ok(found, `no item ${l}`);
  return found;
};

test("each state's right box comes from the display rules' table", () => {
  const pr = (number: number, state: "open" | "merged" | "closed", more = {}) => ({ url: `https://github.com/o/r/pull/${number}`, repo: "o/r", number, state, ...more });
  const tree = buildTree({
    coordinators: [coord],
    boats: [
      { name: "b-run", state: "running", coordinator: "c1", item: "w-run", glance: { working: true } },
      { name: "b-idle", state: "idle", coordinator: "c1", item: "w-idle", glance: { working: false } },
      { name: "b-fail", state: "failed", coordinator: "c1", item: "w-fail" },
      { name: "b-pr", state: "running", coordinator: "c1", item: "w-pr", glance: { working: true } },
    ],
    items: [
      { ...item({ title: "Merged one", state: "done", pr: pr(1, "merged") }) },
      { ...item({ title: "Closed one", state: "done", pr: pr(2, "closed") }) },
      { ...item({ title: "Running", state: "now" }), id: "w-run" },
      { ...item({ title: "Idle", state: "now", boats: ["b-idle"] }), id: "w-idle" },
      { ...item({ title: "Failed", state: "now", boats: ["b-fail"] }), id: "w-fail" },
      { ...item({ title: "Gone", state: "now", boats: ["b-old"] }) },
      { ...item({ title: "No boat", state: "now" }) },
      { ...item({ title: "Checking", state: "now", pr: pr(3, "open", { checks: "pending" }) }), id: "w-pr" },
      { ...item({ title: "Failing", state: "now", pr: pr(4, "open", { checks: "failing" }) }) },
      { ...item({ title: "Green", state: "now", pr: pr(5, "open", { checks: "green" }) }) },
      { ...item({ title: "Drafted", state: "now", pr: pr(6, "open", { draft: true, checks: "green" }) }) },
      { ...item({ title: "Review me", state: "you", pr: pr(7, "open"), history: [{ at: 1, to: "you", by: "flotilla", why: "merge #7 when happy" }] }) },
      { ...item({ title: "Decide", state: "you" }) },
      { ...item({ title: "Later", state: "left" }) },
    ],
  });
  const want: Record<string, [string, string, string]> = {
    "Merged one": ["✓ #1 merged", "agent", "done"],
    "Closed one": ["✓ done", "agent", "done"],
    Running: ["running", "run", "now"],
    Idle: ["blocked: boat idle", "none", "now"],
    Failed: ["blocked: boat failed", "fail", "now"],
    Gone: ["blocked: boat gone", "none", "now"],
    "No boat": ["blocked: no boat", "none", "now"],
    Checking: ["#3 checks", "run", "now"],
    Failing: ["#4 failing", "fail", "now"],
    Green: ["#5 green", "none", "now"],
    Drafted: ["#6 draft", "none", "now"],
    "Review me": ["your yes", "wait", "you"],
    Decide: ["your hands", "wait", "you"],
    Later: ["not started", "future", "left"],
  };
  for (const [l, [r, rc, s]] of Object.entries(want)) {
    const it = byL(tree, l);
    assert.deepEqual([it.r, it.rc, it.s], [r, rc, s], l);
  }
  assert.equal(byL(tree, "Later").lc, "future");
  assert.equal(byL(tree, "Decide").lc, "wait");
  assert.equal(byL(tree, "Running").lc, "agent", "a coordinator's own item is the agent's");
  assert.match(byL(tree, "Closed one").t, /#2 closed, not merged/, "the hover says a done item's pull request was closed unmerged");
  assert.match(treeText(tree), /✓ done\s+Closed one \(pull request #2 closed, not merged\)/, "the outline says so too");
  assert.match(treeText(tree), /✓ #1 merged\s+Merged one\n/, "a pull request the box shows is not repeated");
  assert.match(tree.meta.note, /Review me: merge #7 when happy/);
  assert.match(tree.meta.note, /Decide: /);
  // The header's "Needs you" list: one line per waiting item, starting with what to do.
  assert.deepEqual(tree.meta.needs, ["Approve #7: Review me", "Decide: how Decide goes on"]);
  assert.match(treeText(tree), /\nNeeds you:\n {2}1\. Approve #7: Review me\n {2}2\. Decide: how Decide goes on\n$/, "the outline ends with the same list");
  assert.equal(tree.owners[0].cls, "run", "a coordinator with a boat working runs");
});

test("an owner has its goal, its branches, and the goal last under Left", () => {
  const tree = buildTree({
    coordinators: [coord, { id: "c2", name: "Grace", createdAt: 2 }],
    boats: [],
    items: [
      item({ title: "Webhook", group: "Payments", state: "done", pr: { url: "u", repo: "o/r", number: 9, state: "merged" } }),
      item({ title: "Refunds page", group: "Payments", state: "left" }),
      item({ title: "Docs", coordinator: "c2", group: "Docs", state: "you", history: [{ at: 1, to: "you", by: "person" }] }),
      item({ title: "By hand", coordinator: undefined, group: "Misc", state: "now" }),
    ],
  });
  assert.deepEqual(tree.owners.map((o) => o.label), ["Ada", "Grace", "By hand"]);
  const [ada, grace, hand] = tree.owners;
  assert.deepEqual(ada.goals, [{ label: "Checkout live", cls: "goal", title: ada.goals[0].title }]);
  assert.deepEqual(ada.branches.map((b) => [b.label, b.goal]), [["Payments", "Checkout live"], ["Goal", "Checkout live"]]);
  assert.deepEqual(ada.branches.at(-1)!.items, [{ l: "Checkout live", r: "not started", t: "Goal: Checkout live", lc: "future", rc: "future", s: "left" }]);
  assert.deepEqual(grace.goals, [], "a coordinator with no goal skips the goal column");
  assert.equal(grace.cls, "wait", "a coordinator stopped on you waits");
  assert.equal(items(tree, 2)[0].lc, "person", "an item no coordinator owns is the person's");
  assert.equal(hand.id, "by-hand");
  assert.deepEqual(
    tree.meta.counts.map((c) => [c.label, c.n]),
    [["goals met", "0/1"], ["items done", "1/4"], ["chats running", "0"], ["pull requests open", "0"], ["waiting on you", "1"]],
  );

  const met = buildTree({ coordinators: [{ ...coord, goal: { text: "Checkout live", met: true, setAt: 1, metAt: 2 } }], boats: [], items: [] });
  assert.equal(met.owners[0].goals[0].cls, "goalmet");
  assert.deepEqual(met.owners[0].branches[0].items.map((i) => [i.s, i.r]), [["done", "✓ done"]]);
  assert.equal(met.meta.counts[0].n, "1/1");
  assert.equal(met.meta.note, "Nothing waits on you.");
  assert.deepEqual(met.meta.needs, []);
  assert.match(treeText(met), /\nNothing needs you\.\n$/);
  assert.equal(met.meta.h1, "Checkout live", "the heading is the goal");
});

test("a boat no work item names shows as its own item, and coordinator sandboxes do not show", () => {
  const boats: TreeBoat[] = [
    { name: "stray-boat", state: "running", coordinator: "c1", glance: { working: true } },
    { name: "hand-boat", state: "stopped" },
    { name: "ada-home", state: "running", role: "coordinator" },
  ];
  const tree = buildTree({ coordinators: [coord], boats, items: [] });
  const ada = tree.owners.find((o) => o.label === "Ada")!;
  assert.equal(ada.branches[0].label, "Found on the way");
  assert.deepEqual([ada.branches[0].items[0].l, ada.branches[0].items[0].r, ada.branches[0].items[0].rc], ["stray-boat", "running", "run"]);
  assert.deepEqual(items(tree, 1).map((i) => [i.l, i.s]), [["hand-boat", "done"]]);
  assert.ok(!JSON.stringify(tree).includes("ada-home"));
  assert.equal(tree.meta.counts.find((c) => c.label === "chats running")!.n, "1");
});

test("names are cut to the page's columns, and the whole name stays in the hover", () => {
  const tree = buildTree({
    coordinators: [{ ...coord, goal: { text: "A goal far longer than thirty-four characters" } }],
    boats: [],
    items: [item({ title: "A very long work item title, longer than its column and longer than eighty characters", group: "A branch name that is long enough to cut, being longer than eighty characters in all", state: "now" })],
  });
  const it = items(tree)[0];
  assert.ok(it.l.length <= 80 && it.l.endsWith("…"), it.l);
  assert.ok(tree.owners[0].branches[0].label.length <= 80);
  assert.ok(tree.owners[0].goals[0].label.length <= 34);
  assert.match(it.t, /^A very long work item title, longer than its column and longer than eighty characters\n/);
});

test("secrets are redacted from the tree and from the saved page", () => {
  rememberSecret("TREE_TEST_TOKEN", "sk-tree-secret-0123456789");
  try {
    const tree = buildTree({ coordinators: [coord], boats: [], items: [item({ title: "Leak sk-tree-secret-0123456789", notes: "key sk-tree-secret-0123456789", state: "now" })] });
    assert.ok(!JSON.stringify(tree).includes("sk-tree-secret-0123456789"));
    assert.ok(!treeHtml(tree).includes("sk-tree-secret-0123456789"));
  } finally {
    forgetSecrets();
  }
});

test("a secret is redacted before a name is cut to its column", () => {
  rememberSecret("TREE_CUT_TOKEN", "supersecretvalue123");
  try {
    const tree = buildTree({
      coordinators: [{ ...coord, goal: { text: "supersecretvalue123 shipped" } }],
      boats: [],
      items: [item({ title: "supersecretvalue123 and more", group: "supersecretvalue123 group", state: "now" })],
    });
    const out = JSON.stringify(tree) + treeHtml(tree);
    assert.ok(!out.includes("supersecr"), "no part of the secret survives the cut");
  } finally {
    forgetSecrets();
  }
});

test("a boat that is only launching runs nothing", () => {
  const tree = buildTree({
    coordinators: [coord],
    boats: [
      { name: "starting", state: "launching", coordinator: "c1", item: "w-start" },
      { name: "loose", state: "launching", coordinator: "c1" },
    ],
    items: [{ ...item({ title: "Starting", state: "now" }), id: "w-start" }],
  });
  for (const it of items(tree)) assert.notEqual(it.rc, "run", it.l);
  assert.equal(byL(tree, "Starting").r, "blocked: boat starting");
  assert.equal(tree.meta.counts.find((c) => c.label === "chats running")!.n, "0");
  assert.equal(tree.owners[0].cls, "agent");
});

test("a working boat whose label names a removed item still shows on the item that lists it", () => {
  const tree = buildTree({
    coordinators: [coord],
    boats: [{ name: "a", state: "running", coordinator: "c1", item: "wremoved", glance: { working: true } }],
    items: [item({ title: "Lists a", state: "now", boats: ["a"] })],
  });
  assert.deepEqual([byL(tree, "Lists a").r, byL(tree, "Lists a").rc], ["running", "run"]);
  assert.equal(tree.meta.counts.find((c) => c.label === "chats running")!.n, "1");
});

test("one pull request sits on one item, and two long groups stay two branches", () => {
  const pr = { url: "https://github.com/o/r/pull/5", repo: "o/r", number: 5, state: "merged" as const };
  const tree = buildTree({
    coordinators: [coord],
    boats: [],
    items: [
      item({ title: "First fix", group: "Wave 1 checkout A", state: "done", pr }),
      item({ title: "Second fix", group: "Wave 1 checkout B", state: "done", pr }),
    ],
  });
  const all = JSON.stringify(tree.owners);
  assert.equal(byL(tree, "First fix").r, "✓ #5 merged");
  assert.equal(byL(tree, "Second fix").r, "✓ done");
  assert.ok(!byL(tree, "Second fix").t.includes("#5"), "the other item does not name the pull request");
  assert.match(byL(tree, "Second fix").t, /shown on First fix/);
  assert.equal(all.split("#5").length - 1, 2, "#5 appears on one item: its box and its hover");
  assert.deepEqual(tree.owners[0].branches.map((b) => b.title), ["Wave 1 checkout A", "Wave 1 checkout B", "Goal: Checkout live"]);
});

test("an item's other pull requests go in its hover, and a boat still working on a done item runs beside it", () => {
  const pr = (number: number, state: "open" | "merged" | "closed") => ({ url: `https://github.com/o/r/pull/${number}`, repo: "o/r", number, state });
  const tree = buildTree({
    coordinators: [coord],
    boats: [
      { name: "wordcount", state: "running", coordinator: "c1", item: "w-wc", glance: { working: true } },
      { name: "slugify", state: "running", coordinator: "c1", item: "w-sl", glance: { working: true } },
    ],
    items: [
      { ...item({ title: "Word count", state: "now", pr: pr(12, "open"), prs: [pr(11, "merged"), pr(12, "open")] }), id: "w-wc" },
      { ...item({ title: "Slugify", state: "done", pr: pr(10, "merged") }), id: "w-sl" },
    ],
  });
  const wc = byL(tree, "Word count");
  assert.deepEqual([wc.r, wc.rc], ["#12 green", "run"]);
  assert.ok(!/#11\b/.test(wc.t), "the merged pull request is named on its own row only");
  const merged11 = tree.owners[0].branches.flatMap((b) => b.items).filter((i) => /#11\b/.test(`${i.r}\n${i.t}`));
  assert.deepEqual(merged11.map((i) => [i.s, i.r, i.id]), [["done", "✓ #11 merged", undefined]]);
  assert.equal(byL(tree, "Slugify").s, "done");
  const beside = byL(tree, "slugify");
  assert.deepEqual([beside.s, beside.r, beside.rc], ["now", "running", "run"]);
  assert.equal(tree.meta.counts.find((c) => c.label === "items done")!.n, "1/2", "the running row is not an item");
  assert.match(treeText(tree), /#12 green\s+Word count \(a follow-up to work that already merged\)/);
  assert.match(treeText(tree), /✓ #11 merged\s+Word count\n/);
});

test("the goal's end step is the coordinator's Goal work item when it has one, drawn once and last", () => {
  const tree = buildTree({
    coordinators: [{ ...coord, goal: { text: "Words shipped" } }],
    boats: [],
    items: [
      item({ title: "Words shipped", group: "Goal", goal: "Words shipped", state: "left" }),
      item({ title: "Slugify", group: "Words", state: "done", pr: { url: "u", repo: "o/r", number: 1, state: "merged" } }),
    ],
  });
  const ada = tree.owners[0];
  assert.deepEqual(ada.branches.map((b) => b.label), ["Words", "Goal"]);
  assert.equal(ada.branches.at(-1)!.items.length, 1, "no stand-in beside the real item");
  assert.equal(ada.branches.at(-1)!.items[0].id !== undefined, true);
  assert.equal(treeText(tree).match(/Words shipped$/gm)!.length, 2, "heading and the one end step");
  assert.equal(tree.meta.counts.find((c) => c.label === "items done")!.n, "1/1", "the end step counts as the goal, not an item");
  assert.equal(tree.meta.counts[0].n, "0/1");
});

test("an item whose pull requests all closed unmerged asks the person to redo or drop it", () => {
  const closed = (number: number) => ({ url: `https://github.com/o/r/pull/${number}`, repo: "o/r", number, state: "closed" as const });
  const tree = buildTree({ coordinators: [coord], boats: [], items: [item({ title: "Slugify", state: "you", pr: closed(42), prs: [closed(41), closed(42)] })] });
  const it = byL(tree, "Slugify");
  assert.deepEqual([it.r, it.rc], ["your hands", "wait"]);
  assert.match(tree.meta.note, /Slugify: pull requests #41, #42 closed without merging: redo the work or drop it/);
  assert.deepEqual(tree.meta.needs, ["Redo or drop #41, #42: Slugify (closed without merging)"]);
  assert.match(it.t, /#42 closed, not merged/);
  const text = treeText(tree);
  assert.ok(!/#4[12] merged/.test(text) && !/^ *Done$/m.test(text), "nothing reads as merged or finished");
  assert.match(text, /Finished, merged: no pull requests/);
});

test("a merged pull request of an item that goes on is listed under Done and among the merged ones", () => {
  const pr = (number: number, state: "open" | "merged" | "closed") => ({ url: `https://github.com/o/r/pull/${number}`, repo: "o/r", number, state });
  const tree = buildTree({
    coordinators: [coord],
    boats: [],
    items: [
      item({ title: "Word count", state: "you", pr: pr(56, "open"), prs: [pr(53, "merged"), pr(54, "closed"), pr(56, "open")] }),
      item({ title: "Slugify", state: "done", pr: pr(52, "merged") }),
    ],
  });
  const text = treeText(tree);
  const done = text.split(/^ *Now$|^ *On you$/m)[0];
  assert.ok(done.length < text.length, "the outline has a Now or On you section after Done");
  // a merged pull request is finished work in its own right, on its own done row.
  assert.match(done, /✓ #53 merged\s+Word count\n/);
  assert.match(done, /✓ #52 merged\s+Slugify/);
  assert.match(text, /Finished, merged: pull request #52 \(Slugify\), pull request #53 \(Word count\)/);
  const wc = byL(tree, "Word count");
  assert.equal(wc.s, "you", "the work item itself sits in one place");
  assert.ok(!/#53\b/.test(wc.t) && /#54 closed, not merged/.test(wc.t), "it names its closed pull request, not the merged one");
  assert.match(tree.meta.note, /Word count: #56 is a follow-up to work that already merged, open for your review/);
  assert.ok(!/#53\b/.test(tree.meta.note));
  assert.deepEqual(tree.meta.needs, ["Approve #56: Word count (follow-up to merged work)"]);

  const three = buildTree({
    coordinators: [coord],
    boats: [],
    items: [item({ title: "Many", state: "you", pr: pr(86, "open"), prs: [pr(82, "open"), pr(84, "open"), pr(86, "open")] }), item({ title: "Same", state: "you", pr: pr(86, "open") })],
  });
  assert.equal(three.meta.counts.find((c) => c.label === "pull requests open")!.n, "3", "every open pull request counts once");
});

test("the saved page carries the tree, and no title can close its script", () => {
  const tree = buildTree({ coordinators: [coord], boats: [], items: [item({ title: "</script><b>x", state: "left" })] });
  const html = treeHtml(tree);
  assert.ok(!html.includes("</script><b>"));
  const baked = /var BAKED = (.*);\n/.exec(html);
  assert.ok(baked, "the tree is baked in");
  const back = JSON.parse(baked[1]);
  assert.equal(back.owners[0].label, "Ada");
  assert.ok(Date.parse(back.madeAt) > 0);
  assert.ok(!html.includes("window.claude"), "the page reads no Artifact database");
  assert.match(treeHtml(), /var BAKED = null;/, "the live page has nothing baked in");
});

test("the page serves /api/tree, /tree, and a stream that sends the tree on connect and on change", async () => {
  const { serveUi } = await import("../src/ui/server.ts");
  const { defaultConfig } = await import("../src/config.ts");
  const store = new WorkStore(join(mkdtempSync(join(tmpdir(), "flotilla-tree-")), "work.json"));
  store.add([{ title: "First", group: "Wave 1" }]);
  const ui = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {}, work: store, catalog: async () => ({}) as any, treeTickMs: 50 });
  const ac = new AbortController();
  try {
    const json = (await (await fetch(ui.url + "/api/tree")).json()) as Tree;
    assert.deepEqual(json.owners.map((o) => o.label), ["By hand"]);
    const page = await fetch(ui.url + "/tree");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /new EventSource\("\/api\/tree\/stream"\)/);

    const res = await fetch(ui.url + "/api/tree/stream", { signal: ac.signal });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body!.getReader();
    let buf = "";
    const next = async (): Promise<Tree> => {
      for (;;) {
        const m = /data: (.*)\n\n/.exec(buf);
        if (m) {
          buf = buf.slice(m.index + m[0].length);
          const msg = JSON.parse(m[1]);
          // When the tree last changed, for the page's "Updated ... ago".
          assert.ok(Date.parse(msg.changedAt) > 0, "each push says when the tree changed");
          return msg.tree;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buf += new TextDecoder().decode(value);
      }
    };
    const first = await next();
    assert.deepEqual(items(first).map((i) => i.l), ["First"]);
    store.add([{ title: "Second", group: "Wave 1", state: "now" }]);
    const second = await next();
    // Within a branch, items run Done, Now, On you, Left.
    assert.deepEqual(items(second).map((i) => [i.l, i.s]), [["Second", "now"], ["First", "left"]]);
  } finally {
    ac.abort();
    await ui.close();
  }
});

// Person → Goal → Agent (DISPLAY-RULES.md, Columns): three coordinators serve one goal, one serves another,
// and one has none. Created in the order Ada, Grace, Lin, Mae, Ned.
const fleetWithGoals = (over: { met?: Record<string, boolean>; items?: WorkItem[] } = {}) => {
  const c = (id: string, name: string, createdAt: number, goal?: string) => ({
    id,
    name,
    createdAt,
    goal: goal ? { text: goal, setAt: 500 + createdAt, ...(over.met?.[id] ? { met: true, metAt: 900 + createdAt } : {}) } : null,
  });
  return buildTree({
    coordinators: [c("c1", "Ada", 1, "Checkout live"), c("c2", "Grace", 2), c("c3", "Lin", 3, "checkout live"), c("c4", "Mae", 4, "Docs site live"), c("c5", "Ned", 5, "Checkout live")],
    boats: [{ name: "cart-boat", state: "running", coordinator: "c5", item: "w-cart", glance: { working: true } }],
    items: over.items ?? [
      item({ title: "Webhook", group: "Payments", state: "done", pr: { url: "https://github.com/o/r/pull/9", repo: "o/r", number: 9, state: "merged" } }),
      item({ title: "Refunds page", group: "Payments", state: "left" }),
      item({ title: "Docs typo", coordinator: "c2", group: "Misc", state: "now" }),
      item({ title: "Docs nav", coordinator: "c4", group: "Docs", state: "now" }),
      { ...item({ title: "Cart API", coordinator: "c5", group: "Cart", state: "now" }), id: "w-cart" },
    ],
  });
};

test("agents that serve one goal sit together under it, and an agent with no goal stands alone", () => {
  const tree = fleetWithGoals();
  // Each goal's agents one after another, where its first agent stands; Grace, with no goal, keeps her place.
  assert.deepEqual(tree.owners.map((o) => [o.label, o.order]), [["Ada", 0], ["Lin", 1], ["Ned", 2], ["Grace", 3], ["Mae", 4]]);
  const [ada, lin, ned, grace, mae] = tree.owners;
  // One goal, whatever its case: every agent of it carries the same box, in the first agent's words.
  for (const o of [lin, ned]) assert.deepEqual(o.goals, ada.goals, o.label);
  assert.equal(ada.goals[0].label, "Checkout live");
  assert.equal(ada.goals[0].cls, "goal");
  assert.match(ada.goals[0].title, /^Goal: Checkout live\nNot met yet\nServed by 3 coordinators: Ada, Lin, Ned\n/);
  assert.deepEqual(grace.goals, [], "no goal: the agent hangs straight off the person");
  assert.deepEqual(grace.branches.map((b) => b.goal), [""]);
  assert.equal(mae.goals[0].label, "Docs site live");
  assert.deepEqual(lin.branches, [], "an agent of the goal with no items yet is still on the tree");
  // The goal's end step is drawn once for the goal, last: on its last agent, not once per agent.
  assert.deepEqual(tree.owners.map((o) => o.branches.filter((b) => b.label === "Goal").length), [0, 0, 1, 0, 1]);
  assert.match(ned.branches.at(-1)!.items[0].t, /Served by Ada, Lin, Ned/);
  // Goals are counted once, however many agents serve them.
  assert.equal(tree.meta.counts[0].n, "0/2");
  assert.equal(tree.meta.h1, "Checkout live · Docs site live");
  assert.deepEqual(
    treeTops(tree).map((t) => [t.goal?.label ?? null, t.agents.map((a) => a.owner.label)]),
    [["Checkout live", ["Ada", "Lin", "Ned"]], [null, ["Grace"]], ["Docs site live", ["Mae"]]],
  );
  // The outline reads the same way: the goal, its agents one step in, an agent with no goal at the left.
  const text = treeText(tree);
  // Coordinators and a boat from before people were recorded read "unknown".
  assert.match(text, /\nGoal: Checkout live \(not met\)\n {2}Ada \(started by unknown\)\n {4}Done\n {6}Payments +✓ #9 merged +Webhook\n {4}Left\n {6}Payments +not started +Refunds page\n {2}Lin \(started by unknown\)\n {2}Ned \(started by unknown\)\n {4}Now\n {6}Cart +running +Cart API {2}\[by unknown\]\n {4}Left\n {6}Goal +not started +Checkout live\n\nGrace \(started by unknown\)\n {2}Now\n {4}Misc +blocked: no boat +Docs typo\n\nGoal: Docs site live \(not met\)\n {2}Mae \(started by unknown\)\n/);
});

test("a goal several agents serve is met only once every one of them has met it", () => {
  const some = fleetWithGoals({ met: { c1: true, c3: true } });
  assert.equal(some.owners[0].goals[0].cls, "goal");
  assert.match(some.owners[0].goals[0].title, /Met by Ada [^;]+, Lin [^;]+; not yet by Ned/);
  assert.equal(some.meta.counts[0].n, "0/2");
  const all = fleetWithGoals({ met: { c1: true, c3: true, c5: true } });
  for (const o of all.owners.slice(0, 3)) assert.equal(o.goals[0].cls, "goalmet", o.label);
  assert.deepEqual(all.owners[2].branches.at(-1)!.items.map((i) => [i.s, i.r]), [["done", "✓ done"]]);
  assert.equal(all.meta.counts[0].n, "1/2");
});

test("when one agent of a shared goal made the goal's end step, no other agent gets a stand-in", () => {
  const tree = fleetWithGoals({ items: [item({ title: "Checkout live", group: "Goal", goal: "Checkout live", state: "left" }), item({ title: "Cart API", coordinator: "c5", group: "Cart", state: "now" })] });
  const goalRows = tree.owners.flatMap((o) => o.branches.filter((b) => b.label === "Goal").map((b) => [o.label, b.items.length, Boolean(b.items[0].id)]));
  assert.deepEqual(goalRows, [["Ada", 1, true], ["Mae", 1, false]]);
});

test("when every agent of a shared goal keeps its own end step, the goal shows one, done only when all are", () => {
  const end = (coordinator: string, state: WorkItem["state"]) => ({ ...item({ title: "Checkout live", coordinator, group: "Goal", goal: "Checkout live", state }), id: `w-end-${coordinator}` });
  const tree = fleetWithGoals({ met: { c1: true }, items: [end("c1", "done"), end("c3", "left"), end("c5", "left"), item({ title: "Cart API", coordinator: "c5", group: "Cart", state: "now" })] });
  const goalRows = tree.owners.flatMap((o) => o.branches.filter((b) => b.label === "Goal").flatMap((b) => b.items.map((i) => [o.label, i.s, i.r])));
  assert.deepEqual(goalRows, [["Ned", "left", "not started"], ["Mae", "left", "not started"]], "one end step for Checkout live, on its last agent");
  const ned = tree.owners.find((o) => o.label === "Ned")!;
  assert.match(ned.branches.at(-1)!.items[0].t, /One end step for the goal, which Ada, Lin, Ned serve; each keeps its own:\n {2}Ada: work item w-end-c1, done\n {2}Lin: work item w-end-c3, not started\n {2}Ned: work item w-end-c5, not started/);
  assert.equal(treeText(tree).match(/ Checkout live$/gm)!.length, 1, "the outline names the end step once");
  // Cart API and the fixture's cart-boat (on no item here); the end steps count as the goal, not as items.
  assert.equal(tree.meta.counts.find((c) => c.label === "items done")!.n, "0/2");

  const allMet = fleetWithGoals({ met: { c1: true, c3: true, c5: true }, items: [end("c1", "done"), end("c3", "done"), end("c5", "done")] });
  const rows = allMet.owners.flatMap((o) => o.branches.filter((b) => b.label === "Goal").flatMap((b) => b.items.map((i) => [o.label, i.s])));
  assert.deepEqual(rows, [["Ned", "done"], ["Mae", "left"]]);
  assert.equal(allMet.owners[0].goals[0].cls, "goalmet");
});

/**
 * Runs the page's own script on a saved copy of the tree, against just enough of a DOM, and reads back what it
 * drew: each box (its column, label and style) and each edge (from where to where).
 */
function drawPage(tree: Tree) {
  type El = { tag: string; attrs: Record<string, string>; children: El[]; text: string; hidden?: boolean; checked?: boolean };
  const el = (tag: string): El & Record<string, unknown> => {
    const e: any = { tag, attrs: {}, children: [], text: "" };
    e.setAttribute = (k: string, v: unknown) => void (e.attrs[k] = String(v));
    e.appendChild = (c: El) => void e.children.push(c);
    e.addEventListener = () => {};
    Object.defineProperty(e, "textContent", { get: () => e.text, set: (v: string) => void ((e.text = String(v)), (e.children = [])) });
    return e;
  };
  const ids: Record<string, ReturnType<typeof el>> = {};
  const html = treeHtml(tree);
  // The page's one script element, cut out by its markers (the page is ours; nothing is filtered here).
  const open = html.indexOf("<script>") + "<script>".length;
  const script = html.slice(open, html.indexOf("</script>", open));
  assert.match(script, /var BAKED = \{/, "the saved tree is in the script");
  const noop = () => 0;
  runInNewContext(script, {
    document: {
      getElementById: (id: string) => (ids[id] ??= el(id)),
      createElement: el,
      createElementNS: (_: string, tag: string) => el(tag),
      createTextNode: (text: string) => Object.assign(el("#text"), { text }),
      title: "",
    },
    localStorage: { getItem: () => null, setItem: noop },
    history: { replaceState: noop },
    location: { hash: "", pathname: "/tree", search: "" },
    setInterval: noop,
    setTimeout: noop,
    clearTimeout: noop,
  });
  const svg = ids.tree.children[0];
  assert.ok(svg, `the page drew a tree: ${ids.updated?.text}`);
  const X = [...(/var X = \[([^\]]+)\]/.exec(script)![1].split(",").map(Number))];
  const W = [...(/W = \[([^\]]+)\]/.exec(script)![1].split(",").map(Number))];
  const [edgesG, nodesG] = svg.children;
  const cols = nodesG.children.filter((n) => n.tag === "text").map((n) => n.text);
  // The "Started by" cells are text, not boxes.
  const byCells = nodesG.children.filter((n) => n.tag === "g" && n.attrs.class === "bycell").map((g) => ({ y: Number(g.children[0].attrs.y) - 0.5, text: g.children[0].text, title: g.attrs["data-tip"] }));
  const boxes = nodesG.children
    .filter((n) => n.tag === "g" && n.attrs.class !== "bycell")
    .map((g) => {
      const r = g.children.find((c) => c.tag === "rect" && c.attrs.class !== "ring")!;
      const texts = g.children.filter((c) => c.tag === "text");
      return { col: X.indexOf(Number(r.attrs.x)), y: Number(r.attrs.y) + Number(r.attrs.height) / 2, label: texts[0].text, sub: texts.find((c) => c.attrs.class === "by")?.text, cls: g.attrs.class };
    });
  const edges = edgesG.children.map((p) => {
    const [x1, y1, , , y2, x2] = /^M(\S+) (\S+)H(\S+)V(\S+)H(\S+)$/.exec(p.attrs.d)!.slice(1).map(Number).reduce<number[]>((a, n, i) => (i === 2 ? [...a, n, n] : [...a, n]), []);
    return { x1, y1, x2, y2 };
  });
  /** The box an edge into this one comes from. */
  const parent = (b: (typeof boxes)[number]) => {
    const e = edges.find((x) => x.x2 === X[b.col] && x.y2 === b.y);
    return e && boxes.find((p) => X[p.col] + W[p.col] === e.x1 && p.y === e.y1);
  };
  return { cols, boxes, byCells, parent, viewBox: svg.attrs.viewBox };
}

test("the page draws Person, Goal, Agent: one goal box per goal, and an agent with no goal off the person", () => {
  const { cols, boxes, parent } = drawPage(fleetWithGoals());
  // A row with a boat on it: the last column says who started it.
  assert.deepEqual(cols, ["Person", "Goal", "Agent", "State", "Branch", "Ticket or run", "Pull request", "Started by"]);
  const at = (col: number) => boxes.filter((b) => b.col === col);
  assert.deepEqual(at(0).map((b) => b.label), ["You"]);
  assert.deepEqual(at(1).map((b) => [b.label, b.cls]), [["Checkout live", "goal"], ["Docs site live", "goal"]], "one goal box per goal, none empty");
  assert.deepEqual(at(2).map((b) => b.label), ["Ada", "Lin", "Ned", "Grace", "Mae"]);
  // Each agent hangs off its goal box; Grace, with no goal, straight off the person.
  assert.deepEqual(at(2).map((b) => [b.label, parent(b)?.label]), [["Ada", "Checkout live"], ["Lin", "Checkout live"], ["Ned", "Checkout live"], ["Grace", "You"], ["Mae", "Docs site live"]]);
  for (const g of at(1)) assert.equal(parent(g)?.label, "You");
  // States hang off agents, never off a goal or the person.
  for (const s of at(3)) assert.equal(parent(s)?.col, 2, `${s.label} at ${s.y}`);
  // The goal's end step once, under the goal's last agent.
  const ends = at(5).filter((b) => b.label === "Checkout live");
  assert.equal(ends.length, 1);
  const endState = parent(parent(ends[0])!)!;
  assert.deepEqual([endState.label, parent(endState)?.label], ["Left", "Ned"]);
});

test("the page reads a goal box met only when every agent under it says so", () => {
  const tree = fleetWithGoals({ met: { c1: true, c3: true, c5: true } });
  assert.equal(drawPage(tree).boxes.find((b) => b.label === "Checkout live" && b.col === 1)?.cls, "goalmet");
  // Rows written by hand (the skill's shape) can disagree; the box then reads not met.
  tree.owners[1].goals = [{ ...tree.owners[1].goals[0], cls: "goal" }];
  const goals = drawPage(tree).boxes.filter((b) => b.col === 1);
  assert.deepEqual(goals.map((b) => [b.label, b.cls]), [["Checkout live", "goal"], ["Docs site live", "goal"]]);
});

test("an item that stopped with nothing asked of the person is under Waiting: no count, no Needs you line", () => {
  const first = item({ title: "Nightly diff", state: "now", boats: ["n"], pr: { url: "https://github.com/o/r/pull/9567", repo: "o/r", number: 9567, state: "open", checks: "failing" } });
  const parked = item({
    title: "Validated end to end",
    state: "waiting",
    boats: ["v"],
    after: [first.id],
    history: [{ at: 1000, to: "left", by: "c1", why: "planned" }, { at: 2000, from: "now", to: "waiting", by: "flotilla", why: "v stopped working with no pull request; it waits for Nightly diff" }],
  });
  const gone = item({ title: "Size it up", state: "waiting", boats: ["s"] });
  const red = item({ title: "Fix the build", state: "waiting", boats: ["f"], pr: { url: "https://github.com/o/r/pull/12", repo: "o/r", number: 12, state: "open", checks: "failing" } });
  const tree = buildTree({
    coordinators: [coord],
    boats: [
      { name: "n", state: "running", item: first.id, glance: { working: true } },
      { name: "v", state: "idle", item: parked.id, glance: { working: false, status: "done" } },
    ],
    items: [first, parked, gone, red],
  });
  const p = byL(tree, "Validated end to end");
  assert.deepEqual([p.s, p.r, p.lc, p.rc], ["waiting", "after #9567", "agent", "none"]);
  assert.match(p.t, /^Waiting, not on you: its coordinator moves it on$/m);
  assert.match(p.t, new RegExp(`^After: Nightly diff \\(${first.id}, not done\\)$`, "m"));
  assert.doesNotMatch(p.t, /Waits on you/);
  assert.deepEqual([byL(tree, "Size it up").r, byL(tree, "Size it up").rc], ["waiting: boat gone", "none"]);
  assert.deepEqual([byL(tree, "Fix the build").s, byL(tree, "Fix the build").r], ["waiting", "#12 failing"]);
  assert.deepEqual(tree.meta.needs, []);
  assert.equal(tree.meta.note, "Nothing waits on you.");
  assert.equal(tree.meta.counts.find((c) => c.label === "waiting on you")!.n, "0");
  assert.notEqual(tree.owners[0].cls, "wait");
  // The outline has Waiting between Now and On you; the page knows the state too.
  const text = treeText(tree);
  assert.match(text, /^ *Now\n(?:.*\n)*? *Waiting\n.*after #9567 +Validated end to end/m);
  assert.match(text, /Nothing needs you\./);
  assert.match(treeHtml(), /\["waiting", "Waiting", "none"\]/);
  // Once what it waits for is done, it no longer names it in its box.
  const after = buildTree({ coordinators: [coord], boats: [], items: [{ ...first, state: "done", pr: { ...first.pr!, state: "merged" } }, parked] });
  assert.equal(byL(after, "Validated end to end").r, "waiting: boat gone");
  assert.match(byL(after, "Validated end to end").t, /After: Nightly diff \(w\d+, done\)/);
});

test("a work item's hover is its name and what its boats said last, and nothing else", () => {
  const one = buildTree({
    coordinators: [coord],
    boats: [{ name: "b1", state: "running", coordinator: "c1", item: "w1", glance: { working: true, reason: "Running the tests", latest: "Running the tests on main. Two failed in tree.test.ts, fixing those next." } }],
    items: [item({ id: "w1", title: "Checkout page", state: "now", boats: ["b1"], notes: "RYS-1" })],
  });
  assert.equal(items(one)[0].t, "Checkout page\nRunning the tests on main. Two failed in tree.test.ts, fixing those next.");
  const two = buildTree({
    coordinators: [coord],
    boats: [
      { name: "b1", state: "running", coordinator: "c1", item: "w1", glance: { working: true, reason: "Pushing the branch" } },
      { name: "b2", state: "idle", coordinator: "c1", item: "w1", glance: { working: false, latest: "PR opened" } },
      { name: "b3", state: "idle", coordinator: "c1", item: "w1", glance: { working: false } },
    ],
    items: [item({ id: "w1", title: "Checkout page", state: "now", boats: ["b1", "b2", "b3"] })],
  });
  assert.equal(items(two)[0].t, "Checkout page\nb1: Pushing the branch\nb2: PR opened");
  const quiet = buildTree({
    coordinators: [coord],
    boats: [{ name: "b1", state: "running", coordinator: "c1", item: "w1", glance: { working: true } }],
    items: [item({ id: "w1", title: "Checkout page", state: "now", boats: ["b1"] })],
  });
  assert.match(items(quiet)[0].t, /^Checkout page\nWork item w1/);
  const done = buildTree({
    coordinators: [coord],
    boats: [{ name: "b1", state: "idle", coordinator: "c1", item: "w1", glance: { working: false, latest: "Merged." } }],
    items: [item({ id: "w1", title: "Checkout page", state: "done", boats: ["b1"] })],
  });
  assert.ok(!items(done)[0].t.includes("Merged."));
});

test("a boat working on after its item is done hovers as what it said last", () => {
  const tree = buildTree({
    coordinators: [coord],
    boats: [{ name: "b1", state: "running", coordinator: "c1", item: "w1", glance: { working: true, latest: "Watching the release run" } }],
    items: [item({ id: "w1", title: "Checkout page", state: "done", boats: ["b1"] })],
  });
  const row = items(tree).find((i) => i.r === "running")!;
  assert.equal(row.t, "b1, after Checkout page\nWatching the release run");
});

test("a retired coordinator, its items and its boats are left off the tree and counted as hidden", () => {
  const old = { id: "c2", name: "Bea", busy: false, goal: { text: "Old goal", met: true, setAt: 400, metAt: 900 }, retired: true, createdAt: 0 };
  const tree = buildTree({
    coordinators: [old, coord],
    boats: [{ name: "old-boat", state: "running", coordinator: "c2" } as TreeBoat],
    items: [item({ title: "Current work", state: "now" }), item({ title: "Old work", coordinator: "c2", state: "done" })],
  });
  assert.deepEqual(tree.owners.map((o) => o.label), ["Ada"]);
  assert.equal(tree.meta.h1, "Checkout live");
  assert.ok(!treeText(tree).includes("Old work"));
  assert.ok(!treeText(tree).includes("old-boat"));
  assert.deepEqual(tree.meta.counts.at(-1), { n: "1", label: "retired coordinator hidden" });
  assert.equal(tree.meta.counts.find((c) => c.label === "items done")?.n, "0/1");
});
