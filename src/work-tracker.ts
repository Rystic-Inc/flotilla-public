// Moves work items on their own from what flotilla sees on Boat and GitHub,
// and keeps each boat's git branch and pull request on its item before the
// boat is gone. The page runs one pass every few seconds; a boat is read for
// its branch before `fleet stop` deletes it and on the usage sweep.
import { execFile } from "node:child_process";
import { pushCiFor } from "./config.ts";
import { CI_QUERY, latestByName, ciEvents, ciMessage, ciSnapshot, logTail, type CiAnswer, type CiCheck } from "./ci.ts";
import { FLOTILLA } from "./senders.ts";
import { quietly } from "./audit.ts";
import { glanceFleet, type Glance } from "./checkin.ts";
import type { BoatInfo, Fleet } from "./fleet.ts";
import { asRead, decidingPr, prsOfItem, waitsOnCoordinator, waitsOnNoOne, type BoatBranchRecord, type PrReview, type PullRequest, type WorkItem, type WorkState, type WorkStore } from "./work.ts";

export { decidingPr, prsOfItem } from "./work.ts";

/** How often the page moves items, by default. */
export const WORK_SYNC_SECONDS = 15;

/** A boat whose work item is in progress gets more time once it has less than this left. */
export const KEEP_ALIVE_WHEN_LEFT_MS = 20 * 60_000;
/** Each time it gets more, its end moves to this long from now (never past its ceiling). */
export const KEEP_ALIVE_BY_MS = 60 * 60_000;
/** The default `boat.maxLifetimeSeconds`: a boat is kept on for its item for at most this long after it started. */
export const DEFAULT_MAX_LIFETIME_SECONDS = 12 * 3600;
/** Boat states a boat answers in, and so can be given more time in. */
const KEEP_ALIVE_STATES = new Set(["ready", "idle", "running"]);

/**
 * The end a boat that started at `createdAt` can be given when it is asked to run until `now + wantMs`: never past
 * `ceilingMs` after it started. With no ceiling (0 or less) or no known start, it gets what was asked.
 */
export function lifetimeCap(createdAt: string | undefined, now: number, wantMs: number, ceilingMs: number): { until: number; capped: boolean } {
  const want = now + wantMs;
  const started = createdAt ? Date.parse(createdAt) : NaN;
  if (!(ceilingMs > 0) || !Number.isFinite(started)) return { until: want, capped: false };
  const until = Math.min(want, started + ceilingMs);
  return { until, capped: until < want };
}

/**
 * How much more time a boat gets for its work item, if any: only while the item is in progress (`now`), the
 * boat is live and its end is less than `KEEP_ALIVE_WHEN_LEFT_MS` away. Its end moves to `KEEP_ALIVE_BY_MS` from
 * now, but never past `ceilingMs` after it started. `ttlSeconds` is what is asked of Boat: time left from now.
 *
 * With `hold` (the boat's coordinator is paused) the boat is kept on whatever its item's state and past the
 * ceiling: a boat's disk is not kept when it ends, so a paused boat that ended would lose what is only on it.
 */
export function keepAlivePlan(
  boat: Pick<BoatInfo, "state" | "createdAt" | "expiresAt">,
  itemState: WorkState | undefined,
  now: number,
  ceilingMs: number,
  hold = false,
): { ttlSeconds: number; until: number } | undefined {
  if (hold) {
    if (!KEEP_ALIVE_STATES.has(boat.state)) return undefined;
    const end = boat.expiresAt ? Date.parse(boat.expiresAt) : NaN;
    if (!Number.isFinite(end) || end - now > KEEP_ALIVE_WHEN_LEFT_MS) return undefined;
    return { ttlSeconds: Math.ceil(KEEP_ALIVE_BY_MS / 1000), until: now + KEEP_ALIVE_BY_MS };
  }
  if (itemState !== "now" || !KEEP_ALIVE_STATES.has(boat.state) || !(ceilingMs > 0)) return undefined;
  const ends = boat.expiresAt ? Date.parse(boat.expiresAt) : NaN;
  const started = boat.createdAt ? Date.parse(boat.createdAt) : NaN;
  // A boat with no end (no auto-stop) needs nothing; one that does not say when it started has no ceiling to keep to.
  if (!Number.isFinite(ends) || !Number.isFinite(started) || ends - now > KEEP_ALIVE_WHEN_LEFT_MS) return undefined;
  const { until } = lifetimeCap(boat.createdAt, now, KEEP_ALIVE_BY_MS, ceilingMs);
  // At its ceiling (or as good as): it ends when it ends.
  if (until - Math.max(ends, now) < 60_000) return undefined;
  return { ttlSeconds: Math.ceil((until - now) / 1000), until };
}

/** What a pull request is, from GitHub. */
export interface GitHubReader {
  pull(repo: string, number: number, ci?: boolean): Promise<PullRequest | undefined>;
  /**
   * The newest pull request from this branch, open or not, opened at or after
   * `since` (ms) when given, and, when `commits` is given, whose head commit is
   * one of them: a branch name alone may be another boat's or another run's.
   */
  pullForBranch(repo: string, branch: string, since?: number, commits?: ReadonlySet<string>, ci?: boolean): Promise<PullRequest | undefined>;
  tail?(repo: string, check: CiCheck): Promise<string | undefined>;
}

/** A git branch a boat's repository is on. */
export interface BoatBranch {
  repo: string;
  branch: string;
}

/** What a boat's clones show: their work branches, per repository the commits made in them, and per `repo:branch` the boat's own commits at its tip. */
export interface BoatGit {
  branches: BoatBranch[];
  commits: Map<string, Set<string>>;
  heads: Map<string, Set<string>>;
}

const PR_URL_RE = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/;
const DEFAULT_BRANCHES = new Set(["main", "master", "trunk", "develop", "HEAD", ""]);

export function parsePrUrl(url: string): { repo: string; number: number; url: string } | undefined {
  const m = PR_URL_RE.exec(url);
  return m ? { repo: m[1], number: Number(m[2]), url: `https://github.com/${m[1]}/pull/${m[2]}` } : undefined;
}

function matchesHead(b: BoatBranchRecord, pr: PullRequest): boolean {
  return b.repo === pr.repo && b.branch === pr.branch && !!pr.head && !!b.heads?.includes(pr.head);
}

/** An item can have several boats, and a boat name can be reused. Only credit the
 * sandbox that pushed the matching tip. Legacy records without an id cannot do that. */
export function verifiedPrsBySandbox(items: WorkItem[]): Map<string, string[]> {
  const urls = new Map<string, string[]>();
  for (const item of items) {
    for (const b of item.boatBranches ?? []) {
      if (!b.sandboxId) continue;
      for (const pr of prsOfItem(item)) {
        if (!matchesHead(b, pr)) continue;
        const list = urls.get(b.sandboxId) ?? [];
        list.push(pr.url);
        urls.set(b.sandboxId, list);
      }
    }
  }
  return urls;
}

