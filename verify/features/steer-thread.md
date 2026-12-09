# Steer a running thread

The actions that act on a row's running thread: Stop, Settle, and Open thread (which focuses the thread in T3).

## Covers

- actions: stop, settle, open

## Sub-features

- Stop ends the running thread; the row then asks James (Start again, with a confirm that a thread outside docketship may be working).
- Settle marks the thread settled when it says it is done.
- Open thread focuses the thread in T3; on a row whose thread runs on another machine the button names it (`Open thread (Beta)`).

## How to get to it (user's view)

A running row shows Stop in its action cell; Settle and Open thread sit in the ⋯ menu under "Thread".

## Driving it with `docketship drive`

Not drivable end to end yet: Stop posts `run.interrupt` to the environment's T3 over its WebSocket RPC, which the fake T3 does not speak; Settle asks first; Open thread is refused in the sandbox (`openThread` is off). The end states below are what the bridge delivers when the real T3 answers.

## Journeys

- rows-render: rows >= 1

## End state

Stop: the row leaves `running` and reads a stopped state in needs-you with Start as its primary action. Settle: the row's thread reads settled and the row moves on. Open thread: T3 comes to front focused on the thread.

## Gotchas

- Stop, Settle and Open on a thread held by another machine act through that machine's T3; the sandbox's fake remote T3 answers only `/health`, the environment document and the shell read, so a `drive click '#7' stop` is accepted by the page but the bridge answers 501 and the row keeps reading `Working`. Not drivable end to end yet (harness gap, see docs/analysis/2026-10-27-verification-lessons.md §6).
- Settle asks first (a Confirm swap), so one `drive click` opens the confirm but does not settle; drive cannot finish a confirming action yet.
- A press the bridge never answers reads "may still land", not Failed (the row keeps its live state until the outcome is known).
