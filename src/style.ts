import { readFileSync } from "node:fs";

/** The style sheet (src/ui/style.css): the one home of Flotilla's style (tokens, type, box states, geometry, motion). */
export const STYLE_SHEET = new URL("./ui/style.css", import.meta.url);

/** Where a page asks for the style sheet. */
export const STYLE_MARK = "<!-- style.css -->";

/**
 * A page with the style sheet put in its head where it says `<!-- style.css -->`, so the page
 * still loads nothing from outside itself and a saved copy carries its style. Read on each call,
 * as the pages are.
 */
export function withStyle(page: string): string {
  if (!page.includes(STYLE_MARK)) return page;
  const css = readFileSync(STYLE_SHEET, "utf8");
  return page.replace(STYLE_MARK, () => `<style id="style-sheet">\n${css}</style>`);
}
