# Needs-you visual audit

Status: draft (the rubric checks, the browser baseline and `docketship card-audit snapshot` and `grade` are live; the hub-side vision grader, the system-health counts and the nightly run are not built)

A Needs-you card can pass every text check docketship runs today and still be hard to act on: the key line looks like every other line, the same sentence appears three times, or a terminal step starts with `cd infra/platform` and fails in a new terminal. The visual audit renders every card the way the owner sees it, takes a real screenshot of each one, and grades the screenshot and its DOM against a fixed rubric. The rubric is the owner's list from 2026-12-22.

## What exists, and the gap

- `src/core/card-contract.ts` (`reqts/card-contract.md`) checks the fields a card must hold.
- `src/core/card-lint.ts` (docketship#207) checks for jargon, the owner named in third person, a repeated thread ask, and raw machine text.
- `src/core/card-plain-text.ts` (docketship#212) renders a card as 76-column text. `tests/fixtures/cards/golden/` holds 62 of these goldens.
- `packages/hub/src/card-check.ts` runs the contract and the lint on every card the hub serves, and reports failures in system health.

All four read the decision's data. None of them looks at the rendered page. Nothing checks reading order, which line stands out, whether headers exist, or whether a Run block works from a new terminal. `src/templates/rules/parking-brief.md:20` requires the first command to be a `cd`, but its own example is `cd infra/platform`, a relative path.

## Rubric

Each card gets pass, fail or n/a on each item. A fail quotes the text or names the screen region.

| Id | Check | Graded by |
|---|---|---|
| V1 | The card reads top to bottom and left to right: what happened, the question, Claude's recommendation, the buttons. DOM order matches visual order. | DOM (element boxes) |
| V2 | Each block has a visible header (What it changes, Why it's yours, Do this, Run this). | DOM |
| V3 | The card is scannable. No sentence or near-copy appears in two fields: two fields of 6 or more distinct words, not counting filler words such as "the" and "and", fail when 60% of the shorter one's words appear in the other (`repeatsWords`, `src/core/card-headline.ts`). Both card renderers use the same test: After this is left out when it restates an option's outcome or the recommendation, and the story title when What it changes restates it, except on a card with a Run block, where the title names the thread (V9). The recommendation box and the picked option may both name the action: against the box, V3 compares only the picked option's outcome lines, not its label or CLAUDE'S PICK tag (the owner, rec-vs-pick forks page, 2026-12-27). Body text stays under a set line count per block. | DOM text |
| V4 | The key line (the question) stands out from the body by size, weight or color. | DOM computed style, then vision |
| V5 | The card states the question, and the answers sit next to it as buttons. | DOM, then vision |
| V6 | Claude's recommendation is on the card, and the recommended button is visibly marked and is the first choice. Footer verbs (Settle thread, Discuss in T3, Open issue) are not choices. A run with no question beside it carries the pick tag when the card has a recommendation. | DOM |
| V7 | When the card asks the owner to do something, it names how: which button to press, or "open a terminal and paste this". No step is only implied. | Vision |
| V8 | A terminal step works from any terminal. Its first line goes to an absolute path or makes a fresh clone (the `docketship:run` block does that). Every needed thing is named: repo, branch or SHA, AWS profile. | Parser |
| V9 | A terminal step's output goes back to the right thread. The card names the thread (issue number and title), and Send output posts to that row. | DOM plus row data |
| V10 | Nothing is cut off or overflows at phone width (390 px) or desktop width (1280 px), and no text is drawn on top of other text. | DOM boxes, text line boxes |

V1 to V6, V8, V9 and V10 are deterministic code checks. V4, V5 and V7 also go to a vision grader, because "stands out" and "clear how" need a reader.

## Design

### 1. Snapshot (`docketship card-audit snapshot`)

- `playwright-core` (already a dependency) opens the Needs page at 390 px and at 1280 px. The source is the live hub, or the sandbox hub (`pnpm dev:sandbox`) seeded with the golden card fixtures.
- For every card in every bucket (Do now, Quick, Deep, Hands-on, Not yours), the snapshot saves:
  - a full-card PNG;
  - the card's DOM: each element's text, box, font size, weight and color;
  - the row JSON;
  - the plain-text rendering.
- Output goes to `~/.local/state/docketship/card-audit/<run-id>/`. The snapshot runs read-only and presses no button.

### 2. Deterministic checks (`src/core/card-visual.ts`, pure)

- Input: the DOM record of one card. Output: the V1 to V6 and V8 to V10 results.
- V8 parses the Run block. Every command line before the first `cd /abs/path` or `cd ~/...` must give the same result from any directory, or the block opens with the clone block. A line passes when it holds no relative path and either names a home or absolute path (`nano ~/.config/x/env`) or runs a machine-wide command (`aws`, `docketship`, `tmutil`, `gh auth`, `gh ... --repo o/r`). `cd <relative>`, `cd -`, `pnpm test` and `gh pr view 12` fail.
- V10 reads each visible text node's line boxes, clipped to any ancestor with `overflow` set (an ellipsis crumb), and fails two boxes that share at least 4 px both ways. The snapshot hides the fixed build badge before it captures, because a full-card screenshot draws the badge over whatever text sits at that scroll position.

### 3. Vision grader (`packages/hub/src/card-vision.ts`)

- The grader sends each PNG, with its plain text and row kind, to Claude (Sonnet 5.5, vision) once. It uses structured output: V4, V5 and V7 pass or fail, a quoted reason, and a one-line rewrite of the worst line.
- The grader caches results by the hash of the PNG and the decision, so a card that has not changed costs nothing on the next run.

### 4. Report

- The audit publishes one Artifact page per run, worst card first. Each entry shows:
  - the screenshot;
  - each rubric item, failures marked on the image;
  - the file and line that produced the failing text, where the row data names one.
- The hub's system health shows the fail count per rubric item, next to the `card-check` count.

### 5. Prevention

- In CI: a browser test (`tests/browser/needs-card-visual.test.ts`) renders every golden card shape in the sandbox and runs the deterministic checks. A PR that breaks V1 to V3, V6, V8 or V10 fails.
- In the brief: `parking-brief.md` requires an absolute `cd` or a `cd ~/...` path, and `brief post` refuses a relative one, matching V8.
- Nightly: the hub runs snapshot plus grading on live cards, and files one story per new rubric failure group. A story names the shape, the rubric id, and a screenshot.

## Done when

- `test:` `tests/unit/core/card-visual.test.ts` fails a fixture card with a relative `cd`, a duplicated why and recommendation, a question styled like body text, and a recommended button that is not first. It passes a fixed card.
- `test:` `tests/browser/needs-card-visual.test.ts` renders every shape in `tests/fixtures/cards/shapes.ts` at 390 px and 1280 px and runs V1 to V3, V6, V8 and V10.
- `cmd:` `docketship card-audit snapshot --hub <url>` writes one PNG, DOM record and row JSON per live needs-you card, and the Hands-on count matches the page's Hands-on tab.
- `cmd:` `docketship card-audit grade <run-id>` prints the per-item fail counts and the Artifact URL.
- `owner:` the owner reads the first live report and confirms the worst five cards match what the owner would have flagged.

## Won't

- The audit does not rewrite cards on its own. Fixes go through stories.
- The audit does not press buttons or send replies.
- The vision grader does not replace the deterministic checks. It grades only V4, V5 and V7.
