// What a page's browser tab is called. Run locally, each page keeps its own title ("Flotilla", "Work tree",
// "Flotilla — Sign in", "Flotilla style sheet"). On a cloud home box, every tab is the box's name first, so
// the box's tabs tell themselves apart from another box's and from a page run locally: the board is the
// box's name alone ("zach-home"), and every other page is the name, a dash, and the page ("zach-home — Sign in",
// "zach-home — Work tree", "zach-home — Style sheet"). The logo lockup at the top of a page stays as it is.

/** The pages the server sends, as each is titled with no home box. */
export const LOCAL_TITLES = {
  board: "Flotilla",
  signIn: "Flotilla — Sign in",
  tree: "Work tree",
  style: "Flotilla style sheet",
} as const;

export type PageName = keyof typeof LOCAL_TITLES;

/** Each page on a home box, after the box's name and a dash; the board is the box's name alone. */
const ON_BOX: Record<PageName, string> = { board: "", signIn: "Sign in", tree: "Work tree", style: "Style sheet" };

/** A page's title: on a home box (`box`), the box's name and the page; else the page's own. */
export function pageTitle(page: PageName, box?: string): string {
  const name = box?.trim();
  if (!name) return LOCAL_TITLES[page];
  return ON_BOX[page] ? `${name} — ${ON_BOX[page]}` : name;
}

/**
 * The work tree's title, as its page sets it once it has the tree (src/ui/tree.html says it the same way): "Work
 * tree", or "Work tree: <heading>" when the heading is a goal, after the box's name on a home box.
 */
export function treeTitle(h1?: string, box?: string): string {
  const tree = h1 && h1 !== LOCAL_TITLES.tree ? `${LOCAL_TITLES.tree}: ${h1}` : LOCAL_TITLES.tree;
  const name = box?.trim();
  return name ? `${name} — ${tree}` : tree;
}

/** Text as HTML puts it in an element or an attribute. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The page with its `<title>` set to `title`, HTML-escaped. */
export function withTitle(page: string, title: string): string {
  return page.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(title)}</title>`);
}
