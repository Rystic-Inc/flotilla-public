/** A request that would bypass the page's coordinator seats, locally or over HTTP. */
export class PageOnlyError extends Error {
  static readonly code = "PAGE_ONLY";

  constructor(url?: string) {
    super('only the running page can wake or resume coordinators; use `flotilla ask <coordinator> "…"` to send a message.' + (url ? "\n" + url : ""));
  }
}
