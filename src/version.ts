// Which commit of flotilla this process runs: `flotilla cloud update` writes it into the
// installation as REVISION, and a git checkout knows its own.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The file `flotilla cloud update` writes the installed commit into, at the installation's root. */
export const REVISION_FILE = "REVISION";

const COMMIT_RE = /^[0-9a-f]{7,40}$/;

/** The commit this installation of flotilla was built from: its REVISION file, else its git HEAD; undefined when neither says. */
export function flotillaRevision(root = fileURLToPath(new URL("..", import.meta.url))): string | undefined {
  try {
    const written = readFileSync(join(root, REVISION_FILE), "utf8").trim();
    if (COMMIT_RE.test(written)) return written;
  } catch {
    // No file: an install from a checkout, or from before updates wrote one.
  }
  try {
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return COMMIT_RE.test(head) ? head : undefined;
  } catch {
    return undefined;
  }
}
