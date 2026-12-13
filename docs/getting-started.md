# Getting started

This guide takes you from a Mac with T3 Code to a running hub, a signed-in setup page and a watched repo. [tutorial.md](tutorial.md) then takes you through one story from filing to merge.

Docketship is an alpha. The primary setup is macOS (1 to 3 Macs, one always on) with Tailscale, T3 Code, Claude Code, and GitHub. Linux systemd hosts also work for headless `--hub-only` hubs and agents. [FAQ](faq.md) lists what the alpha leaves out.

## Before you start

Run each check on the Mac that stays on (the hub host):

| Need | Check | Install |
| --- | --- | --- |
| Homebrew | `brew --version` | [brew.sh](https://brew.sh) |
| Node 24 or newer | `node --version` | `brew install node` |
| Tailscale, signed in | `tailscale status` | `brew install --cask tailscale`, then `tailscale up` |
| T3 Code, with `t3` on your PATH | `t3 --version` | Install T3 Code from [t3.codes](https://t3.codes), then open a new terminal |
| Claude Code | `claude --version` | `npm install -g @anthropic-ai/claude-code` |
| `gh`, signed in | `gh auth status` | `brew install gh`, then `gh auth login` |

`docketship setup` runs these checks itself and prints the install line for any that fails, before it writes a file. Docketship talks to T3 Code through orchestration protocol version 2; [t3-code.md](t3-code.md) names the T3 Code versions that speak it.

## Install the hub and an agent

```bash
npx docketship setup
```

`setup` takes five flags: `--port <n>` moves the hub off port 8977, `--harness t3|claude-code` selects the agent harness (defaults to `t3`; `claude-code` is experimental), `--hub-only` installs only the hub service with no agent, `--yes` answers the tailnet question with yes, and `--dry-run` lists every file and command without running any.

On a Mac, `setup` does these things in order:

1. Checks the machine (the table above), and that no other program holds the hub port (8977, or `--port <n>`). On a taken port `setup` names it and exits 1 before it writes a file.
2. Installs the hub and an agent as launchd services (logs go to `~/Library/Logs/docketship/`), then waits up to 15 s for the hub to answer. If the hub stays silent, `setup` prints the last 20 lines of its log and exits 1.
3. Mints a T3 token through `t3 auth session issue`, and keeps it in `~/.config/docketship/env`.
4. Sets the owner's password through the hub and prints it once, with the owner login.
5. Asks whether to publish the hub on your tailnet with `tailscale serve`. After a yes, the config carries `hub.origin`, your Mac's tailnet name on the hub port as an `https` address.
6. Installs the docketship skills (`docketship skills install`) so Claude Code threads know the story workflow.
7. Prints the setup page URL and opens it. On a machine with no GitHub App, it also names `github-app register` as optional, with the hub restart command.

A second run finds the services in place and changes nothing. The hub keeps its state in `~/.local/state/docketship/hub-state.sqlite`, so the machine runs no other database.

## Put the hub on another machine

To keep the hub and its database on a machine that does not run T3 Code (a home server, a VPS), run `npx docketship setup --hub-only` on that machine, over SSH if it is headless. It checks only `gh` (and Node on Linux), installs the hub service and no agent, and mints no T3 token. `gh auth login` signs in by device code over SSH. The run ends with the hub URL and the join steps: open the hub's `/v2/setup` page, choose Issue a code in step 2 (Machines), then run `npx docketship join <code>` on each T3 machine. Once a machine is connected, choose Add another machine there before Issue a code.

## Register your GitHub App

This step is optional. With no `githubApp` block in the config, the hub reads each tracked repo through the `gh` login on its machine every 15 minutes. Registering a GitHub App gives the hub read-only App tokens (higher API rate limits) and is also the first step if you want instant webhooks via the optional Cloudflare Worker relay ([relay.md](relay.md)). A hub with an App still reads any repo the App is not installed on through the `gh` login.

```bash
npx docketship github-app register --homepage https://github.com/<owner>/<repo>
```

The command serves one page on `127.0.0.1` with a button that registers an App named `docketship-<your gh login>`, writes the App's key under `~/.config/docketship/` and adds the `githubApp` block to `config.json` itself. It prints the App's installation URL: install the App on the repos docketship will watch, then restart the hub (macOS: `launchctl kickstart -k gui/$(id -u)/com.docketship.docketship-hub`; Linux: `systemctl --user restart docketship-hub`). [security.md](security.md) lists the read-only permissions the App asks for.

## Sign in and walk the setup page

1. Open the setup page URL `setup` printed. Sign in with the owner login and the password that run printed.
2. If you said yes to the tailnet question, register a passkey on the hub's `/settings` page. The passkey works at the tailnet address.
3. The setup page (`/v2/setup`) has eight sections: **Who**, **This machine**, **Limits**, **Models**, **Repos**, **Repo setup**, **Events** and **First view**. A status line at the top counts the steps done. Every field arrives filled in.
   - The **Who** section shows the login `gh` is signed in as on the hub's machine.
   - The **This machine** section lists the hub's machine and each paired machine. A hub with no agent shows this section as **Machines**.
   - The **Limits** section holds three presets (Light, Standard, Busy). Advanced limits shows each number with its default.
   - The **Models** section lists the model and effort for each lane, from the models T3 Code reports.
   - The **Repos** section lists the repos you own or belong to. Tick the ones docketship may start stories in and press Track N repos. Docketship adds each ticked repo to its registry and turns autostart on for it.
   - The **Repo setup** section creates the `epic` label and a first epic on a tracked repo.
   - The **Events** section shows whether GitHub's events reach the hub. With no GitHub App, the hub polls through the `gh` login.
   - The **First view** section stays off until the first seven are done. Then press Open Needs me to enter the **Needs you** inbox.

You can open the setup page again at `/v2/setup` on the hub whenever you want to change a limit or add a repo.

## Add a second Mac

Add a Mac that runs threads, or one that is only another place you work:

1. On the setup page, open the **This machine** section, press Add another machine if the section shows it, check the hub address it shows, and press Issue a code. The page prints a command with a pairing code.
2. On the other Mac, install Node 24+, T3 Code, Claude Code, and Tailscale, then run the command: `npx docketship join <code>`.

The code works once and expires after 15 minutes. `join` installs an agent on that Mac and registers it with the hub. Run through `npx`, `join` copies docketship to `~/.local/share/docketship/<version>` and the agent runs that copy, which npm does not delete.

## Open the page in T3 Code

Open the hub address in T3 Code's Browser panel. Rows are your stories and epics, sorted by what needs you first. Press Start on a ready row to begin a thread on it. [concepts.md](concepts.md) names each state and button.

## Build one story

[tutorial.md](tutorial.md) files a sample story on a repo you ticked, follows it to a pull request and shows what each row state means. Start at its step 5.

## Next steps

- [tutorial.md](tutorial.md): one story from filing to merge.
- [writing-stories.md](writing-stories.md): file stories docketship builds on the first try.
- [repo-onboarding.md](repo-onboarding.md): add a second repo, including the GitHub App's repository access.
- [configuration.md](configuration.md): limits, policy and every key.
- [security.md](security.md): which credential reaches which route.
- `docketship update` moves you to the latest release on npm. `docketship uninstall` removes the services, hooks, and skills.
