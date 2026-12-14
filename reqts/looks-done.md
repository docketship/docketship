# Looks done: a merge dry-runs the open stories it may have met

Status: live (docketship#167 and docketship#175, epic #165)

On 2026-12-13 three moved stories (#79, #81, #85) had every machine-checkable Done-when item met on `develop` and stayed open, waiting for a thread to start. Nothing re-read an open story after an unrelated merge met it.

## Behavior

1. A hub `post-merge-intent` record (written when the merge lane lands a PR) with no `looks-done-pass` record, and written within the last 24 hours, is read once by the launch class (`looksDones` in `packages/hub/src/automation-launch-rules.ts`).
2. The pass reads the PR's changed paths (`gh api repos/<repo>/pulls/<n>/files`) and its closing stories. `pickLooksDone` (`src/core/looks-done.ts`) picks open stories of the repo that have a Done-when, no open PR and no `looks-done` record for this PR and merge commit, and that either cite a changed path in a `test:` or `cmd:` item (`IssueFacts.doneWhenPaths`, read once with the issue) or share the epic of a story the PR closes. Path matches come first; at most 5 stories run for one merge.
3. For each pick the hub sends the agent that holds the checkout a `check` command of kind `looks-done` with the story number. The agent (`runLooksDone`, `src/done-check/looks-done-run.ts`) reads the story body through done-check's trust check, then runs in a scratch checkout of the merge commit:
   - each `cmd:` item as written;
   - each `test:` item that names a `*.test.ts` or `*.spec.ts` file, as `pnpm install --frozen-lockfile --ignore-scripts` then `pnpm exec vitest run --maxWorkers=2 <file>`.
   It writes nothing to GitHub. `journey:` items, `post-deploy` items and a `test:` item with no test file are left unrun and named in the card.
4. The hub records `looks-done` for the story (`null` at the start, then `card`, `none` or `failed`). `card` needs at least one passing item and no failing item. A card is a parked question on the story (`## Parked` bullet and `needs-decision`): "Story #N looks done after PR #M: close it?" with each passing item listed. A story with an unmet `owner:` item gets the card with that item named and Claude's default is to leave the story open. A story with a failing item, or with no item that can run, gets no card.
5. Backfill (docketship#175). A merge starts a dry run only for the stories it touches, so a story met before #167 shipped never gets one. Each hub pass also reads the repos whose `develop` head the hub has seen (the `develop` env of the work graph, `WATCHED_BRANCH`) and picks, with `pickLooksDoneBackfill` (`src/core/looks-done.ts`), the open stories that have a Done-when, no open PR and no `looks-done` record of any key. At most 5 run for one pass, one after another, one batch at a time across repos (`looksDoneBackfills` in `packages/hub/src/automation-launch-rules.ts`). The run is the same `looks-done` check at the head sha, with the record key `backfill@<sha>` and the story number in the command's `pr` field (the agent reads the story, not a PR). A story whose run items all pass gets the card from item 4, worded "looks done at the head of the default branch". Each story has a record after its run, so a second pass at the same head sha, or at a later head, sends no dry run for it.

6. Evidence rule (docketship#183). A dry run reads evidence newer than the story or none. The backfill skips a story whose `createdAt` is later than the commit time of the head it would dry-run (`postMergeGh.commitTime`, `gh api repos/<repo>/commits/<sha>`); a head whose time cannot be read runs no backfill. A merge's dry run is not limited this way: the merge came after the story, so a story another PR met still gets its card. A `test:` item runs only when an `Evidence:` line in the story body names its test file; a test file named in the item alone is left unrun and named ("no Evidence line names the test file"). Each hub pass answers an open looks-done question with "(b) Leave the story open" when the story's `createdAt` is later than the commit time of the commit the question names (`retractLooksDones`), so the card clears on the next pass.

## Design principles

- Principle 0: the pass starts from one merge event (an intent record), reads the PR's files and closing stories once, and picks stories from facts already in memory (`doneWhenPaths`, `epic`). It reads no story body in the hub and scans no repo.
- Load: one merge starts at most 5 dry runs, one after another on one machine. A run checks nothing out when no item can run. The backfill follows the same cap: at most 5 per pass and one batch running at a time, until every open story with a Done-when has a record.

## Won't

- Journeys and post-deploy items in the dry run.
- Closing a story. The owner closes it by answering the card.
- A second dry run of a story the backfill or a merge already ran. A story whose backfill run failed or found nothing to run keeps that record; a later merge that touches it is not dry-run for it either.
