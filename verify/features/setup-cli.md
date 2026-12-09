# Install the hub and an agent on this machine with one command

`docketship setup` checks the machine, installs the hub and an agent on it as services (launchd on macOS, systemd user units on Linux), mints the T3 token through the `t3` CLI, sets the owner's password, offers to publish the hub on the tailnet, installs the skills, and prints the setup page URL. `npx docketship setup` runs it from the published package. `docketship update` installs the newest `docketship@alpha` from npm and restarts the services.

## Covers

- subcommands: setup, update, github-app

## Sub-features

- `setup [--port <n>] [--hub-only] [--dry-run] [--yes]` first checks Homebrew (macOS), Tailscale signed in, T3 Code, Claude Code and `gh` signed in; a missing piece prints its install line and exits 1 before any file is written. It then mints this machine's T3 token (`t3 auth session issue`), generates a hub token, writes `DOCKETSHIP_TOKEN`, `DOCKETSHIP_HUB_TOKEN`, `DOCKETSHIP_HUB_URL` and `DOCKETSHIP_REDIS_URL` (a `sqlite:` file under `~/.local/state/docketship/`, so no Redis) into `~/.config/docketship/env`, writes `config.json` and an empty registry when they are absent, and installs the hub service (`hub serve --port <n>`, default 8977) then the agent service (`agent run --hub http://127.0.0.1:<n>`).
- The launchd jobs log under `~/Library/Logs/docketship/`. A fresh install sets the owner's password through the hub (`POST /account/password`), prints it once with the owner's login, and records `DOCKETSHIP_PASSWORD_SET=1` in the env file so a second run never replaces it.
- After a yes (or `--yes`), `setup` runs `tailscale serve --bg --https=<port> http://127.0.0.1:<port>` and writes `hub.origin` (the tailnet `https` address) into the config; after a no it prints the line to run later. `--dry-run` lists every file and command and changes nothing.
- `setup` runs `docketship skills install` (`--yes` only when `setup` got `--yes`) and opens the setup page.
- `update [--dry-run]` runs `npm install -g docketship@alpha`, then `launchctl kickstart -k` (macOS) or `systemctl --user restart` (Linux) for each service this machine has. A failed npm run restarts nothing.
- A second run reads the env file and the service files, finds nothing missing, prints `docketship is already installed on this machine` and the setup page URL, and changes nothing. A partial install gets only the missing pieces.
- `setup --hub-only` installs the hub service and no agent, on a machine with no T3 Code or Claude Code (docketship#5197). Its checks skip T3 Code and Claude Code and keep `gh` (and Node on Linux); a signed-out `gh` line adds that `gh auth login` signs in by device code over SSH. It mints no T3 token, installs no skills, leaves an agent service that already runs in place and says so, writes `hubOnly: true` into `config.json`, and prints the hub URL and the pairing step: step 2 (Machines) of `/v2/setup` issues a code, and the T3 machine runs `npx docketship join <code>`. The hub's `setup-page` view then reports `hubOnly: true`, and `/v2/setup` section 2 shows HUB ONLY · NO AGENT.
- A plain `setup` on a machine marked hub-only stays hub-only, and says so, while T3 Code or Claude Code is missing. Once both are on PATH it mints the T3 token, installs the agent and sets `hubOnly: false`.
- A machine whose env file already points `DOCKETSHIP_HUB_URL` at another machine's hub is refused; it joined a hub (`docketship join`) and runs no hub of its own.
- After an install, and on a second run that changes nothing, `setup` names `docketship github-app register` as optional, for events within seconds, while `config.json` has no `githubApp` block, and prints nothing about the App once the block is there (docketship#3663, #5156). With no App, `setup` still sets the owner password and prints the setup page URL.
- `github-app register [--port <n>] [--homepage <https://github.com/owner/repo>]` serves GitHub's manifest page on 127.0.0.1, trades the callback code for the App's private key and webhook secret, writes them to `~/.config/docketship/github-app.pem` and `webhook-secret` (mode 0600), refuses to overwrite either, and prints the installation URL and the `githubApp` line for `config.json`. It never prints the key or the secret. The homepage is the `origin` remote's repo URL unless `--homepage` names one.

## How to get to it (user's view)

The user runs `npx docketship setup` in a terminal, opens the printed URL, and signs in with the owner's login and the password `setup` printed, or a passkey registered on the hub's `/settings` page.

## Driving it with `docketship drive`

`setup` is a terminal command and writes into the real service manager, so `drive` does not run it. `tests/integration/setup-live.test.ts` runs its adapters against a temp HOME without the two install calls.

## Journeys

The live picker does not serve the hub yet. Like the other CLI features, this file carries the shared live-picker journey; a hub journey replaces it at the cutover.

- rows-render: rows >= 1

## End state

`setup` exits 0 and prints `Setup page: http://127.0.0.1:<port>/v2/setup`. The hub answers `/v2/setup` with its sign-in form (a password field and, at `hub.origin`, a passkey button; no token field).

## Gotchas

- The service files name `com.docketship.docketship-hub` and `docketship-agent`; running `setup` on a machine that already has a hub under those labels reloads them.
- The services run the docketship copy that ran `setup`. Under `npx` that copy sits in npm's cache, which npm may delete, so `setup` prints a warning that names `npm install -g docketship`.
- On Linux the user units stop at logout unless `loginctl enable-linger $USER` has run.
