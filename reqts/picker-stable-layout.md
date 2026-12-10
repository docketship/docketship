# Picker Stable Layout & Non-Disruptive Refresh

Status: live

Interface rules touched: 1 (Coyote time), 2 (Hitstop), 4 (Perceived latency), 5 (Optimistic UI), 11 (Linearizability).

## Problem

The V2 picker UI shifts controls and rows while the user interacts with it:

1. The desktop header right-aligns `<nav>` and `<RepoFilter>` together with no reserved width, so changing repo labels (`REPOS… ▾`, `ALL REPOS ▾`, `3 OF 6 REPOS ▾`) or visiting a `MORE` subpage (`MORE · MERGE LANE`) pushes every nav link sideways. Each route also starts with an empty `knownRepos` list until its own fetch settles.
2. Acting on a row in `RowsV2` removes the row from its section as soon as the write or SSE diff lands, shifting every row beneath it up 58 px under the cursor. On Home, `StalledRows` prepends held rows ahead of active rows, reordering the list on click.
3. Every write calls `forgetReads()` with no prefix, deleting every cached read across the app so the next navigation or reload paints skeletons. Repo-filtered reads (`env:*`, `bugs:*`) default `keepPrevious` to `false`, dropping Home panels to skeletons whenever the repo filter changes.
4. Busy buttons swap labels without locking their width, `MORE ▸`/`SAVED ▸` chips wrap the Rows toolbar onto a second line, and Home skeletons are shorter than the panels they replace.

## Requirements

### Track 1: Stable header and shared `knownRepos`

- In `V2Frame`, `<nav>` sits at a stable horizontal anchor (`margin-left: auto` moves to the right-side controls wrapper, or `<nav>` stays left-anchored after the logo while `.v2-repo-desk` anchors to the right edge). Neither `MORE · <PAGE>` nor `<RepoFilter>` text changes shift `HOME`, `ROWS`, `PRIORITY`, `STATS`, or `MORE`.
- `.v2-repo-desk` reserves `min-width: 120px`, `justify-content: flex-end`, and `white-space: nowrap` so switching between `REPOS… ▾`, `ALL REPOS ▾`, and `3 OF 6 REPOS ▾` never changes its outer width.
- `V2App` provides a `KnownReposContext` backed by `read-cache.ts` (`known-repos`). When any route observes a non-empty `knownRepos` list (or `priority.repos()` resolves), the context updates and persists it. A route whose local `knownRepos` is still empty falls back to the cached list so the header never flashes `REPOS… ▾` on navigation or reload. Standalone `<V2Frame>` mounts outside `V2App` keep their explicit `knownRepos` prop behavior.

### Track 2: In-place settled rows until refresh

- In `RowsV2`, when a user triggers a mutating action on a row (excluding link-only ops like `open`, `open-pr`, `open-blocker`, `discuss`, `thread-on-this`), the page records a settled placeholder `{ row, section, index, op, label }` in session state.
- When `syncRows()` or an SSE diff removes that row from its original section, `RowsV2` keeps the row rendered at its original slot in that section, visually dimmed (`data-settled="true"`, `opacity: 0.52`), with its action cell replaced by a settled status label (e.g., `Started ✓`, `Merged ✓`, `Approved ✓`, `Snoozed ✓`, `Done ✓`).
- Settled placeholders clear on page reload, explicit Refresh click, or filter/view/repo-filter change, letting those rows settle into their new sections or disappear cleanly.
- In `HomeV2`'s `StalledRows`, held rows stay at their original index in the list instead of being prepended to the top, and stay dimmed/marked until page reload or repo-filter change.

### Track 3: Stale-while-revalidate cache and `keepPrevious`

- `read-cache.ts` exports `markReadsStale(prefixes?: readonly string[])`, which rewrites matching entries' `asOf` to `0` (in memory and `localStorage`) instead of deleting their `data`. The next mount renders the cached data immediately with the `updating…` marker and triggers a background refresh, avoiding blank skeleton flashes while preserving linearizability once the fresh read lands.
- Write callers (`HomeV2`, `RowsV2`, `NeedsV2`, `PriorityV2`, `MergeLaneV2`, `LessonsV2`) call `markReadsStale(...)` instead of wiping all entries with `forgetReads()`.
- `HomeV2` passes `keepPrevious: true` for `env:${envRepos ?? '*'}` and `bugs:...` reads so toggling repos in the header keeps the current panels rendered (with `updating…`) until the filtered response arrives.

### Track 4: Non-shifting controls and matched skeletons

- `BusyLabel` renders a CSS grid stack (`.v2-busy-stack`) where the idle label holds its intrinsic width invisibly while `busy` or `done` overlays in the same cell, preventing neighboring buttons from shifting when `Start` becomes `Starting…` or `Refresh` becomes `Refreshing…`.
- `RowsV2` renders `MORE ▸` and `SAVED ▸` view lists in dropdown popovers anchored to their trigger chips instead of inserting inline chips into the wrapping flex toolbar.
- `HomeV2` sizes its `Needs you` and `Stalled` skeletons to match their rendered panel heights so the grid does not jump vertically on cold load.
