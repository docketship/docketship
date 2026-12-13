# Manual install checklist

This checklist is a by-hand install test on a fresh macOS VM and a fresh Linux VM, for the install parts that CI cannot reach. `.github/workflows/clean-install.yml` runs `setup`, `join` and `uninstall` on a fresh macOS and a fresh Linux machine, but fake `t3`, `claude` and `gh` programs stand in for T3 Code, Claude Code and the GitHub sign-in there (#5160). The checklist covers the real T3 sign-in, `gh auth login` in a browser, `docketship github-app register`, the `/v2/setup` page and one story that reaches its PR.

## Machines

- macOS: a fresh VM (UTM or Tart) or a new macOS user account, with Homebrew installed, and Tailscale installed and signed in. On macOS, setup's preflight requires Tailscale.
- Linux: a fresh Ubuntu 24.04 desktop VM. T3 Code is a desktop app, so the VM needs a desktop session. Tailscale is optional on Linux.

## Steps on each VM

1. Install Node 24. macOS: `brew install node@24`. Linux: `curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs`.
2. Install T3 Code from https://t3.codes, open it and sign in. In a new terminal, `t3 --version` prints a version.
3. Install Claude Code and sign in. macOS: `npm install -g @anthropic-ai/claude-code`. Linux: `curl -fsSL https://claude.ai/install.sh | bash`.
4. Install `gh` (macOS: `brew install gh`; Linux: GitHub's apt repository), run `gh auth login`, and finish the sign-in in the browser. `gh auth status` exits 0.
5. Run `npx docketship setup`. It prints the hub URL, the setup page URL and a one-time password. Save the password.
   - macOS: `launchctl print gui/$(id -u)/com.docketship.docketship-hub` shows `state = running`.
   - Linux: `systemctl --user is-active docketship-hub docketship-agent` prints `active` twice.
   - A second `npx docketship setup` prints `docketship is already installed on this machine`.
6. Run `npx docketship github-app register --homepage https://github.com/<owner>/<repo>`. Finish the App page in the browser, install the App on one repo, then restart the hub with the command setup printed.
7. Open `<hub URL>/v2/setup` and sign in with the password. Walk sections 1 to 8. In section 8 (First view), Open Needs me opens the Needs me view.
8. With the repo from step 7 tracked, run `npx docketship health`. It exits 0 and prints a `store up: sqlite <home>/.local/state/docketship/hub-state.sqlite` line and a `relay off: not configured` line (a relay line that is `up` is also correct when you configured a relay). `docs/self-hosting.md` "Health checks" lists the other lines.
9. On a repo section 5 tracks, file one story with a `## Done when` section and start it from the picker. A thread opens in T3, and the story reaches an open PR.
10. Run `npx docketship uninstall --yes`. No `com.docketship.*` job (macOS) or `docketship-*` unit (Linux) remains, and `~/.local/share/docketship` is gone.

## Windows through WSL2

Docketship runs on Windows through WSL2 only (`reqts/onboarding-t3-users.md`). `.github/workflows/clean-install.yml` has no WSL2 leg: a hosted runner cannot boot systemd inside WSL2. On a WSL2 machine without systemd as PID 1, `scripts/install-matrix.sh` runs `setup --dry-run` and preflight only and prints a warning. Check the WSL2 install by hand on a Windows 11 machine:

1. In Ubuntu 24.04 on WSL2, put `[boot]` and `systemd=true` in `/etc/wsl.conf`, run `wsl --shutdown` from Windows, and open Ubuntu again. `ps -p 1 -o comm=` prints `systemd`.
2. Inside WSL2, follow steps 1, 3, 4, 5 and 10 above with the Linux commands.

## The CI leg on a VM

`scripts/install-matrix.sh <docketship-*.tgz>` is the script each workflow leg runs. On a fresh Ubuntu 24.04 VM with Node 24, `sudo` and `python3`, it repeats the Linux leg: it adds the users `ci-hub`, `ci-join` and `ci-solo` and checks each step with `scripts/install-check.ts`. Build the tarball with `pnpm install --frozen-lockfile && pnpm pack`. Use a throwaway VM, since the script adds users and turns on lingering for them.

## Runs

| Date | Machine | Steps | Result | Notes |
|---|---|---|---|---|
| 2026-12-02 | Ubuntu 24.04 VM | the CI leg by hand, with stand-ins for t3, claude and gh | setup, second setup, busy port, uninstall and `setup --hub-only` passed | hub `active` after 60 s with NRestarts 0; `GET /api/build` answered 200 |
