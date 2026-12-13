# Back up Docketship

Docketship keeps its settings and secrets in `~/.config/docketship/` and the hub's state in `~/.local/state/docketship/`. Read this page before you move the hub to another machine or run `docketship uninstall --purge`.

The three places below hold state that GitHub does not keep. Back all three up first.

| What | Where | What it holds |
|---|---|---|
| Config directory | `~/.config/docketship/` | The `env` file (`DOCKETSHIP_API_TOKEN`, `DOCKETSHIP_HUB_TOKEN`, `DOCKETSHIP_TOKEN`, `DOCKETSHIP_STATE_URL`), `config.json`, the repo registry (`projects.json`), the optional GitHub App's private key and webhook secret written by `docketship github-app register`, and the hub's relay session. |
| Hub state | `~/.local/state/docketship/hub-state.sqlite` (or the SQLite path `DOCKETSHIP_STATE_URL` names) | The state store: launch and automation ledgers, the start queue, snoozes, thread records, preferences, and usage readings. |
| Hub database | `~/.local/state/docketship/hub.sqlite` | The hub's mirror of issues, pull requests, threads, ledger entries, and rows. |

The state directory also holds `clones/`, the checkouts the agent creates for repos without a local checkout on that machine. The agent recreates them on the next launch, so they need no backup.

The `env` file holds secrets. Copy it with its owner-only permissions (`cp -p`), and keep backups off shared storage.

Both SQLite files run in WAL mode, so each can have `-wal` and `-shm` files beside it. Stop the hub before copying them, and copy all three files of each database together.

## Restore

1. Run `docketship setup` on the new machine to install the services and create fresh directories.
2. Stop the hub service (macOS: `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.docketship.docketship-hub.plist`; Linux: `systemctl --user stop docketship-hub`), copy the saved `~/.config/docketship/` over the new one, and put both SQLite databases in `~/.local/state/docketship/`.
3. Start the hub service again.

## Files that `docketship uninstall` keeps

`docketship uninstall` removes the launchd jobs (systemd units on Linux), the Claude hooks, the shipped skill, and the `tailscale serve` mapping for the hub. It leaves `~/.config/docketship/` and `~/.local/state/docketship/` in place and never touches a state file outside that directory. Passing `--purge` removes both directories.
