# Wall frame

The wall frame is an optional status page for a spare screen: a tablet on a shelf, an old phone, a monitor. It shows whether your machines are alive, whether anything waits on you, and whether the day is on pace, so you can answer those three questions with a glance. You do not need it to use docketship.

## Display

The frame reads the hub every 15 seconds and draws one page:

- A status word and colour: calm when nothing needs you.
- Each machine: alive or not, and how many threads it runs.
- Problems: threads waiting on you, stalled threads, pull requests that are green and wait for a merge approval, and failing CI.
- Supply: whether autostart is full, how many hours of queued stories remain, and how much of each Claude account's five-hour window is left.
- Progress: stories closed today against a daily target and the rolling seven-day median. The target is 45 a day; `--pace-target <n>` changes it.

## Writes

The frame forwards two actions to the hub: a pause or resume of autostart, for one machine or for all machines (`POST /autostart`), and a probe of one machine (`POST /api/machines/<id>:probe`). Starting, stopping, replying to or merging anything stays on the hub page.

## Start it

Run the listener on any Mac that can reach the hub:

```bash
mkdir -p ~/.config/docketship
openssl rand -hex 24 > ~/.config/docketship/frame-token
chmod 600 ~/.config/docketship/frame-token
docketship frame
```

`docketship frame` listens on port 8975 on every network interface (`--port <n>` changes the port). It reads the hub address and token from `--hub` and `--hub-token-file`, else from the environment (`DOCKETSHIP_HUB_URL`, `DOCKETSHIP_HUB_TOKEN`), else from `~/.config/docketship/env`, which `docketship setup` writes on the hub Mac.

Open `http://<this Mac's address>:8975/?k=<the token in frame-token>` on the screen once. The page sets a cookie and drops the token from the address bar, so the screen keeps working after a reload.

## Who can reach it

Every route except `/probe` answers 401 without the kiosk token, and `POST /autostart` answers 403 without it. The token lives in `~/.config/docketship/frame-token` (`--token-file <path>` moves it). The listener binds every interface, unlike the hub, which stays on your tailnet. Run it on a Mac whose network you trust, or leave it off.

## Keep it running

`launchd/install-frame.sh` renders a launchd job that restarts the listener after a kill. It needs a clone of the repository: it finds the build through `git worktree list`. A package install runs `docketship frame` in a terminal, or in a `launchd` job you write yourself.

## Other pages

- [Architecture](architecture.md): where the frame sits among the hub, the agent and T3 Code.
- [Configuration](configuration.md): the keys and variables the hub and agent read.
