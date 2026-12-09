# Triage rows

The actions that move a row through its lifecycle without starting or steering a thread: Snooze, Unsnooze, Close, Reopen, Activate, Release, Undefer, Dismiss, Restore, Retire, Merge, Merge now, Mark reviewed, Close PR, Approve, Accept item, File follow-up.

## Covers

- actions: snooze, unsnooze, close, reopen, activate, release, undefer, dismiss, restore, retire, merge, merge-now, mark-reviewed, close-pr, rerun-checks, approve, accept-item, file-follow-up, answer-input, flag, turn-on

## Sub-features

- Snooze hides a row until a date (five choices in a popover, choice 4 is a date field) or until it changes; Unsnooze puts it back.
- Close/Reopen close or reopen the issue on GitHub; Close asks first.
- Activate moves a proposed epic to active; Release lifts a hold; Undefer brings a deferred story back now.
- Dismiss forgets a failed start; Restore re-adds a thread's worktree; Retire settles a thread and clears its launch records.
- Merge/Merge now squash-merge a PR (both ask first); Mark reviewed removes the needs-review label; Close PR closes a PR whose closing stories are all closed (asks first).
- Approve starts an approval walkthrough; Accept item/File follow-up work a review-item list (typed input).

## How to get to it (user's view)

The primary button or the ⋯ menu of the row whose state matches: Snooze on almost every row, Merge on a mergeable PR, Activate on a proposed epic, Accept item on an issue with closed review items.

## Driving it with `docketship drive`

Not drivable end to end yet: every one of these actions either asks first (Confirm swap), opens a popover (Snooze), or needs typed input, and `drive click` presses once and matches `[data-op]` buttons only. The bridge API the buttons post to is the path a future journey can script.

## Journeys

- ready-section: rows >= 1; section you:ready

## End state

Varies by action: a snoozed row is gone from its section and listed under `snoozed`; a merged PR's row reads done; an activated epic sits in `epics`. None of these is proven by a drive journey yet.

## Gotchas

- A confirming action's first click swaps the pair of slots for Confirm/Cancel; the confirm button keeps the same `data-op`, so a blind second click on a fresh page re-enters the confirm instead of acting.
- Snooze choice 4's date commits on Enter or the button only, never on change (PICKER-55).
- Merge on a held PR names the reasons in its confirm text; that confirm is James's merge approval, so a held PR with no `needs-review` label merges without a Mark reviewed press first (#3191). Merge is disabled while the PR has no CI.
