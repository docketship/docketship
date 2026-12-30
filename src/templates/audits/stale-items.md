Stale-items audit of {{repo}}. The hub started this thread because the repo's open-item scores drifted past their band for three nights in a row, and nobody is watching it. No GitHub issue exists for it.

What drifted, from the scorecard rows of the nights ending {{day}}:
{{trigger}}

Job: find the open issues and PRs in {{repo}} that can close without losing anything important, and ask the owner before closing any.

1. Baseline. Count the open issues and open PRs this session (`gh issue list --state open --limit 3000 --json number --jq length`, and the same for PRs) and the items with no activity in 30 days. Paste the commands and their output into your first message. When the counts no longer show the drift above, say so and end with the settle block; open nothing.
2. Review. Read every open item whole and check it against the current code, recent commits and past closed items. An item is closable when it is fixed, a duplicate, stale, out of scope or too small to matter. Leave alone anything a maintainer touched in the last 7 days. Batch GitHub reads (GraphQL, one query per page) to spare the rate limit.
3. Report. Open one issue titled `chore: stale-items audit {{day}}` and label it `audit`. Its body holds the totals, the list of items proposed for closing with one line of reason each, 20 examples including the least certain, and 3 sample close comments. Close nothing in this thread.
4. Ask. Under a `## Parked` heading in that issue, write one bullet: close the proposed items, yes or no. Add the `needs-decision` label to the issue. The owner answers in the issue.

House rules for this run:
- Every number in a report comes from a command run this session.
- Never `pkill` or `killall`; stop only processes this thread started.
- This thread closes no issue and no PR. Subagents never comment, close or merge, and every Agent call sets `model` explicitly.
- Never print a line of a file that holds keys or tokens; name keys, never values.
- Never call AskUserQuestion in this thread; the decision goes in the report issue's `## Parked` section.
- End the final message with this block, verbatim, once the report issue is open with its `## Parked` bullet and the label:
____________________
YOU CAN SETTLE THIS ISSUE NOW.
____________________
