# FAQ

Short answers, each with a link to the guide that owns the detail. Docketship is an alpha, so commands and settings can change between releases.

## Which database does docketship use?

One sqlite file. `docketship setup` points the hub at `~/.local/state/docketship/hub-state.sqlite`, and `DOCKETSHIP_STATE_URL` or `stateStore.url` names another path as `sqlite:<path>`. The state store opens `sqlite:` and `memory:` URLs and rejects `redis://` and `rediss://` with a message that names sqlite. A hub that ran on Redis moves with one `docketship state copy` before the upgrade; [backup.md](backup.md) lists the steps. See also [configuration.md](configuration.md).

## How much does docketship cost?

Docketship is MIT-licensed, installs from npm and runs on your own Macs; it ships no hosted service. Each thread runs a model through T3 Code (Claude Code by default), so threads spend your model usage. By default one Mac runs 4 threads at once, keeps 2 of those slots free for threads you start yourself, and autostarts at most 20 stories an hour; the Limits card on the setup page changes each number. Tailscale, GitHub and (only if you deploy a relay) Cloudflare bill under their own plans. See [configuration.md](configuration.md).

## Which GitHub permissions does docketship use?

Docketship reads GitHub through a GitHub App that you register for your own install. The App has read-only access to Metadata, Contents, Issues, Pull requests, Checks and Commit statuses. Writes (labels, comments, issue edits, merges) run on your signed-in `gh` login, which needs the `repo` scope. See [security.md](security.md).

## Does docketship work without T3 Code?

No. `docketship setup` stops before it writes a file when `t3` is not on your PATH, and each agent starts every thread through the local T3 Code server. See [t3-code.md](t3-code.md).

## Does docketship need Tailscale?

On a Mac, yes. `setup` on macOS stops when Tailscale is not installed and signed in. The hub listens on `127.0.0.1` and `tailscale serve` publishes it over HTTPS on your tailnet, which is where the alpha reaches it. On Linux, Tailscale is optional: without it `setup` starts the hub with `--host 0.0.0.0` and prints the LAN address other machines reach it at, over plain HTTP, where a password signs in and a passkey does not. See [security.md](security.md).

## Can docketship merge a pull request without me?

Yes, when repo policy allows it. Set `risk: low` and `auto_merge: true`: a green pull request with no merge hold then merges once `merge_window` (default 6 hours) has passed since it opened. A `needs-review` label, a `merge_hold` match, a `risk` above `low`, a `develop` to `main` promotion or a pull request with no CI checks always waits for your Merge press. See [concepts.md](concepts.md) and [configuration.md](configuration.md).

## How do I get a stuck thread moving?

Find the story's row and press the button it offers. A row that reads "Stalled: quiet" (no output for `stall_limit`, default 30 minutes) offers Reply, Open thread and Stop; "Run failed" offers Start new; "Start failed" offers Retry and Dismiss; "Worktree missing" offers Restore. The hub also nudges a thread that ended with no recognised ending, at most twice, and retries on its own in repos that have autostart on. [concepts.md](concepts.md) lists every row state and button.

## How do I stop autostart?

Press the pause button in the Autostart line of System health on the home page; a pause stops new autostarts, and threads already running continue. To stop one repo, remove it from the Autostart repos card on the Settings page (a saved empty list starts nothing), or leave the `approved` label off its stories. The Stop button on a row ends a running thread. See [concepts.md](concepts.md).

## Where is my data?

On your Macs and in GitHub. The config, tokens and repo registry sit in `~/.config/docketship/` (the tokens in its `env` file), and the hub's state sits in `~/.local/state/docketship/`, which also holds clones for repos that have no local checkout. Stories, briefs and Done-when results are GitHub issues and pull request comments. [backup.md](backup.md) lists what to copy before a move.

## Does docketship run on Linux or Windows?

On Linux, `docketship setup` writes systemd user units (`docketship-hub.service` and `docketship-agent.service`). The alpha documents and supports macOS only. `setup` answers "macOS and Linux only" on Windows. See [getting-started.md](getting-started.md).

## How do I update docketship?

Run `docketship update` on each Mac. It runs `npm install -g docketship@latest`, then the newly installed `docketship` rewrites any service file whose node flags are stale and restarts the hub and agent services that Mac has; `--dry-run` lists the commands without running them. See [getting-started.md](getting-started.md).

## How do I uninstall docketship?

Run `docketship uninstall`. It removes the launchd jobs (systemd units on Linux), the Claude hooks, the shipped skills and the `tailscale serve` mapping for the hub, and asks before it changes anything (`--dry-run` shows the plan, `--yes` skips the question). It keeps `~/.config/docketship/`, `~/.local/state/docketship/` and (on macOS) the log folder unless you pass `--purge`, and it never touches a state file outside `~/.local/state/docketship/`. On Linux the services log to the systemd journal, which uninstall does not remove. Delete the GitHub App in your GitHub settings yourself. See [backup.md](backup.md).

## Where are the logs?

On macOS, the hub and agent log to `~/Library/Logs/docketship/` (`hub.stdout.log`, `hub.stderr.log`, `agent.stdout.log`, `agent.stderr.log`). On Linux, run `journalctl --user -u docketship-hub` or `journalctl --user -u docketship-agent`. See [getting-started.md](getting-started.md).

## Which setups does the alpha leave out?

One hub belongs to one owner; several people sharing a hub is not supported, and neither is exposing the hub outside your tailnet. The briefs tell each thread to branch from `develop` and open its pull request against `develop`. The alpha states one setup: macOS with one to three Macs, one of them always on. See [security.md](security.md) and [concepts.md](concepts.md).
