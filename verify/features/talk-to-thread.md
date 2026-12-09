# Talk to a thread

The actions that send words to a thread: Answer and Answer with text on a story whose question waits on James, Reply to a running thread, Resolve conflict, which sends a conflicting PR's stopped thread the rebase instruction, Resume, which sends a cancelled question back to the thread, and Discuss, which opens a needs-you card's thread or starts a discussion thread with the card's context.

## Covers

- actions: answer, answer-with-text, reply, resolve-conflict, comment-line, resume, discuss

## Sub-features

- Answer starts a thread with the row's open questions attached (a launch, like Start).
- Answer with text types the answer in the row's expand panel instead of launching with the question alone.
- Reply types a message to the row's running thread (typed input in the expand panel).
- Resolve conflict sends a conflicting PR's stopped thread the rebase, resolve and force-push instruction the hub's own conflict nudge sends. It starts no thread and sends no text to a row whose facts name no conflict.
- Discuss in T3 sits on every needs-you card. It opens the row's thread when the row has one; otherwise it starts a discussion thread whose first message carries the card's question, brief and facts, and opens that thread when the row lists it.
- Resume sends the thread its cancelled question and asks it to ask again or decide; on a row whose step is done it tells the thread so.

## How to get to it (user's view)

A story with a parked question sits in needs-you with an Answer button; Reply sits beside Stop on a running row; Resolve conflict sits in the ⋯ menu of a conflicting PR whose thread stopped; Resume appears in the ⋯ menu when a question was cancelled. All the typed ones open the row's expand panel.

## Driving it with `docketship drive`

```sh
docketship sandbox up --json
docketship drive click '#8' answer
```

## Journeys

- rows-render: rows >= 1

## End state

`drive click '#8' answer` exits 0 and its `after` snapshot shows story #8 out of the needs-you section, reading `Starting` in the working section with the Answer button gone.

## Gotchas

- Answer with text and Reply need typed input, so `drive click` only opens the row's expand panel; the text entry is not drivable yet.
- The click's `after` snapshot is taken 800 ms after the press; the row reads `Starting` and stays there, because the fake local T3 never reports a run.
- The sandbox hub reads the fake T3 (docketship#2829), so a launch from the sandbox page starts a thread there.
