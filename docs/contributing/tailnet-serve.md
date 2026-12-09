# tailnet-serve (contributor workflow)

`tailnet-serve` is the maintainer's own launchd job. It is not part of a docketship install, and `docketship setup` never installs it (docketship#3301).

## What it does

Every pass lists the listeners on this Mac and publishes each one to the tailnet with `tailscale serve --bg --https=<port> http://localhost:<port>`. A listener qualifies when all of these hold:

- its port is in `ranges` (default 3000 to 9999);
- its port is not in `exclude` (default 3773);
- its command is in `commands` (default `node`, `bun`, `deno`);
- it binds a loopback address or all interfaces (`ALLOWED_HOSTS` in the job).

The job removes a published port when its listener stops. State lives in `~/.config/tailnet-serve/state.json`, and an optional `~/.config/tailnet-serve/config.json` overrides `ranges`, `exclude` and `commands`. The code is `launchd/tailnet-serve.ts`.

## Why it is not in setup

The job publishes every matching dev server on the Mac to every device on the tailnet. A user who installs docketship has asked for the hub and an agent, not for that. A contributor who wants phone access to their own dev servers opts in by hand.

## Install

From a checkout of the private repo:

```sh
launchd/install-tailnet-serve.sh
```

The script writes `~/Library/LaunchAgents/com.docketship.tailnet-serve.plist` and prints the `launchctl` commands that load it. It never loads the job itself.

`docketship tailnet recover` runs one pass of the job as its last recovery step.

## Remove

```sh
launchctl bootout gui/$(id -u)/com.docketship.tailnet-serve
rm ~/Library/LaunchAgents/com.docketship.tailnet-serve.plist
```

Ports the job already published stay published until `tailscale serve --https=<port> off` removes each one (`tailscale serve status` lists them).
