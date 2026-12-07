// The snapshotter: reads flotilla's /api/tree every 10 seconds and keeps what came back.
import type { TreeSnapshot } from "./types.ts";

export async function readTree(baseUrl: () => string, now = Date.now()): Promise<TreeSnapshot> {
  try {
    const res = await fetch(`${baseUrl()}/api/tree`, { signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { at: now, status: res.status, body, ...(res.ok ? {} : { error: `GET /api/tree returned ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}` }) };
  } catch (e) {
    return { at: now, status: 0, body: null, error: `GET /api/tree failed: ${(e as Error).message}` };
  }
}

/**
 * Reads the tree every interval. `up` says whether the server should be answering: while the
 * driver has it stopped on purpose (the restart run) no snapshot is taken, since there is
 * nothing to compare; the timing check measures how soon it is back.
 */
export function startSnapshotter(baseUrl: () => string, intervalMs = 10_000, up: () => boolean = () => true, onSnap?: (s: TreeSnapshot) => void) {
  const snaps: TreeSnapshot[] = [];
  let stopped = false;
  let wake: (() => void) | undefined;
  const loop = (async () => {
    while (!stopped) {
      if (up()) {
        const s = await readTree(baseUrl);
        snaps.push(s);
        onSnap?.(s);
      }
      await new Promise<void>((res) => {
        wake = res;
        setTimeout(res, intervalMs);
      });
    }
  })();
  return {
    snaps,
    stop: async () => {
      stopped = true;
      wake?.();
      await loop;
      return snaps;
    },
  };
}
