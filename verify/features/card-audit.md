# Needs card visual audit

`docketship card-audit` renders every Needs-you card the way the owner sees it, screenshots it, and grades the screenshot and its DOM against rubric V1 to V10. Spec: `reqts/needs-card-visual-audit.md`.

## Covers

- subcommands: card-audit

## Sub-features

- `card-audit snapshot [--hub <url>] [--out <dir>] [--bundle <dir>]` opens the hub's Needs page at 390 px and 1280 px, steps through every card with the page's Next card button, and writes `cards/<row-key>/` with `390.png`, `1280.png`, `dom-390.json`, `dom-1280.json`, `row.json` and `card.txt`, plus `run.json` naming the page bundle (`live` or `local:<dir>`). It presses no action button.
- `card-audit grade <run-dir> [--vision]` runs the rubric on each DOM record, adds V9 from `row.json`, and with `--vision` sends each `390.png` to Claude for V4, V5 and V7. It writes `report.json` and a self-contained `report.html`, worst card first.

## How to get to it (user's view)

A terminal runs `docketship card-audit snapshot`, then `docketship card-audit grade <run-dir> --vision`, and opens `report.html`.

## Driving it with `docketship drive`

`drive` scripts the bridge's page and does not reach this command. A terminal runs the two subcommands directly.

## Journeys

No live-picker journey reads the report. The shared live-picker journey stands in.

- rows-render: rows >= 1

## End state

`snapshot` prints the card count per bucket and the run directory; `grade` prints the fail, pass and n/a count per rubric id and the path to `report.html`.

## Gotchas

- The hub serves its page shell to a session cookie only, so `snapshot` builds the shell itself and sends the bearer token on every other request. A hub that refuses the API makes it exit 1 with "the Needs page showed its sign-in form".
- A card whose Next card button does nothing (two cards sharing a row key) ends the walk early, with a warning.
- A live `page.js` older than this branch carries no `data-row-key`; pass `--bundle dist/page` to draw the cards with the local bundle.
