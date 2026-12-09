// Which repositories a GitHub token reaches, asked of GitHub itself. A boat that launches boats
// holds a GitHub token for them only when GitHub says it reaches nothing beyond its pack's repositories.

/** What GitHub says a token reaches: the repositories as `owner/name`, or why it is not limited to a list. */
export type GitHubReach = { repos: string[] } | { why: string };

/** Tokens that reach every repository their user can (a classic token or a gh/OAuth login), told by their prefix. */
const UNSCOPED_PREFIXES: [prefix: string, what: string][] = [
  ["ghp_", "is a classic personal access token"],
  ["gho_", "is an OAuth login (such as `gh auth token`)"],
  ["ghu_", "is a GitHub App user login"],
];

const PAGES = 3;

/**
 * Asks GitHub which repositories `token` reaches. An installation token (`ghs_`) lists its own
 * repositories; a fine-grained token lists the repositories it was granted through `/user/repos`. A
 * classic token or an OAuth login reaches whatever its user can, so it is never a limited token.
 */
export async function githubTokenReach(token: string, fetchImpl: typeof fetch = fetch, api = "https://api.github.com"): Promise<GitHubReach> {
  for (const [prefix, what] of UNSCOPED_PREFIXES) if (token.startsWith(prefix)) return { why: `${what}, which reaches every repository its user can` };
  const installation = token.startsWith("ghs_");
  const repos: string[] = [];
  for (let page = 1; page <= PAGES; page++) {
    const url = installation ? `${api}/installation/repositories?per_page=100&page=${page}` : `${api}/user/repos?per_page=100&page=${page}`;
    let res: Response;
    try {
      res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "flotilla" } });
    } catch (e) {
      return { why: `could not be checked: GitHub could not be reached (${(e as Error).message})` };
    }
    if (!res.ok) return { why: `could not be checked: GitHub answered ${res.status}` };
    // A classic token answers with its scopes; it is not limited to repositories whatever it lists.
    if (res.headers.get("x-oauth-scopes") !== null) return { why: "is a classic token, which reaches every repository its user can" };
    const body = (await res.json()) as { repositories?: { full_name?: string }[] } | { full_name?: string }[];
    const rows = Array.isArray(body) ? body : (body.repositories ?? []);
    repos.push(...rows.map((r) => String(r.full_name ?? "")).filter(Boolean));
    if (rows.length < 100) return { repos };
  }
  return { why: `reaches more than ${PAGES * 100} repositories` };
}

/**
 * Whether a token's reach stays inside `allowed` (owner/name, compared without case). A token that
 * reaches no repository at all is no use to a boat, so it does not count as limited either.
 */
export function reachWithin(reach: GitHubReach, allowed: string[]): { ok: true } | { ok: false; why: string } {
  if ("why" in reach) return { ok: false, why: reach.why };
  const want = new Set(allowed.map((r) => r.toLowerCase()));
  const extra = reach.repos.filter((r) => !want.has(r.toLowerCase()));
  if (extra.length) return { ok: false, why: `reaches ${extra.length} other repositor${extra.length === 1 ? "y" : "ies"} (${extra.slice(0, 3).join(", ")}${extra.length > 3 ? ", …" : ""})` };
  if (!reach.repos.length) return { ok: false, why: "reaches none of them" };
  return { ok: true };
}
