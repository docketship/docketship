# Wall frame

The wall frame is an optional status page for a spare screen: a tablet on a shelf, an old phone, or a monitor. It shows whether your machines are alive, whether anything waits on you, and whether the day is on pace, so you can answer those three questions at a glance. You do not need it to use Docketship.

## Display

The frame reads the hub every 15 seconds and draws one page at 1280 by 800:

- Header: a status word and color (calm when nothing needs you), the held releases and open bugs, and autostart with one button. The button reads Pause while autostart runs and Resume while it is paused.
- Your queue: how many items wait on you, then a bar per effort (Hands-on, Quick, Deep, and Do now when it holds any). A bar's length is how many; its colors are under 2 days, 2 to 7, and over 7. Items that wait on someone else are counted in small text only. Tap it to open the first item with a QR code of its thread.
- Machines: each machine's name, its state (OK, Hot, No reading or Offline), CPU and memory in use. With more than two machines the page turns every 15 seconds. Tap it to run the health check.
- Threads: active threads and free slots above the threads waiting on you, one square each.
- Account limits: the days to spare before the weekly reset, amber when the accounts would run out first.
- Today: stories closed as a multiple of a normal day.

## Writes

The frame forwards two actions to the hub: pausing or resuming autostart for one machine or all machines (`POST /autostart`), and probing one machine (`POST /api/machines/<id>:probe`). Starting, stopping, replying to, or merging work stays on the main hub dashboard.

## Start it

Run the listener on any machine that can reach the hub:

```bash
mkdir -p ~/.config/docketship
openssl rand -hex 24 > ~/.config/docketship/frame-token
chmod 600 ~/.config/docketship/frame-token
docketship frame
```

`docketship frame` listens on port 8975 on every network interface (`--port <n>` changes the port). It reads the hub address and token from `--hub` and `--hub-token-file`, else from the environment (`DOCKETSHIP_HUB_URL`, `DOCKETSHIP_API_TOKEN`), else from `~/.config/docketship/env`, which `docketship setup` writes on the hub machine.

Open `http://<this machine's address>:8975/?k=<the token in frame-token>` on the screen once. The page sets a cookie and strips the token from the address bar, so the screen keeps working after a reload.

## Who can reach it

Every route except `/probe` answers 401 without the kiosk token, and `POST /autostart` answers 403 without it. The token lives in `~/.config/docketship/frame-token` (`--token-file <path>` moves it). The listener binds every interface, unlike the hub, which stays on your tailnet. Run it on a machine on a trusted local network, or leave it off.

## Updates

The screen updates itself. It asks the frame server for the current version every 15 seconds and switches to a new one when it appears. If a new version fails to draw within 30 seconds, the screen goes back to the last one that worked and tries again 10 minutes later.

## Try a change on the real screen

From a docketship checkout, with `~/.config/docketship/frame-token` copied from the machine that runs `docketship frame`:

```bash
docketship frame preview
```

The screen shows your checkout's page with live data and follows each save. Ctrl-C puts the live page back; so does an hour without a save. The command looks for the frame server on the hub's machine, and `--to http://<host>:8975` names another.

## Keep it running

Run `docketship frame` in a terminal, or wrap it in a macOS `launchd` agent or Linux `systemd` user unit so it restarts automatically.

## Other pages

- [Architecture](architecture.md): where the frame sits among the hub, the agent, and T3 Code.
- [Configuration](configuration.md): the keys and variables the hub and agent read.
