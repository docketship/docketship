# Audit scores

Status: draft

Each codebase audit (CI speed, stale items, cloud cost, agent tool wait, brief evals, slop) gets a score per repo per day, so the owner sees a principle drift and can tell whether a change moved it. A score that drifts past its band launches the matching audit thread on its own.

## Why

Audits run once leave no record. A repo's CI can creep from 4 to 7 minutes over a month, and nobody sees it until someone runs the audit by hand. A daily number per principle makes the drift visible, and a before/after number shows whether a merged change helped.

## Goals

- One or two scores per audit, measured every night for each registry repo that has the score's source.
- The scores live in the existing scorecard store (`src/core/scorecard.ts`, one row per repo, day and metric) and show on the scorecard page.
- A score worse than its baseline by more than its band, three nights running, launches that audit's thread for that repo.

## Non-goals

- A latency score for the win-hunt audit. That needs app instrumentation first.
- Editing bands in the UI. Bands live in config.
- Changing merge policy. An audit thread merges under the repo's existing policy.

## Anti-goals

- An audit that launches every week because its band sits inside the score's normal noise.
- A nightly run that spends LLM tokens on a score with a free source.

## Scores

| Audit | Metric | Source | LLM cost |
|---|---|---|---|
| tests-and-ci | `ci-median`: median PR workflow wall time, seconds | GitHub Actions runs, last 7 days | none |
| tests-and-ci | `ci-unrelated-failure`: share of PR runs failing on a check the PR's diff does not touch | GitHub Actions runs and job logs | none |
| stale-items | `open-items`: open issues plus open PRs | GitHub | none |
| stale-items | `idle-items`: open items with no activity in 30 days | GitHub | none |
| cost-perf | `cloud-cost`: month-to-date cloud spend, dollars | the repo's cloud billing API, read-only, with the profile the registry names | none |
| compute-and-tools | `tool-wait`: hours agents waited on tool calls in the last 7 days | Claude Code and Codex transcripts on each agent machine, new files only | none |
| history-evals | `eval-pass`: share of eval trials passed | `evals/` through `claude -p` (docketship#405) | about $2 a night |
| slop | `slop-matches`: matches for the slop pattern catalog plus knip findings | `rg` with the catalog file, `knip` | none |

`ScorecardDay` holds a rate (`hits` of `total`) or a time (`sumMs` over `total`). `cloud-cost`, `open-items`, `idle-items` and `slop-matches` are gauges, a value on a day; the builder decides whether a gauge gets its own column or fits the existing ones.

A repo with no source for a score (no cloud profile, no `evals/`, no catalog) gets no row for it, never a zero.

Built in docketship#407 (the four GitHub-sourced scores, written by the nightly status review through `src/core/audit-scores.ts` and `packages/hub/src/audit-scores.ts`):

- The rows live in `scorecard_day` beside the agent metrics. `ScorecardStore.days()` and `window()` return only the agent metrics; `audits()` returns the audit scores, so the scorecard page, `GET /api/scorecard` and the digest do not change.
- Columns: `ci-median` holds the median in `sumMs` with `total` 1; `ci-unrelated-failure` holds `hits` unrelated runs of `total` PR runs that reached a verdict (`success` or `failure`); `open-items` holds the count in `total`; `idle-items` holds `hits` idle items of `total` open items.
- A PR run is unrelated when it failed and the default branch failed a run of the same workflow on the same UTC day. A second measurement of the night replaces the first.

Built in docketship#408 (the four sourced scores, written by the nightly status review through `src/core/audit-sources.ts` and `packages/hub/src/audit-sources.ts`, after the #407 scores):

- Columns: `cloud-cost` holds the month-to-date dollars as whole cents in `total`; `tool-wait` holds milliseconds waited in `sumMs` over `total` finished tool calls, and a later run of the same UTC day adds to the day's row; `eval-pass` holds `hits` passed trials of `total` conclusive trials across the night's cases; `slop-matches` holds the catalog matches plus knip findings in `total`.
- `cloud-cost`: a registry entry's `cloud_profile` (an AWS CLI profile name) selects the account. The hub runs `aws ce get-cost-and-usage --profile <profile>` for the month so far. An entry with no `cloud_profile` gets no row; a failed read writes no row and names the repo in the hub log.
- `tool-wait`: the hub reads Claude Code transcripts under `~/.claude/projects` and each swapped account's `projects` on its own machine, including `subagents/` files. A per-file cursor (a scorecard fact) holds the byte offset read and the tool calls still open, so a run over unchanged files reads nothing and a call opened in one run is paired with its answer in the next. A file is credited to the registry repo whose checkout holds its `cwd` (the checkout, its `.worktrees/`, or `.t3/worktrees/<checkout name>/`). Waits on `AskUserQuestion`, `Agent`, `Task`, `ExitPlanMode` and `ScheduleWakeup` are not tool waits. A file untouched for 7 days that no earlier run saw is not read.
- `eval-pass`: the status review passes its eval night to the measurement; the row goes to each registry repo whose checkout holds `evals/run.ts`. A night with no score writes no row.
- `slop-matches`: one `rg --count-matches` over the checkout with the patterns of `SLOP_CATALOG` (`src/core/audit-sources.ts`) in TypeScript and JavaScript files outside tests, `node_modules`, `dist` and `.worktrees`, plus `pnpm exec knip --reporter json` where the checkout configures knip. A checkout that is not on the hub machine gets no row.

## Drift and launch

- Baseline: the median of the score's previous 30 days. A score with fewer than 14 days of rows has no baseline and launches nothing.
- Band: per metric in config, default 20% worse than baseline, with a per-metric minimum absolute change (for example 30 s for `ci-median`) so a small score cannot drift on noise.
- Trigger: worse than baseline by more than the band on three consecutive nights.
- Launch: the hub starts one audit thread for that audit and repo, using the audit's brief template, with the trigger numbers filled in.
- Limits, checked in order. A failed check skips the launch and leaves the trigger armed for the next night:
  1. no live thread or open PR for the same audit on the same repo;
  2. at most one launch of the same audit on the same repo per 7 days;
  3. at most 2 audit launches per night across the workspace;
  4. the agent machine's 1-minute load under the readiness threshold.
- Every launch and every skipped launch is a scorecard drill-down event naming the trigger numbers.

Built in docketship#409:

- `src/core/audit-drift.ts` (pure) decides drift and the limit that stops a launch; `packages/hub/src/audit-launch.ts` runs after the nightly review writes the scores and launches through `auditThread` (`row-launch-verbs.ts`), in the drifted repo, on branch `audit/<audit>-<yyyymmdd>-<repo slug>`.
- The baseline is the median of the 30 days before the oldest of the three nights, so the nights under test do not move it. A night with no row breaks the run of three.
- Two metrics of one audit that drift together (`ci-median`, `ci-unrelated-failure`) launch the audit once, with both triggers in the brief.
- Live work is a thread not settled, archived or deleted, or an open PR, on a branch that starts `audit/<audit>-` and ends with the repo's slug. The load limit is the load gate's own limit for the default machine (`loadHoldOf`), and a machine with no load reading is not held.
- Each night's outcome is one row of `scorecard_audit_event` (repo, day, audit): a launch with its thread id, or a skip naming the limit (`live-work`, `weekly-cap`, `nightly-cap`, `load`). `GET /api/scorecard?repo=&events=true` answers them as `auditEvents`. A launch stands for the night: a rerun writes nothing over it. A launch that throws writes no event, so the next run tries again.
- Bands are config keys `audits.bands.<metric>` (`docs/configuration.md`). Templates: `tests-and-ci` and `stale-items`; #408 adds the other four with their metrics. The `stale-items` thread reports and parks a close decision; it closes nothing.

## Brief templates

Audit briefs ship in `src/templates/audits/<audit>.md`, with the house rules any docketship thread follows. A workspace can add private rules (cloud profiles to avoid, machine names, history paths) in `~/.config/docketship/audits/rules.md`, which the hub appends to every audit brief. Product templates carry no private names.

## Left to the builder

- How `ci-unrelated-failure` decides a failed check is unrelated to the diff: decided in #407 (the same workflow failing on the default branch that day); path ownership of the check stays open.
- Where the slop pattern catalog lives and its format: decided in #408 (a typed list in `src/core/audit-sources.ts`; a repo adds no patterns).
- How `tool-wait` reaches the hub from each agent machine: #408 reads the hub machine's own transcripts only; a transcript on another agent machine stays open (the agent link already reports machine facts), as does Codex transcripts' format.
- The scorecard page layout for gauges and the drift marker; that is a design choice for the owner on a design-forks page.

## Approaches

1. **Hub scorecard metrics, measured by the nightly review, launched by hub automation (chosen).** Reuses the scorecard store, its page and drill-down, the nightly review's schedule, the hub's thread launch, and the readiness load check.
2. **A standalone script on one machine** writing its own file and launching threads through T3. Faster to build, but a second store, no page, and nothing for a second machine.
3. **A scheduled GitHub Actions workflow per repo.** Covers CI and items, but cannot read agent transcripts or launch local threads.
