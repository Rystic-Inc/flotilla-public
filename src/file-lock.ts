// A small JSON file several processes change (the page, `flotilla mcp`, the CLI): a change runs with
// the file locked, so two processes changing it at once each keep the other's change.
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

/** How long a change waits for another process's, and how old a lock is before it counts as left behind. */
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 15_000;

/**
 * Runs `change` holding `<path>.lock`. A lock older than LOCK_STALE_MS was left by a process that died,
 * and is taken. `what` names the file in the error when the lock is not had in time.
 */
export function withFileLock<T>(path: string, what: string, change: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
      } catch {
        // Gone already: the next try takes it.
      }
      if (Date.now() > deadline) throw new Error(`${what} are locked by another process (${lock})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return change();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Taken as stale by another process; nothing to release.
    }
  }
}
