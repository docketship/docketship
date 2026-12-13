# FAQ

Short answers, each with a link to the guide that owns the detail. Docketship is an alpha, so commands and settings can change between releases.

## Which database does Docketship use?

Local SQLite files. `docketship setup` stores the hub's state in `~/.local/state/docketship/hub-state.sqlite` and its GitHub mirror in `~/.local/state/docketship/hub.sqlite` (`DOCKETSHIP_STATE_URL` or `stateStore.url` overrides the state file path as `sqlite:<path>`). No external database server is needed. See [backup.md](backup.md) and [configuration.md](configuration.md).

## How much does Docketship cost?

Docketship is MIT-licensed, installs from npm, and runs on your own machines with no hosted service. Each thread runs a coding model through T3 Code (Claude Code by default), so threads spend your model usage. By default one machine runs 4 threads at once, reserves 2 slots for threads you start yourself, and autostarts at most 20 stories an hour; the Limits card on the setup page or Settings changes each number. Tailscale, GitHub, and (only if you deploy a relay) Cloudflare bill under their own plans. See [configuration.md](configuration.md).

## Which GitHub permissions does Docketship use?

By default, Docketship reads and writes GitHub through your signed-in `gh` login (which needs the `repo` scope). If you register the optional GitHub App (`docketship github-app register`), the hub uses the App's read-only tokens (Metadata, Contents, Issues, Pull requests, Checks, and Commit statuses) for higher API rate limits, while writes (labels, comments, issue edits, merges) continue to run on your `gh` login. See [security.md](security.md).

## Does Docketship work without T3 Code?

Not currently for the full experience. Docketship is designed to work directly with T3 Code (we are big fans of T3), and the primary setup runs threads through your local T3 Code server. The agent layer sits behind a pluggable `SessionHarness` interface so other coding-agent harnesses can connect as well, including an early experimental `--harness claude-code` adapter for standalone Claude Code. See [t3-code.md](t3-code.md).

## Does Docketship need Tailscale?

On a Mac, yes. `setup` on macOS stops when Tailscale is not installed and signed in. The hub listens on `127.0.0.1` and `tailscale serve` publishes it over private HTTPS on your tailnet. On Linux, Tailscale is optional: without it `setup` starts the hub with `--host 0.0.0.0` and prints the LAN address other machines reach it at, over plain HTTP, where password sign-in works and passkeys do not. See [security.md](security.md).

## Can Docketship merge a pull request without me?

Yes, when repo policy allows it. Set `risk: low` and `auto_merge: true` in `.github/docketship.yml`: a green pull request with no merge hold or uncleared approval gate then merges once `merge_window` (default 6 hours) has passed since it opened. A `needs-review` label, a `merge_hold` match, an uncleared `approvals:` gate, a `risk` above `low`, a `develop` to `main` promotion, or a pull request with no CI checks always waits for your Merge press. See [concepts.md](concepts.md) and [configuration.md](configuration.md).

## How do I get a stuck thread moving?

Find the story's row and press the button it offers. A row that reads "Stalled: quiet" (no output for `stall_limit`, default 30 minutes) offers Reply, Open thread, and Stop; "Run failed" offers Start new; "Start failed" offers Retry and Dismiss; "Worktree missing" offers Restore. The hub also nudges a thread that ended with no recognized ending, at most twice, and retries on its own in repos that have autostart on. [concepts.md](concepts.md) lists every row state and button.

## How do I stop autostart?

Press Pause in the Autostart controls on Home (or Settings); a pause stops new autostarts while running threads finish. To stop one repo, disable autostart for that repo in Settings, or leave the `approved` label off its stories. The Stop button on a row ends a running thread. See [concepts.md](concepts.md).

## Where is my data?

On your machines and in GitHub. Config, tokens, and the repo registry sit in `~/.config/docketship/` (tokens in `~/.config/docketship/env`), and the hub's SQLite state sits in `~/.local/state/docketship/` (along with clones for repos that have no local checkout). Stories, briefs, and Done-when results live in GitHub issues and pull request comments. [backup.md](backup.md) lists what to copy before moving machines.

## Does Docketship run on Linux or Windows?

macOS (1 to 3 Macs) is the primary supported setup. On Linux, `docketship setup` writes systemd user units (`docketship-hub.service` and `docketship-agent.service`) for headless `--hub-only` hosts and Linux agents. Native Windows is not supported (`setup` prints "macOS and Linux only"). See [getting-started.md](getting-started.md).

## How do I update Docketship?

Run `docketship update` on each machine. It runs `npm install -g docketship@latest`, refreshes any service file whose node flags are stale, and restarts the hub and agent services that machine runs (`--dry-run` previews commands first). See [getting-started.md](getting-started.md).

## How do I uninstall Docketship?

Run `docketship uninstall`. It removes the launchd jobs (systemd units on Linux), the Claude hooks, the shipped skill, and the `tailscale serve` mapping for the hub, and asks before it changes anything (`--dry-run` shows the plan, `--yes` skips confirmation). It keeps `~/.config/docketship/`, `~/.local/state/docketship/`, and (on macOS) the log folder unless you pass `--purge`, and never touches a state file outside `~/.local/state/docketship/`. On Linux, services log to the systemd journal, which uninstall does not remove. If you registered a GitHub App, delete it in your GitHub settings. See [backup.md](backup.md).

## Where are the logs?

On macOS, the hub and agent log to `~/Library/Logs/docketship/` (`hub.stdout.log`, `hub.stderr.log`, `agent.stdout.log`, `agent.stderr.log`). On Linux, run `journalctl --user -u docketship-hub` or `journalctl --user -u docketship-agent`. See [getting-started.md](getting-started.md).

## Which setups does the alpha leave out?

One hub belongs to one owner; several people sharing one hub is not supported, and exposing the hub to the public internet is not supported. By default, briefs target `develop` as the base branch (set `baseBranch` in `config.json` or repo config for repos that branch from `main`). See [security.md](security.md) and [concepts.md](concepts.md).
