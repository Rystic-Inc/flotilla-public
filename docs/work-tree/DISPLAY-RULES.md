# Work tree display rules

One format for every work tree, new or reset. The page draws the layout; whoever writes rows follows these rules. Goals are set by the coordinator.

In flotilla, `src/tree.ts` writes the rows from coordinators, boats and work items, `src/ui/tree.html` draws them (`/tree`, and `flotilla tree --html`), and `template.html` here is the work-tree skill's page as it was copied.

## Columns

Seven, always in this order: Person, Agent, Goal, State, Branch, Ticket or run, Pull request.

1. **Agent:** one row per chat or Boat box (`owners/<id>`). Its style is `run` while a chat there works, `wait` when it is stopped on the person, `agent` otherwise.
2. **Goal:** `goals: [{label, cls, title}]` on the owner row; `cls` is `goal`, or `goalmet` once met. A concrete thing that exists, named as its end state in 17 characters or fewer ("OpenAI released"); never "Needs X". The coordinator sets its own goal from its first task, with no person asked; in flotilla it is `CoordinatorInfo.goal`. An agent with no goal (a chat the person adds things to by hand) skips this column.
3. **State:** Done, Now, On you, Left, in that order under every goal. The page builds this column from the items; nobody writes a state box, and an empty state is not drawn. "Show finished work" opens and closes Done.
4. **Branch:** what the work is, in 16 characters or fewer (Wave 1, Found on the way, Main red). Never a state word, and no status in the name ("Wave 1", not "Wave 1: done"). A branch with items in several states shows once under each. The page styles the branch from its state.
5. **Ticket or run:** the left box of an item.
6. **Pull request:** the right box of an item.

## Items

An item is `{l, r, t, lc, rc, s}`.

1. **One item, one place.** An item sits on the agent whose chat does the work, in one branch. It never appears twice on the page; it changes state in place.
2. **`s` is always set:** `done`, `now`, `you` or `left`.
3. **`l`** is the work's short name, 13 characters or fewer, not a ticket number.
4. **`lc`** is who it belongs to: `person` if the person asked for it or ruled on it, `agent` otherwise; `future` while `s` is `left`; `wait` while `s` is `you`.
5. **`r` and `rc` come from this table and nowhere else:**

| State `s` | `r` | `rc` |
|---|---|---|
| done | `✓ #N merged` | `agent` |
| done | `✓ done` (no pull request) | `agent` |
| now | `#N checks`, `#N green`, `#N failing`, `#N draft` | `run` if a chat is on it, else `none` |
| now | `running` (chat working, no pull request yet) | `run` |
| now | `blocked: <two words>` | `none` |
| you | `your yes` or `your hands` | `wait` |
| left | `not started` | `future` |

6. **`t`** (hover) carries everything else: ticket number and full title, what happened, wave, who merged, and times in UTC. For `you` it says exactly what the person must do. No times, counts or sentences in `l` or `r`.
7. **The goal is the last item under Left**, in a branch named "Goal": `l` is the end step ("Released", "Site merges"), `r` is `not started`. When the goal is met, the item becomes `done` and the goal's `cls` becomes `goalmet`. In flotilla it is the coordinator's own work item in the group "Goal", drawn once.
8. Several pull requests for one ticket: `r` shows the one that decides its state; the rest go in the hover.

## Header

1. Title and subtitle name the outcome and its goals, not one ticket or box.
2. Counts, in this order, each across every agent on the page and recounted on every write: goals met of N, items done of N, chats running, pull requests open, waiting on you. A number that cannot be recounted is dropped.
3. The footnote says what waits on the person, one line per item, or "Nothing waits on you."

## Writing

1. Real data only: a box says what the ticket, pull request or box's board shows now.
2. Write a row only when something in it changed, and set its `at`.
3. Never republish to change data.
