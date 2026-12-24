// The style sheet (src/ui/style.css, drawn in itself at /style) is the one home of Flotilla's style, and every
// screen keeps to its rules (RYS-10322): light and dark, one palette reversed, with a switch on every page; paper, ink and soft, a hairline rule, and red only to warn; no
// shadows; only goals rounded; black for what is yours; selection a double rule; status in the tree's boxes; a page's
// own CSS uses the sheet's tokens and holds no colour of its own; and the tree draws a failed row with the Failed box,
// as corrected on 2026-12-10.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { STYLE_MARK, THEME_KEY, THEME_MARK, themeLabel, themeScript, themeSwitchHtml, withStyle } from "../src/style.ts";
import { buildTree, treeHtml } from "../src/tree.ts";
import { serveUi } from "../src/ui/server.ts";
import type { WorkItem } from "../src/work.ts";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const SHEET = read("../src/ui/style.css");
const INDEX = read("../src/ui/index.html");
const TREE = read("../src/ui/tree.html");
const SERVER = read("../src/ui/server.ts");
const LOGIN = SERVER.slice(SERVER.indexOf("const LOGIN_PAGE = `"), SERVER.indexOf("</html>\n`;", SERVER.indexOf("const LOGIN_PAGE = `")));
const SPECIMEN = read("../src/ui/style.html");
const PAGES = { "index.html": INDEX, "tree.html": TREE, "sign-in page": LOGIN, "style.html": SPECIMEN };

/** A page's own CSS: what is in its <style> elements. */
const ownCss = (html: string) => [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
const noComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
/** Every rule as [selector, body], @media blocks opened (their rules keep their own selectors). */
const rules = (css: string) => [...noComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]] as const);
const COLOUR = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\b(?:white|black|gr[ae]y|red|blue|green|yellow|orange)\b(?![-\w])/i;

test("every page asks for the style sheet, and is served with it in its head", async () => {
  for (const [name, html] of Object.entries(PAGES)) {
    assert.ok(html.includes(STYLE_MARK), `${name} has no ${STYLE_MARK}`);
    const out = withStyle(html);
    assert.ok(out.includes("--paper: #f7f4ef;") && !out.includes(STYLE_MARK), `${name} is served without the style sheet`);
    // The sheet comes before the page's own style, so the page's layout can build on it.
    assert.ok(out.indexOf("--paper:") < out.indexOf(ownCss(html).slice(0, 40)), `${name}: the style sheet is not first`);
  }
  assert.ok(treeHtml().includes("--paper: #f7f4ef;"), "the tree page, live or saved, carries the style sheet");
  // The specimen shows the CSS the pages are served with, read from the page itself, so the two cannot drift.
  assert.match(withStyle(SPECIMEN), /<style id="style-sheet">/);
  assert.match(SPECIMEN, /const sheet = document\.getElementById\("style-sheet"\)[^\n]*\n\s*const css = sheet \? sheet\.textContent/);

  // The sign-in page, as a browser with no session is given it.
  const ui = await serveUi(undefined, { config: defaultConfig(), port: 0, authToken: "style-test-token-0123456789", saveConfig: () => {} });
  try {
    const res = await fetch(ui.url);
    assert.equal(res.status, 401);
    const page = await res.text();
    assert.match(page, /<title>Flotilla — Sign in<\/title>/);
    assert.ok(page.includes("--paper: #f7f4ef;"), "the sign-in page is served with the style sheet");
    assert.match(page, /<button class="primary" type="submit">Sign in<\/button>/, "Sign in is a primary (black) button");
  } finally {
    await ui.close();
  }

  // The style sheet as a page a person can open: /style.
  const open = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {} });
  try {
    const res = await fetch(new URL("/style", open.url));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.match(res.headers.get("content-security-policy") ?? "", /style-src 'unsafe-inline'/);
    const page = await res.text();
    assert.equal(page, withStyle(SPECIMEN));
    assert.ok(page.includes(SHEET), "/style holds the whole sheet");
  } finally {
    await open.close();
  }
});

