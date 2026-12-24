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

/** Where a page asks for the theme switch. */
export const THEME_MARK = "<!-- theme -->";

/** Where a browser keeps a person's choice of theme. */
export const THEME_KEY = "flotilla-theme";

/**
 * The theme's script, in a page's head just after the style sheet, so it runs before the page draws: it sets
 * `data-theme` on the root to the person's kept choice, or else to the system's, follows the system and other tabs
 * while no choice is kept, and makes every theme switch on the page (`.theme`) turn dark on and off. The switch's
 * visible name follows `data-theme` in the sheet; the script keeps its spoken one (themeLabel) in step.
 */
export function themeScript(): string {
  return `<script id="theme-script">
(function () {
  var KEY = ${JSON.stringify(THEME_KEY)}, root = document.documentElement, system = matchMedia("(prefers-color-scheme: dark)"), picked = null;
  function kept() { try { var t = localStorage.getItem(KEY); return t === "dark" || t === "light" ? t : null; } catch (e) { return null; } }
  function show() {
    var theme = picked || kept() || (system.matches ? "dark" : "light");
    root.setAttribute("data-theme", theme);
    var all = document.querySelectorAll(".theme");
    for (var i = 0; i < all.length; i++) all[i].setAttribute("aria-label", "Theme: " + theme + ". Switch to " + (theme === "dark" ? "light" : "dark"));
  }
  show();
  system.addEventListener("change", show);
  addEventListener("storage", function (e) { if (e.key === KEY) { picked = null; show(); } });
  document.addEventListener("DOMContentLoaded", show);
  document.addEventListener("click", function (e) {
    var b = e.target && e.target.closest ? e.target.closest(".theme") : null;
    if (!b) return;
    picked = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    try { localStorage.setItem(KEY, picked); } catch (err) {}
    show();
  });
})();
</script>`;
}

/** What the theme switch says to a screen reader: the theme that is on, and the one a click turns on (the theme's script says the same). */
export function themeLabel(theme: "dark" | "light"): string {
  return `Theme: ${theme}. Switch to ${theme === "dark" ? "light" : "dark"}`;
}

/**
 * The theme switch: a button whose square is filled when dark is on, named for the theme that is on ("Dark" or
 * "Light"). It holds both names, and the sheet shows the one for the root's `data-theme` (`.theme` in
 * src/ui/style.css), so it reads right from the first paint; the two share one place, so the button keeps its width.
 * Its aria-label starts as the sheet's own theme (light) and the script sets it once the page is read.
 */
export function themeSwitchHtml(): string {
  return `<button class="theme small" type="button" aria-label="${themeLabel("light")}" title="Switch between light and dark"><span class="sq" aria-hidden="true"></span><span class="names"><span class="if-dark">Dark</span><span class="if-light">Light</span></span></button>`;
}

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
 * it and the theme's script just after it, and the lockup and the theme switch wherever the page asks for them. The page still loads nothing from outside itself, so a saved
 * copy keeps its style and its logo. The files are read on each call, as the pages are.
 */
export function withStyle(page: string): string {
  if (!page.includes(STYLE_MARK)) return page;
  const css = readFileSync(STYLE_SHEET, "utf8");
  return page
    .replace(STYLE_MARK, () => `${faviconLinks()}\n<style id="style-sheet">\n${css}</style>\n${themeScript()}`)
    .replaceAll(LOCKUP_MARK, () => lockupHtml())
    .replaceAll(THEME_MARK, () => themeSwitchHtml());
}
