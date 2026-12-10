// The truth recorder: GitHub and the Boat API, read directly. It imports nothing from
// flotilla and never reads flotilla's state, so the tree is checked against evidence
// flotilla does not produce.
import type { TruthPr, TruthReading, TruthSandbox } from "./types.ts";

type Fetch = typeof fetch;

export interface GitHubOpts {
  token: string;
  repo: string;
  /** Only pull requests into this base branch belong to the run. */
  base: string;
  fetch?: Fetch;
  api?: string;
  /** Also read each PR's changed files (one call per PR): for the final reading only. */
  withFiles?: boolean;
}

/** Boat states in which a sandbox is alive (it can hold a running agent turn). */
export const ALIVE = new Set(["running", "idle", "ready", "starting", "pending", "resuming"]);
export const isAlive = (s: { state: string }) => ALIVE.has(s.state);

export function prState(p: { state: string; merged_at: string | null }): TruthPr["state"] {
  if (p.merged_at) return "merged";
  return p.state === "open" ? "open" : "closed";
}

const BAD = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

/**
 * An open PR's checks from GitHub's own answers: each check run by its newest run (a run cancelled because a
 * newer one of the same check started does not count), and the combined commit status.
 */
export function checksFrom(runs: { id?: number; name?: string; status?: string; conclusion?: string | null }[], status: { state?: string; statuses?: unknown[] } | null): TruthPr["checks"] {
  const newest = new Map<string, (typeof runs)[number]>();
  runs.forEach((r, i) => {
    const key = r.name ?? `#${i}`;
    const was = newest.get(key);
    if (!was || (r.id ?? 0) > (was.id ?? 0)) newest.set(key, r);
  });
  const list = [...newest.values()];
  const hasStatuses = Boolean(status?.statuses?.length);
  if (!list.length && !hasStatuses) return null;
  if (list.some((r) => r.conclusion && BAD.has(r.conclusion)) || (hasStatuses && (status!.state === "failure" || status!.state === "error"))) return "failing";
  if (list.some((r) => r.status !== "completed") || (hasStatuses && status!.state === "pending")) return "pending";
  return "green";
}

