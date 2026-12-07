import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { forgetSecrets, rememberSecret } from "../src/redact.ts";
import { buildTree, treeHtml, treeText, type Tree, type TreeBoat, type TreeItem } from "../src/tree.ts";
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
    Failed: ["blocked: boat failed", "none", "now"],
    Gone: ["blocked: boat gone", "none", "now"],
    "No boat": ["blocked: no boat", "none", "now"],
    Checking: ["#3 checks", "run", "now"],
    Failing: ["#4 failing", "none", "now"],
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
    coordinators: [{ ...coord, goal: { text: "A goal far longer than seventeen" } }],
    boats: [],
    items: [item({ title: "A very long work item title", group: "A branch name that is long", state: "now" })],
  });
  const it = items(tree)[0];
  assert.ok(it.l.length <= 13 && it.l.endsWith("…"), it.l);
  assert.ok(tree.owners[0].branches[0].label.length <= 16);
  assert.ok(tree.owners[0].goals[0].label.length <= 17);
  assert.match(it.t, /^A very long work item title\n/);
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
  assert.ok(!/#4[12] merged/.test(text) && !/^ {2}Done$/m.test(text), "nothing reads as merged or finished");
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
  const done = text.split(/^ {2}Now$|^ {2}On you$/m)[0];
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
