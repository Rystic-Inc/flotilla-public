# Work tree display rules

One format for every work tree, new or reset. The page draws the layout; whoever writes rows follows these rules. Goals are set by the coordinator.

In flotilla, `src/tree.ts` writes the rows from coordinators, boats and work items, `src/ui/tree.html` draws them (`/tree`, and `flotilla tree --html`), and `template.html` here is the work-tree skill's page as it was copied, before the goal came first; it still draws the Agent column before the Goal column.

## Columns

Seven, always in this order: Person, Goal, Agent, State, Branch, Ticket or run, Pull request.

1. **Goal:** `goals: [{label, cls, title}]` on the owner row; `cls` is `goal`, or `goalmet` once met. A concrete thing that exists, named as its end state in 60 characters or fewer ("OpenAI released"); the box shows as much as fits and its hover the whole goal; never "Needs X". The coordinator sets its own goal from its first task, with no person asked; in flotilla it is `CoordinatorInfo.goal`.
   - **One box per goal.** Several agents that serve one goal sit under a single goal box, never one goal box per agent. The page keys the box by its `label`, so every owner row of one goal carries the same `label`, `cls` and `title`, and those rows come one after another, where the goal's first agent stands. In flotilla, coordinators whose goal has the same text, whatever its case, share the box, drawn with the first one's words.
   - **Met** once every agent serving it has met it; until then the box is `goal`, and its hover says who has met it and who has not. Goals met in the header counts each goal once.
   - **No goal, no box.** An agent with no goal (a chat the person adds things to by hand) hangs straight off the person: no goal box, and never an empty one. A branch with `goal: ""` hangs off its agent the same way.
2. **Agent:** one row per chat or Boat box (`owners/<id>`), under each goal it serves, or straight off the person when it has none. An agent that serves a goal stays under it even before it has items there. Its style is `run` while a chat there works, `wait` when it is stopped on the person, `agent` otherwise.
3. **State:** Done, Now, Waiting, On you, Left, in that order under every agent, under each goal it serves. The page builds this column from the items; nobody writes a state box, and an empty state is not drawn. "Show finished work" opens and closes Done.
4. **Branch:** what the work is (Wave 1, Found on the way, Main red; for tickets, the parent ticket's name, not its id); the box shows as much as fits and its hover the whole name. Never a state word, and no status in the name ("Wave 1", not "Wave 1: done"). A branch with items in several states shows once under each. The page styles the branch from its state.
5. **Ticket or run:** the left box of an item.
6. **Pull request:** the right box of an item.

In flotilla, who started each agent and boat is shown as well, outside the seven columns. An owner row's `by` (its coordinator's person, `unknown` for one from before people were recorded, or for work no open coordinator owns, the people who started its boats) is a line of small text under the agent's box. An item's `by` (who started the boat on the row: a boat's own row, or a work item's with boats, `unknown` for a boat with no `flotilla.by` label) is plain text in an eighth column, "Started by", drawn only when some row has a boat. The hover holds the whole name.

## Items

An item is `{l, r, t, lc, rc, s}`.

1. **One item, one place.** An item sits on the agent whose chat does the work, in one branch. It never appears twice on the page; it changes state in place.
2. **`s` is always set:** `done`, `now`, `waiting`, `you` or `left`.
3. **`l`** is the work's short name, 80 characters or fewer; the box shows as much as fits and its hover the whole name.
4. **`lc`** is who it belongs to: `person` if the person asked for it or ruled on it, `agent` otherwise; `future` while `s` is `left`; `wait` while `s` is `you`.
5. **`r` and `rc` come from this table and nowhere else:**

| State `s` | `r` | `rc` |
|---|---|---|
| done | `✓ #N merged` | `agent` |
| done | `✓ done` (no pull request) | `agent` |
| now | `#N checks`, `#N green`, `#N draft` | `run` if a chat is on it, else `none` |
| now | `#N failing` | `run` if a chat is on it, else `fail` |
| now | `running` (chat working, no pull request yet) | `run` |
| now | `blocked: boat failed` (a boat on it failed) | `fail` |
| now | `blocked: <two words>` (anything else) | `none` |
| waiting | `#N failing` (a check fails and no chat is on it) | `fail` |
| waiting | `after #N`, `after 1 item`, `after N items` (the items it waits for are not done) | `none` |
| waiting | `waiting: <two words>` | `none` |
| you | `your yes` or `your hands` | `wait` |
| left | `not started` | `future` |

   `fail` is the Failed box (`src/ui/style.css`): a heavy outline with a black cap and a cross. It is for what broke with no one on it, so it is never drawn while a chat works on the item.
6. **`t`** (hover) carries everything else: ticket number and full title, what happened, wave, who merged, and times in UTC. For `you` it says exactly what the person must do. No times, counts or sentences in `l` or `r`.
7. **The goal is the last item under Left**, in a branch named "Goal": `l` is the end step ("Released", "Site merges"), `r` is `not started`. When the goal is met, the item becomes `done` and the goal's `cls` becomes `goalmet`. In flotilla it is the coordinator's own work item in the group "Goal", drawn once. It is drawn once per goal, not once per agent, on the goal's last agent, so it ends the goal's box: when several agents of the goal each keep one, it is one row, the one furthest from done (one waiting on the person first), so it reads done only when every one is, and its hover names each agent's; when no agent of the goal made one, flotilla draws a stand-in.
8. Several pull requests for one ticket: `r` shows the one that decides its state; the rest go in the hover.
9. **The state is GitHub's, as read.** An item's pull request decides its state whatever it was set to: merged is `done`; open is `now` while a chat works on it, while it is a draft, or while it is set to merge itself and no check fails; `waiting` when a check fails and the item has a coordinator to fix it; else `you`. A check that is queued or running is `#N checks`, never `#N failing`; each check counts by its newest run. A chat that ended with its pull request open hands nothing to the person by ending.
10. **`you` means something asks for the person:** a chat asked for them, a boat failed, a pull request awaits their review, or every pull request closed unmerged. A chat that stopped with no pull request asks for no one: under a coordinator it is `waiting`, counted in no header number and listed in no "Needs you" line, and the coordinator moves it on. With no coordinator it is `you`.
11. **A pull request is an item's only through its own boat's branch**: one the boat itself committed to, opened from that branch. A pull request a chat only read, linked or checked out is never the item's.

## Header

1. Title and subtitle name the outcome and its goals, each goal once, not one ticket or box.
2. Counts, in this order, each across every agent on the page and recounted on every write: goals met of N (each goal once, however many agents serve it), items done of N, chats running, pull requests open, waiting on you. A number that cannot be recounted is dropped.
3. The footnote says what waits on the person, one line per item, or "Nothing waits on you."

## Writing

1. Real data only: a box says what the ticket, pull request or box's board shows now.
2. Write a row only when something in it changed, and set its `at`.
3. Never republish to change data.
