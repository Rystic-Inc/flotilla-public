import { readFileSync } from "node:fs";

/** The style sheet (src/ui/style.css): the one home of Flotilla's style (tokens, type, box states, geometry, motion). */
export const STYLE_SHEET = new URL("./ui/style.css", import.meta.url);

/** Where a page asks for the style sheet. */
export const STYLE_MARK = "<!-- style.css -->";

/**
 * The logo's one folder (src/ui/logo/, see its README.md): the F1 formation mark, five square boxes in a V pointing
 * right with the lead one filled; the lockup (the mark, then "flotilla"); their reversed copies; and the favicons.
 */
export const LOGO_DIR = new URL("./ui/logo/", import.meta.url);

/** Where a page asks for the lockup. */
export const LOCKUP_MARK = "<!-- lockup -->";

/**
 * The favicons a page names. The ICO, for a browser that takes no SVG icon, comes first and says its size, so a
 * browser that does take one still picks the SVG. The SVG is put in the page itself, so a saved copy keeps it.
 */
export function faviconLinks(): string {
  const svg = readFileSync(new URL("favicon.svg", LOGO_DIR)).toString("base64");
  return [
    `<link rel="icon" href="/favicon.ico" sizes="32x32">`,
    `<link rel="icon" href="data:image/svg+xml;base64,${svg}" type="image/svg+xml">`,
    `<link rel="apple-touch-icon" href="/apple-touch-icon.png">`,
  ].join("\n");
}

/**
 * The F1 mark as a page draws it: src/ui/logo/mark.svg in the colour of the text around it (ink on paper, paper
 * on ink), sized by the style sheet's `.lockup` rules.
 */
export function markSvg(): string {
  return readFileSync(new URL("mark.svg", LOGO_DIR), "utf8")
    .trim()
    .replace(/\s*\n\s*/g, "")
    .replaceAll('"#000"', '"currentColor"')
    .replace("<svg ", '<svg class="logo-mark" aria-hidden="true" focusable="false" ');
}

/** The lockup: the mark, then the word `flotilla`, as the style sheet sets it (`.lockup` in src/ui/style.css). */
export function lockupHtml(): string {
  return `<span class="lockup">${markSvg()}<span class="word">flotilla</span></span>`;
}

/**
 * A page with the style sheet put in its head where it says `<!-- style.css -->`, with the favicons just before
 * it, and the lockup wherever the page asks for it. The page still loads nothing from outside itself, so a saved
 * copy keeps its style and its logo. The files are read on each call, as the pages are.
 */
export function withStyle(page: string): string {
  if (!page.includes(STYLE_MARK)) return page;
  const css = readFileSync(STYLE_SHEET, "utf8");
  return page
    .replace(STYLE_MARK, () => `${faviconLinks()}\n<style id="style-sheet">\n${css}</style>`)
    .replaceAll(LOCKUP_MARK, () => lockupHtml());
}
