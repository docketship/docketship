# Looks done: a merge dry-runs the open stories it may have met

Status: live (docketship#167, epic #165)

On 2026-12-13 three moved stories (#79, #81, #85) had every machine-checkable Done-when item met on `develop` and stayed open, waiting for a thread to start. Nothing re-read an open story after an unrelated merge met it.

## Behavior

1. A hub `post-merge-intent` record (written when the merge lane lands a PR) with no `looks-done-pass` record, and written within the last 24 hours, is read once by the launch class (`looksDones` in `packages/hub/src/automation-launch-rules.ts`).
2. The pass reads the PR's changed paths (`gh api repos/<repo>/pulls/<n>/files`) and its closing stories. `pickLooksDone` (`src/core/looks-done.ts`) picks open stories of the repo that have a Done-when, no open PR and no `looks-done` record for this PR and merge commit, and that either cite a changed path in a `test:` or `cmd:` item (`IssueFacts.doneWhenPaths`, read once with the issue) or share the epic of a story the PR closes. Path matches come first; at most 5 stories run for one merge.
3. For each pick the hub sends the agent that holds the checkout a `check` command of kind `looks-done` with the story number. The agent (`runLooksDone`, `src/done-check/looks-done-run.ts`) reads the story body through done-check's trust check, then runs in a scratch checkout of the merge commit:
   - each `cmd:` item as written;
   - each `test:` item that names a `*.test.ts` or `*.spec.ts` file, as `pnpm install --frozen-lockfile --ignore-scripts` then `pnpm exec vitest run --maxWorkers=2 <file>`.
   It writes nothing to GitHub. `journey:` items, `post-deploy` items and a `test:` item with no test file are left unrun and named in the card.
4. The hub records `looks-done` for the story (`null` at the start, then `card`, `none` or `failed`). `card` needs at least one passing item and no failing item. A card is a parked question on the story (`## Parked` bullet and `needs-decision`): "Story #N looks done after PR #M: close it?" with each passing item listed. A story with an unmet `owner:` item gets the card with that item named and Claude's default is to leave the story open. A story with a failing item, or with no item that can run, gets no card.

## Design principles

- Principle 0: the pass starts from one merge event (an intent record), reads the PR's files and closing stories once, and picks stories from facts already in memory (`doneWhenPaths`, `epic`). It reads no story body in the hub and scans no repo.
- Load: one merge starts at most 5 dry runs, one after another on one machine. A run checks nothing out when no item can run.

## Won't

- Journeys and post-deploy items in the dry run.
- Closing a story. The owner closes it by answering the card.
- A backfill pass over stories that were already met before this shipped. The next merge that touches a story's paths or epic dry-runs it.
