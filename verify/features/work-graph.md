# Work graph

The picker page's one list: every tracked issue, epic and PR as a row, in sections, each row carrying its state word and its actions.

## Covers

- actions: open-issue, open-epic, open-pr, open-blocker, open-branch

## Sub-features

- Sections: needs-you, running, ready, draft, waiting, held, proposed, epics, snoozed, tidy, done (`data-section` on each list).
- Row state words: Ready, Running, Blocked, Held, Queued, Failed, and the rest of `src/core/model.ts`'s `RowState`.
- Go-to links: Open issue, Open epic, Open PR, Open blocker, Open branch, each an anchor to GitHub.
- Branch rows: a branch pushed with no PR reads "Branch with no PR: <author>, <N> commits, last push <date>" in Waiting, with Open branch to its GitHub page (docketship#425).

## How to get to it (user's view)

Open the picker page in T3's browser panel (`docketship serve` prints the URL). The page loads with every section in one scroll; a row's actions sit in its right-hand cell, the ⋯ menu holds the rest.

## Driving it with `docketship drive`

```sh
docketship sandbox up --json
docketship drive snapshot
```

`snapshot` prints the page as JSON: `rows[]` with `key`, `id`, `title`, `state`, `section`, `actions[]` (`op`, `text`, `disabled`), plus `banners[]`.

## Journeys

- rows: rows >= 1

## End state

`docketship drive snapshot` exits 0 and its JSON lists every fixture row — `#1` (epic), `#5` (ready story), `#7` (running on Beta), `#8` (parked question) — each with its section and state word, and no banners.

## Gotchas

- `drive` acts only on the sandbox the pointer file names; a second `sandbox up` leaves the first as default and prints the `--dir` to pass.
- Rows come from the hub's mirror of the fixture graph, not from GitHub live: a sandbox row never changes unless an action moves it.
- A drive click opens a fresh page each time, so page-local state (a confirm in progress, an open popover) never survives between commands.