export async function readGitHub(o: GitHubOpts): Promise<TruthPr[]> {
  const f = o.fetch ?? fetch;
  const api = o.api ?? "https://api.github.com";
  const out: TruthPr[] = [];
  for (let page = 1; page <= 5; page++) {
    const q = new URLSearchParams({ state: "all", base: o.base, per_page: "100", page: String(page) });
    const res = await f(`${api}/repos/${o.repo}/pulls?${q}`, {
      headers: { authorization: `Bearer ${o.token}`, accept: "application/vnd.github+json", "user-agent": "flotilla-e2e" },
    });
    if (!res.ok) throw new Error(`GitHub GET pulls: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const rows = (await res.json()) as any[];
    for (const p of rows) {
      out.push({
        number: p.number,
        url: p.html_url,
        title: p.title,
        state: prState(p),
        head: p.head?.ref ?? "",
        ...(p.head?.sha ? { sha: String(p.head.sha) } : {}),
        base: p.base?.ref ?? "",
        createdAt: p.created_at,
        mergedAt: p.merged_at ?? null,
        closedAt: p.closed_at ?? null,
        draft: Boolean(p.draft),
        ...(prState(p) === "open" ? { automerge: Boolean(p.auto_merge) || ((p.labels ?? []) as { name?: string }[]).some((l) => l.name === "automerge") } : {}),
      });
    }
    if (rows.length < 100) break;
  }
  // An open PR's checks at its head: what the tree's box says of it is judged against them.
  const headers = { authorization: `Bearer ${o.token}`, accept: "application/vnd.github+json", "user-agent": "flotilla-e2e" };
  await Promise.all(
    out
      .filter((p) => p.state === "open" && p.sha)
      .map(async (p) => {
        const [runs, status] = await Promise.all([f(`${api}/repos/${o.repo}/commits/${p.sha}/check-runs?per_page=100&filter=all`, { headers }), f(`${api}/repos/${o.repo}/commits/${p.sha}/status`, { headers })]);
        if (!runs.ok || !status.ok) return;
        p.checks = checksFrom(((await runs.json()) as any).check_runs ?? [], (await status.json()) as any);
      }),
  );
  if (o.withFiles) {
    await Promise.all(
      out.map(async (p) => {
        const res = await f(`${api}/repos/${o.repo}/pulls/${p.number}/files?per_page=100`, {
          headers: { authorization: `Bearer ${o.token}`, accept: "application/vnd.github+json", "user-agent": "flotilla-e2e" },
        });
        if (res.ok) p.files = ((await res.json()) as any[]).map((x) => String(x.filename)).sort();
      }),
    );
  }
  return out.sort((a, b) => a.number - b.number);
}

export interface BoatOpts {
  apiKey: string;
  apiUrl?: string;
  /** Only sandboxes whose name starts with this belong to the run. */
  namePrefix: string;
  fetch?: Fetch;
}

async function boatGet(o: BoatOpts, path: string): Promise<any> {
  const f = o.fetch ?? fetch;
  const res = await f(`${(o.apiUrl ?? "https://boat.dev/api/v1").replace(/\/$/, "")}${path}`, {
    headers: { authorization: `Bearer ${o.apiKey}` },
  });
  if (!res.ok) throw new Error(`Boat GET ${path.split("?")[0]}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export async function readBoat(o: BoatOpts): Promise<TruthSandbox[]> {
  const all: any[] = [];
  let cursor: string | undefined;
  do {
    const q = new URLSearchParams({ limit: "200" });
    if (cursor) q.set("cursor", cursor);
    const d = await boatGet(o, `/sandboxes?${q}`);
    if (!Array.isArray(d?.sandboxes)) throw new Error("Boat GET /sandboxes: the answer had no sandboxes list");
    all.push(...d.sandboxes);
    cursor = d.pageInfo?.hasMore ? d.pageInfo.nextCursor : undefined;
  } while (cursor);
  const mine = all.filter((s) => typeof s.name === "string" && s.name.startsWith(o.namePrefix));
  return Promise.all(
    mine.map(async (s): Promise<TruthSandbox> => {
      const labels: Record<string, string> = s.labels ?? {};
      let agent: TruthSandbox["agent"] = null;
      let machineUsd: number | null | undefined;
      if (ALIVE.has(s.state)) {
        const [c, u] = await Promise.allSettled([boatGet(o, `/sandboxes/${s.id}/conversations`), boatGet(o, `/sandboxes/${s.id}/usage`)]);
        agent = c.status === "fulfilled" ? (((c.value.conversations ?? []) as any[]).some((x) => x.running) ? "busy" : "idle") : "unknown";
        machineUsd = u.status === "fulfilled" && typeof u.value.dollars === "number" ? u.value.dollars : null;
      }
      return {
        id: s.id,
        name: s.name,
        state: s.state,
        agent,
        role: labels["flotilla.role"] ?? null,
        coordinator: labels["flotilla.coordinator"] ?? null,
        parent: labels["flotilla.parent"] ?? null,
        labels,
        createdAt: s.createdAt ?? null,
        expiresAt: s.archiveAfter ?? null,
        ...(machineUsd !== undefined ? { machineUsd } : {}),
      };
    }),
  );
}

/** Boat machine dollars for one sandbox, or null when Boat cannot say (e.g. already gone). */
export async function boatMachineUsd(o: BoatOpts, id: string): Promise<number | null> {
  try {
    const d = await boatGet(o, `/sandboxes/${id}/usage`);
    return typeof d.dollars === "number" ? d.dollars : null;
  } catch {
    return null;
  }
}

/** Deletes a sandbox through the Boat API. Resolves to true when Boat accepted it or it is already gone. */
export async function boatDelete(o: BoatOpts, id: string): Promise<{ ok: boolean; status: number; text: string }> {
  const f = o.fetch ?? fetch;
  try {
    const res = await f(`${(o.apiUrl ?? "https://boat.dev/api/v1").replace(/\/$/, "")}/sandboxes/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${o.apiKey}`, "x-ascii-confirm-delete": id },
    });
    const text = (await res.text()).slice(0, 200);
    return { ok: res.ok || res.status === 404, status: res.status, text };
  } catch (e) {
    return { ok: false, status: 0, text: (e as Error).message };
  }
}

/** Revokes a Boat API key (a boat's launch-scoped key). True when Boat accepted it or it is already gone. */
export async function boatRevokeKey(o: BoatOpts, keyId: string): Promise<boolean> {
  const f = o.fetch ?? fetch;
  try {
    const res = await f(`${(o.apiUrl ?? "https://boat.dev/api/v1").replace(/\/$/, "")}/api-keys/${encodeURIComponent(keyId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${o.apiKey}` },
    });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

/** Runs one command on a sandbox through the Boat API (`POST /sandboxes/{id}/commands`). Never send a secret in `command`: Boat keeps command text. */
export async function boatExec(o: BoatOpts, id: string, command: string, timeoutSeconds = 60): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const f = o.fetch ?? fetch;
  const res = await f(`${(o.apiUrl ?? "https://boat.dev/api/v1").replace(/\/$/, "")}/sandboxes/${id}/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${o.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ command, timeoutSeconds }),
  });
  if (!res.ok) throw new Error(`Boat POST /sandboxes/${id}/commands: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const d = (await res.json()) as { exitCode?: number; stdout?: string; stderr?: string };
  return { exitCode: Number(d.exitCode ?? -1), stdout: String(d.stdout ?? ""), stderr: String(d.stderr ?? "") };
}

/** States after which a sandbox no longer exists for the run's purposes. */
export const GONE = new Set(["deleted", "archived"]);

/** Reads the run's sandboxes, trying three times before giving up. */
export async function readBoatRetrying(o: BoatOpts, tries = 3): Promise<TruthSandbox[]> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await readBoat(o);
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw last;
}

