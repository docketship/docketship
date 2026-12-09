# Sandbox and drive

`docketship sandbox` runs a throwaway hub that serves the picker page over a fixture repo (`acme/widgets`), beside a fake T3; `docketship drive` signs in to that hub's page in headless Chromium and snapshots, clicks and screenshots it (docketship#2801).

## Covers

- subcommands: sandbox, drive

## Sub-features

- `sandbox up` seeds a state directory (fixture git checkout), starts the fake T3 then the hub (the fixture issue graph in its mirror, the built page, one in-process agent), and writes `sandbox.json` plus a pointer file naming the default sandbox.
- `sandbox status`, `sandbox down`, `sandbox t3 stop|start`.
- `drive snapshot` (page as JSON), `drive click <row> <action>` (one press, then an after-snapshot), `drive screenshot <path>` (full-page PNG).

## How to get to it (user's view)

The sandbox is a developer and agent tool: `docketship sandbox up` on a terminal prints the hub URL and a password (kept in `sandbox.json`), which a person opening the URL in a browser types on the sign-in form (#3371: `POST /login` no longer takes the token, so `up` sets the password with the hub token at `POST /account/password`). `drive` signs in with that same password and never resets it. Nothing it serves reads this machine's real registry, GitHub or T3.

## Driving it with `docketship drive`

```sh
docketship sandbox up --json
docketship drive snapshot
docketship drive screenshot /tmp/picker.png
docketship sandbox down
```

## Journeys

- rows-render: rows >= 1

## End state

`sandbox up --json` prints a `port`, `url`, `token`, `password` and `stateDir` under the OS temp dir; `drive snapshot` exits 0 with the fixture rows in its JSON; `drive screenshot` writes the PNG and prints its path; `sandbox down` reports the hub and fake T3 pids stopped.

## Gotchas

- The hub reads the fake T3 (docketship#2829). After `sandbox t3 stop` the picker shows the `unreachable` banner; it clears after `sandbox t3 start`. A Start press launches a thread on the fake T3.
- Chromium must be installed once: `pnpm exec playwright-core install chromium` (drive prints this when it is missing).
- A second `sandbox up` leaves the first as the default; pass `--dir <stateDir>` to act on the other one.
- `sandbox down` deletes only a state directory a sandbox made (the name carries the sandbox prefix); a `--dir` pointing elsewhere is left alone.
- `sandbox down` with no sandbox up prints `no sandbox is up` to stderr and exits 1, the code `sandbox status` and every `drive` subcommand exit with in that state (docketship#1945).
