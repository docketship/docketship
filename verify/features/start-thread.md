# Start a thread on a row

The family of actions that launch a thread on a row: Start, Start new, Retry, Review, Define, Repro, Verify, Unblock, Fix, Thread on this, and Bind; plus Cancel, which drops a queued Start, Move to top, which puts a queued Start first in line, and Start now, which launches past the `maxThreads` cap.

## Covers

- actions: start, start-new, start-attempts, keep-attempt, retry, define, repro, review, verify, unblock, fix, thread-on-this, bind, cancel, move-to-top, start-now

## Sub-features

- Start on a ready story; the environment dropdown beside Start picks which T3 launches it (per repo).
- Start N attempts, in the expanded row's Actions column under Start when the story's budget has room for 2 launches: the chooser takes 2 to 4 attempts and a model for each, and Send starts them as one group.
- Retry on a failed start; Cancel drops a queued Start so the row reads Start again; Move to top makes it the next one launched; Start now launches it at once, with a confirmation that names the cap.
- Review, Define, Repro, Verify, Unblock, Fix, Thread on this: the same launch with a different first prompt. Repro starts from an open `defect`-labeled issue with no `**Repro:**` comment; its thread posts a failing test and writes no fix, and the row offers Start only after that comment exists.
- Bind attaches an existing thread to the row (typed input).

## How to get to it (user's view)

A ready row shows a ▶ Start button in its action cell; the other launch verbs sit in the row's ⋯ menu under "This state". Clicking one starts (or queues) a thread and the row moves toward Running.

## Driving it with `docketship drive`

```sh
docketship sandbox up --json
docketship drive click '#5' start
```

## Journeys

- start-offered: rows >= 1; action start
- queued-row-buttons: action cancel; action move-to-top; action start-now

## End state

`drive click '#5' start` exits 0 and its `after` snapshot shows story #5 out of the `ready` section, reading `Starting` in the working section with no launch verbs left on the row. The sandbox hub reaches this end state since docketship#2829.

## Gotchas

- A Start that asks first ("a thread outside docketship may be working on this") renders a Confirm button; `drive click` presses once, so a confirming action needs a page that does not ask.
- The click's `after` snapshot is taken 800 ms after the press; the row can still read `Starting` on later snapshots too, because the fake local T3 never reports a run.
- The sandbox seeds story #10 with a Start in the start queue (`src/sandbox/fixtures.ts`), and the sandbox hub reads that queue (`sandboxStartQueue`), so the row stays `Queued` with Cancel, Move to top (disabled, since it is first in line) and Start now. The `queued-row-buttons` journey reads that row.
- The sandbox hub launches on the fake T3 (docketship#2829): `drive click '#5' start` starts a thread there; the `start-offered` and `queued-row-buttons` journeys read the offered actions only.
