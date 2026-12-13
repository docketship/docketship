# Repo onboarding

This page adds a repo to a running hub: the first repo, then a second one later. [getting-started.md](getting-started.md) ticks repos once, during setup. Come here when a repo you want is missing, shows no rows, or reads `poll 15m`.

## What a repo needs

- **A GitHub login that can read it.** The hub's machine runs `gh`. The repos it lists for you (your own and your organisations') are the ones you can add.
- **A GitHub App installation that covers it, when you registered an App.** With no `githubApp` block in the config, the hub reads every repo through the `gh` login and this requirement does not apply. With an App, the installation's repository access decides which repos get App tokens. See [A second repo](#a-second-repo).
- **An `epic` label and at least one epic issue.** Docketship starts stories from an epic: an issue labeled `epic` that lists the stories it may start (`isEpic` in `src/producer/issue-graph/classify.ts`). A story with no epic above it still shows a row, with the reason `no epic`.
- **A checkout.** Docketship uses the repo's directory on the machine when it exists. Otherwise it clones the repo under `~/.local/state/docketship/clones/` ([configuration.md](configuration.md) lists `projects.<name>.dir`).

## The first repo

1. Open the setup page at `/v2/setup` on the hub and sign in.
2. In the **Repos** section, tick the repo and press Track N repos. The hub adds it to its registry and turns autostart on for it.
3. In the **Repo setup** section, create the `epic` label and a first epic on that repo.
4. Press Open Needs me. The first epic and its stories appear as rows.

[getting-started.md](getting-started.md) walks the whole setup page, including the sections before Repos.

## A second repo

1. **Grant the App access on GitHub.** Skip this step if you did not register an App. Open the App's settings on GitHub (Settings, Developer settings, GitHub Apps, your `docketship-<login>` App), choose Install App, then Configure next to the account that owns the repo. Under Repository access, add the repo. Docketship registers the App with `repository_selection: selected`, so a new repo is not covered until you add it (`src/github-app/token-broker.ts`). A repo owned by someone else works the same way, when the App is installed on that account and the repo is in its selected list and your `gh` login can read it.
2. **Add the repo to the hub.** Two controls do it, and each adds the repo to the registry and switches it on:
   - On `/settings`, in the **Repos** card, open Add a repo, pick the repo from the list and press Add. The list holds the GitHub repos the hub's `gh` can see that the hub does not track yet. This leaves the autostart list alone, so add the repo there too (the **Autostart repos** card on the same page, pick the repo and press Add) when you want stories to start in it.
   - On `/v2/setup`, tick the new repo in **Repos** and press Track N repos. Keep the first repo ticked: Go writes the autostart list as exactly the repos ticked, so an unticked first repo drops off autostart.
3. **Give it an epic.** Create the `epic` label and a first epic, in the setup page's **Repo setup** section or by hand on GitHub. File the epic's stories with the `docketship story file` command ([writing-stories.md](writing-stories.md)).
4. **Verify.** See [Verify](#verify).

A hub that runs a relay receives the App's webhooks for the repos the App covers. [relay.md](relay.md) covers the relay.

## Verify

Each check names what you should see.

- **The Settings Repos card lists the repo, switched on.** The same list is `GET /api/repo-settings`, which needs a named API token ([security.md](security.md)). Each entry carries `enabled`, `readAt` (when the hub last read the repo, `null` before the first read), and `error` (`null` when the last read worked).
- **`docketship health` shows the relay covering it.** With a relay, `npx docketship health --json` lists the repo in `relay.repos`. The plain output prints the count (`2 repos`).
- **The repo's tier reads `live` or `poll 15m`.** The page's health payload carries one tier per repo. `live` means a relay delivers its events. `poll 15m` means the hub reads GitHub by backfill every 15 minutes, which is the only mode on a hub with no relay.
- **The page shows rows for the repo.** Open the page. The epic and its stories appear within one read of the repo.

## Remove a repo

Switch the repo off in the Settings **Repos** card. A repo that is off costs the hub no GitHub call, has no rows and starts no thread. A thread already running in it keeps running, and switching the repo on again restores its rows. The **Autostart repos** card's Remove drops the repo from the autostart list only; the repo stays in the registry. Docketship has no control that deletes a registry entry.

## Troubleshooting

| What you see | Why | What to do |
|---|---|---|
| The repo is missing from the Add a repo list | The hub's `gh` login cannot see the repo, or the hub already tracks it. | Run `gh repo list <owner>` on the hub's machine. Sign in with a login that can read the repo (`gh auth login`). |
| The repo has no rows | It has no epic, or its switch is off. | Check the switch in the Settings Repos card. Create the `epic` label and an epic ([A second repo](#a-second-repo), step 3). A story with no epic reads `no epic`. |
| The repo reads `poll 15m` | No relay covers the repo, so the hub reads GitHub by backfill every 15 minutes. | A hub with no relay always reads this. With a relay, add the repo to the App's selected list, then check `relay.repos` in `docketship health --json`. |
| A banner reads `GitHub cannot read <repo>: the GitHub App is not installed on <owner>` | The hub tried an App token for the repo and no installation covers it. | Install the App on that account, or add the repo to the installation's selected list. Or turn the repo off. |
| Threads write as your own login, not the App | `docketship gh-token <owner/repo>` printed `No GitHub App installation covers the requested repo`. | The same fix: cover the repo in the App's installation. |
| A red `buildError` on the page | The hub's last derive of rows failed. | Read the hub log for the error text: `~/Library/Logs/docketship/hub.stderr.log` on macOS, `journalctl --user -u docketship-hub` on Linux ([faq.md](faq.md)). |
| `HTTP 400 neither the registry nor your GitHub repos list <repo>` | The repo name is misspelled, or the hub's `gh` login cannot list it. | Fix the name, or sign `gh` in as a login that can read the repo. |
