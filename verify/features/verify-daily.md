# Daily verification pass

`docketship verify-daily [<owner/repo>]` drives every feature in this map on the `develop` head and sorts each feature into `pass`, `drift`, `harness` or `regression`. `audit-daily` reads the last run into the digest on #900.

## Covers

- subcommands: verify-daily

## Sub-features

- `verify-daily <owner/repo> --dry-run` prints one `<feature>: <verdict> (<detail>)` line per feature file and files nothing.
- `verify-daily <owner/repo> [--epic <N>]` also files one issue per `regression` feature (label `verify-daily`, parent epic `<N>`) and writes the run to `<config dir>/verify-daily/<owner>__<repo>.json`.
- `verify-daily` with no `<owner/repo>` takes its repos from the registry: it drives every entry that tracks a GitHub repo, one after another, prefixes each line with its repo and exits 1 if any repo failed to drive. `--epic` and `--ref` need the operand.
- A registry repo whose checkout has neither `src/core/action-spec.ts` nor `scripts/flux-ctl` prints one `<owner/repo> has no feature map` line, files nothing, writes an empty record and exits 0.
- `--ref <git ref>` drives that ref instead of `origin/develop` (no fetch), to check a branch before it merges.
- The four verdicts: `pass` (every journey holds), `drift` (the file covers an action or subcommand the code no longer has, or a Journeys bullet is outside the grammar), `harness` (the driver could not read the page, or the file has no journey), `regression` (the map and driver are fine and a journey check fails).
- `audit-daily` adds two measures to the digest: "mapped features failing on develop" (target 0, from the last run) and "fix: PRs within 7 days of the story they fix" (escaped defects).

## How to get to it (user's view)

An agent or a launchd job runs it in a terminal. The picker page has no button for it.

## Driving it with `docketship drive`

The command runs `sandbox up`, `drive snapshot` and `sandbox down` itself on a scratch worktree of `origin/develop`. A script reads its stdout and exit code:

```sh
docketship verify-daily docketship/docketship --dry-run
```

## Journeys

- rows-render: rows >= 1

## End state

`--dry-run` exits 0 and prints one line per feature file under `verify/features/`, each with one of `pass`, `drift`, `harness` or `regression`. A run without `--dry-run` also prints `filed #N for <feature>` or `open #N for <feature>` for each regression.

## Gotchas

- The run builds `origin/develop` in a temp worktree (`pnpm install --frozen-lockfile`, `pnpm build`), so a cold run takes minutes and needs Chromium (`pnpm exec playwright-core install chromium`).
- The `docketship-update` job runs that Chromium install (with `PLAYWRIGHT_SKIP_BROWSER_GC=1`, so older revisions stay) after every dependency install, so a `playwright-core` bump gets its Chromium without a manual step (#4284).
- A build or sandbox failure marks every feature without drift `harness`, with the failing step in the detail.
- A regression issue carries `<!-- verify-daily:<feature> -->`; a later run finds it by that marker and files no second issue while it is open.
- A record older than 36 hours reads as `unavailable` in the digest, not as a pass.
