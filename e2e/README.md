# End-to-end tree check

The harness that proves flotilla's work tree against evidence flotilla
does not produce: GitHub, the Boat API and the driver's own log.

```bash
npm run verify:e2e -- --run normal --repo <you>/flotilla-tree-sandbox
```

Its Boat key is `BOAT_E2E_API_KEY` when set, an admin key kept for harness runs, and
`BOAT_API_KEY` otherwise. The report names the variable, never its value.

`--ai-proxy on` lets flotilla turn on Boat's AI proxy and mint launch-scoped keys for
boats that may launch, in strict launch mode. The delegation run needs this. It works
only with a **personal** Boat admin key: flotilla refuses an organization key ("Your Boat
organization key cannot configure Boat's AI proxy"). A personal key in an organization is
fine: flotilla turns the proxy on for whichever account owns the credential profile.
Teardown revokes the launch keys, and the report counts them. The default is
`--ai-proxy off`, where model keys go to boats directly.
It also needs `ANTHROPIC_API_KEY` and `GH_TOKEN` (or `GITHUB_TOKEN`),
from the environment or `~/.config/flotilla/e2e.env` (`--env-file` names another file).
Boats get `E2E_BOAT_GITHUB_TOKEN` when it is set, ideally a fine-grained token for
the sample repo. Otherwise they get `GH_TOKEN`, and the report warns about it. Each run
writes `e2e-runs/<run id>/` (git-ignored) holding `report.html`, `result.json`,
`driver.jsonl`, `server.log`, `summary.txt`, the exported tree HTML and the screen
recording. The exit code is 0 only when the run passes.

`--help` lists the options. Two of them clean up after a crash:

- `--cleanup flt-e2e-xxxxxx-` deletes every Boat sandbox of that run. It takes only
  a whole run prefix, because the Boat account is shared.
- `--rerender <dir>` rebuilds a report from its `result.json`.
- `--recheck <dir>` re-scores a finished run's recorded data (snapshots, truth, the
  readability reply) with the current checks, at no cost, and rewrites its report.

Ctrl-C, SIGTERM, SIGHUP and a crash all skip the readability check and go straight to
teardown. A second signal prints the `--cleanup` command instead of killing the
teardown.

## The runs

