# Security policy

## Report a vulnerability

Open a private advisory: <https://github.com/docketship/docketship/security/advisories/new>. Do not open a public issue for a vulnerability. The maintainer reads advisories and replies there.

## Supported versions

Docketship is in alpha. Only the latest release on npm receives security fixes; older releases are not backported.

## Trust model

- One hub belongs to one owner. Several people sharing a hub is not supported.
- On macOS, the hub listens on `127.0.0.1` and publishes over private `tailscale serve` HTTPS. On Linux without Tailscale, setup can bind the hub on the local LAN (`0.0.0.0` over HTTP). Exposing the hub to the public internet is not supported.
- Credentials are the browser session cookie (signed in via password or WebAuthn passkey), named scoped API tokens (`DOCKETSHIP_API_TOKEN`), per-machine agent tokens minted by pairing codes, and the hub's local startup secret (`DOCKETSHIP_HUB_TOKEN`). Each lives in `~/.config/docketship/env` or the browser's cookie jar, and none is logged. See [docs/security.md](docs/security.md) for the route-by-credential table.
- An agent machine runs shell commands the hub sends (worktree create and remove, `cmd:` checks from a story's Done-when). Anyone who holds a machine token or write API token can trigger commands on connected machines, so treat those tokens as secrets.
- A story body with a `cmd:` line runs on the agent. Write `cmd:` lines only in repos whose issue authors you trust.
- Docketship reads GitHub via `gh` by default, or via an optional read-only GitHub App you register (`docketship github-app register`). GitHub writes (labels, comments, merges) run through your signed-in `gh` login. Coding threads run locally through T3 Code (or the experimental `--harness claude-code` adapter).

## Out of scope

- A hub exposed to the public internet.
- A machine whose user account or tailnet node is already compromised.
- Findings in T3 Code, Claude Code, GitHub, or Tailscale themselves; report those to their maintainers.
