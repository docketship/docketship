# Tutorial

This tutorial takes you from a Mac with T3 Code to one story that docketship builds, checks and merges, in about 30 minutes, most of it the story's own thread.

Steps 2 to 4 walk the setup page (`/v2/setup`), which has eight sections: **Who**, **This machine**, **Limits**, **Models**, **Repos**, **Repo setup**, **Events** and **First view**. [getting-started.md](getting-started.md) lists what each machine needs and what `setup` does in detail. [concepts.md](concepts.md) names every row state and button.

Docketship is an alpha. The primary setup is macOS (1 to 3 Macs) with T3 Code, Claude Code, and GitHub; Linux systemd hosts also work for headless hubs and agents.

## 1. Install docketship

On the Mac that stays on, after the checks in [getting-started.md](getting-started.md#before-you-start) pass:

```bash
npx docketship setup
```

`setup` installs the hub and an agent as services, mints a T3 token and asks whether to publish the hub on your tailnet. It sets the owner's password, prints it once and prints the setup page URL. `--dry-run` lists every file and command without running any.

Open the setup page URL and sign in with the owner login and the password that run printed. The **Who** section shows the GitHub login the hub reads through.

The hub reads each tracked repo through the `gh` login on its machine every 15 minutes. A GitHub App is optional: it gives the hub read-only App tokens (higher API rate limits) and pairs with the optional relay ([relay.md](relay.md)) for instant webhook delivery. Use any repo you will let docketship work in:

```bash
npx docketship github-app register --homepage https://github.com/<owner>/<repo>
```

The command serves one page on `127.0.0.1` with a button that registers an App named `docketship-<your gh login>`. It writes the App's key under `~/.config/docketship/` and adds the `githubApp` block to `config.json` itself. It prints the App's installation URL: open it and install the App on the repos docketship will watch. Then restart the hub so it reads the new block:

- macOS: `launchctl kickstart -k gui/$(id -u)/com.docketship.docketship-hub`
- Linux: `systemctl --user restart docketship-hub`

## 2. Add another machine

Skip this step when one Mac is enough. Another Mac adds more threads at once.

1. On the setup page, open the **This machine** section, press Add another machine if the section shows it, check the hub address it shows, and press Issue a code. The page prints a command with a pairing code.
2. On the other Mac, install T3 Code, Claude Code and Tailscale, then run the command: `npx docketship join <code>`.

The code works once and expires after 15 minutes. `join` installs an agent on that Mac, and the **This machine** section lists it as connected.

## 3. Set limits

The **Limits** section offers three presets (Light, Standard, Busy), and Advanced limits shows the numbers below, each with its default. The **Models** section picks the model and effort for each task lane (such as coding, triage, or review); keep its defaults too.

| Limit | Default | What it caps |
| --- | --- | --- |
| Threads per machine | 4 | Claude threads one machine runs at once |
| Launches per hour | 20 | Threads autostart starts in an hour |
| Story budget | 8 launches, 50 turns, 72 hours | What one story may spend before docketship stops it |

Keep the defaults for the first story. The Settings page (`/settings` on the hub) changes any of them later.

## 4. Pick a repo

The **Repos** section lists the repos you own or belong to. Tick the repo for your first story and press Track N repos, which adds the repo to docketship's registry and turns autostart on for it. The **Repo setup** section then offers to create the `epic` label on it. The **Events** section shows how GitHub reaches the hub; with no GitHub App the hub polls, so keep polling. When the first seven sections are done, press Open Needs me in the **First view** section (to open the **Needs you** inbox). The sample story adds one new file, so any repo with a commit on its default branch works.

A new repo's pull requests wait for you to press Merge. `docketship policy <owner>/<repo>` prints the repo's policy and the layer that set each key.

## 5. Write a first story

Create an epic on the repo you tracked: an issue labelled `epic` whose title starts with `EPIC:`.

```text
EPIC: Hello docketship: the repo holds a greeting file
```

Then create a story labelled `story` as a sub-issue of the epic:

```markdown
The repo holds a one-line greeting file, so a first story has something small to build.

## Done when

- `cmd:` `grep -c "Hello from docketship" docketship-hello.md` prints `1`.

## Won't

- Any change outside `docketship-hello.md`.

## Related

- none found: a sample story filed by the first-run walkthrough.

Epic: <owner>/<repo>#<epic number>
```

Each section has a job: `## Done when` is a checkable list, `## Won't` bounds the work, and `## Related` names the stories that touch the same files. [writing-stories.md](writing-stories.md) explains each one. Save the body to a file, lint it with `docketship done-check --lint story.md`, and file it linked to the epic:

```bash
docketship story file <owner>/<repo> --parent <epic number> --title "Add docketship-hello.md greeting file" --body-file story.md
```

## 6. Watch it run

The hub reads GitHub every 15 minutes, or at once when the relay is on ([relay.md](relay.md)). The story then appears as a Ready row.

Autostart starts only stories that carry the `approved` label, which the sample does not. Press Start on the story's row. Docketship opens a thread in T3 Code on a new `story/...` branch in a worktree under the repo's `.worktrees/` folder. The thread triages the change, writes a failing check first, adds `docketship-hello.md`, and opens a pull request. The row moves through Running to PR open and links the pull request.

A question the thread cannot settle reaches you as a card on the page: it names the story, states the question and offers options, one marked recommended. Press an option, and the thread resumes.

## 7. Review the PR

Docketship watches the pull request. Once CI is green, `docketship done-check` runs the story's `cmd:` check against the PR branch and posts a `docketship/done-when` status. When every check passes, the row reads `Ready to merge` with a Merge button (or merges automatically in repos with `risk: low` and `auto_merge: true`). A merge hold reads `Review: <holds>`. Open the pull request from the card, read the diff (one new file), and press Merge.

After the merge, the row reads Done and the story issue closes.

The sample leaves `docketship-hello.md` in your repo. Delete the file when you no longer want it.

## What you have now

A hub and an agent on your Mac, one watched repo and one story that went from an issue to a merged pull request. Next:

- [writing-stories.md](writing-stories.md): file stories docketship builds on the first try.
- [configuration.md](configuration.md): limits, policy and every key.
- [faq.md](faq.md): stopping autostart, updating, logs and what the alpha does not support.