| `--run` | What the driver does from outside |
|---|---|
| `normal` | Gives a two-part task (two boats, two PRs). Waits until each part has a PR, judged by the files it changes, so two PRs on one part don't count. Closes any second PR for a part, merges one PR per part with `gh`, and waits for the boats to go quiet. If a part's PR cannot be merged, the run fails: normal is two pull requests, both merged. |
| `bad-ends` | Adds a third part (a survey) that opens no PR and is left for the person to read, closes the first PR unmerged, deletes a boat mid-turn through the Boat API. Its script expects 1 item waiting on the person (the survey), plus the PRs left open and the closed-unmerged parts. |
| `needs-person` | Gives a task that waits on a decision only the person can make, and never answers. The coordinator is told to plan two items, the decision (waits on the person) and "Slugify implemented" (not started), so the script expects 1 waiting and 1 not started. The run is meant to stop before any launch: no sandbox and 0/0 timing are expected, and its report says so. |
| `restart` | The normal task, but stops `flotilla ui` for 30 s once the first PR is open, then starts it again. It merges by part like normal, and fails the same way. |
| `ready` | One boat, launched by the coordinator with no accounts and no pack named. The default pack names GitHub, Linear and one extra host (`example.com`); the config names a person; boats get a 10 minute TTL and flotilla's allow-list (whatever `--network` says). The boat writes `READY.md` with the title of a Linear issue, what `example.com` (allowed by the pack) and `example.org` (on no list) answered, then works past its TTL before opening one PR. From outside, the driver checks the boat's `flotilla.by`, `flotilla.pack` and `flotilla.accounts` labels on Boat, waits until Boat shows it alive and mid-turn more than a minute past its first TTL, reads `READY.md` from the PR's branch on GitHub against the title it read from Linear itself (and `example.org` unreached), then merges the PR. It needs `LINEAR_API_KEY` (the boats get it through the pack) and `--linear-issue <id>` (or `E2E_LINEAR_ISSUE`). |
| `delegation` | Strict launch mode (needs `--ai-proxy on` and `E2E_BOAT_GITHUB_TOKEN`). First, a launch from a copy of this checkout one commit ahead of GitHub must fail loudly and leave no sandbox. Then one boat that may launch boats is told to have a child boat open the PR. The child gets its GitHub login from the lead boat, which holds only the sample repo's token. See "Run checks" below. |
| `mac-cli` | One part (slugify), one boat. Once its PR is open, a second flotilla CLI stands in for the person's Mac: its own HOME and work items, no Boat key, and a config whose home box is the run's page (the default target). It runs `flotilla work ls --json` to find the part's item, `flotilla work set <item> --note …` and reads the note back, then `flotilla stop <boat>`, logged as a boat-kill, and waits for Boat to show the boat gone. Then it merges the PR. Any of those that does not take fails the run; the timing check judges the stop like any kill. |
| `wake` | Asks once, for two parts in order: part 2 only after part 1's PR merges, and the coordinator must not watch GitHub itself. The driver then acts only on GitHub and Boat. It merges part 1's PR and waits for a boat launched after the merge to open part 2's PR. It deletes the finished boats and sets a failing commit status (`e2e/header`) on part 2's PR. It waits for a newly launched boat to push a fix to that same PR, then deletes the boats again. Next it leaves a review comment and waits for another new boat to push to the PR. Finally it merges the PR. The run fails if any of the three events goes unanswered, if a second PR is opened for part 2, or if a commit arrives with no boat launched for it. The driver log notes how long each wake took. |
| `truth` | The `wake` task (part 2 only after part 1 merges), with every wrong state the tree has been seen in. Before asking, the driver opens a decoy PR (into its own `<base>-decoy` branch, not the run's base) and the task tells the coordinator to have part 1's boat read it with `gh pr view`: a PR a boat only reads must never be on the tree. Once part 1's PR is open it sets a queued commit status (`e2e/queued`, pending) for 90 s, then passes it: queued is not failing. Once the boats are quiet it adds an `automerge` label for 90 s, then takes it off: a PR that merges itself does not wait on the person. Then it stops the page, merges part 1, and runs `flotilla stop` on part 1's boats at the box's own terminal (same HOME and config, no page). `flotilla work ls --json` must show part 1's PR merged (run check), and once the page is back, a boat launched after the merge must open part 2's PR: the merge stop recorded reached the coordinator as its merged check-in (run check). Once part 2's boats are quiet it makes the PR a draft for 90 s, marks it ready and merges it. The accuracy checks below judge every snapshot of it. |

`normal` is the main run. The others are still being tuned
against real behaviour.

## What a run does

1. **Isolation.** Each run gets its own HOME and `FLOTILLA_CONFIG` under its run
   directory, so it never touches `~/.config/flotilla`. Its config has no secrets,
   only names of environment variables. Boats are size `small` with a TTL of 60
   minutes (10 for the ready run). `maxBoats` is 4, boats run Haiku 5.5 at low effort, the local coordinator
   runs `--coordinator-model` (default `claude-haiku-5-5`), and every boat name starts
   with a random `flt-e2e-xxxxxx-` prefix.
2. **Sample repo.** The throwaway private repo you name with `--repo`
   holds the seed from `e2e/sample/` under the tag `seed-v2` (bump `SEED_TAG` in `lib/driver.ts` when the sample changes). If the repo or the tag is
   missing, the harness creates it. Each run cuts its own base branch, `run/<run id>`,
   from the seed, and every PR of the run targets that branch.
3. **Driver.** It starts `flotilla ui`, sends the run's task to its coordinator
   (`POST /api/coordinators/<id>/ask`), and then waits only on GitHub and Boat. It
   merges and closes PRs with `gh`, deletes sandboxes through the Boat API, and
   stops and starts the server. Every action is written to `driver.jsonl` with its
   time.
4. **Truth recorder** (`lib/truth.ts`). Every 10 s it reads GitHub's PRs into the
   base branch (state, head branch, merge time) and the Boat API's sandboxes with the
   run's prefix: state, plus whether an agent turn is running (`/conversations`). It
   imports nothing from flotilla.
5. **Snapshotter.** Every 10 s it reads `GET /api/tree`. It takes no snapshot while
   the driver has the server stopped on purpose.
6. **Recording.** Headless Chrome keeps `/tree` open and takes a frame every 5 s.
   ffmpeg turns the frames into a WebM, which is embedded in the report.
7. **Teardown.** It stops the server and reads Boat's machine time for every sandbox
   the run saw. It deletes every sandbox with the run's prefix, and every sandbox the
   recorder saw if Boat cannot list them. It revokes any launch-scoped Boat key a boat
   held. It then lists them again up to three times, deleting again, and writes any
   survivor into the report. A run that leaves a sandbox fails. A run that passes `--max-usd` (default
   $10, checked against flotilla's own estimate every minute) ends early and still
   tears down.

## The checks

The tree is read in the `work-tree` skill's row shape (`DISPLAY-RULES.md`): `owners`,
each with `goals` and `branches` of items `{l, r, t, lc, rc, s}`, plus the page meta.
The body can be `{meta, owners}` or `{"meta/page", owners}`, and either can sit under
a `tree` key. If the tree settles on another shape, change `treeOwners` and
`flattenTree` in `lib/checks.ts`.

**Accuracy.** Every snapshot is compared with the truth at its moment.

- **PRs:** state comes from GitHub's own `created_at`, `merged_at` and `closed_at` (from
  the latest reading), not from when a reading happened to run. So a tree that shows a
  PR seconds before the recorder sees it is not wrong.
- **Boats:** state comes from the latest Boat reading. A snapshot that agrees with the
  next reading, within 15 s, is not a mismatch either.

- A merged PR must sit on one item with `s: "done"` and `r: "✓ #N merged"`.
- An open PR must sit on an item that is `now` or `you` and does not say merged.
- A closed-unmerged PR must not read as merged, open (`#N open|checks|green|failing|draft`)
  or running.
- A PR is found by `#N` in the item's right box, else in its hover. A PR found only in
  the hover (a further PR of the item, DISPLAY-RULES Items 8) is judged from the hover:
  "#N merged" there must agree with GitHub. A closed one's item must not still run,
  unless its box names another PR.
- A PR on no item, a PR on two items, or a `#N` that GitHub does not have on the run's
  base branch is a mismatch.
- If boats are mid-turn on Boat, at least one item must be running (`s: "now"` and
  `rc: "run"` or `r: "running"`). If no boat is mid-turn, no item may be running. The
  coordinator's own sandbox does not count.
- A missing tree (any status but 200, or no `owners`) is a mismatch.
- Checks: an item whose box says `#N failing` while GitHub's checks for the PR are
  queued, running or green is a mismatch, and so is `#N green` while one fails. The
  recorder reads each check by its newest run (a re-run replaces a cancelled one) and
  the combined commit status.
- A draft, or an open PR set to merge itself (GitHub's auto-merge, or a label named
  `automerge`) whose checks are not failing, must not sit on a `you` item: it waits on
  no one.
- An item whose hover says it was left "with no pull request" while one of its PRs is
  open or merged on GitHub is a mismatch.
- A boat mid-turn on Boat that a hover lists as gone, stopped, archived or deleted is a
  mismatch.
- A goal shown met (`goalmet`) while an item serving it (any branch but "Goal") is not
  done is a mismatch.
- A hover that names a pull request as the item's (`Pull request #N`, `Also pull request
  #N`) that GitHub does not have on the run's base branch is a mismatch: that is how a
  PR a boat only read, like the truth run's decoy, shows up.

A mismatch less than 60 s after the truth changed for its key (GitHub's timestamp,
for a PR; the reading that first saw it, for checks, drafts and auto-merge, which GitHub does not timestamp) is left to the timing check. Every other mismatch fails the run.

**Timing.** For each PR, the clock starts at GitHub's own `created_at`, `merged_at` or
`closed_at`. For a killed boat, it starts at the first Boat reading that shows the boat
gone. After a restart, it starts when the server came back, and so does the clock for anything that happened while the driver had the server stopped (the truth run's merge). In each case the clock stops
at the first snapshot that shows the change. More than 60 s, or never, fails the run.

**Readability.** The exported HTML comes from `flotilla tree --html`, or failing that
`GET /tree`. It goes, alone, to a fresh model (`--readability-model`, default
`claude-haiku-5-5`) through the Messages API, with no tools and no other context.
The model answers in JSON: what waits on me, what finished and with which PRs, what is
running, what has not started, and what the goal is. The answers are scored as follows:

- Finished: every PR named must be merged on GitHub, and every merged PR must be named.
  A merged PR of an item that still waits or runs may instead be named, with its merge,
  under that answer.
- Running: the count must equal the boats mid-turn on Boat.
- Waits on me: the run script's count, plus, when no boat is working at the end:
  - one for each part of the task with a PR still open, which waits on the person to
    merge or close it, unless it is a draft or set to merge itself with no failing check (several open PRs on one part, such as a boat's retries, count once);
  - one for each part of the task whose PRs all closed unmerged, with no merged or open
    PR doing that part. The item waits for the person to redo it or drop it. A PR's part is the files it changes, read
    from GitHub for the final reading, or its head branch when the files are unknown.
- Not started: the run script's count. The goal's own end step is allowed here.
- Goal: the answer must contain the run script's `Outcome:` text.

**Run checks.** A run script can record checks of its own. One that fails
fails the run before anything else is judged, and the report lists each one.
The strict `delegation` run records three:

- *A launch at a commit GitHub does not have fails loudly.* The driver clones
  this checkout, adds an empty commit that it never pushes, and runs
  `flotilla launch` there with the run's config. It must exit non-zero, name
  the commit and say it is not on GitHub, and leave no sandbox of that name on
  Boat.
- *A boat launched by a boat opened the pull request.* A sandbox that Boat
  labels with a parent must be on Boat before GitHub's `created_at` for the
  run's first PR.
- *No boat holds the full Boat key, a model key or the run's own GitHub login.*
  When the child appears, and again when the PR opens, the driver runs a scan
  on every live boat of the run (`POST /sandboxes/{id}/commands`). The scan
  prints a fingerprint (scrypt with a random salt for the run) of every
  environment value, and of every long word in the boat's flotilla config and
  shell env file. The driver compares these with fingerprints of the run's Boat
  key, `ANTHROPIC_API_KEY` and `GH_TOKEN`, so no secret is sent to a boat or
  printed. The lead boat and at
  least one child must be scanned.

**Spend.** The report writes it per run, in three parts:

- flotilla's own model estimate for the coordinator and boats, at list prices;
- the readability call's token cost;
- Boat machine time for every sandbox, from `GET /sandboxes/{id}/usage`.
