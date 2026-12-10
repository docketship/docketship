# Security policy

## Report a vulnerability

Open a private advisory: <https://github.com/docketship/docketship/security/advisories/new>. Do not open a public issue for a vulnerability. The maintainer reads advisories and replies there.

## Supported versions

Docketship is in alpha. Only the newest `0.1.0-alpha` release receives security fixes; there is no backport to an older alpha.

## Trust model

- One hub belongs to one owner. Several people sharing a hub is not supported.
- The hub listens on the owner's tailnet only, behind `tailscale serve` HTTPS. The alpha does not support exposing it to the public internet.
- The credentials are the browser session cookie, the shared hub bearer token (`DOCKETSHIP_HUB_TOKEN`) and one token per agent machine. Each lives in `~/.config/docketship/env` or the browser's cookie jar, and none is logged.
- An agent machine runs shell commands the hub sends (worktree create and remove, `cmd:` checks from a story's Done-when). Anyone who holds a machine token or the hub bearer token can make that machine run commands, so treat both as secrets.
- A story body with a `cmd:` line runs on the agent. Write `cmd:` lines only in repos whose issue authors you trust.
- Docketship reads and writes GitHub through a GitHub App the owner registers during setup, and starts threads in the owner's local T3 Code.

## Out of scope

- A hub exposed outside the tailnet.
- A machine whose user account or tailnet node is already compromised.
- Findings in T3 Code, GitHub or Tailscale themselves; report those to their maintainers.
