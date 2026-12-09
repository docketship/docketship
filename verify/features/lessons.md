# Lessons through the hub

`docketship lesson <id>` reads one lesson from the hub's SQLite store and prints its text. The hub keeps a lesson's `text`, `title`, `repo`, `paths`, `source`, `supersedes` and `created_at` unchanged after the insert (`reqts/lessons.md`). The command reuses `docketship hub`'s URL and token resolution (`--url`, `--token`, `DOCKETSHIP_HUB_URL`, `DOCKETSHIP_API_TOKEN`).

## Covers

- subcommands: lesson
- actions: promote, retire-lesson, open-lesson, open-evidence

## Sub-features

- `lesson L-1` calls `POST /api/lessons/L-1:fetch` and prints the lesson's text on stdout. The fetch sets the lesson's `lastUsedAt` and appends a `fetched` event naming the thread (`T3CODE_THREAD_ID`, when set). A `GET` records nothing (docketship#4073).
- A hub that refuses `:fetch` with 403 (a read token, or no `--allow-commands`) still answers the `GET`: the command prints the text, and stderr says `use not recorded`.
- A Start brief ends its work rules and contract with one `L-<n> <title>` line per matching lesson, under `Lessons from other threads (docketship lesson <id> prints the full text):`. A lesson matches when it is `active`, its repo is the story's repo or `*`, and it shares a word (common words left out) with the story's title or Done-when. The best 8 by FTS5 rank, then id, are listed. A brief with no match carries no such block (docketship#4073).
- `lesson L-1 --json` prints the row: `id`, `text`, `title`, `repo`, `paths`, `source`, `state`, `seen`, `helped`, `harmed`, `supersedes`, `supersededBy`, `retiredWhy`, `createdAt`, `lastUsedAt`, `deadlineAt`, `distinctStories`, `promotion`.
- `POST /api/lessons` stores a lesson; a second POST of the same `text` and `repo` returns the stored row with `seen` + 1.
- `lesson backfill --from MISTAKES.md --repo acme/app` stores each dated `## ` entry that has a `**Prevention:**` line as an `active` lesson (text: the first sentence of that line; source: `{file, heading, hash}`). `--dry-run` reads the file only and prints `N entries, S skipped, I to import` with each skipped heading and its reason. A second run inserts 0 rows: a lesson whose source hash or text the repo already holds counts as `already present` and keeps `seen` at 1 (`reqts/lessons.md`, docketship#4078).
- An `active` lesson with 5 `helped` credits over 3 or more stories and 0 `harmed` is a `lesson:L-<n>` row in needs-you / promote, bucket `quick`, with Promote, Retire, Open lesson and Open evidence. A `*` lesson has no row (docketship#4075).
- Promote (`POST /api/lessons/L-41:promote`, or the card's button) opens a PR in the lesson's repo that adds `.claude/rules/<slug>.md` with `paths:` frontmatter equal to the lesson's globs, onto `develop` when the repo has it. A repeated press answers the same PR. The row then waits as `Rule PR open: #N` with Open PR.
- The rule PR's webhook moves the lesson: merged to `promoted` (no row, no brief carries it), closed unmerged back to `active` with its counters. A PR open 14 days after Promote shows the card again as `Promote PR stale`.
- Retire (`POST /api/lessons/L-41:retire`) closes an open rule PR, then retires the lesson with `retiredWhy: owner`.
- `lesson rows --check` prints `P lessons owe a row; M have one; R do not` and exits 1 when R is above 0. It only reads.
- An expanded story row lists under `Lessons carried by this brief (N)` each lesson its brief carried: id, title, `+helped / -harmed` and state. The brief is the one the row's thread was given when it carried a lesson, else the story's latest brief that did. Each lesson that brief's thread fetched gets a line naming the command and the time. A row whose briefs carried none shows no list (docketship#4076).
- The Lessons page at `/lessons` groups every lesson as Proposed, Active (with `promoting`), Promoted, Superseded and Retired, with a chip per state and its count and a chip per repo. Accept (`POST /api/lessons/L-41:accept`) moves `proposed` to `active`; an `active` lesson is answered as it is and any other state answers 409. Retire sits on an `active` or `promotable` lesson. No control edits a lesson.
- `lesson carried --check` prints `P story rows carried lessons; M list them all; R do not`, holding each story row against the stored briefs (`GET /api/lessons?carried=true`), and exits 1 when R is above 0. It only reads.
- `PATCH /api/lessons/L-1` with a `text`, `title`, `repo`, `paths`, `source`, `supersedes`, `created_at` or counter answers 422.

## How to get to it (user's view)

The Lessons link on the home page and in the Rows page menu opens `/lessons`. An expanded story row shows what its brief carried. A Start brief lists each matching lesson's id and title, and its thread runs the command the brief names with one of those ids. A terminal with `DOCKETSHIP_HUB_URL` and `DOCKETSHIP_API_TOKEN` set runs `docketship lesson L-41`.

## Journeys

A Promote to rule card shows on the Needs page only while a lesson is past the threshold, and a story row lists lessons only after a launch carried one, so no journey can count on either. Like the other CLI features, this file carries the shared live-picker journey.

- rows-render: rows >= 1

## End state

`lesson L-1` exits 0 and prints the lesson text; `lesson L-1 --json | jq .state` prints `"active"` for an active lesson; an id the hub does not hold exits 1 with a `hint:` line; a malformed id exits 2 without a request.

## Gotchas

- An id is `L-` and a decimal number (`L-41`); anything else exits 2.
- A hub started without a hub store answers 501.
- `lesson backfill` reads the MISTAKES.md and never writes it. A real run needs `--repo` (`*` for a cross-repo file); a dry run needs neither a repo nor a hub. An entry with no Prevention line, or a first sentence over 240 characters, is skipped and named.
- A launch reads lessons only for a Start or Start new. A lesson read that fails logs `lessons not read, the brief carries none`, and the thread starts without the block.
- A personal or repo `start.md` template that names no `{{lessons}}` slot renders a brief with no lesson block.
