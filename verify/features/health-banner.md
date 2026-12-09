# Degraded-environment banner

When an environment's T3 is unreachable (or rate-limited), the page shows a banner naming it above the rows.

## Covers

## Sub-features

- Unreachable banner: the probe to the environment's `/health` fails; the banner names the environment and carries the reason in its hover text.
- Rate-limited and alert variants (`data-degraded-banner` values `unreachable`, `rate-limited`, `alert`).

## How to get to it (user's view)

The banner sits above the row lists whenever an environment the picker reads stops answering. It appears within the health probe interval and clears on its own when the environment answers again.

## Driving it with `docketship drive`

```sh
docketship sandbox up --json
docketship sandbox t3 stop
docketship drive snapshot
```

## Journeys

- calm: rows >= 1; banner none

## End state

`drive snapshot` exits 0 and its JSON carries `banners[]` with a `kind` of `unreachable` naming the fake Beta environment; `docketship sandbox t3 start` clears it on the next snapshot.

## Gotchas

- The sandbox hub reads the fake T3 as its second machine (docketship#2829): it probes `/health` about every 400 ms, so `sandbox t3 stop` shows the banner within a few seconds. Production probes every 30 s, so a live check there needs a longer wait.
- The banner is page state the picker pushes, not a row: it appears in `banners[]`, never in `rows[]`.
- Stopping the fake T3 also stops story #7's remote thread updates; run this journey last or restart the fake T3 before other journeys.