test("light and dark: one dark palette, in the sheet only, and a switch on every page", () => {
  // Dark is the five colour tokens again under data-theme="dark", and nothing else: no page has a palette or a theme of its own.
  const css = noComments(SHEET);
  const dark = /:root\[data-theme="dark"\] \{([^}]*)\}/.exec(css);
  assert.ok(dark, "the sheet has no dark palette");
  assert.deepEqual([...dark[1].matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]), [["paper", "#000000"], ["ink", "#f7f4ef"], ["soft", "#aaaaaa"], ["rule", "#262626"], ["warn", "#e5533f"]]);
  assert.match(dark[1], /color-scheme: dark;/);
  assert.match(SHEET, /:root \{[^}]*color-scheme: light;/);
  assert.doesNotMatch(css, /prefers-color-scheme/, "the theme's script, not the sheet, follows the system");
  for (const [name, html] of Object.entries(PAGES)) {
    assert.doesNotMatch(noComments(ownCss(html)), /prefers-color-scheme|color-scheme|data-theme/, `${name} has a theme of its own`);
    assert.doesNotMatch(html, /dataset\.theme|setAttribute\("data-theme"|localStorage[^\n]*theme/, `${name} sets a theme itself`);
    // Each page asks for the switch once, and is served with it and with the script that works it, before the page's own style.
    assert.equal(html.split(THEME_MARK).length - 1, 1, `${name} asks for the theme switch once`);
    const out = withStyle(html);
    assert.ok(!out.includes(THEME_MARK) && out.split(themeSwitchHtml()).length - 1 === 1, `${name} is served without the theme switch`);
    assert.equal(out.split(themeScript()).length - 1, 1, `${name} is served without the theme's script`);
    assert.ok(out.indexOf('<script id="theme-script">') < out.indexOf(ownCss(html).slice(0, 40)), `${name}: the theme is not set before the page draws`);
  }
  assert.ok(treeHtml().includes(themeSwitchHtml()), "a saved tree has the switch");

  // The script: the kept choice, else the system's; a click on the switch turns dark on or off and keeps the choice.
  const run = (kept: string | null, systemDark: boolean) => {
    const store = new Map<string, string>(kept === null ? [] : [[THEME_KEY, kept]]);
    const attrs = new Map<string, string>();
    const handlers: Record<string, (e: unknown) => void> = {};
    const label = new Map<string, string>();
    const button = { label: () => label.get("aria-label"), setAttribute: (k: string, v: string) => void label.set(k, v), closest: () => button };
    const document = {
      documentElement: { setAttribute: (k: string, v: string) => void attrs.set(k, v), getAttribute: (k: string) => attrs.get(k) ?? null },
      querySelectorAll: () => [button],
      addEventListener: (type: string, fn: (e: unknown) => void) => void (handlers[type] = fn),
    };
    runInNewContext(/<script id="theme-script">([\s\S]*)<\/script>/.exec(themeScript())![1], {
      document,
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      matchMedia: () => ({ matches: systemDark, addEventListener: () => {} }),
      addEventListener: () => {},
    });
    return { theme: () => attrs.get("data-theme"), click: () => handlers.click({ target: button }), store, button };
  };
  assert.equal(run(null, false).theme(), "light");
  assert.equal(run(null, false).button.label(), "Theme: light. Switch to dark", "the switch says the theme that is on, and what a click does");
  assert.equal(run(null, true).theme(), "dark", "with no choice kept, the system's theme");
  assert.equal(run(null, true).button.label(), "Theme: dark. Switch to light");
  assert.equal(run("light", true).theme(), "light", "a kept choice outranks the system");
  assert.equal(run("dark", false).theme(), "dark");
  assert.equal(run("purple", true).theme(), "dark", "anything else kept is no choice");
  const page = run(null, false);
  page.click();
  assert.deepEqual([page.theme(), page.store.get(THEME_KEY), page.button.label()], ["dark", "dark", themeLabel("dark")]);
  page.click();
  assert.deepEqual([page.theme(), page.store.get(THEME_KEY), page.button.label()], ["light", "light", themeLabel("light")]);
});

