// Loaded before every test file (`node --test --import ./test/setup.ts`): the
// run writes its audit entries to a temporary directory, never to the person's.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FLOTILLA_AUDIT_DIR ??= mkdtempSync(join(tmpdir(), "flotilla-test-audit-"));
process.env.FLOTILLA_WORK ??= join(mkdtempSync(join(tmpdir(), "flotilla-test-work-")), "work.json");
process.env.FLOTILLA_OPEN ??= join(mkdtempSync(join(tmpdir(), "flotilla-test-open-")), "open.json");

// No test reaches a git remote or GitHub from a launch: a commit's place is unknown and no GitHub token
// is limited. Imported only now, so the paths above are set before flotilla's modules read them.
const { fleetDefaults } = await import("../src/fleet.ts");
fleetDefaults.commitCheck = async () => "unknown";
fleetDefaults.githubReach = async () => ({ why: "was not checked (tests never ask GitHub)" });
