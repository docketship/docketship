# Wall frame on one grid

Status: live

The wall frame shows the queue, the machines and two numbers on one set of columns, readable from across a room. The owner picked each part from drawn options on 2026-12-22.

## Why

The earlier page cut 28 px off its account table while 112 px beside the table stood empty. It drew 102 pieces of text, 76 of them at 14 or 15 px. Its waiting count of 50 included 9 items that waited on other people.

## The page

1280x800 inside a 24 px margin, for a Chrome 44 WebView (no Grid, custom properties or flex `gap`).

| Zone | Holds |
|---|---|
| Header | Mark, status word, `3 releases held · 8 bugs`, autostart state, one button |
| Queue | The count that waits on the owner, one bar per effort, the age legend |
| Machines | Two machines (name, OK or Hot, CPU, memory), then the threads |
| Numbers | Days to spare on account limits; stories closed against a normal day |

## Rules

- **Columns**, in px from the screen's left edge: subject 44, label 314, bar 450 to 1152, value ending at 1236.
- **Bars and squares** are 28 px thick, everywhere.
- **Text** is 22 px or larger.
- **The count** leaves out the `others` row of the needs matrix. The matrix reads `ownerQueue`, so the bars add up to the count. The status word reads calm when everything that waits is on someone else.
- **Threads** draw one square each on a scale both rows share; past 40 they draw as plain bars.
- **A machine with no load reading** keeps its place with empty bars: `No reading` while its agent is connected, `Offline` when it is not.
- **More than two machines** turn the page every 15 s by the clock, and each machine says `1 of 3`.
- **Taps:** the queue opens the first item's QR, the machines run the health check, Pause asks first, Resume acts at once.

## Payload

`board.health.machines[]` carries `machine` (the full name the hub's probe route takes), `cpuPct` and `memPct` (null when not reported), `board.health.releasesHeld` and `board.needs.bugs` are counts.

## Tests

`tests/browser/frame-fit.test.ts` draws the built page in Chromium with one to five machines and fails when anything is cut off or a bar leaves its column. `tests/unit/frame-page.test.tsx` holds the text, the taps and the poll loop.