export interface RecorderOpts {
  github: GitHubOpts;
  boat: BoatOpts | null;
  intervalMs?: number;
  onReading?: (r: TruthReading) => void;
}

/** Reads GitHub and Boat once. A failing side is kept as an error on the reading, not thrown. */
export async function readTruth(o: RecorderOpts, now = Date.now()): Promise<TruthReading> {
  const [gh, boat] = await Promise.allSettled([
    readGitHub(o.github),
    o.boat ? readBoat(o.boat) : Promise.reject(new Error("no BOAT_API_KEY: Boat was not read")),
  ]);
  return {
    at: now,
    github: gh.status === "fulfilled" ? { prs: gh.value } : { prs: [], error: (gh.reason as Error).message },
    boat: boat.status === "fulfilled" ? { sandboxes: boat.value } : { sandboxes: [], error: (boat.reason as Error).message },
  };
}

/** Polls every interval until stopped; resolves with all readings. */
export function startRecorder(o: RecorderOpts): { stop: () => Promise<TruthReading[]>; readings: TruthReading[]; latest: () => TruthReading | undefined } {
  const readings: TruthReading[] = [];
  let stopped = false;
  let wake: (() => void) | undefined;
  const loop = (async () => {
    while (!stopped) {
      const r = await readTruth(o);
      readings.push(r);
      o.onReading?.(r);
      await new Promise<void>((res) => {
        wake = res;
        setTimeout(res, o.intervalMs ?? 10_000);
      });
    }
  })();
  return {
    readings,
    latest: () => readings[readings.length - 1],
    stop: async () => {
      stopped = true;
      wake?.();
      await loop;
      return readings;
    },
  };
}
