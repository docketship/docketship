> **Alpha.** docketship is early open-source software: commands, config, and the hub API can change between alpha releases. See [SECURITY.md](SECURITY.md) for the trust model and [CONTRIBUTING.md](CONTRIBUTING.md) if you want to help build it.

# docketship

T3 Code is great when you're sitting at the keyboard steering a thread. docketship keeps the rest moving while you're doing other work.

You tell Claude what you want built and let it file GitHub stories with concrete `## Done when` checks. docketship watches your repos, starts threads across your machines within the limits you set, runs the checks on every PR, spins up a fix thread if CI breaks, and merges low-risk green PRs according to your repo policy. When a PR actually needs a person — an architectural call, a design or product sign-off, or a held merge — it puts one card in **Needs you** so you can answer in a click or jump straight into the live thread.

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Repo policy](#repo-policy) · [Product tour](#product-tour) · [Contributing](#contributing) · [Guides](#guides)

![docketship Home view showing machine slots, Claude quota runway, recent PR throughput, stalled work, and the Needs you queue.](docs/images/picker.png)

---

## Why run it beside T3 Code?

Once you have 4 to 12 stories in flight across a few repos and machines, you stop spending time writing code and start spending it on follow-up: kicking off the next ready story, checking whether a PR actually passed its test plan, re-running a thread when CI goes red, and figuring out which PRs actually need your eyes.

docketship separates the routine follow-up from the real decisions:

- **Starts ready work automatically** in isolated git worktrees while keeping slots reserved for threads you start yourself.
- **Checks `Done when` commands for real** (`docketship done-check`) instead of trusting a summary comment.
- **Recovers mechanical failures** by spawning a fix thread on red checks or merge conflicts.
- **Brings you only judgment calls** in one **Needs you** inbox, with a direct link back into the thread.

It runs locally on your own machines with no hosted service. T3 Code is the primary harness today, and the agent layer sits behind a pluggable `SessionHarness` interface (`src/harness/`) with a direct Claude Code adapter (`--harness claude-code`) so you aren't locked to one desktop app long term.

---

## Quickstart

### Requirements

- **macOS** (1–3 Macs, one always-on machine for the hub). Linux systemd units also work for headless `--hub-only` hosts and agents; see [docs/getting-started.md](docs/getting-started.md).
- **Tailscale** on each Mac so the hub is reachable only over your tailnet (`tailscale serve` HTTPS).
- **T3 Code** (0.0.44+, orchestration protocol 2) and **Claude Code** on each machine running threads — or **Claude Code** directly via `--harness claude-code`.
- **GitHub** with `gh` signed in, and **Node 24+** (`pnpm` if running from source).

### Install

```bash
npx docketship setup                        # with T3 Code + Claude Code
npx docketship setup --harness claude-code  # with Claude Code only (no T3 Code required)
```

1. **Run `npx docketship setup`** on your always-on Mac (pass `--dry-run` first to preview every file and command). It checks your prerequisites, installs the hub and agent services, installs the docketship agent instructions/skills for Claude, sets a one-time owner password, and publishes the hub over `tailscale serve`.
2. **Open the setup URL** `setup` prints and sign in with your GitHub login and one-time password. Out of the box, the hub polls your repos via `gh` every 15 minutes.
3. **Optional — instant GitHub events:** run `npx docketship github-app register`, install the app on your repos, and restart the hub.
4. **Finish `/v2/setup`:** the setup page walks through eight sections — **Who**, **This machine**, **Limits**, **Models**, **Repos**, **Repo setup**, **Events**, and **First view**. Pick your tracked repos in the **Repos** section, set your thread/launch caps in the **Limits** section, and jump straight into **Needs you** from the **First view** section.
5. **Open the hub URL in T3 Code's Browser panel** (or any browser on your tailnet). Tell Claude to file a story (or break a feature into an epic and stories) — the installed instructions teach it to use `docketship story file`, write checkable `## Done when` lines, and lint the issue automatically. Press **Start** on the row or add the `approved` label.

For a shared repo, or a coding agent that doesn't load skills, `docketship skills instructions` prints the short block to paste into that repo's `AGENTS.md` or `CLAUDE.md`.

[docs/getting-started.md](docs/getting-started.md) covers adding a second Mac (`npx docketship join <code>`), and [docs/tutorial.md](docs/tutorial.md) walks one story from filing to merge.

---

## How it works

```mermaid
flowchart LR
  U["You + Claude<br/>(ask Claude to file stories)"] -->|"docketship story file<br/>+ ## Done when"| GH["GitHub Issue<br/>(under an Epic)"]
  GH -->|"webhook or poll"| HUB["docketship Hub<br/>(policy, approvals, limits)"]

  HUB -->|"ready + free slot,<br/>CPU & memory"| AG["Machine Agent<br/>(worktree + T3 / Claude Code)"]
  HUB -->|"story gate /<br/>external approval"| NY["Needs you<br/>(single decision card)"]

  AG -->|"question / parked"| NY
  AG -->|"opens PR"| CHK["CI + done-check<br/>(runs real cmd: checks)"]

  CHK -->|"red CI / conflict"| FIX["Auto Fix thread"]
  FIX --> CHK

  CHK -->|"merge_hold / approvals:<br/>/ owner: check"| NY
  CHK -->|"green + risk: low<br/>+ auto_merge"| ML["Auto-merge / Merge Lane<br/>(batch test + bisect)"]

  NY -->|"Approve / Answer"| HUB
  NY -->|"Merge"| DONE["Merged, issue closed<br/>& thread settled"]
  ML -->|"landed"| DONE
```

1. **Ask Claude to file stories.** `setup` installs the docketship instructions and skills so your agent already knows how to structure GitHub stories (`## Done when` with `test:`, `cmd:`, or `owner:`, plus `## Won't`), link them to an epic, and lint them with `docketship done-check --lint`.
2. **The hub schedules work on your agents.** When a slot opens, an agent creates a worktree on a `story/...` branch and starts a thread with the story context and repo policy.
3. **`done-check` verifies the PR.** On green CI, `docketship done-check` checks out the PR in a scratch worktree, runs every `cmd:` check, and posts a `docketship/done-when` commit status. Red checks trigger a fix thread; green low-risk PRs with `auto_merge: true` merge after `merge_window` (or batch-test and bisect through the Merge Lane).
4. **Judgment calls go to Needs you.** Any PR that hits a merge hold, an external stakeholder approval gate, an `owner:` check, or a thread question shows up as a single decision card.

### What a filed story looks like

```markdown
Add idempotency keys to outbound webhook retries so duplicate deliveries never double-charge.

## Done when

- `test:` duplicate retry with the same `Idempotency-Key` returns 200 once.
- `cmd:` `pnpm exec vitest run --maxWorkers=2 tests/webhooks/retry.test.ts`

## Won't

- Inbound webhook signature verification changes.

## Related

- acme/storefront#400 (Webhook reliability epic)

Epic: acme/storefront#400
```

Lint any story before filing with `docketship done-check --lint <body-file>`. Full guide: [docs/writing-stories.md](docs/writing-stories.md).

---

## Repo policy

Each repo controls its own autonomy in `.github/docketship.yml` (layered over your workspace defaults; a repo file can tighten holds and approvals, never weaken workspace merge floors):

```yaml
# .github/docketship.yml
risk: low
auto_merge: true
merge_window: 1h

merge_hold:
  hold_paths:
    - infra/**
    - migrations/**

# Route external sign-offs cleanly to any team or stakeholder group
approvals:
  - id: design
    when_hint: "UI layout, visual tokens, or user-facing flow changes"
    when:
      stage: pr
      paths: ["src/page/**"]
      labels: ["needs-design"]
    reviewers: ["@acme/design-team"]
    cleared_by: approval
    nudge_after: 72h

  - id: product
    when_hint: "Scope, pricing, or permission changes"
    when:
      stage: story
      labels: ["needs-product"]
    reviewers: ["@pm-lead"]
    cleared_by: label:approved

# Optional custom verification / journey runner for this repo
journeys:
  features_dir: verify/features
  runner: sandbox
```

Check the resolved policy for any repo with `docketship policy <owner>/<repo> --scope story`.

---

## Product tour

### Needs you

**Needs you** groups open decisions by how much focus they take, and puts the CI state, diff stats, summary, collapsible evidence, and suggested reply on one card. Press **Send →** to resume the thread, or **Discuss in T3** to open the thread directly.

- **Do now** — holds up 2 or more downstream stories, or is tagged `HIGH`.
- **Quick** — a fast approve, close, or confirm you can clear in a click.
- **Deep** — needs you to read code, review a held diff, or think through a design call.
- **Hands-on** — a manual step only you can take away from the page (adding a secret, flipping an admin setting, checking a live deploy), then report back.

![docketship Needs you decision card showing CI status, diff stats, summary, suggested option with one-click Send, and Discuss in T3.](docs/images/needs-you.png)

### Merge Lane (opt-in)

If a repo doesn't use GitHub's native Merge Queue, setting `merge_batch` and `checks.batch` in `.github/docketship.yml` turns on the **Merge Lane**. docketship tests multiple green PRs together on a candidate branch before touching the base branch. If the combined run fails, it bisects automatically — landing the clean prefix and spawning a fix thread on the PR that broke the batch.

![docketship Merge Lane bisecting a failing candidate batch to land green PRs while isolating the failing one.](docs/images/merge-lane.png)

### Automatic compute, memory & quota management

Running 6–12 coding threads at once will melt a laptop if you only gate on thread count — a single test suite can spike CPU or push macOS into swap. Before starting a thread, the hub checks live resource readings streamed from each connected machine:

- **Slot caps & interactive headroom:** each machine enforces `maxThreads` (plus a fleet-wide cap) and holds `reserveSlots` open so automation never starves threads you start yourself. If you run more than one Mac, the hub routes the next story to whichever machine has headroom.
- **Live CPU & memory admission:** agents report measured CPU busy share (falling back to load per core) and macOS memory pressure (or free memory GB on Linux). A machine won't admit a new thread when CPU is hot or memory pressure leaves `normal`, and each freshly started thread accounts for pending load for 3 minutes so launches don't pile up before `loadavg` catches up.
- **Tunable per machine from Settings:** you can dial `maxThreads`, `reserveSlots`, `maxLoad`, CPU busy threshold, `minFreeMemoryGb`, and hourly launch caps (`autostartsPerHour`) up or down for each machine as you see how hard your repos' test suites push it.
- **Quota runway pacing:** Home tracks your weekly Claude capacity burn rate and automatically throttles hourly autostarts if you're pacing too hot to make it to reset.

---

## Local-first & safe by default

- **Runs on your own hardware.** State lives in local SQLite files under `~/.local/state/docketship/` — no hosted server, Redis, or external database.
- **Tailnet-only access.** The hub binds to `127.0.0.1` and publishes over `tailscale serve` HTTPS with passkey login and scoped API tokens ([docs/security.md](docs/security.md)).
- **Read-only on T3's DB.** The T3 agent opens `statev2.sqlite` read-only and sends actions only through T3's local API ([docs/t3-code.md](docs/t3-code.md)).
- **Bounded spend per story.** Every story has hard launch, turn, and wall-clock limits so a stuck loop parks itself instead of burning tokens overnight.
- **Hard merge floors.** Promotion PRs, PRs with no CI, `merge_hold` matches, uncleared `approvals:` gates, untrusted authors, and repos above `risk: low` always wait for explicit human action.

---

## Contributing

docketship is MIT-licensed and built by running docketship on itself. You can boot a local sandbox with fake GitHub/agent state and zero external credentials right from npm (`npx docketship sandbox up`), or from a clone:

```bash
pnpm install
pnpm build
pnpm dev:sandbox   # boots a local sandbox hub + UI with fake GitHub/agent state
pnpm test:unit     # runs ~580 fast unit specs in ~14s
pnpm check         # typecheck + lint (I/O, module boundaries, knip) + affected tests
```

- **Start with [ARCHITECTURE.md](ARCHITECTURE.md)** for the 1-page module map (`packages/contracts` → `core` → `hub` / `agent` / `src/page` → `cli`).
- **Enforced boundaries:** `pnpm lint` runs `scripts/lint-io.ts` (direct I/O stays in `src/adapters/`) and `scripts/lint-boundaries.ts` (strict module DAG, zero cross-unit cycles, clean `src/` root).
- **Zero-network tests:** Every test runs locally on Node 24 + `pnpm` with injected port fakes and boundary harnesses (`tests/helpers/hub-rig.ts`, `tests/helpers/browser-harness.ts`).
- **Good places to jump in:**
  - Additional coding-agent harnesses behind `src/harness/` (hardening `claude-code`, adding Codex / OpenCode / ACP adapters)
  - Additional issue trackers behind the tracker port (a Linear read spike is already at `src/adapters/linear-tracker.ts`)
  - Linux / Windows onboarding polish and portable loop configs
  - `/v2` UI workflows, mobile `Needs you` triage, and `done-check` runners

See [CONTRIBUTING.md](CONTRIBUTING.md) for the PR flow and [the maintainer runbook](docs/contributing/maintainer-runbook.md) for running from source.

---

## Guides

| Guide | Read it to |
| --- | --- |
| [Getting started](docs/getting-started.md) | Install, register the optional GitHub App, add a second Mac |
| [Tutorial](docs/tutorial.md) | Run one sample story from filing to merge |
| [Concepts](docs/concepts.md) | Learn the words: project, epic, story, Done-when, policy, autostart, needs-you, thread |
| [Writing stories](docs/writing-stories.md) | File a story docketship can build on the first try |
| [Architecture](ARCHITECTURE.md) / [System tour](docs/architecture.md) | See the module map, hub, agent, relay, SQLite stores, and every outbound call |
| [Configuration](docs/configuration.md) | Find every `config.json` key and environment variable (`.env.example`) |
| [Security](docs/security.md) | See which credential reaches which route |
| [T3 Code](docs/t3-code.md) | Check the supported T3 Code range and what docketship reads from it |
| [Relay](docs/relay.md) | Deploy the optional Cloudflare Worker webhook relay |
| [Backup](docs/backup.md) | Back up and restore the hub's state |
| [Wall frame](docs/wall-frame.md) | Put the status frame on a spare screen (optional) |
| [FAQ](docs/faq.md) | Find short answers |

## Update and remove

- `docketship update` runs `npm install -g docketship@latest` and restarts the hub and agent services.
- `docketship uninstall` reverses each install step (`--dry-run` previews first; `--purge` also removes config and state).

## License

Licensed under [MIT](LICENSE).
