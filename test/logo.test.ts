// The Flotilla logo (RYS-10324): the F1 formation mark, five square boxes in a V pointing right with the lead box
// filled, is in one folder with its lockup; every page the server sends names it as its favicon and shows the lockup
// top left; the server hands the icons to anyone; and README.md opens with the lockup, with screenshots of the board,
// the tree and setup under it (RYS-10321).
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { LOCKUP_MARK, LOGO_DIR, STYLE_MARK, faviconLinks, lockupHtml, markSvg, withStyle } from "../src/style.ts";
import { treeHtml, type Tree } from "../src/tree.ts";
import { serveUi } from "../src/ui/server.ts";

const logo = (name: string) => readFileSync(new URL(name, LOGO_DIR), "utf8");
const logoBytes = (name: string) => readFileSync(new URL(name, LOGO_DIR));
const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const SHEET = read("../src/ui/style.css");
const SERVER = read("../src/ui/server.ts");
const LOGIN = SERVER.slice(SERVER.indexOf("const LOGIN_PAGE = `"), SERVER.indexOf("</html>\n`;", SERVER.indexOf("const LOGIN_PAGE = `")));

/** The mark as the ticket gives it: the source every other file is drawn from. */
const F1 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" stroke="#000" stroke-width="3">
  <rect x="47" y="26" width="12" height="12" fill="#000"/>
  <rect x="29" y="14" width="12" height="12"/>
  <rect x="29" y="38" width="12" height="12"/>
  <rect x="11" y="2" width="12" height="12"/>
  <rect x="11" y="50" width="12" height="12"/>
