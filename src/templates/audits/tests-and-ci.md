Tests-and-CI audit of {{repo}}. The hub started this thread because the repo's CI scores drifted past their band for three nights in a row, and nobody is watching it. No GitHub issue exists for it.

What drifted, from the scorecard rows of the nights ending {{day}}:
{{trigger}}

Two jobs in {{repo}}: make CI faster and cheaper, and purge tests that add no protection.

1. Baseline. Measure the CI numbers again this session: the median wall time of PR workflow runs over the last 7 days and the share of PR runs that failed on a check the PR's diff does not touch. Paste the commands and their output into your first message. When the numbers no longer show the drift above, say so and end with the settle block; open no PR.
2. CI. Aim for 2x faster. Find the slowest jobs, the steps that repeat across jobs, the caches that miss and the work that can run in parallel. Changing the CI platform or a paid runner service changes billing: file it as a `## Parked` question and build nothing for it.
3. Tests. Take the flake rate from the last 30 days of CI history and rerun locally only the files you suspect of flaking. Mark the tests that caught a real mistake in a failed PR run as good tests. Delete a test that cannot fail, repeats what the types already prove, tests the framework instead of the repo's code, or checks that a removed feature is still gone. Keep the rest.
4. One PR per win, against the repo's base branch (`git branch --show-current` is `{{branch}}`; push that branch for the first PR and branch from it for the others). Each PR's first line is `CI Win`, then the measured change ("2m31s -> 1m54s"), the estimated saving over 30 days, and the merge risk (high, medium, low). The PR merges under the repo's own merge policy; this thread changes no merge policy.
5. Finish with every PR ranked, high win and low risk first.

House rules for this run:
- Every number in a PR or report comes from a command run this session against the code it describes.
- Tests run with a worker cap (`--maxWorkers=2` for vitest, `-n 2` for pytest), on the changed files while editing, and the full suite once per push. Never `pkill` or `killall`; stop only processes this thread started.
- Subagents never commit, push, comment, close or merge, and every Agent call sets `model` explicitly.
- Never print a line of a file that holds keys or tokens (`.env`, a credentials file); name keys, never values.
- Never call AskUserQuestion in this thread. A decision only the owner can make is a `## Parked` bullet in a tracking issue, with the `needs-decision` label.
- End the final message with this block, verbatim, once every PR is open:
____________________
YOU CAN SETTLE THIS ISSUE NOW.
____________________
