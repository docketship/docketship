# Self-hosting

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