</svg>
`;
/** The five boxes, lead first, as x,y of a 12 x 12 square. */
const BOXES = ["47,26", "29,14", "29,38", "11,2", "11,50"];
const boxes = (svg: string) => [...svg.matchAll(/<rect\b[^>]*\bx="(\d+)" y="(\d+)" width="12" height="12"[^>]*\/>/g)].map((m) => `${m[1]},${m[2]}`);
const rects = (svg: string) => [...svg.matchAll(/<rect\b[^>]*\/>/g)].map((m) => m[0]);

test("the mark and the lockup are SVG files in one folder, with the favicons", () => {
  const files = readdirSync(LOGO_DIR).sort();
  for (const f of ["mark.svg", "mark-reversed.svg", "lockup.svg", "lockup-reversed.svg", "favicon.svg", "mark-16.svg", "favicon.ico", "apple-touch-icon.png", "README.md"]) {
    assert.ok(files.includes(f), `src/ui/logo/ has no ${f}`);
  }
  // The folder ships with the package in dist/, as the server reads the icons from it.
  assert.ok(JSON.parse(read("../package.json")).files.includes("dist"));
});

test("mark.svg is F1 exactly as picked; its reversed copy swaps black for white", () => {
  assert.equal(logo("mark.svg"), F1);
  assert.equal(logo("mark-reversed.svg"), F1.replaceAll('"#000"', '"#fff"'));
  assert.deepEqual(boxes(F1), BOXES);
});

test("the lockup: the mark, then flotilla in the sheet's mono stack, 700, -0.03em, the mark 1.4 times the word", () => {
  const mono = /--mono:\s*([^;]+);/.exec(SHEET)![1].replace(/"/g, "'");
  for (const [name, ink] of [["lockup.svg", "#000"], ["lockup-reversed.svg", "#fff"]]) {
    const svg = logo(name);
    assert.deepEqual(boxes(svg), BOXES, `${name} draws the five boxes`);
    // Only the lead box is filled; the other four are outlined, in the one ink.
    assert.match(svg, new RegExp(`<g fill="none" stroke="${ink}" stroke-width="3">`));
    assert.deepEqual(rects(svg).map((r) => r.includes(`fill="${ink}"`)), [true, false, false, false, false], `${name}: only the lead box is filled`);
    assert.doesNotMatch(svg, ink === "#000" ? /#fff/i : /#000/, `${name} is in ${ink} only`);
    const text = /<text\b([^>]*)>([^<]*)<\/text>/.exec(svg);
    assert.ok(text, `${name} has the word`);
    assert.equal(text[2], "flotilla");
    const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(text[1])?.[1];
    assert.equal(attr("font-family"), mono);
    assert.equal(attr("font-weight"), "700");
    assert.equal(attr("letter-spacing"), "-0.03em");
    assert.equal(attr("fill"), ink);
    const ratio = 64 / Number(attr("font-size"));
    assert.ok(Math.abs(ratio - 1.4) < 0.01, `${name}: the mark is ${ratio.toFixed(2)} times the word`);
  }
  // On a page: the same, in the style sheet's tokens.
  assert.match(SHEET, /\.lockup \{[^}]*font: 700 var\(--t-brand\)\/1 var\(--mono\);[^}]*color: var\(--ink\);/);
  assert.match(SHEET, /\.lockup \.logo-mark \{[^}]*width: 1\.4em; height: 1\.4em; \}/);
  assert.match(SHEET, /\.lockup \.word \{ letter-spacing: -0\.03em; \}/);
});

test("a page draws mark.svg itself, in the colour of its text", () => {
  const mark = markSvg();
  assert.deepEqual(boxes(mark), BOXES);
  assert.match(mark, /^<svg class="logo-mark" aria-hidden="true" focusable="false" xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="3">/);
  assert.deepEqual(rects(mark).map((r) => r.includes('fill="currentColor"')), [true, false, false, false, false], "only the lead box is filled");
  // No colour of its own, so ink on paper and paper on ink (reversed) both come from the page.
  assert.doesNotMatch(mark, /#[0-9a-f]{3,6}\b/i);
  assert.equal(lockupHtml(), `<span class="lockup">${mark}<span class="word">flotilla</span></span>`);
});

test("the favicon is F1; only drawn at 16 px does it fill all five boxes, as the small-size rule says", () => {
  const svg = logo("favicon.svg");
  assert.deepEqual(boxes(svg), BOXES);
  const [style] = /<style>[\s\S]*?<\/style>/.exec(svg) ?? [""];
  // Outside its media queries the favicon is the mark: the lead box filled, the rest outlined.
  const plain = style.replace(/@media[^{]*\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, "");
  assert.match(svg, /^<svg [^>]*fill="none" stroke="#000" stroke-width="3">/);
  assert.match(plain, /\.lead \{ fill: #000; \}/);
  assert.doesNotMatch(plain, /(?:^|\s)rect \{/, "no rule fills every box at every size");
  assert.deepEqual(rects(svg).map((r) => r.includes('class="lead"')), [true, false, false, false, false]);
  // The two variants are the ticket's: all five filled at 16 px, and white on a dark browser theme.
  const queries = [...style.matchAll(/@media ([^{]+)\{/g)].map((m) => m[1].trim());
  assert.deepEqual(queries, ["(max-width: 16px)", "(prefers-color-scheme: dark)", "(prefers-color-scheme: dark) and (max-width: 16px)"]);
  // mark-16.svg is the mark with every box filled: the source of the ICO's 16 px layer only.
  assert.equal(logo("mark-16.svg"), F1.replace('fill="none" stroke="#000"', 'fill="#000" stroke="#000"').replace(' fill="#000"/>', "/>"));
});

test("the bitmap fallbacks: an ICO of 16, 32 and 48, and a 180 px home-screen icon", () => {
  const ico = logoBytes("favicon.ico");
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2)], [0, 1], "an icon file");
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256);
  assert.deepEqual(sizes, [16, 32, 48]);
  const png = logoBytes("apple-touch-icon.png");
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
});

const SVG_ICON = `data:image/svg+xml;base64,${logoBytes("favicon.svg").toString("base64")}`;

/** That a page as sent names the favicons in its head and shows the lockup once, where `place` says. */
function hasLogo(name: string, page: string, place: RegExp) {
  const head = page.slice(0, page.indexOf("</head>") > 0 ? page.indexOf("</head>") : page.indexOf("<body") > 0 ? page.indexOf("<body") : page.indexOf("<main"));
  assert.ok(head.includes(`<link rel="icon" href="/favicon.ico" sizes="32x32">`), `${name} has no ICO favicon`);
  assert.ok(head.includes(`<link rel="icon" href="${SVG_ICON}" type="image/svg+xml">`), `${name} has no SVG favicon`);
  assert.ok(head.includes(`<link rel="apple-touch-icon" href="/apple-touch-icon.png">`), `${name} has no home-screen icon`);
  // The ICO comes before the SVG, so a browser that takes both picks the SVG.
  assert.ok(head.indexOf("/favicon.ico") < head.indexOf(SVG_ICON), `${name}: the ICO is not first`);
  assert.equal(page.split('<span class="lockup">').length - 1, 1, `${name} shows the lockup once`);
  assert.match(page, place, `${name}: the lockup is not top left`);
  assert.ok(!page.includes(LOCKUP_MARK) && !page.includes(STYLE_MARK), `${name} still has a mark in it`);
}
const at = (before: string, after: string) => new RegExp(`${before}${lockupHtml().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${after}`);

test("every page the server sends has the favicon and the lockup top left", async () => {
  const open = await serveUi(undefined, { config: defaultConfig(), port: 0, saveConfig: () => {} });
  try {
    const get = async (path: string) => {
      const res = await fetch(new URL(path, open.url));
      assert.equal(res.status, 200, path);
      return res.text();
    };
    // The board, whose header setup shares: the lockup is the header's first thing.
    hasLogo("the board", await get("/"), at("<body>\\n<header>\\n  <h1>", "</h1>\\n  <div class=\"newboat\""));
    // The tree: above its heading.
    hasLogo("the tree", await get("/tree"), at("<main>\\n  <header>\\n    ", "\\n    <h1 id=\"h1\"></h1>"));
    // The style sheet drawn in itself: above its heading, and four more in its Logo section.
    const style = await get("/style");
    assert.match(style, at("<main>\\n  <header>\\n    ", "\\n    <h1>Flotilla style sheet</h1>"));
    assert.equal(style.split('<span class="lockup">').length - 1, 5);
    assert.match(style, /<h2>Logo<\/h2>/);
  } finally {
    await open.close();
  }

  // Sign-in, as a browser with no session is given it: the lockup heads the card.
  const locked = await serveUi(undefined, { config: defaultConfig(), port: 0, authToken: "logo-test-token-0123456789", saveConfig: () => {} });
  try {
    for (const path of ["/", "/tree"]) {
      const res = await fetch(new URL(path, locked.url));
      assert.equal(res.status, 401);
      hasLogo(`sign-in at ${path}`, await res.text(), at("<main>\\n  <h1>", "</h1>\\n  <p>Enter the access token"));
    }
  } finally {
    await locked.close();
  }

  // A saved tree (`flotilla tree --html`) opens with no server, so its favicon and lockup are in the file.
  const tree: Tree = { meta: { h1: "Work tree", counts: [], needs: [], note: "" }, owners: [] } as unknown as Tree;
  hasLogo("a saved tree", treeHtml(tree), at("<main>\\n  <header>\\n    ", "\\n    <h1 id=\"h1\"></h1>"));

  // Every page source asks for the lockup and the style sheet; none spells out the logo itself.
  for (const [name, html] of Object.entries({ "index.html": read("../src/ui/index.html"), "tree.html": read("../src/ui/tree.html"), "sign-in page": LOGIN, "style.html": read("../src/ui/style.html") })) {
    assert.ok(html.includes(LOCKUP_MARK) && html.includes(STYLE_MARK), `${name} does not ask for the logo`);
    assert.ok(!html.includes('<rect x="47" y="26"'), `${name} holds a copy of the mark`);
    assert.equal(withStyle(html).split(faviconLinks()).length - 1, 1, `${name} names its favicons once`);
  }
});

test("the icons are served to anyone, signed in or not, and nothing else from the folder is", async () => {
  const ui = await serveUi(undefined, { config: defaultConfig(), port: 0, authToken: "logo-test-token-0123456789", saveConfig: () => {} });
  try {
    for (const [path, file, type] of [["/favicon.ico", "favicon.ico", "image/x-icon"], ["/favicon.svg", "favicon.svg", "image/svg+xml"], ["/apple-touch-icon.png", "apple-touch-icon.png", "image/png"]]) {
      const res = await fetch(new URL(path, ui.url));
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("content-type"), type);
      assert.match(res.headers.get("content-security-policy") ?? "", /^default-src 'none'/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), logoBytes(file), `${path} is ${file}`);
      const head = await fetch(new URL(path, ui.url), { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-length"), String(logoBytes(file).length));
    }
    for (const path of ["/mark.svg", "/logo/mark.svg", "/favicon.png", "/README.md"]) {
      assert.equal((await fetch(new URL(path, ui.url))).status, 401, `${path} is not an icon`);
    }
    // An icon is read, never written.
    const post = await fetch(new URL("/favicon.ico", ui.url), { method: "POST", headers: { "x-flotilla": "1" } });
    assert.equal(post.status, 401);
  } finally {
    await ui.close();
  }
});

test("README.md opens with the lockup, reversed on a dark theme", () => {
  const readme = read("../README.md");
  const top = readme.slice(0, readme.indexOf("</h1>") + 5);
  assert.ok(readme.startsWith("<h1>\n  <picture>"), "README.md does not open with the lockup");
  assert.match(top, /<source media="\(prefers-color-scheme: dark\)" srcset="src\/ui\/logo\/lockup-reversed\.svg">/);
  assert.match(top, /<img src="src\/ui\/logo\/lockup\.svg" alt="Flotilla" height="48">/);
  for (const m of top.matchAll(/(?:src|srcset)="([^"]+)"/g)) assert.ok(existsSync(new URL(`../${m[1]}`, import.meta.url)), `${m[1]} is not in the repo`);
});

test("README.md shows the board, the tree and setup under the lockup (RYS-10321), each a file in the repo with alt text", () => {
  const readme = read("../README.md");
  const afterLockup = readme.slice(readme.indexOf("</h1>") + 5);
  const shots = [...afterLockup.slice(0, afterLockup.indexOf("\n## ")).matchAll(/<img src="(docs\/screenshots\/[^"]+)" alt="([^"]*)"/g)];
  assert.deepEqual(shots.map((m) => m[1]).sort(), ["docs/screenshots/04-board.png", "docs/screenshots/17-setup.png", "docs/screenshots/18-tree.png"]);
  for (const [, src, alt] of shots) {
    assert.ok(existsSync(new URL(`../${src}`, import.meta.url)), `${src} is not in the repo`);
    assert.ok(alt.trim().length > 20, `${src} has no alt text that says what it shows`);
  }
});
