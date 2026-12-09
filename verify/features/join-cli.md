# Join a machine to the hub with a pairing code

`docketship join <code>` adds this machine's agent to a hub. The hub's setup page (This machine section, Issue a code) issues the code, which expires after 15 minutes and works once; `npx docketship join <code>` on the other machine exchanges it for an agent token that belongs to that machine alone and installs the agent service.

## Covers

- subcommands: join

## Sub-features

- `join <code>` mints this machine's T3 token (`t3 auth session issue`), redeems the code at the hub URL the code carries (`POST /pair/redeem`), writes `DOCKETSHIP_HUB_URL`, `DOCKETSHIP_HUB_TOKEN` and `DOCKETSHIP_TOKEN` into `~/.config/docketship/env`, and installs the agent as a launchd job (macOS) or a systemd user unit (Linux). When the hub refuses the code, `join` revokes the T3 session it minted (`t3 auth session revoke <session id>`); a token the env file already held is left alone.
- `POST /api/setup-page:pair {"hubUrl": "<url>"}` issues the code; the setup page's Issue a code button calls it with the URL the browser used to reach the hub.
- The setup page's Machines step lists a Revoke button per machine; it calls `POST /api/machines/{id}:revoke` (docketship#3154) and drops the machine from the list (docketship#3163).

## How to get to it (user's view)

The user opens the hub's setup page, goes to the This machine section, edits the hub URL if the other machine reaches the hub at a different address (LAN, tailnet or public HTTPS), presses Issue a code, and copies the command it shows to the other machine's terminal.

## Driving it with `docketship drive`

`join` is a terminal command; the page has the button but `drive` does not click it yet. A script issues a code with `docketship hub call setup-page:pair '{"hubUrl":"<url>"}'` and runs `docketship join <code>` on the other machine.

## Journeys

The live picker does not serve the hub yet. Like the other CLI features, this file carries the shared live-picker journey; a hub journey replaces it at the cutover.

- rows-render: rows >= 1

## End state

`join` exits 0 and prints `Joined the hub at <url>`; the machine shows as connected in the setup page's Machines step within a few seconds. A used, expired or unknown code exits 1, prints a line that names the This machine section's Issue a code button, and leaves no `docketship-agent` session from that run in `t3 auth session list`.

## Gotchas

- The code is spent when the hub accepts it. A later failure (the service install) leaves the tokens in the env file and prints `docketship agent run --hub <url>` to start the agent by hand.
- The service runs the docketship copy that ran `join`. Under `npx` that copy sits in npm's cache, which npm may delete, so `join` prints a warning that names `npm install -g docketship`.
- A hub restart drops codes that were issued and not yet used.