test("the theme switch names the theme that is on, from the first paint", () => {
  // Both names are in the button and the sheet shows the one for data-theme (set before the page draws), so no script
  // writes the name after load and it never flashes the other one.
  const html = themeSwitchHtml();
  assert.match(html, /^<button class="theme small" type="button" [^>]*title="Switch between light and dark"/);
  assert.match(html, /<span class="sq" aria-hidden="true"><\/span><span class="names"><span class="if-dark">Dark<\/span><span class="if-light">Light<\/span><\/span><\/button>$/);
  // A name that changes is not a pressed state: the button says the theme and what a click does instead. It starts as
  // the sheet's own theme, light, and the script keeps it in step (above).
  assert.doesNotMatch(html, /aria-pressed/);
  assert.doesNotMatch(themeScript(), /aria-pressed|textContent|innerText|innerHTML/);
  assert.equal(themeLabel("light"), "Theme: light. Switch to dark");
  assert.equal(themeLabel("dark"), "Theme: dark. Switch to light");
  assert.match(html, new RegExp(`aria-label="${themeLabel("light")}"`));
  const css = noComments(SHEET);
  // Light (the sheet's own theme, and with no data-theme) shows "Light"; dark shows "Dark" and fills the square.
  assert.match(css, /\.theme \.if-dark, :root\[data-theme="dark"\] \.theme \.if-light \{ visibility: hidden; \}/);
  assert.match(css, /:root\[data-theme="dark"\] \.theme \.if-dark \{ visibility: visible; \}/);
  assert.match(css, /\.theme \.sq \{ background: var\(--paper\); \}/);
  assert.match(css, /:root\[data-theme="dark"\] \.theme \.sq \{ background: var\(--ink\); \}/);
  // The two names share one grid cell, so the button is as wide in either theme and the header does not move on a click.
  assert.match(css, /\.theme \.names \{ display: inline-grid; \}/);
  assert.match(css, /\.theme \.names > span \{ grid-area: 1 \/ 1; \}/);
  // Every page has this one switch, so the board, the tree, the sign-in page and /style all name the theme alike.
  for (const [name, page] of Object.entries(PAGES)) assert.ok(withStyle(page).includes(html), `${name} has the switch`);
});

test("colours are the style sheet's five tokens, and no page holds one of its own", () => {
  const css = noComments(SHEET);
  const root = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")) + 1);
  const tokens = [...root.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(tokens, [["paper", "#f7f4ef"], ["ink", "#000000"], ["soft", "#555555"], ["rule", "#d9d9d9"], ["warn", "#c0392b"]]);
  // Outside :root and its dark copy the sheet names no colour, only tokens.
  assert.doesNotMatch(css.replace(root, "").replace(/:root\[data-theme="dark"\] \{[^}]*\}/, ""), COLOUR);
  for (const [name, html] of Object.entries(PAGES)) assert.doesNotMatch(noComments(ownCss(html)), COLOUR, `${name} names a colour of its own`);
  // Inline styles and the scripts set no colour either.
  assert.doesNotMatch(INDEX, /style\.(?:color|background)|style="[^"]*(?:color|background)/);
  // The old blue accent and its kin are gone.
  for (const [name, text] of Object.entries({ ...PAGES, "style.css": SHEET })) assert.doesNotMatch(text, /--accent|--panel|--bg\b|--shadow|--on-accent|5aa9ff|1f6fd1|257de0|171c23|0f1318/i, name);
});