/** `owner/name` from a git remote, whichever form; any credentials in it are dropped. */
export function repoOfRemote(remote: string): string | undefined {
  const m = /github\.com[:/]+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/**
 * Lists, per repository under the boat's home, the branch it is on and the
 * other local branches newest first, as `remote<TAB>branch<TAB>tip` lines; the
 * branches it has on the remote as `remote<TAB>~branch<TAB>commit` (a boat may
 * push under another name than its local branch's); and the commits the boat
 * made itself, as `remote<TAB>@<TAB>commit`. Those are read from its clone's
 * reflog: a commit, amend, merge, revert, cherry-pick or rebased pick made there,
 * never one it fetched, pulled, reset to or checked out (`gh pr checkout` of another
 * boat's pull request). A clone with no reflog falls back to the commits on its
 * branches that are not on the remote's default branch. Only the repository's
 * `owner/name` is kept from the remote.
 */
export const BOAT_BRANCHES_SCRIPT = [
  "for g in $(find ~ -maxdepth 4 -name .git -not -path '*/node_modules/*' 2>/dev/null | head -20); do",
  '  r=$(dirname "$g"); u=$(git -C "$r" remote get-url origin 2>/dev/null | sed -E "s|//[^@/]*@|//|") || continue;',
  '  printf "%s\\t%s\\t%s\\n" "$u" "$(git -C "$r" rev-parse --abbrev-ref HEAD 2>/dev/null)" "$(git -C "$r" rev-parse HEAD 2>/dev/null)";',
  '  git -C "$r" for-each-ref --sort=-committerdate --format="%(refname:short) %(objectname)" refs/heads 2>/dev/null | head -10 | while read -r b c; do printf "%s\\t%s\\t%s\\n" "$u" "$b" "$c"; done;',
  '  git -C "$r" for-each-ref --sort=-committerdate --format="%(refname:lstrip=3) %(objectname)" refs/remotes/origin 2>/dev/null | head -30 | while read -r b c; do printf "%s\\t~%s\\t%s\\n" "$u" "$b" "$c"; done;',
  '  if [ -n "$(git -C "$r" reflog -n 1 2>/dev/null)" ]; then',
  '    git -C "$r" reflog -n 500 --format="%H %gs" 2>/dev/null | while read -r c a; do case "$a" in *Fast-forward*|*"(start)"*|*"(abort)"*) ;; commit*|merge*|revert*|cherry-pick*|rebase*|"pull --rebase"*|"pull: Merge"*|am*) printf "%s\\t@\\t%s\\n" "$u" "$c";; esac; done;',
  '  else',
  '    d=$(git -C "$r" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null);',
  '    git -C "$r" rev-list -n 200 HEAD --branches ${d:+--not "$d"} 2>/dev/null | while read -r c; do printf "%s\\t@\\t%s\\n" "$u" "$c"; done;',
  '  fi;',
  "done",
].join("\n");

/**
 * The script's output: every work branch once, a repository's current one
 * first (default branches left out), and the commits made in each
 * repository. A branch counts only when its tip is one of the boat's own
 * commits (a local branch listed with no tip counts as before tips were read),
 * so another boat's branch it fetched or checked out is not its work.
 */
export function readBoatGit(stdout: string): BoatGit {
  const branches: BoatBranch[] = [];
  const commits = new Map<string, Set<string>>();
  const refs: { repo: string; branch: string; commit?: string; local: boolean }[] = [];
  const add = (repo: string, b: string) => {
    if (!DEFAULT_BRANCHES.has(b) && !branches.some((x) => x.repo === repo && x.branch === b)) branches.push({ repo, branch: b });
  };
  for (const line of stdout.split("\n")) {
    const [remote, field, commit] = line.split("\t");
    const repo = remote ? repoOfRemote(remote) : undefined;
    const b = field?.trim() ?? "";
    if (!repo) continue;
    if (b === "@") {
      if (!commits.has(repo)) commits.set(repo, new Set());
      if (commit?.trim()) commits.get(repo)!.add(commit.trim());
    } else if (b.startsWith("~")) {
      if (commit?.trim()) refs.push({ repo, branch: b.slice(1), commit: commit.trim(), local: false });
    } else {
      refs.push({ repo, branch: b, ...(commit?.trim() ? { commit: commit.trim() } : {}), local: true });
    }
  }
  // Local branches first, in the order listed (the current one first), then those on the remote.
  const heads = new Map<string, Set<string>>();
  for (const r of [...refs.filter((x) => x.local), ...refs.filter((x) => !x.local)]) {
    if (r.local && !r.commit) add(r.repo, r.branch);
    else if (r.commit && commits.get(r.repo)?.has(r.commit)) {
      add(r.repo, r.branch);
      const key = branchKey(r);
      if (!heads.has(key)) heads.set(key, new Set());
      heads.get(key)!.add(r.commit);
    }
  }
  return { branches, commits, heads };
}

/** Every work branch in the script's output, once each, a repository's current one first; default branches are left out. */
export function boatBranches(stdout: string): BoatBranch[] {
  return readBoatGit(stdout).branches;
}

/** The work branch in the script's output: the first one that is not a default branch. */
export function parseBoatBranches(stdout: string): BoatBranch | undefined {
  return boatBranches(stdout)[0];
}

type GhPull = {
  html_url: string;
  number: number;
  state: string;
  draft?: boolean;
  created_at?: string;
  mergeable_state?: string;
  merged_at: string | null;
  closed_at: string | null;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
  auto_merge?: unknown;
  labels?: { name?: string }[];
  user?: { login?: string };
};

const AUTOMERGE_LABEL_RE = /(^|[-_ ])auto-?merge$/i;
const OPT_OUT_LABEL_RE = /^no[-_ ]?auto-?merge$|^needs[-_ ](human|person|you|review)$|^blocked$/i;

/** GitHub merges it on its own once its checks pass: auto-merge is on, or an automerge label is set and no label asks for a person. */
export function mergesItself(p: Pick<GhPull, "auto_merge" | "labels">): boolean {
  const names = (p.labels ?? []).map((l) => l.name ?? "");
  if (names.some((n) => OPT_OUT_LABEL_RE.test(n))) return false;
  return Boolean(p.auto_merge) || names.some((n) => AUTOMERGE_LABEL_RE.test(n));
}
type GhCheckRun = { id?: number; status: string; conclusion: string | null; name?: string; started_at?: string | null };
type GhCheckRuns = { check_runs?: GhCheckRun[] };
type GhStatus = { state?: string; statuses?: { context?: string; state?: string }[] };
type GhReview = { id: number; user?: { login?: string } | null; state?: string; body?: string | null; submitted_at?: string; html_url?: string };
type GhReviewComment = { in_reply_to_id?: number | null };

const BAD_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

/**
 * Each check's newest run. A check run again (re-run by hand, or queued anew after a run of it was
 * cancelled because a newer one started) is judged by that newest run alone: one queued is not failing.
 */
export function newestRuns(runs: GhCheckRuns | undefined): GhCheckRun[] {
  return latestByName(runs?.check_runs ?? [], (r) => ({ name: r.name, id: r.id, started: r.started_at ?? undefined }));
}

/** One word for a commit's checks and statuses: failing if any failed, pending if any still run, green if all passed; none at all is undefined. Each check by its newest run. */
export function checksOf(runs: GhCheckRuns | undefined, status: GhStatus | undefined): PullRequest["checks"] {
  const list = newestRuns(runs);
  const hasStatuses = Boolean(status?.statuses?.length);
  if (!list.length && !hasStatuses) return undefined;
  if (list.some((r) => r.conclusion && BAD_CONCLUSIONS.has(r.conclusion)) || (hasStatuses && (status!.state === "failure" || status!.state === "error"))) return "failing";
  if (list.some((r) => r.status !== "completed") || (hasStatuses && status!.state === "pending")) return "pending";
  return "green";
}

/** The names of a commit's failing checks and statuses, each once, at most eight. */
export function failingChecks(runs: GhCheckRuns | undefined, status: GhStatus | undefined): string[] {
  const names = [
    ...newestRuns(runs).filter((r) => r.conclusion && BAD_CONCLUSIONS.has(r.conclusion)).map((r) => r.name ?? "a check"),
    ...(status?.statuses ?? []).filter((x) => x.state === "failure" || x.state === "error").map((x) => x.context ?? "a status"),
  ].map(checkName);
  return [...new Set(names)].slice(0, 8);
}

/** A check's name as a line can hold it: no control characters, at most 80 characters. */
function checkName(s: string): string {
  const one = s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return one.length > 80 ? `${one.slice(0, 79)}…` : one || "a check";
}

const REVIEW_STATES: Record<string, PrReview["state"]> = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented" };
/** How far back the newest review is looked for among the author's own replies. */
const OWN_REVIEWS_LOOKED_AT = 5;

/**
 * The newest review that counts, from GitHub's list (oldest first). A review its author left on their
 * own pull request counts only when it says something new: a body, or a comment that is not a reply
 * (answering a review comment makes a review of its own). Boats push as the person, so the person's own
 * review of a boat's pull request is the author's too.
 */
export async function newestReview(reviews: GhReview[], author: string | undefined, comments: (id: number) => Promise<GhReviewComment[] | undefined>): Promise<PrReview | undefined> {
  let own = 0;
  for (const r of [...reviews].reverse()) {
    const state = REVIEW_STATES[r.state ?? ""];
    if (!state || typeof r.id !== "number") continue;
    const by = (r.user?.login ?? "").replace(/[^A-Za-z0-9_.\[\]-]/g, "").slice(0, 60) || "someone";
    if (author && r.user?.login === author && !r.body?.trim()) {
      if (++own > OWN_REVIEWS_LOOKED_AT) return undefined;
      const list = await comments(r.id).catch(() => undefined);
      if (!list?.some((c) => !c.in_reply_to_id)) continue;
    }
    return { id: r.id, by, state, ...(r.submitted_at ? { at: r.submitted_at } : {}), ...(r.html_url ? { url: r.html_url } : {}) };
  }
  return undefined;
}

function toPull(repo: string, p: GhPull, now: number): PullRequest {
  return {
    url: p.html_url,
    repo,
    number: p.number,
    state: p.merged_at ? "merged" : p.state === "closed" ? "closed" : "open",
    ...(p.head?.ref ? { branch: p.head.ref } : {}),
    ...(p.head?.sha ? { head: p.head.sha } : {}),
    ...(p.user?.login ? { author: p.user.login } : {}),
    ...(p.draft ? { draft: true } : {}),
    ...(!p.merged_at && p.state !== "closed" && !p.draft && mergesItself(p) ? { automerge: true } : {}),
    ...(p.created_at ? { createdAt: p.created_at } : {}),
    ...(p.merged_at ? { mergedAt: p.merged_at } : {}),
    ...(p.closed_at ? { closedAt: p.closed_at } : {}),
    checkedAt: now,
  };
}

/** Where the GitHub token comes from; `forget` drops one GitHub refused, so the next read looks again. */
export interface TokenSource {
  (): Promise<string | undefined>;
  forget?: () => void;
}

/**
 * REST and GraphQL have separate budgets. REST ETags detect changes; a changed
 * check list gets one rollup instead of the usual combined-status request.
 */
export function githubReader(token: TokenSource, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): GitHubReader {
  const cache = new Map<string, { etag: string; body: unknown }>();
  let pausedUntil = 0;
  let graphPausedUntil = 0;
  const graphRetry = new Map<string, { until: number; delay: number }>();
  const enriched = new Map<string, { signature: string; summary: Partial<PullRequest>; refresh: number; attempts: number; status?: string }>();
  const request = async (path: string, etag?: string, query?: object): Promise<Response> => {
    if (query && now() < graphPausedUntil) throw new Error("GraphQL paused");
    if (!query && now() < pausedUntil) throw new Error(`GitHub's rate limit is spent until ${new Date(pausedUntil).toISOString()}`);
    const t = await token();
    if (query && !t) throw new Error("GraphQL needs a GitHub login");
    const res = await fetchImpl(`https://api.github.com${path}`, {
      ...(query ? { method: "POST", body: JSON.stringify(query) } : {}),
      headers: {
        accept: "application/vnd.github+json",
        ...(query ? { "content-type": "application/json" } : {}),
        ...(path.endsWith("/logs") ? { "x-github-api-version": "2026-03-10" } : {}),
        "user-agent": "flotilla",
        ...(t ? { authorization: `Bearer ${t}` } : {}),
        ...(etag ? { "if-none-match": etag } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) token.forget?.();
    if ((res.status === 403 || res.status === 429) && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"))) {
      const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
      const retry = Number(res.headers.get("retry-after")) * 1000;
      const until = reset > now() ? reset : now() + (retry > 0 ? retry : 60_000);
      if (query) graphPausedUntil = until;
      else pausedUntil = until;
    }
    if (!res.ok && res.status !== 304 && res.status !== 404) throw new Error(`GitHub ${path.split("?")[0]}: HTTP ${res.status}`);
    return res;
  };
  const get = async (path: string): Promise<unknown> => {
    const hit = cache.get(path);
    const res = await request(path, hit?.etag);
    if (res.status === 304 && hit) return hit.body;
    if (res.status === 404) return undefined;
    const body = await res.json();
    const etag = res.headers.get("etag");
    if (etag) cache.set(path, { etag, body });
    return body;
  };
  // An open pull request's checks and reviews are read with it; a finished one's no longer matter.
  const withChecks = async (repo: string, p: GhPull | undefined, ci?: boolean): Promise<PullRequest | undefined> => {
    if (!p) return undefined;
    const pr = toPull(repo, p, now());
    if (pr.state !== "open") return pr;
    const readReviews = get(`/repos/${repo}/pulls/${p.number}/reviews?per_page=100`).catch(() => undefined) as Promise<GhReview[] | undefined>;
    const readChecks = async (): Promise<Partial<PullRequest>> => {
      if (!p.head?.sha) return {};
      const commits = `/repos/${repo}/commits/${p.head.sha}`;
      const readRuns = get(commits + "/check-runs?per_page=100").catch(() => undefined) as Promise<GhCheckRuns | undefined>;
      const readStatus = () => get(commits + "/status").catch(() => undefined) as Promise<GhStatus | undefined>;
      const [runs, status] = await Promise.all([readRuns, !ci ? readStatus() : undefined]);
      const basic = (statuses?: GhStatus): Partial<PullRequest> => {
        const checks = checksOf(runs, statuses);
        const failing = checks === "failing" ? failingChecks(runs, statuses) : [];
        return { ...(checks ? { checks } : {}), ...(failing.length ? { failing } : {}) };
      };
      if (!ci) return basic(status);
      const signature = JSON.stringify([pr.head, p.base?.ref, p.mergeable_state, runs, (await readReviews)?.at(-1)?.id]);
      const hit = enriched.get(pr.url);
      const retry = graphRetry.get(pr.url);
      if (now() < (retry?.until ?? 0) || now() < graphPausedUntil || !(await token())) return basic(await readStatus());
      if (hit?.signature === signature && now() < hit.refresh) {
        const statuses = await readStatus();
        const current = JSON.stringify(statuses?.statuses ?? []);
        if ((hit.status ?? "[]") !== current) {
          hit.status = current;
          // A status outside Actions changed. Use its REST verdict now, enrich on
          // the next pass, never a fifth read or a pass from the stale rollup.
          hit.refresh = 0;
          hit.attempts = 0;
          return basic(statuses);
        }
        hit.status = current;
        return hit.summary;
      }
      try {
        const [owner, name] = repo.split("/");
        const res = await request("/graphql", undefined, { query: CI_QUERY, variables: { owner, repo: name, number: p.number } });
        const answer = await res.json() as CiAnswer;
        if (answer.errors?.some((e) => e.type === "RATE_LIMITED" || /rate limit/i.test(e.message ?? ""))) {
          const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
          graphPausedUntil = reset > now() ? reset : now() + 60_000;
        }
        const summary = ciSnapshot(pr, answer);
        graphRetry.delete(pr.url);
        // A suite can finish after its last check. Allow three follow-ups
        // (1, 2, 4 minutes apart), then wait for new REST evidence.
        const unchanged = hit?.signature === signature;
        const retries = unchanged ? hit.attempts : 0;
        const refresh = summary.ci?.gated && retries < 3 ? now() + 60_000 * 2 ** retries : Infinity;
        enriched.set(pr.url, { signature, summary, refresh, attempts: retries + 1, status: unchanged ? hit.status : undefined });
        return summary;
      } catch {
        // Missing permission, a head race or a graph outage must not hide a
        // failure or review from the coordinator, or poison another PR's pass.
        enriched.delete(pr.url);
        // Per-PR exponential backoff, in addition to any shared rate-limit
        // reset. A successful enrichment clears this PR's delay.
        const delay = Math.min(15 * 60_000, retry ? 2 * retry.delay : 60_000);
        graphRetry.set(pr.url, { delay, until: now() + delay });
        // A failed rollup spent this pass's fourth call. Report failed check-runs
        // immediately; the next pass reads both REST endpoints during backoff.
        return checksOf(runs, undefined) === "failing" ? basic() : {};
      }
    };
    const [summary, reviews] = await Promise.all([readChecks(), readReviews]);
    const review = Array.isArray(reviews)
      ? await newestReview(reviews, p.user?.login, (id) => get(`/repos/${repo}/pulls/${p.number}/reviews/${id}/comments?per_page=100`) as Promise<GhReviewComment[] | undefined>)
      : undefined;
    return { ...pr, ...summary, ...(review ? { review } : {}) };
  };
  return {
    async tail(repo, { job, step }) {
      if (!job || !step) return undefined;
      const res = await request(`/repos/${repo}/actions/jobs/${job}/steps/${step}/logs`);
      return res.ok ? logTail(res) : undefined;
    },
    async pull(repo, number, ci) {
      return withChecks(repo, (await get(`/repos/${repo}/pulls/${number}`)) as GhPull | undefined, ci);
    },
    async pullForBranch(repo, branch, since, commits, ci) {
      const owner = repo.split("/")[0];
      const list = (await get(`/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=5&head=${encodeURIComponent(`${owner}:${branch}`)}`)) as GhPull[] | undefined;
      // A branch name is reused across runs; a pull request opened before the item was planned is an earlier run's.
      // The same branch name may be another boat's, into another base: with the boat's commits, only one of them is its own.
      const p = list?.find((x) => (!since || !x.created_at || Date.parse(x.created_at) >= since) && (!commits || Boolean(x.head?.sha && commits.has(x.head.sha))));
      return withChecks(repo, p, ci);
    },
  };
}

/** The GitHub token on this machine: GH_TOKEN or GITHUB_TOKEN, a github account in the config, or the gh CLI's login. One not found is looked for again after a while. */
export function githubToken(fleet: Fleet, env: NodeJS.ProcessEnv = process.env): TokenSource {
  let found: string | undefined;
  let lookedAt = 0;
  const source: TokenSource = async () => {
    if (found) return found;
    if (Date.now() - lookedAt < 5 * 60_000) return undefined;
    lookedAt = Date.now();
    let token = env.GH_TOKEN || env.GITHUB_TOKEN || undefined;
    if (!token) {
      for (const [name, a] of Object.entries(fleet.config.accounts)) {
        if (a.vendor !== "github") continue;
        try {
          const vars = fleet.accountEnv([name]);
          token = vars.GH_TOKEN || vars.GITHUB_TOKEN;
        } catch {
          // An account whose secret cannot be read is passed over.
        }
        if (token) break;
      }
    }
    if (!token) {
      token = await new Promise<string | undefined>((resolve) =>
        execFile("gh", ["auth", "token"], { timeout: 10_000 }, (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined)),
      );
    }
    found = token;
    return token;
  };
  source.forget = () => {
    found = undefined;
    lookedAt = 0;
  };
  return source;
}

/** The state evidence gives an item, why, and whether it overrides a state set by hand; `unlessDone` leaves a hand-set `done` alone. */
export interface DerivedState {
  state: WorkState;
  why: string;
  firm: boolean;
  unlessDone?: boolean;
}

/** What flotilla sees of one item at one moment. */
export interface ItemEvidence {
  /** The item's boats that still exist, with how each looks. */
  live: { boat: BoatInfo; glance?: Glance }[];
  /** Every pull request of the item; `pr` alone is the same as a list of one. */
  prs?: PullRequest[];
  pr?: PullRequest;
  /** The titles of the work items it waits for (`after`) that are not done. */
  waitsFor?: string[];
  /** The moment it was seen (ms); the default is now. */
  now?: number;
}

/** A boat that has had no turn this long after it was made is idle, not starting. */
export const QUIET_BOAT_MS = 10 * 60_000;
/** A boat put on an item this recently, that Boat does not list yet, is still being made by some process. */
export const LAUNCH_GRACE_MS = 10 * 60_000;
/** A finished item's closed pull request is asked about again this often, in case it is reopened. */
export const DONE_RECHECK_MS = 5 * 60_000;
/** The most of an item's boats' branches asked about for a pull request in one pass. */
const MAX_LINKED = 3;


/**
 * The state the evidence says an item is in; the first rule that holds wins.
 * None of its pull requests open and one merged is `done`. A boat on it running a
 * turn is `now` (as Boat has it: a conversation mid-turn). An open pull request that
 * is a draft, or that merges itself with no check failing, is `now` whatever its boats
 * say as they end: its boat or coordinator finishes a draft, and GitHub, not the person,
 * merges the other. A boat that needs the person, a boat that failed, an open pull
 * request no boat is working on and pull requests all closed without merging are `you`.
 * An item a coordinator has whose boats ended without a pull request, or whose open pull
 * request has a failing check, is `waiting`: nothing there asks for the person, and its
 * coordinator moves it on (it is told of the check, and of each boat's end). The same on
 * an item no coordinator has is `you`: the person is the only one to move it. An item no
 * boat has run on is `left`. A boat still being set up, or one that could not be read, says
 * nothing yet: the item holds its state (undefined). `firm` evidence (a pull
 * request's state, a turn running) overrides a state a person or coordinator
 * set; the rest only moves an item when it changes.
 */
export function deriveState(item: Pick<WorkItem, "boats" | "coordinator">, e: ItemEvidence): DerivedState | undefined {
  const prs = e.prs ?? (e.pr ? [e.pr] : []);
  const open = prs.filter((p) => p.state === "open");
  const pr = decidingPr(prs);
  if (pr?.state === "merged" && !open.length) return { state: "done", why: `pull request #${pr.number} merged`, firm: true };
  const working = e.live.find((l) => l.glance?.working);
  if (working) return { state: "now", why: `${working.boat.name} is working`, firm: true };
  // A boat that ends (or ends asking for the person) does not put a draft, or a pull request that merges itself, on the person.
  if (pr?.state === "open" && pr.draft) return { state: "now", why: `pull request #${pr.number} is a draft`, firm: true };
  if (pr && waitsOnNoOne(pr)) return { state: "now", why: `pull request #${pr.number} merges itself once its checks pass`, firm: true };
  const needs = e.live.find((l) => l.glance?.status === "needs_you");
  if (needs) return { state: "you", why: `${needs.boat.name} needs you${needs.glance?.reason ? `: ${needs.glance.reason}` : ""}`, firm: false };
  const young = (b: BoatInfo) => !b.createdAt || (e.now ?? Date.now()) - Date.parse(b.createdAt) < QUIET_BOAT_MS;
  if (e.live.some((l) => l.boat.state === "launching" || !l.glance || (!l.glance.events && l.glance.status !== "failed" && young(l.boat)))) return undefined;
  if (pr && waitsOnCoordinator(item, pr)) return { state: "waiting", why: `pull request #${pr.number} has a failing check`, firm: true };
  if (pr?.state === "open") return { state: "you", why: `pull request #${pr.number} is open for review`, firm: true };
  // Closed without merging is not finished: the person redoes it or drops it, and a `done` they set then stays.
  if (pr?.state === "closed") return { state: "you", why: `pull request #${pr.number} closed without merging`, firm: true, unlessDone: true };
  const failed = e.live.find((l) => l.glance?.status === "failed");
  if (failed) return { state: "you", why: `${failed.boat.name} failed${failed.glance?.reason ? `: ${failed.glance.reason}` : ""}`, firm: false };
  // Its boats ended and none asked for the person: its coordinator's to move on, or the person's own when it has none.
  const stopped: WorkState = item.coordinator ? "waiting" : "you";
  const waits = e.waitsFor?.length ? `; it waits for ${e.waitsFor.join(", ")}` : "";
  if (e.live.length) return { state: stopped, why: `${e.live.map((l) => l.boat.name).join(", ")} stopped working with no pull request${waits}`, firm: false };
  if (item.boats.length) return { state: stopped, why: `${item.boats.at(-1)} is gone with no pull request${waits}`, firm: false };
  return { state: "left", why: "not started", firm: false };
}

export interface WorkTrackerOptions {
  github?: GitHubReader;
  /** Reads boats as the page sees them (with notify_person counted); the default reads Boat. */
  glance?: (boats: BoatInfo[]) => Promise<Glance[]>;
  /** Boats being set up right now, which Boat may not list yet or which have no events. */
  launching?: () => string[];
  log?: (line: string) => void;
  now?: () => number;
  /** A pull request of an item was merged or closed (or first found so): the page tells the item's coordinator. */
  onPrFinished?: (item: WorkItem, pr: PullRequest) => void;
  /** Something happened on a pull request of an item (merged, closed, a check failed, a new review): the page wakes the item's coordinator with it. */
  onPrNews?: (item: WorkItem, news: PrNews) => void;
  /** True for a boat whose coordinator the person paused: it is kept on until they resume it (see `keepAlivePlan`). */
  held?: (boat: BoatInfo) => boolean;
}

/** What happened on a pull request of an item, and which of the item's boats are there to act on it. */
export type PrNews = (
  | { what: "merged" | "closed"; pr: PullRequest }
  | { what: "failing"; pr: PullRequest; checks: string[] }
  | { what: "attention"; pr: PullRequest; reason: string }
  | { what: "review"; pr: PullRequest; review: PrReview }
) & {
  /** The item's boats that still exist, and whether each has a turn running; unknown when not given. */
  boats?: { name: string; working: boolean }[];
};

/** Keeps items in step with Boat and GitHub. */
export class WorkTracker {
  readonly fleet: Fleet;
  private github: GitHubReader;
  private glance: (boats: BoatInfo[]) => Promise<Glance[]>;
  private launching: () => string[];
  private log: (line: string) => void;
  private onPrFinished: (item: WorkItem, pr: PullRequest) => void;
  private onPrNews: (item: WorkItem, news: PrNews) => void;
  private tells: boolean;
  private held: (boat: BoatInfo) => boolean;
  private now: () => number;
  private inflight: Promise<void> | undefined;
  private disposed = false;
  /** The turn each boat was on when its branch was last read, so a branch is read again when a turn ends. */
  private branchReadAt = new Map<string, string>();
  /** The turn each boat was on when a read of its branches last finished. */
  private branchReadDone = new Map<string, string>();
  private reading = new Set<string>();
  /** The next pass can look up branches just read mid-turn once, in place of keepBoat's lookup. */
  private probe = new Set<string>();
  /** When each finished item was last asked about. */
  private doneCheckedAt = new Map<string, number>();
  /** The pull request links each boat's history named that its branches were read for. */
  private linksRead = new Map<string, Set<string>>();
  private warned = new Set<string>();
  /** Each open pull request's head commit whose failing checks were told (or were already known when this tracker started). */
  private failTold = new Map<string, string>();

  constructor(fleet: Fleet, opts: WorkTrackerOptions = {}) {
    this.fleet = fleet;
    this.github = opts.github ?? githubReader(githubToken(fleet));
    this.glance = opts.glance ?? ((boats) => glanceFleet(fleet, boats));
    this.launching = opts.launching ?? (() => []);
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.onPrFinished = opts.onPrFinished ?? (() => {});
    this.onPrNews = opts.onPrNews ?? (() => {});
    this.held = opts.held ?? (() => false);
    // Only a tracker that tells a coordinator (the page's) marks news told; one that cannot (a terminal's) leaves it for the page.
    this.tells = Boolean(opts.onPrFinished || opts.onPrNews);
    // Before a boat is deleted its branch and pull request go on its item; the hooks already there still run.
    const before = fleet.hooks.beforeStop;
    fleet.hooks.beforeStop = async (name) => {
      await before?.(name);
      if (!this.disposed) await this.keepBoat(name).catch((e) => this.warn(`reading ${name} before it stops`, e));
    };
  }

  /** Stops this tracker: no more passes, and a boat stopped later is not read for it. */
  dispose(): void {
    this.disposed = true;
  }

  private get store(): WorkStore {
    return this.fleet.work;
  }

  private warn(what: string, e: unknown): void {
    const line = `work items: ${what}: ${(e as Error).message}`;
    if (this.warned.has(line)) return;
    this.warned.add(line);
    this.log(line);
  }

  /**
   * Reads a boat's branches and the pull request from each, and keeps them on
   * its item; the next pass moves its state. A pull request counts only when
   * its head commit was made in the boat's clone, so the same branch name used
   * by another boat, run or coordinator does not cross over.
   */
  async keepBoat(name: string, boat?: BoatInfo): Promise<void> {
    boat ??= await this.fleet.find(name);
    if (!boat.item && boat.pushCi) boat = this.tracked([boat])[0];
    if (!boat.item || !this.store.get(boat.item)) return;
    // It is on Boat now, so once it is gone it is gone, not still being made.
    this.seen(boat.item, boat.name);
    this.store.update(boat.item, { boats: [boat.name] }, "flotilla");
    const { branches, commits, heads } = await this.readGit(boat);
    if (!branches.length) return;
    const since = this.store.get(boat.item)!.createdAt;
    const push = boat.pushCi;
    // Its own branches stay on the item, so a pull request it opened from one is found after it is gone; one
    // opened before the boat was made is not its.
    const made = boat.createdAt ? Date.parse(boat.createdAt) : NaN;
    const from = Number.isFinite(made) ? Math.max(since, made) : since;
    this.store.update(
      boat.item,
      { boatBranches: branches.map((b) => ({ repo: b.repo, branch: b.branch, boat: boat!.name, sandboxId: boat!.id, since: from, ...(heads.get(branchKey(b))?.size ? { heads: [...heads.get(branchKey(b))!] } : {}) })) },
      "flotilla",
    );
    // The page will ask for these in its regular pass. A CI wake ending a turn must not
    // make another GitHub request for each branch it already follows.
    if (push && (this.tells || this.inflight)) {
      this.probe.add(boat.id);
      return;
    }
    // A boat may push several branches and leave the earlier ones; each is looked up.
    const others = this.store.list().filter((i) => i.id !== boat.item);
    const found = await Promise.all(
      branches.map((b) =>
        this.github.pullForBranch(b.repo, b.branch, since, commits.get(b.repo) ?? new Set()).catch((e) => (this.warn(`GitHub for ${b.repo}:${b.branch}`, e), undefined)),
      ),
    );
    // Each pull request found joins the item's others, unless another item has it already; one it has is kept as GitHub
    // has it now (a merge read as the boat stops is recorded, and told by the page when it next looks).
    const item = this.store.get(boat.item)!;
    const prs = prsOfItem(item);
    const bare = (p: PullRequest) => JSON.stringify({ ...p, checkedAt: 0 });
    let list = [...prs];
    let changed = false;
    for (const p of found) {
      if (!p) continue;
      const at = list.findIndex((x) => x.url === p.url);
      if (at >= 0) {
        if (bare(list[at]) !== bare(p)) (list = list.map((x, i) => (i === at ? p : x))), (changed = true);
        continue;
      }
      if (others.some((o) => prsOfItem(o).some((x) => x.url === p.url))) continue;
      list.push(p);
      changed = true;
    }
    const added = changed ? oldestFirst(list) : undefined;
    const pr = added ? decidingPr(added) : item.pr;
    // The item's branch is the one its pull request came from; a branch name alone may be another's.
    const after = this.store.update(item.id, { branch: item.branch ?? pr?.branch, repo: item.repo ?? pr?.repo ?? branches[0].repo, ...(added ? { prs: added, pr } : {}) }, "flotilla");
    // The boat's turn has ended (or it is about to stop), so it is not working on what it found.
    this.tellNews(prs, after, [{ name: boat.name, working: false }]);
  }

  private async readGit(boat: BoatInfo): Promise<BoatGit> {
    const r = await quietly(() => this.fleet.exec(boat.name, BOAT_BRANCHES_SCRIPT, 60));
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().slice(-200) || `exit ${r.exitCode}`);
    return readBoatGit(r.stdout);
  }

  /** --task need not have an item. Keep one locally by immutable sandbox id, including
   * when a cloud coordinator keeps the original item on its own machine. */
  private tracked(boats: BoatInfo[]): BoatInfo[] {
    for (const b of boats) {
      if (Boolean(b.pushCi) !== pushCiFor(this.fleet.config, b)) {
        this.warn(b.name, new Error(`CI setting differs from launch; keeping delivery ${b.pushCi ? "on" : "off"} for this sandbox`));
      }
    }
    if (!boats.some((b) => b.pushCi)) return boats.filter((b) => b.item);
    const local = this.store.list({ includeCi: true });
    return boats.map((b) => {
      if (!b.pushCi || local.some((i) => i.id === b.item)) return b;
      const item = local.find((i) => i.ciSandbox === b.id) ?? this.store.ciItem(b);
      return { ...b, item: item.id };
    }).filter((b) => b.item);
  }

  /** Reads every live boat that is on an item for its branch: the usage sweep's schedule. */
  async sweep(): Promise<void> {
    if (this.disposed) return;
    const boats = this.tracked((await this.fleet.list()).filter((b) => b.role !== "coordinator"));
    await Promise.all(boats.map((b) => this.keepBoat(b.name, b).catch((e) => this.warn(`reading ${b.name}`, e))));
  }

  /** One pass over every item that is not finished. Concurrent callers share one pass. */
  sync(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.inflight ??= this.pass().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async pass(): Promise<void> {
    const now = this.now();
    const boats = (await this.fleet.list()).filter((b) => b.role !== "coordinator");
    const launching = new Set(this.launching());
    const onItems = this.tracked(boats);
    const listed = new Set(boats.map((b) => b.name));
    const glances = new Map<string, Glance>();
    if (onItems.length) for (const g of await this.glance(onItems)) glances.set(g.name, g);
    for (const boat of onItems) {
      const glance = glances.get(boat.name);
      if (glance) this.glanced.set(boat.id, { glance, at: this.now() });
    }
    const ids = new Set(onItems.map((b) => b.id));
    for (const id of this.glanced.keys()) if (!ids.has(id)) this.glanced.delete(id);
    const items = this.store.list({ includeCi: true });
    // Whose a pull request found by branch can be: the item that already has it, and the item whose boat pushed the branch.
    const claims: Claims = { heldBy: new Map(), branchOf: new Map() };
    // A branch two items' boats pushed (a name reused) is the item whose boat pushed it last.
    const branchSince = new Map<string, number>();
    for (const i of items) {
      for (const p of prsOfItem(i)) claims.heldBy.set(p.url, i.id);
      for (const b of i.boatBranches ?? []) {
        const key = branchKey(b);
        if ((branchSince.get(key) ?? -Infinity) > (b.since ?? i.createdAt)) continue;
        branchSince.set(key, b.since ?? i.createdAt);
        claims.branchOf.set(key, i.id);
      }
    }
    // Items are looked at side by side, so a slow boat or a slow GitHub holds back only its own.
    await Promise.all(items.map((item) => this.passItem(item, now, onItems, listed, launching, glances, claims).catch((e) => this.warn(`item ${item.id}`, e))));
    // Only tracker-private records are disposable. Never remove a real item.
    const active = new Set(onItems.map((b) => b.item));
    for (const item of items) if (item.ciSandbox && !active.has(item.id)) this.store.remove(item.id);
    // A paused coordinator's boats are kept on too, on an item or not.
    await this.keepAlive([...onItems, ...boats.filter((b) => !b.item && !b.pushCi && this.held(b))], now);
  }

  /** How each boat on an item looked at the last pass, and when. */
  private glanced = new Map<string, { glance: Glance; at: number }>();

  /**
   * How the boat looked at a pass less than `maxAgeMs` ago: what the tree shows of a boat whose own reading is
   * not in yet (a slow history read), so a boat mid-turn does not read as idle or stopped meanwhile.
   */
  recentGlance(sandboxId: string, maxAgeMs = 60_000): Glance | undefined {
    const g = this.glanced.get(sandboxId);
    return g && this.now() - g.at <= maxAgeMs ? g.glance : undefined;
  }

  /** Boats given more time, by id, and the end they were given: a boat Boat did not move is said once. */
  private extended = new Map<string, number>();

  /**
   * Gives more time to each live boat whose work item is still in progress and whose end is near, up to
   * `boat.maxLifetimeSeconds` after it started (see `keepAlivePlan`), so a boat is not stopped in the middle of
   * its work. A boat whose item waits (on the person or on its coordinator), is finished or not started keeps the end it has.
   */
  private async keepAlive(boats: BoatInfo[], now: number): Promise<void> {
    if (this.disposed) return;
    const ceilingSeconds = this.fleet.config.boat?.maxLifetimeSeconds ?? DEFAULT_MAX_LIFETIME_SECONDS;
    await Promise.all(
      boats.map(async (b) => {
        const hold = this.held(b);
        if (!hold && !(ceilingSeconds > 0)) return;
        const plan = keepAlivePlan(b, b.item ? this.store.get(b.item)?.state : undefined, now, ceilingSeconds * 1000, hold);
        if (!plan) return;
        // Asked already, and Boat still reports an end well before the one asked for: say so once rather than ask every pass.
        const asked = this.extended.get(b.id);
        if (asked !== undefined && asked > now && Date.parse(b.expiresAt!) < asked - 60_000) {
          this.warn(`keeping ${b.name} on`, new Error(`Boat still says it ends at ${b.expiresAt} after being asked to keep it until ${new Date(asked).toISOString()}`));
          return;
        }
        try {
          await this.fleet.boat.extend(b.id, plan.ttlSeconds);
          this.extended.set(b.id, plan.until);
          this.log(
            hold
              ? `work items: ${b.name} is kept on until ${new Date(plan.until).toISOString()}: its coordinator is paused (kept on until it is resumed)`
              : `work items: ${b.name} is kept on until ${new Date(plan.until).toISOString()}: item ${b.item} is in progress (boats are kept on for at most ${Math.round(ceilingSeconds / 360) / 10} h after they start; boat.maxLifetimeSeconds)`,
          );
        } catch (e) {
          this.warn(`keeping ${b.name} on`, e);
        }
      }),
    );
  }

  private async passItem(item: WorkItem, now: number, onItems: BoatInfo[], listed: Set<string>, launching: Set<string>, glances: Map<string, Glance>, claims: Claims): Promise<void> {
    if (this.disposed) return;
    const mine = onItems.filter((b) => b.item === item.id);
    if (item.derived === "done" && item.state === "done" && !mine.length) {
      // Merged pull requests are final; a closed one is asked about now and then, in case it is reopened.
      // An item set to another state by hand after it was done is looked at again: what GitHub has decides it.
      if (prsOfItem(item).every((p) => p.state === "merged")) return;
      if (now - (this.doneCheckedAt.get(item.id) ?? 0) < DONE_RECHECK_MS) return;
      this.doneCheckedAt.set(item.id, now);
    }
    // A boat a boat launched carries the item too, and joins its list.
    const fresh = mine.map((b) => b.name).filter((n) => !item.boats.includes(n));
    const live: ItemEvidence["live"] = mine.map((b) => ({ boat: launching.has(b.name) ? { ...b, state: "launching" } : b, glance: glances.get(b.name) }));
    // A boat on the item that Boat does not list yet is still being made, by the page or by another process.
    for (const n of item.boats) {
      if (listed.has(n)) continue;
      const added = item.boatsAddedAt?.[n];
      if (launching.has(n) || (added !== undefined && now - added < LAUNCH_GRACE_MS && !this.wasListed(item.id, n))) {
        live.push({ boat: { id: "", name: n, state: "launching", harness: "", accounts: [] }, glance: undefined });
      }
    }
    for (const b of mine) this.seen(item.id, b.name);
    const direct = live.filter((l) => l.boat.pushCi);
    const push = direct.length > 0;
    if (push) {
      // Discover a PR on the same pass as the first idle glance or a new link.
      const reads = this.branchReads(item, direct);
      if (reads.length) {
        await Promise.all(reads);
        item = this.store.get(item.id) ?? item;
      }
    }
    let prs = prsOfItem(item);
    const observed = new Set<string>();
    try {
      prs = await this.prsOf(item, live, claims, push, observed);
    } catch (e) {
      observed.clear();
      this.warn(`GitHub for ${item.id}`, e);
    }
    // A branch read may have added pull requests since the item was listed: what it found is kept beside what this pass read.
    const current = this.store.get(item.id) ?? item;
    const seenUrls = new Set(prs.map((p) => p.url));
    prs = oldestFirst([...prs, ...prsOfItem(current).filter((p) => !seenUrls.has(p.url))]);
    const pr = decidingPr(prs);
    // A boat whose turn ended is read for its branches before what it left is judged: until that read is done, an
    // item does not read as stopped with no pull request (or as needing the person) when the read may find one.
    const unread = live.some((l) => l.glance && !l.glance.working && ((l.glance.promptId && this.branchReadDone.get(l.boat.name) !== l.glance.promptId) || this.reading.has(l.boat.name)));
    const waitsFor = (current.after ?? []).flatMap((id) => {
      const a = this.store.get(id);
      return a && asRead(a).state !== "done" ? [a.title] : [];
    });
    const seen = deriveState({ boats: [...current.boats, ...fresh], coordinator: current.coordinator }, { live, prs, now, waitsFor });
    const derived = seen && !seen.firm && unread ? undefined : seen;
    // When GitHub was asked is not news: the item is written only when a pull request itself changed.
    const bare = (list: PullRequest[]) => JSON.stringify(list.map((p) => ({ ...p, checkedAt: 0 })));
    const prChanged = prs.length > 0 && bare(prs) !== bare(prsOfItem(current));
    const change = { ...(fresh.length ? { boats: fresh } : {}), ...(pr && prChanged ? { prs, pr, branch: pr.branch ?? current.branch, repo: pr.repo } : {}) };
    // Evidence that moved since flotilla last looked moves the item. A state a person or coordinator set holds otherwise,
    // unless firm evidence (a turn running, a pull request's state) says something else.
    // A state a person or coordinator set last holds against soft evidence (a boat gone, a boat that ended), but not
    // against firm evidence, and a hand-set `now` gives way when no turn runs.
    const last = current.history.at(-1);
    const handSet = Boolean(last && last.by !== "flotilla" && last.from !== undefined);
    const moved =
      derived !== undefined &&
      derived.state !== current.state &&
      ((derived.firm && !(handSet && derived.unlessDone && current.state === "done")) || current.state === "now" || (!handSet && derived.state !== current.derived));
    // Firm evidence for the state the item is in already, for a new reason (an open pull request closed), is recorded as the reason.
    const restate = derived !== undefined && derived.firm && derived.state === current.state;
    if (this.disposed) return;
    const after = this.store.update(
      item.id,
      { ...change, ...(moved || restate ? { state: derived.state } : derived ? { derived: derived.state } : {}) },
      "flotilla",
      derived?.why,
      { derived: moved || restate, restate },
    );
    const handled = push ? await this.pushResults(after, live, now, observed) : undefined;
    // A boat still being launched onto the item will find what its pull request needs on its own.
    this.tellNews(prsOfItem(current), after, live.map((l) => ({ name: l.boat.name, working: Boolean(l.glance?.working) || l.boat.state === "launching" })), handled);
    this.branchReads(after, live.filter((l) => !direct.includes(l)));
  }

  private branchReads(item: WorkItem, live: ItemEvidence["live"]): Promise<void>[] {
    const reads: Promise<void>[] = [];
    // A turn that ended is a moment to read the boat's branches, for pull requests its history does not name; so is a pull
    // request its history names that the item does not have. A pull request joins the item only from the boat's own branch,
    // never from a link alone: a boat names pull requests it only read.
    const have = new Set(prsOfItem(item).map((p) => p.url));
    for (const l of live) {
      const g = l.glance;
      if (!g || l.boat.state === "launching" || this.reading.has(l.boat.name)) continue;
      const turnEnded = !g.working && Boolean(g.promptId) && this.branchReadAt.get(l.boat.name) !== g.promptId;
      const asked = this.linksRead.get(l.boat.name) ?? new Set<string>();
      const links = [...(g.prHints ?? []), ...(g.prs ?? []).map((p) => p.url)];
      const named = links.map((url) => parsePrUrl(url)?.url).filter((u): u is string => Boolean(u) && !have.has(u!) && !asked.has(u!));
      if (!turnEnded && !named.length) continue;
      if (turnEnded) this.branchReadAt.set(l.boat.name, g.promptId!);
      for (const u of named) asked.add(u);
      this.linksRead.set(l.boat.name, asked);
      this.reading.add(l.boat.name);
      const promptId = g.promptId;
      reads.push(this.keepBoat(l.boat.name, l.boat)
        .catch((e) => this.warn(`reading ${l.boat.name}`, e))
        .finally(() => {
          this.reading.delete(l.boat.name);
          if (turnEnded && promptId) this.branchReadDone.set(l.boat.name, promptId);
        }));
    }
    return reads;
  }

  // A new head can race the end-of-turn branch read. Check the clone once for that head,
  // without asking GitHub again. Never route by a URL in chat, a branch name or a boat name alone.
  private verified = new Map<string, string>();
  private async ciOwner(item: WorkItem, pr: PullRequest, live: ItemEvidence["live"]) {
    const candidates = live.filter(({ boat }) =>
      boat.id && boat.pushCi && boat.coordinator === item.coordinator && KEEP_ALIVE_STATES.has(boat.state));
    for (const l of candidates) {
      if (item.boatBranches?.some((b) => b.sandboxId === l.boat.id && matchesHead(b, pr))) return l;
    }
    for (const l of candidates) {
      const key = l.boat.id + ":" + pr.url;
      if (this.verified.get(key) === pr.head) continue;
      const git = await this.readGit(l.boat);
      this.verified.set(key, pr.head!);
      if (!git.heads.get(branchKey({ repo: pr.repo, branch: pr.branch! }))?.has(pr.head!)) continue;
      this.store.update(item.id, { boatBranches: [{ repo: pr.repo, branch: pr.branch!, boat: l.boat.name, sandboxId: l.boat.id, heads: [pr.head!] }] }, "flotilla");
      return l;
    }
  }

  /** A worker can own several PRs. Give its turn one message, not one steer per shard. */
  private async pushResults(item: WorkItem, live: ItemEvidence["live"], now: number, observed: Set<string>): Promise<Set<string>> {
    const handled = new Set<string>();
    const batches = new Map<BoatInfo, { text: string; pr: PullRequest; group: string }[]>();
    const add = (boat: BoatInfo, pr: PullRequest, group: string, text: string) => {
      const batch = batches.get(boat) ?? [];
      batch.push({ text, pr, group });
      batches.set(boat, batch);
    };
    const attention = (pr: PullRequest, group: string, reason: string) => {
      if (this.store.claimCi(item.id, "attention:" + group)) this.onPrNews(item, { what: "attention", pr, reason });
    };
    const overdue = (key: string) => {
      const since = item.ciSent?.[key];
      if (since === undefined) this.store.claimCi(item.id, key);
      return since !== undefined && now - since >= 45 * 60_000;
    };
    const tracked = new Set<string>();
    for (const pr of prsOfItem(item)) {
      if (!observed.has(pr.url)) {
        // A stale read is not a new event or evidence that the owner disappeared.
        handled.add(pr.url);
        continue;
      }
      if (!pr.head || !pr.branch || this.disposed) continue;
      const owner = await this.ciOwner(item, pr, live).catch((e) => this.warn(`checking ownership of ${pr.url}`, e));
      if (!owner) continue;
      const { boat, glance } = owner;
      tracked.add(boat.id + ":" + pr.url);
      const events = ciEvents(pr, now);
      const failed = events.some((e) => e.kind === "failed");
      if (failed) handled.add(pr.url);
      const waitingForRun = failed && (pr.ci?.gated || pr.ci?.jobs.some((j) => j.state === "running"));
      if (this.held(boat)) continue;
      if (pr.state === "open" && !events.some((e) => e.kind === "passed" || e.kind === "failed" || e.kind === "slow")) {
        const key = `${pr.url}:${pr.head}:undecided`;
        if (overdue("since:" + key) && this.store.claimCi(item.id, key)) {
          const reason = "no result after 45 minutes. Check once for missing, optional or queued checks; report what is blocked.";
          add(boat, pr, key, `[flotilla CI] ${pr.url} at ${pr.head}: ${reason}`);
          attention(pr, key, reason);
        }
      }
      for (const event of events) {
        const { kind, check } = event;
        const group: string = `${pr.url}:${pr.head}:${kind}`;
        const key = kind === "review" ? `${pr.url}:review:${pr.review!.id}` :
          `${group}:${check?.name ?? ""}:${check?.attempt ?? ""}:${check?.run ?? ""}:${check?.job ?? ""}`;
        const sent = item.ciSent?.[key];
        if (sent === undefined && this.store.claimCi(item.id, key)) {
          if (kind === "failed" && check?.runPending) this.store.claimCi(item.id, "waiting:" + key);
          const tail = kind === "failed" && check?.step ? await this.github.tail?.(pr.repo, check).catch(() => undefined) : undefined;
          add(boat, pr, group, ciMessage(pr, event, tail));
        }
        let actionable = item.ciSent?.["finished:" + key] ?? sent;
        if (kind === "failed" && check?.run && !check.runPending && item.ciSent?.["waiting:" + key] !== undefined &&
            this.store.claimCi(item.id, "finished:" + key)) {
          actionable = now; // The worker can only retry now.
          const text = ciMessage(pr, { kind: "rerun", check });
          if (!batches.get(boat)?.some((m) => m.text === text)) add(boat, pr, group, text);
        }
        if (check) {
          if (check.needsPerson || glance?.status === "needs_you" || glance?.failed) attention(pr, group, `${boat.name} needs help with ${check.name}`);
          else if (!waitingForRun && actionable !== undefined && now - actionable >= 10 * 60_000) attention(pr, group, `${boat.name}: ${check.name} still ${kind} on the same commit after 10 minutes; check on the boat`);
        }
        if (kind === "passed" && !pr.draft && (!pr.automerge || pr.ci?.mergeBlocked || ["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.ci!.decision))) {
          attention(pr, group, `checks passed; needs a person for review or merge (review: ${pr.ci?.decision})`);
        }
      }
    }

    // Only a creation result warrants a coverage warning. Discovery hints include
    // other boats' work. Job logs still require a verified head above.
    for (const { boat, glance } of live) {
      if (!boat.pushCi || !glance || glance.working || this.held(boat)) continue;
      for (const link of glance.prs ?? []) {
        const ref = parsePrUrl(link.url);
        if (!ref || tracked.has(boat.id + ":" + ref.url)) continue;
        const key = `untracked:${boat.id}:${ref.url}`;
        if (!overdue("since:" + key) || !this.store.claimCi(item.id, key)) continue;
        const pr: PullRequest = { ...ref, state: "open" };
        const reason = `not tracking ${ref.url} for ${boat.name} after 45 minutes. If yours, check it directly and tell the coordinator.`;
        add(boat, pr, key, "[flotilla CI] " + reason);
        attention(pr, key, reason);
      }
    }
    for (const [boat, batch] of batches) {
      const text = batch.map((m) => m.text).join("\n\n");
      try {
        const note = this.fleet.hooks.ciNote;
        let how = "watched";
        if (note) await note(boat.name, boat.id, text);
        else how = (await this.fleet.tell(boat.name, text, { sender: FLOTILLA, expectedId: boat.id })).how;
        this.log(`work items: CI ${batch.map((m) => m.group).join(", ")} -> ${boat.name} (${how})`);
      } catch {
        for (const { group, pr } of batch) attention(pr, group, `could not deliver CI news to ${boat.name}`);
      }
    }
    return handled;
  }

  /**
   * What happened on the item's pull requests, told once each: one merged or closed (or put on the item
   * already so) goes to `onPrFinished` and `onPrNews` until the item records it told (`told`), so a merge
   * another process recorded first (`flotilla stop` at a terminal reads the boat's pull request as it goes)
   * is told all the same; an open one whose checks fail on a head commit not told yet, or with a review newer
   * than the one the item had, goes to `onPrNews`. Failing checks wait while a boat of the item has a turn
   * running, since that boat may be fixing them; checks the item already had failing on the same commit when
   * this tracker started are not told again. A tracker with no one to tell tells nothing and marks nothing.
   */
  private tellNews(before: PullRequest[], after: WorkItem, boats: { name: string; working: boolean }[], handled?: Set<string>): void {
    if (!this.tells) return;
    // `told` is unset only on an item from before it was kept whose pull requests have not changed since: nothing new has ended.
    const ended = prsOfItem(after)
      .filter((p): p is PullRequest & { state: "merged" | "closed" } => p.state !== "open" && after.told !== undefined && after.told[p.url] !== p.state)
      .map((p) => ({ url: p.url, state: p.state }));
    const reopened = prsOfItem(after).filter((p) => p.state === "open" && after.told?.[p.url]).map((p) => p.url);
    let fresh: string[] = [];
    if (ended.length || reopened.length) {
      try {
        fresh = this.store.markTold(after.id, ended, reopened);
      } catch (e) {
        this.warn(`recording what ${after.id}'s coordinator is told`, e);
      }
    }
    const tell = (news: PrNews) => {
      try {
        if (news.what === "merged" || news.what === "closed") this.onPrFinished(after, news.pr);
        this.onPrNews(after, { ...news, boats });
      } catch (e) {
        this.warn(`telling ${after.id}'s coordinator`, e);
      }
    };
    for (const p of prsOfItem(after)) {
      const was = before.find((b) => b.url === p.url);
      if (p.state !== "open") {
        this.failTold.delete(p.url);
        if (fresh.includes(p.url)) tell({ what: p.state, pr: p });
        continue;
      }
      if (p.review && p.review.id !== was?.review?.id) tell({ what: "review", pr: p, review: p.review });
      if (p.checks !== "failing") {
        this.failTold.delete(p.url);
        continue;
      }
      if (handled?.has(p.url)) continue;
      const head = p.head ?? "";
      if (this.failTold.get(p.url) === head) continue;
      // A worker was told, not its coordinator. If it has since gone away (even over a
      // restart), hand back the outstanding failure unless we already escalated it.
      const group = `${p.url}:${head}:failed`;
      if (Object.keys(after.ciSent ?? {}).some((k) => k.startsWith(group + ":"))) {
        this.failTold.set(p.url, head);
        if (this.store.claimCi(after.id, "attention:" + group)) tell({ what: "failing", pr: p, checks: p.failing ?? [] });
        continue;
      }
      // Known failing from before this tracker started: told then.
      if (!this.failTold.has(p.url) && was?.checks === "failing" && (was.head ?? "") === head && !this.seenPr.has(p.url)) {
        this.failTold.set(p.url, head);
        this.seenPr.add(p.url);
        continue;
      }
      this.seenPr.add(p.url);
      if (boats.some((b) => b.working)) continue;
      this.failTold.set(p.url, head);
      tell({ what: "failing", pr: p, checks: p.failing ?? [] });
    }
    for (const p of prsOfItem(after)) this.seenPr.add(p.url);
  }

  /** Pull requests this tracker has looked at, so one already failing when it started is told from one that just failed. */
  private seenPr = new Set<string>();

  /** Boats seen on Boat for each item, so one that is gone is not taken for one still being made. */
  private listedBoats = new Map<string, Set<string>>();
  private seen(item: string, boat: string): void {
    let s = this.listedBoats.get(item);
    if (!s) this.listedBoats.set(item, (s = new Set()));
    s.add(boat);
  }
  private wasListed(item: string, boat: string): boolean {
    return this.listedBoats.get(item)?.has(boat) ?? false;
  }

  /**
   * The item's pull requests as GitHub has them now: the ones it has, and those opened from the branches its
   * boats pushed their own commits to (`boatBranches`) that none of its pull requests has come from yet, whose
   * head is one of the boat's own commits seen there. A pull request joins an item only from one of its boats'
   * own branches: one a boat's history merely names may be another's, and is never taken from the link (a read
   * of the boat's branches looks for it instead). Mid-turn only a new branch read triggers a lookup.
   * A branch is not looked up for a pull request another item has, nor when another item's boat
   * pushed the same branch name later.
   */
  private async prsOf(item: WorkItem, live: ItemEvidence["live"], claims: Claims, push: boolean, observed: Set<string>): Promise<PullRequest[]> {
    const known = await Promise.all(prsOfItem(item).map(async (p) => {
      const fresh = p.state === "merged" ? p : await this.github.pull(p.repo, p.number, push);
      if (fresh) observed.add(fresh.url);
      return fresh ?? p;
    }));
    const working = new Set(live.filter((l) => l.glance?.working).map((l) => l.boat.name));
    const probes = new Set<string>();
    for (const { boat } of live) if (this.probe.delete(boat.id)) probes.add(boat.id);
    const ask = (item.boatBranches ?? [])
      .filter((b) => b.heads?.length && ((b.sandboxId && probes.has(b.sandboxId)) || !working.has(b.boat)) && !known.some((p) => p.repo === b.repo && p.branch === b.branch) && (claims.branchOf.get(branchKey(b)) ?? item.id) === item.id)
      .slice(-MAX_LINKED);
    for (const b of ask) {
      // An opted-in worker can be fixing an existing PR. Its own new tip proves
      // ownership even when the PR predates this boat.
      const optedIn = push && live.some(({ boat }) => boat.pushCi && boat.id === b.sandboxId);
      const since = optedIn ? undefined : b.since ?? item.createdAt;
      const p = await this.github.pullForBranch(b.repo, b.branch, since, new Set(b.heads), push);
      if (!p || known.some((x) => x.url === p.url) || (claims.heldBy.get(p.url) ?? item.id) !== item.id) continue;
      observed.add(p.url);
      known.push(p);
    }
    return oldestFirst(known);
  }
}

/** Pull requests oldest first, by when GitHub says each was opened, then by number. */
export function oldestFirst(prs: PullRequest[]): PullRequest[] {
  return [...prs].sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.number - b.number);
}

interface Claims {
  /** Pull request URL → the item that has it. */
  heldBy: Map<string, string>;
  /** `repo:branch` → the item whose boat pushed it (last). */
  branchOf: Map<string, string>;
}

const branchKey = (b: { repo: string; branch: string }): string => `${b.repo}:${b.branch}`;
