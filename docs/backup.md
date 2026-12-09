# Back up docketship

docketship keeps its settings and secrets in `~/.config/docketship/` and the hub's state in `~/.local/state/docketship/`. Read this page before you move the hub to another Mac or run `docketship uninstall --purge`.

The three places below hold state that GitHub does not keep. Back all three up first.

| What | Where | What it holds |
|---|---|---|
| Config directory | `~/.config/docketship/` | The env file (`env`: the hub token, the T3 token, the state store URL), `config.json`, the registry of repos (`projects.json`), the GitHub App's private key and webhook secret when `pnpm register-app` wrote them, and the hub's relay session. |
| Hub state | `~/.local/state/docketship/hub-state.sqlite` (the default `sqlite:` URL `docketship setup` writes), or the sqlite file `DOCKETSHIP_STATE_URL` names | The state store: launch and automation ledgers, the start queue, snoozes, thread records, preferences and usage readings. |
| Hub database | `~/.local/state/docketship/hub.sqlite` | The hub's copy of issues, pull requests, threads, ledger entries and rows. |

The state directory also holds `clones/`, the checkouts the agent made for repos that have no checkout on that Mac. The agent makes them again on the next launch, so they need no backup.

The env file holds secrets. Copy it with its owner-only mode (`cp -p`), and keep the copy off shared storage.

Both SQLite files run in WAL mode (`src/adapters/hub-store.ts:151`, `src/state/sqlite-state-store.ts:31`), so each can have `-wal` and `-shm` files beside it. Stop the hub before you copy them, and copy all three files of each database together.

## Restore

1. Run `docketship setup` on the new Mac. It writes fresh services and a new env file.
2. Stop the hub, copy the saved `~/.config/docketship/` over the new one, and put the saved state in place: the two SQLite files.
3. Start the hub again.

## Files that `docketship uninstall` keeps

`docketship uninstall` removes the launchd jobs, the hooks, the shipped skills and the `tailscale serve` mapping for the hub. It leaves `~/.config/docketship/` and `~/.local/state/docketship/` in place and never touches a state file outside that directory. `--purge` removes the two directories.

## Move a hub from Redis to sqlite

Releases before this one could keep the state store in Redis. The state store now opens `sqlite:` and `memory:` URLs only, and a `redis://` or `rediss://` URL fails at start with `unsupported state store scheme "redis"; use sqlite:<path>`. Run the copy on the old release, before you upgrade, with a person watching:

1. On the hub's Mac, run `docketship state copy --to sqlite:~/.local/state/docketship/hub-state.sqlite --from <old redis url>`. The command prints the counts it read and the counts it wrote.
2. Check that the `wrote` counts are not zero for a store that held data. Run the same command again: a second run writes 0 keys, 0 records and 0 entries.
3. In `~/.config/docketship/env`, rename `DOCKETSHIP_REDIS_URL` to `DOCKETSHIP_STATE_URL` and set it to `sqlite:~/.local/state/docketship/hub-state.sqlite`. Change `stateStore.url` in `~/.config/docketship/config.json` the same way when the config sets one.
4. Upgrade docketship and restart the hub.
5. Keep the old Redis server for a week, then stop it.

The copy never deletes anything in the target, and it never changes the source. Nothing migrates on its own, because a copy that silently drops a log is worse than a failed upgrade.