test("every token a page or the sheet uses is defined in the sheet", () => {
  const defined = new Set([...SHEET.matchAll(/(--[a-z-]+):/g)].map((m) => m[1]));
  for (const [name, css] of Object.entries({ ...PAGES, "style.css": SHEET })) {
    // A page may keep a layout measure of its own in its own style (the board's --coord-w, the width its coordinator
    // column is dragged to); a colour it may not, as the test above checks.
    const own = name === "style.css" ? new Set<string>() : new Set([...noComments(ownCss(css)).matchAll(/(--[a-z-]+):/g)].map((m) => m[1]));
    const used = [...css.matchAll(/var\((--[a-z-]+)/g)].map((m) => m[1]);
    assert.deepEqual(used.filter((v) => !defined.has(v) && !own.has(v)), [], `${name} uses a token the style sheet does not define`);
    for (const v of own) assert.ok(!defined.has(v), `${name} redefines the sheet's ${v}`);
  }
});

test("no shadows; square corners everywhere but goals", () => {
  for (const [name, css] of Object.entries({ ...PAGES, "style.css": SHEET })) {
    const own = name === "style.css" ? css : ownCss(css);
    assert.doesNotMatch(noComments(own), /box-shadow|text-shadow|drop-shadow/, `${name} has a shadow`);
    for (const [sel, body] of rules(own)) {
      const m = /border-radius:\s*([^;]+)/.exec(body);
      if (!m) continue;
      assert.ok(m[1].trim() === "0" || /goal/.test(sel), `${name}: "${sel}" is rounded`);
    }
  }
  // In the tree's SVG only a goal box is rounded.
  const rx = [...TREE.matchAll(/setAttribute\("rx"[^)]*\)/g)];
  assert.equal(rx.length, 1);
  assert.match(TREE, /if \(k === "goal" \|\| k === "goalmet"\) \{ r\.setAttribute\("rx"/);
  assert.deepEqual([...TREE.matchAll(/<g class="(\w+)"><rect[^>]* rx=/g)].map((m) => m[1]), ["goal", "goalmet"], "the key rounds only the goals");
  // And on the board, whose chips are the same boxes.
  assert.equal([...INDEX.matchAll(/setAttribute\("rx"/g)].length, 1);
  assert.match(INDEX, /if \(kind === "goal" \|\| kind === "goalmet"\) \{ r\.setAttribute\("rx", 8\)/);
});

test("red only warns: a spend meter near or at its limit, and Stop", () => {
  const where = [...rules(SHEET), ...rules(ownCss(INDEX))].filter(([, body]) => /var\(--warn\)/.test(body)).map(([sel]) => sel);
  assert.ok(where.length > 0);
  for (const sel of where) assert.match(sel, /meter|usageChip|danger/, `"${sel}" is red`);
  for (const [name, html] of Object.entries({ "tree.html": TREE, "sign-in page": LOGIN, "style.html": SPECIMEN })) assert.doesNotMatch(ownCss(html), /--warn/, name);
  // A spend meter says its state in words, so the red never stands alone.
  assert.match(INDEX, /text: "Limit reached"/);
  assert.match(INDEX, /text: "Near the limit"/);
  assert.match(INDEX, /left\.append\(" ", el\("span", "state", sev\.text\)\)/);
  assert.match(INDEX, /\$\("stopBtn"\)\.classList\.toggle\("danger"/, "Stop is the danger button");
});

test("primary buttons are black, selection is a double rule, status uses the tree's boxes", () => {
  assert.match(SHEET, /button\.primary \{[^}]*background: var\(--ink\)[^}]*color: var\(--paper\)/);
  for (const id of ["newBoatBtn", "tellBtn", "askBtn", "launchBtn"]) assert.match(INDEX, new RegExp(`class="primary"[^>]*id="${id}"`), `#${id} is primary`);
  // A selected boat and a chosen option: a second 1px rule just outside the box, never a fill. A chosen tab is on a rule.
  assert.match(ownCss(INDEX), /\.boat\.sel \{ outline:1px solid var\(--ink\); outline-offset:var\(--sel-gap\); \}/);
  assert.match(SHEET, /\.opt\.on, \.opt\.sel \{ font-weight: 700; outline: 1px solid var\(--ink\); outline-offset: var\(--rule-gap\); \}/);
  assert.match(SHEET, /\.tab\.on \{ color: var\(--ink\); font-weight: 700; border-bottom: 2px solid var\(--ink\); \}/);
  assert.match(ownCss(INDEX), /#setupBtn\.on \{ outline:1px solid var\(--ink\); outline-offset:var\(--rule-gap\); \}/);
  for (const sheet of [SHEET, ownCss(INDEX)]) {
    for (const [sel, body] of rules(sheet)) if (/\.sel\b|\.on\b|:checked/.test(sel) && !/checkbox/.test(sel)) assert.doesNotMatch(body, /background:\s*var\(--ink\)/, `${sel} is filled black`);
  }
  for (const id of ["tabAct", "tabRelay", "tabUsage"]) assert.match(INDEX, new RegExp(`class="tab[^"]*" id="${id}"`), `#${id} is a tab`);
  assert.equal([...INDEX.matchAll(/class="opt" data-(?:usd|proxy)=/g)].length, 7, "setup's choices are options");
  // A boat's status: working marches, on you is black with a ring, failed has the cross cap, done is a plain box,
  // starting or stopped is open.
  for (const [state, box] of [["Working", "run"], ["On you", "wait"], ["Failed", "fail"], ["Done", "agent"], ["Starting", "none"], ["Stopped", "none"]]) {
    assert.match(INDEX, new RegExp(`\\["${state}", "${box}"\\]`), `${state} is drawn as ${box}`);
  }
  assert.match(INDEX, /const badge = chip\(st\[1\], st\[0\]\)/);
  // The board's chips draw the tree's caps exactly: the failed cross and the met goal's tick.
  assert.ok(INDEX.includes('mk("rect", { class: "cap", x: 0, y: 0, width: 16, height: H }, g); mk("path", { class: "glyph", d: `M5 ${y - 3}l6 6M11 ${y - 3}l-6 6` }, g);'));
  assert.ok(INDEX.includes('mk("circle", { class: "cap", cx: 8, cy: y, r: 8 }, g); mk("path", { class: "glyph", d: `M4.6 ${y + 0.2}l2.4 2.6l4.4 -5.4` }, g);'));
  assert.match(INDEX, /\.append\(chip\(c\.goal\.met \? "goalmet" : "goal"/, "a coordinator's goal is the tree's goal box");
  // What you said has a black head; the coordinator's own words have no box.
  assert.match(ownCss(INDEX), /\.ev\.prompt > \.who, \.ev\.steer > \.who, \.msg\.you > \.who \{ background:var\(--ink\); color:var\(--paper\);/);
  // On or off is a filled or hollow square, never a coloured dot; a finished setup step is a black box with a tick.
  assert.match(SHEET, /\.sq, \.mark\.live, \.mark\.off \{[^}]*background: var\(--ink\);/);
  assert.match(SHEET, /\.sq\.off, \.mark\.off \{ background: var\(--paper\); \}/);
  assert.match(INDEX, /cls === "live" \|\| cls === "off" \? "" : glyph/);
  assert.match(INDEX, /\$\("setupDot"\)\.className = "sq" \+ \(s\.ready \? "" : " off"\)/);
  assert.match(INDEX, /e\.textContent = done \? "✓" : n;/);
  assert.match(ownCss(INDEX), /\.step\.done \.step-num \{ background:var\(--ink\); color:var\(--paper\); \}/);
});

test("the tree's motion: a changed box settles to its own stroke, and a running box keeps marching while it flashes", () => {
  assert.match(SHEET, /@keyframes flash \{ from \{ stroke-width: 4; \} \}/, "the flash names no end stroke");
  assert.match(SHEET, /\.tree \.run\.flash rect \{ animation: flash var\(--flash\) ease-out 1, march var\(--march\) linear infinite; \}/);
  assert.match(TREE, /\(prev && prev\[key\] !== sig \? " flash" : ""\)/, "the tree marks a changed box");
  assert.match(SHEET, /@media \(prefers-reduced-motion: reduce\)/);
});

/** A small DOM for the tree page's script, as tree.test.ts uses. */
function drawTree(html: string) {
  type El = { tag: string; attrs: Record<string, string>; children: El[]; text: string };
  const el = (tag: string): El => {
    const e: any = { tag, attrs: {}, children: [], text: "" };
    e.setAttribute = (k: string, v: unknown) => void (e.attrs[k] = String(v));
    e.appendChild = (c: El) => void e.children.push(c);
    e.addEventListener = () => {};
    Object.defineProperty(e, "textContent", { get: () => e.text, set: (v: string) => void ((e.text = String(v)), (e.children = [])) });
    return e;
  };
  const ids: Record<string, El> = {};
  const open = html.indexOf("<script>") + "<script>".length;
  const noop = () => 0;
  runInNewContext(html.slice(open, html.indexOf("</script>", open)), {
    document: { getElementById: (id: string) => (ids[id] ??= el(id)), createElement: el, createElementNS: (_: string, tag: string) => el(tag), createTextNode: (text: string) => Object.assign(el("#text"), { text }), title: "" },
    localStorage: { getItem: () => null, setItem: noop },
    history: { replaceState: noop },
    location: { hash: "", pathname: "/tree", search: "" },
    setInterval: noop,
    setTimeout: noop,
    clearTimeout: noop,
  });
  return ids.tree.children[0].children[1].children.filter((g) => g.tag === "g");
}

test("a failed item is drawn with the Failed box: heavy outline, black cap and a cross; a met goal with a tick cap", () => {
  const item = (o: Partial<WorkItem>): WorkItem => ({ id: `w${o.title}`, title: "x", group: "Wave 1", state: "now", boats: [], history: [], createdAt: 1, updatedAt: 1, coordinator: "c1", ...o }) as WorkItem;
  const tree = buildTree({
    coordinators: [
      { id: "c1", name: "Helm", busy: false, goal: { text: "Checkout shipped", met: false } },
      { id: "c2", name: "Quay", busy: false, goal: { text: "Docs released", met: true } },
    ] as any,
    boats: [{ name: "b-fail", state: "failed", coordinator: "c1", item: "wBroken" }] as any,
    items: [
      item({ title: "Broken", boats: ["b-fail"] }),
      item({ title: "Red build", pr: { url: "https://github.com/o/r/pull/4", repo: "o/r", number: 4, state: "open", checks: "failing" } }),
      item({ title: "Shipped docs", state: "done", coordinator: "c2", pr: { url: "https://github.com/o/r/pull/5", repo: "o/r", number: 5, state: "merged" } }),
    ],
  });
  const rows = tree.owners.flatMap((o) => o.branches.flatMap((b) => b.items));
  assert.deepEqual(rows.filter((i) => i.rc === "fail").map((i) => [i.l, i.r]), [["Broken", "blocked: boat failed"], ["Red build", "#4 failing"]]);

  const gs = drawTree(treeHtml(tree));
  const failed = gs.filter((g) => g.attrs.class.split(" ")[0] === "fail");
  assert.deepEqual(failed.map((g) => g.children.find((c) => c.tag === "text")!.text), ["blocked: boat failed", "#4 failing"]);
  for (const g of failed) {
    const rect = g.children.find((c) => c.tag === "rect" && !c.attrs.class)!;
    const cap = g.children.find((c) => c.attrs.class === "cap")!, glyph = g.children.find((c) => c.attrs.class === "glyph")!;
    const x = Number(rect.attrs.x), y = Number(rect.attrs.y) + Number(rect.attrs.height) / 2;
    assert.equal(rect.attrs.rx, undefined, "a failed box is square");
    // The cap: a black square, the box's height, at its left end, with a cross of two strokes (reference 2).
    assert.equal(cap.tag, "rect");
    assert.deepEqual([cap.attrs.x, cap.attrs.y, cap.attrs.width, cap.attrs.height].map(Number), [x, y - 8, 16, 16]);
    assert.equal(glyph.attrs.d, `M${x + 5} ${y - 3}l6 6M${x + 11} ${y - 3}l-6 6`);
    // The label starts 22 in, after the cap.
    assert.equal(Number(g.children.find((c) => c.tag === "text")!.attrs.x), x + 22);
  }
  const met = gs.filter((g) => g.attrs.class.split(" ")[0] === "goalmet");
  assert.equal(met.length, 1);
  {
    const rect = met[0].children.find((c) => c.tag === "rect")!, cap = met[0].children.find((c) => c.attrs.class === "cap")!;
    const glyph = met[0].children.find((c) => c.attrs.class === "glyph")!, x = Number(rect.attrs.x), y = Number(rect.attrs.y) + 8;
    assert.equal(rect.attrs.rx, "8", "a goal stays rounded");
    // The tick cap: a black circle at the pill's left end, and a tick (reference 2).
    assert.equal(cap.tag, "circle");
    assert.deepEqual([cap.attrs.cx, cap.attrs.cy, cap.attrs.r].map(Number), [x + 8, y, 8]);
    assert.equal(glyph.attrs.d, `M${x + 4.6} ${y + 0.2}l2.4 2.6l4.4 -5.4`);
  }
  const notMet = gs.filter((g) => g.attrs.class.split(" ")[0] === "goal");
  assert.equal(notMet.length, 1);
  assert.equal(notMet[0].children.some((c) => c.attrs.class === "cap"), false);

  // The key: a swatch for every box, drawn with the tree's own classes; Failed among them.
  const key = TREE.slice(TREE.indexOf('<div class="legend">'), TREE.indexOf("</details>"));
  assert.deepEqual([...key.matchAll(/<g class="(\w+)">/g)].map((m) => m[1]), ["person", "agent", "wait", "fail", "none", "future", "goal", "goalmet", "run"]);
  assert.match(key, /<g class="fail"><rect x="4" y="4" width="36" height="16"\/><rect class="cap" x="4" y="4" width="16" height="16"\/><path class="glyph" d="M9 9l6 6M15 9l-6 6"\/><\/g><\/svg>Failed</);
  assert.match(key, /<g class="goalmet"><rect [^>]*rx="8"[^>]*\/><circle class="cap" cx="12" cy="12" r="8"\/><path class="glyph" d="M8\.6 12\.2l2\.4 2\.6l4\.4 -5\.4"\/><\/g><\/svg>Goal met</);
  // The box styles the sheet draws, for both the SVG tree and a page's HTML boxes.
  for (const k of ["person", "agent", "wait", "fail", "none", "run", "future", "goal", "goalmet"]) assert.match(SHEET, new RegExp(`svg \\.${k} > `), `the sheet draws ${k}`);
  // Zach's corrections (reference 2), value for value.
  assert.match(SHEET, /svg \.fail > rect \{ fill: var\(--paper\); stroke: var\(--ink\); stroke-width: 2; \}/);
  assert.match(SHEET, /svg \.fail > \.cap \{ fill: var\(--ink\); stroke: var\(--ink\); stroke-width: 2; \}/);
  assert.match(SHEET, /svg \.fail > text \{ fill: var\(--ink\); font-weight: 700; \}/);
  assert.match(SHEET, /svg \.goal > rect \{ fill: var\(--paper\); stroke: var\(--ink\); stroke-width: 1\.5; \}/);
  assert.match(SHEET, /svg \.goal > text \{ fill: var\(--ink\); font-weight: 600; \}/);
  assert.match(SHEET, /svg \.goalmet > rect \{ fill: var\(--paper\); stroke: var\(--ink\); stroke-width: 1; \}/);
  assert.match(SHEET, /svg \.goalmet > \.cap \{ fill: var\(--ink\); stroke: none; \}/);
  assert.match(SHEET, /svg \.goalmet > text \{ fill: var\(--ink\); \}/);
  assert.match(SHEET, /svg \.glyph \{ fill: none; stroke: var\(--paper\); stroke-width: 1\.6; \}/);
});
