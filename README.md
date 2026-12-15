> **Alpha.** Docketship is early open-source software: commands, config, and the hub API can change between alpha releases. See [SECURITY.md](SECURITY.md) for the trust model and [CONTRIBUTING.md](CONTRIBUTING.md) if you want to help build it.

# Docketship

T3 Code is a great interface for steering coding threads across providers and environments. But... once you have enough work in flight, you end up with **too many threads** and **too many simultaneous workers**. Most of those threads do not actually need your attention, but still pause and wait for your input. So you end up doing busywork: starting ready stories, checking PRs, re-running red CI, and confirming routine merges.

**Docketship** is an agentic automation tool (a local software factory) that handles the threads _you should not need to touch_. It runs locally on your machines (with T3 Code or standalone Claude Code), starts ready GitHub stories as compute slots open, verifies real `## Done when` checks, fixes broken CI, and merges low-risk PRs under your repo policy. When a decision actually needs a person (architecture, design/product sign-off, or a held merge), Docketship surfaces those questions in its dashboard or directly in T3.

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Repo policy](#repo-policy) · [Product tour](#product-tour) · [Contributing](#contributing) · [Guides](#guides)

![Docketship Home view showing machine slots, Claude quota runway, recent PR throughput, stalled work, and the Needs you queue.](docs/images/picker.png)

---

## Quickstart

Try it locally with zero credentials first: `npx docketship sandbox up`.

### Requirements

- **macOS** (1 to 3 Macs, one always-on host for the hub) or **Linux** systemd hosts for headless `--hub-only` hubs and agents ([docs/getting-started.md](docs/getting-started.md)).
- **Tailscale** on each machine so the hub serves over private `tailscale serve` HTTPS.
- **T3 Code** (0.0.44+, orchestration protocol 2) and **Claude Code** (primary setup). An early standalone Claude Code adapter (`--harness claude-code`) is also available behind the pluggable harness interface.
- **GitHub** (`gh` signed in) and **Node 24+**.

### Install

```bash
npx docketship setup                        # T3 Code + Claude Code (recommended)
npx docketship setup --harness claude-code  # experimental: Claude Code without T3 Code
```

1. **Run `npx docketship setup`** on your always-on machine (`--dry-run` previews every file first). It installs the hub and agent services, installs the Docketship Claude skill and instructions, sets a one-time password, and publishes the hub over `tailscale serve`.
2. **Sign in at the setup URL** with your GitHub login and one-time password. The hub polls your repos via `gh` every 15 minutes out of the box.
3. **Optional (GitHub App & instant webhooks):** run `npx docketship github-app register` to give the hub read-only GitHub App tokens (higher rate limits), and restart the hub. For instant webhook updates instead of 15-minute polling, also deploy the optional Cloudflare Worker relay ([docs/relay.md](docs/relay.md)).
4. **Complete `/v2/setup`:** the page walks through eight sections (**Who**, **This machine**, **Limits**, **Models**, **Repos**, **Repo setup**, **Events**, and **First view**). Select tracked repos in the **Repos** section, set slot caps in the **Limits** section, and open **Needs you** from the **First view** section.
5. **File a story:** open the hub URL (in T3 Code's Browser panel or any tailnet browser), ask Claude to file a story with `docketship story file`, and press **Start** or add the `approved` label.

For shared repos or agents that do not load skills, `docketship skills instructions` prints a block to paste into `AGENTS.md` or `CLAUDE.md`. Self-hosting the hub in a container: [docs/self-hosting.md](docs/self-hosting.md#container); agents still run on the machines, because they need that machine's T3 Code, Claude Code and `gh`. Add a second machine with `npx docketship join <code>` ([docs/getting-started.md](docs/getting-started.md)), or walk one story end to end in [docs/tutorial.md](docs/tutorial.md).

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

1. **Ask Claude to file stories.** `setup` installs the Docketship skill and instructions so your agent writes structured GitHub stories (`## Done when` with `test:`, `cmd:`, or `owner:`, plus `## Won't`), links them to an epic, and lints them with `docketship done-check --lint`.
2. **The hub schedules work on your agents.** When a slot opens, an agent creates a worktree on a `story/...` branch and starts a thread with the story context and repo policy.
3. **`done-check` verifies the PR.** On green CI, `docketship done-check` checks out the PR in a scratch worktree, runs every `cmd:` check, and posts a `docketship/done-when` status. Red checks spawn a fix thread; green low-risk PRs with `auto_merge: true` merge after `merge_window` (or batch-test and bisect through the Merge Lane).
4. **Judgment calls go to Needs you.** Any PR or story hitting a merge hold, an external approval gate, an `owner:` check, or a thread question shows up as one decision card.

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

**Needs you** groups open decisions by focus required, putting CI state, diff stats, summary, collapsible evidence, and a suggested reply on one card. Press **Send →** to resume the thread, or **Discuss in T3** to jump straight into it.

- **Do now:** blocks 2 or more downstream stories, or carries the `HIGH` tag.
- **Quick:** a fast approve, close, or confirm you can clear in one click.
- **Deep:** requires reading code, reviewing a held diff, or making a design call.
- **Hands-on:** a manual step outside the page (adding a secret, flipping an admin setting, checking a live deploy), then reporting back.
- **Not yours:** blocked on another person or team (such as an external approval gate).

![Docketship Needs you decision card showing CI status, diff stats, summary, suggested option with one-click Send, and Discuss in T3.](docs/images/needs-you.png)

### Merge Lane (opt-in)

For repos without GitHub's native Merge Queue, setting `merge_batch` and `checks.batch` in `.github/docketship.yml` enables the **Merge Lane**. Docketship tests multiple green PRs together on a candidate branch before touching the base branch. If the combined run fails, it bisects automatically, landing the clean prefix and spawning a fix thread on the PR that broke the batch.

![Docketship Merge Lane bisecting a failing candidate batch to land green PRs while isolating the failing one.](docs/images/merge-lane.png)

### Automatic compute, memory & quota management

Running 6 to 12 coding threads at once melts a laptop if you only cap thread count: a single test suite can spike CPU or push macOS into swap. Before starting a thread, the hub checks live resource readings streamed from each machine:

- **Slot caps & headroom:** each machine enforces `maxThreads` (plus a fleet-wide cap) and reserves `reserveSlots` so automation never starves interactive threads. Across multiple machines, the hub routes the next story to whichever host has headroom.
- **Live CPU & memory admission:** agents report CPU busy share (falling back to load per core) and macOS memory pressure (or free memory GB on Linux). A machine blocks new launches when CPU is hot or memory pressure leaves `normal`, and counts each fresh launch as pending load for 3 minutes so launches do not pile up before `loadavg` catches up.
- **Per-machine tuning in Settings:** dial `maxThreads`, `reserveSlots`, `maxLoad`, CPU busy threshold, `minFreeMemoryGb`, and hourly launch caps (`autostartsPerHour`) per host to match how hard your test suites run.
- **Quota runway pacing:** Home tracks weekly Claude capacity burn and throttles hourly autostarts when you are pacing too hot to make reset.

---

## Local-first & safe by default

- **Runs on your own hardware:** state lives in local SQLite files under `~/.local/state/docketship/` with no hosted server or external database.
- **Tailnet-only access:** the hub binds to `127.0.0.1` and serves over `tailscale serve` HTTPS with passkey login and scoped API tokens ([docs/security.md](docs/security.md)).
- **Read-only on T3's DB:** the T3 agent opens `statev2.sqlite` read-only and sends actions only through T3's local API ([docs/t3-code.md](docs/t3-code.md)).
- **Bounded spend per story:** every story carries hard launch, turn, and wall-clock limits so a stuck loop parks itself instead of burning tokens overnight.
- **Hard merge floors:** promotion PRs, PRs with no CI, `merge_hold` matches, uncleared `approvals:` gates, untrusted authors, and repos above `risk: low` always wait for human action.

---

## Contributing

Docketship is MIT-licensed and built by running Docketship on itself. Boot a local sandbox from npm (`npx docketship sandbox up`) or from a clone:

```bash
pnpm install
pnpm build
pnpm dev:sandbox   # boots a local sandbox hub + UI with fake GitHub/agent state
pnpm test:unit     # runs ~595 fast unit specs in ~14s
pnpm check         # typecheck + lint (I/O, module boundaries, knip) + affected tests
```

- **Start with [ARCHITECTURE.md](ARCHITECTURE.md)** for the 1-page module map (`packages/contracts` → `core` → `hub` / `agent` / `src/page` → `cli`).
- **Enforced boundaries:** `pnpm lint` runs `scripts/lint-io.ts` (direct I/O stays in `src/adapters/`), `scripts/lint-regex.ts` (no new complex or Markdown-parsing regex outside `scripts/lint-regex-baseline.json`) and `scripts/lint-boundaries.ts` (strict module DAG, zero cross-unit cycles, clean `src/` root).
- **Zero-network tests:** Every test runs locally on Node 24 + `pnpm` with injected port fakes and boundary harnesses (`tests/helpers/hub-rig.ts`, `tests/helpers/browser-harness.ts`).
- **Good places to jump in:**
  - Additional coding-agent harnesses behind `src/harness/` (hardening `claude-code`, adding Codex / OpenCode / ACP adapters)
  - Additional issue trackers behind the tracker port (a Linear read spike is already at `src/adapters/linear-tracker.ts`)
  - Linux / Windows onboarding polish and portable loop configs
  - Web UI workflows, mobile `Needs you` triage, and `done-check` runners

See [CONTRIBUTING.md](CONTRIBUTING.md) for the PR flow and [the maintainer runbook](docs/contributing/maintainer-runbook.md) for running from source.

---

## Guides

| Guide | Read it to |
| --- | --- |
| [Getting started](docs/getting-started.md) | Install, register the optional GitHub App, add a second Mac |
| [Self-hosting](docs/self-hosting.md) | Run docketship on one machine or two, with T3 Code, a backup and health checks |
| [Tutorial](docs/tutorial.md) | Run one sample story from filing to merge |
| [Concepts](docs/concepts.md) | Learn the words: project, epic, story, Done-when, policy, autostart, needs-you, thread |
| [Writing stories](docs/writing-stories.md) | File a story docketship can build on the first try |
| [Architecture](ARCHITECTURE.md) / [System tour](docs/architecture.md) | See the module map, hub, agent, relay, SQLite stores, and every outbound call |
| [Configuration](docs/configuration.md) | Find every `config.json` key and environment variable (`.env.example`) |
| [Security](docs/security.md) | See which credential reaches which route |
| [T3 Code](docs/t3-code.md) | Check the supported T3 Code range and what docketship reads from it |
| [Repo onboarding](docs/repo-onboarding.md) | Add a second repo, including the GitHub App's repository access |
| [Relay](docs/relay.md) | Deploy the optional Cloudflare Worker webhook relay |
| [Backup](docs/backup.md) | Back up and restore the hub's state |
| [Wall frame](docs/wall-frame.md) | Put the status frame on a spare screen (optional) |
| [FAQ](docs/faq.md) | Find short answers |

## Update and remove

- `docketship update` runs `npm install -g docketship@latest` and restarts the hub and agent services.
- `docketship uninstall` reverses each install step (`--dry-run` previews first; `--purge` also removes config and state).

## License

Licensed under [MIT](LICENSE).
