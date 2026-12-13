# Self-hosting

This guide installs docketship on your own machines and keeps it healthy: one machine, two machines, the T3 Code it depends on, a backup, and the health checks. The hub, its database and every thread run on hardware you own. GitHub and Tailscale are the only services involved (a Cloudflare relay is optional).

Pick the section that matches your setup. Each ends at a hub page with one repo on it.

| Setup | Read |
| --- | --- |
| One Mac runs the hub and the threads | [One machine](#one-machine) |
| A second Mac runs threads for a hub on the first, or the hub sits on a server with no T3 Code | [Two machines](#two-machines) |
| A hub on a Linux server runs in a container | [Container](#container) |
| You need to know which T3 Code builds docketship accepts, or what it does to T3 | [T3 Code](#t3-code) |
| You are about to move the hub or run `docketship uninstall --purge` | [Backup](#backup) |
| Something looks wrong | [Health checks](#health-checks) |

Docketship is an alpha. macOS is the primary platform. Linux runs a headless hub (`--hub-only`) and agents under systemd. Native Windows is not supported ([faq.md](faq.md)).

## One machine

One Mac runs the hub, the agent and T3 Code. This is the setup [getting-started.md](getting-started.md) walks screen by screen; the steps here are the short form.

1. **Install the prerequisites** and check each one:

   ```bash
   brew --version
   node --version
   tailscale status
   t3 --version
   claude --version
   gh auth status
   ```

   Node 24 or newer, Tailscale signed in, T3 Code with `t3` on your PATH, Claude Code, and `gh` signed in. The table in [getting-started.md](getting-started.md#before-you-start) gives the install line for each.

2. **Run setup:**

   ```bash
   npx docketship setup
   ```

   Setup installs the hub and an agent as launchd services, mints a T3 token, sets the owner password and prints it once, offers to publish the hub on your tailnet, and opens the setup page. A second run changes nothing. `--dry-run` lists every file and command first.

3. **Sign in** on the setup page (`/v2/setup`) with the owner login and the printed password.

4. **Add a repo.** Tick it in the **Repos** section and press Track N repos, then create the `epic` label and a first epic in **Repo setup**. [repo-onboarding.md](repo-onboarding.md) covers the first repo, a second repo, and the GitHub App's repository access.

5. **Check the install:**

   ```bash
   npx docketship health
   ```

   The output names the store and the relay. [Health checks](#health-checks) reads it line by line.

Where the files go: config and secrets in `~/.config/docketship/`, the hub's database in `~/.local/state/docketship/`, logs in `~/Library/Logs/docketship/` ([backup.md](backup.md) lists each).

## Two machines

Two machines work in one of two layouts. In both, one machine holds the hub and its database. The other machine runs an agent that joins that hub.

### A second Mac that runs threads

The first Mac stays as in [One machine](#one-machine). The second Mac adds a thread slot or a second place you work.

1. On the hub's `/v2/setup` page, open **This machine**, press Add another machine if the section shows it, check the hub address, and press Issue a code. The page prints a command with a pairing code.
2. On the second Mac, install Node 24 or newer, T3 Code, Claude Code and Tailscale, sign `gh` in, then run the printed command:

   ```bash
   npx docketship join <code>
   ```

The code works once and expires after 15 minutes. `join` installs an agent on the second Mac, mints a T3 token for it and registers it with the hub. The second Mac must reach the hub address over your tailnet.

### A hub on a server, agents on Macs

Run the hub on a machine that has no T3 Code (a home server, a VPS):

```bash
npx docketship setup --hub-only
```

`--hub-only` checks only `gh` (and Node on Linux), installs the hub service with no agent, and mints no T3 token. Over SSH, `gh auth login` signs in by device code. On Linux without Tailscale the hub listens on `0.0.0.0` and prints a LAN address over plain HTTP, where password sign-in works and passkeys do not ([security.md](security.md)).

Then pair each T3 Mac: open the hub's `/v2/setup` page, choose Issue a code in **Machines**, and run `npx docketship join <code>` on that Mac. Use Add another machine before each further code.

After either layout, [repo-onboarding.md](repo-onboarding.md) adds the repos. Agents run on the machines, because each needs that machine's T3 Code, Claude Code and `gh`.

### Confirm both machines

```bash
npx docketship health
```

The `machines` line lists each machine reporting. A machine that dropped off reads `unreachable` with the reason, and the dashboard marks its rows stale ([T3 Code](#t3-code) lists the failure states).

## Container

The container runs the hub and nothing else. The Dockerfile and `docker-compose.yml` come from [#101](https://github.com/docketship/docketship/issues/101).

### The boundary

- **In the container:** the hub (`docketship hub serve --host 0.0.0.0`, port 8977), its config volume (`/home/node/.config/docketship`) and its state volume (`/home/node/.local/state/docketship`).
- **On the machines:** the agents. An agent needs that machine's T3 Code, Claude Code and `gh`, none of which are in the image. Agents connect to the hub over `/agent-link`.
- **On the host:** `tailscale serve`. The compose file maps the hub to `127.0.0.1:8977` on the host only. Publish it to your tailnet with `tailscale serve --bg --https=8977 http://127.0.0.1:8977`.

### What a bare container needs before it starts

1. **A token in `hub.env`.** Copy `hub.env.example` to `hub.env` next to `docker-compose.yml` and set `DOCKETSHIP_HUB_TOKEN`. The hub refuses to start without a token in `hub.env` or in the `env` file of the config volume. A self-run relay adds `DOCKETSHIP_RELAY_URL` and `DOCKETSHIP_RELAY_CLIENT_ID`, both or neither.
2. **A `config.json` in the config volume.** The volume starts empty. Copy a `config.json` into it (for example `docker compose cp config.json hub:/home/node/.config/docketship/config.json`) before the first `docker compose up -d`. [configuration.md](configuration.md) lists every key.
3. **No `gh` login.** The container holds no `gh` credentials, so the hub cannot read repos through a login. Add a `githubApp` block to `config.json` (`appId`, and the App's private key file in the config volume at `privateKeyPath`). The hub then reads repos with App tokens.

### Updating

Pull a new image tag and recreate the container: build with the new release as the `DOCKETSHIP_VERSION` build arg (`docker compose build --build-arg DOCKETSHIP_VERSION=<release> hub`), then `docker compose up -d`. `docketship update` does not apply here, because it writes launchd or systemd units, and the container has neither. Config and state survive on the named volumes.

## T3 Code

Docketship starts and watches Claude Code threads through T3 Code on each agent machine. The hub never calls T3; only the agent does.

**Supported builds.** T3 Code 0.0.44 or newer, speaking orchestration protocol 2. Check both with:

```bash
t3 --version
npx docketship doctor
```

`doctor` prints one line for the T3 version and protocol and one for T3's database tables and columns. A line that starts with `fail` names the missing piece and ends with `fix:`. [t3-code.md](t3-code.md#supported-builds) lists the range.

**What docketship reads.** T3's local database (`~/.t3/userdata/statev2.sqlite`, opened read-only) and its local API. A T3 Code update can change either, so run `doctor` after you update T3.

**What docketship changes.** Only what the hub commands: start a thread on a new worktree, settle, message, answer, interrupt, delete and archive ([t3-code.md](t3-code.md#changes-in-t3) has the table). Commands need T3 running. State reporting continues while T3 is closed, as long as its database is readable.

**The T3 token.** Setup and `join` mint one with `t3 auth session issue --ttl 90d --label docketship --json` and keep it in `~/.config/docketship/env` (mode `0600`). It lasts 90 days. Revoke it with `t3 auth session revoke <session id>` ([t3-code.md](t3-code.md#the-t3-token)).

**Without T3 Code.** `docketship setup --harness claude-code` installs an agent for standalone Claude Code. This adapter is experimental ([faq.md](faq.md)).

## Backup

Three places hold state that GitHub does not keep:

| What | Where |
| --- | --- |
| Config and secrets (`env`, `config.json`, the repo registry, the GitHub App key) | `~/.config/docketship/` |
| Hub state (launch ledgers, start queue, thread records) | `~/.local/state/docketship/hub-state.sqlite` |
| Hub database (the mirror of issues, pull requests and rows) | `~/.local/state/docketship/hub.sqlite` |

Both SQLite files run in WAL mode, so each has `-wal` and `-shm` files beside it. Stop the hub before you copy, and copy all three files of each database together. The `env` file holds secrets: copy it with `cp -p` and keep the copy off shared storage. The `clones/` directory in the state directory needs no backup, because the agent recreates it.

On a Mac, a backup is:

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.docketship.docketship-hub.plist
mkdir -p ~/docketship-backup
cp -Rp ~/.config/docketship ~/docketship-backup/config
cp -p ~/.local/state/docketship/hub-state.sqlite* ~/.local/state/docketship/hub.sqlite* ~/docketship-backup/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.docketship.docketship-hub.plist
```

On Linux, stop and start the hub with `systemctl --user stop docketship-hub` and `systemctl --user start docketship-hub` in place of the two `launchctl` lines.

**Restore on a new machine.** Run `npx docketship setup` there, stop the hub, copy the saved config directory over `~/.config/docketship/`, put both databases in `~/.local/state/docketship/`, and start the hub. Then run `npx docketship health`. [backup.md](backup.md) has the same steps with the `uninstall` notes.

## Health checks

`docketship health` prints one line per component and exits 0 when the store, the hub and a configured relay are not down. It exits 1 when one is down.

```bash
npx docketship health
npx docketship health --json
```

A healthy one-machine install prints lines like these:

```
store up: sqlite <home>/.local/state/docketship/hub-state.sqlite, latency 2 ms, last write 4s ago, 91234 MB free
relay off: not configured
hub up: https://<hub-host>:8977, build abc1234
machines up: <machine-label> reporting
```

| Line | What it checks | When it is not `up` |
| --- | --- | --- |
| `store` | The hub's SQLite state store: latency, last write, free disk. | `down` names the open or probe error. Check the disk and [backup.md](backup.md#restore). |
| `relay` | The optional webhook relay ([relay.md](relay.md)). `off: not configured` is normal without one. | `down` names the HTTP status or the connection error. Check the Worker deploy. |
| `hub` | The hub answers `GET /api/system/health` with your token. | `down` names the HTTP status. A `401` or `403` means the token in `~/.config/docketship/env` is missing or refused. |
| `machines` | Each agent that reports to the hub. | `warning:` plus `unreachable` names the machine and why. Read that machine's agent log in `~/Library/Logs/docketship/`. |

When the hub does not answer, `health` opens the store read-only and probes the relay itself, so it still works with the hub down. It repairs and restarts nothing, and it prints no token.

Two companions:

- `npx docketship doctor` checks Node, the installed files, T3 Code with its database ([T3 Code](#t3-code)), and that the hub can read each tracked repo.
- The hub log, `~/Library/Logs/docketship/hub.stderr.log` on macOS or `journalctl --user -u docketship-hub` on Linux, holds the error text behind a red `buildError` ([faq.md](faq.md)).

To update, run `docketship update` on each machine. It reinstalls from npm, refreshes stale service files and restarts the services that machine runs.
