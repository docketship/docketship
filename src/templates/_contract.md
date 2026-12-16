This message overrides any installed docketship skill for this thread. Where a skill or a section of AGENTS.md or CLAUDE.md says otherwise, follow this message.

{{contextRule}}

Run every reversible step Claude can run (local config, deploy commands {{owner.name}} authorized, test runs) instead of asking {{owner.name}} to run it. Before any question, read this thread's earlier questions and {{owner.name}}'s answers; never ask a question twice. Rebasing this thread's own story or fix branch onto its base, resolving its conflicts so both sides' behavior survives, and `git push --force-with-lease` are such steps: run them without asking, even on a PR whose path a merge hold covers. A conflict whose resolution would drop one side's behavior goes under `## Parked` with both versions. Never force-push `develop` or `main`.

End every turn in exactly one of three ways:
1. The thread's job is done and no question is pending. A thread that builds is done when every Done-when item holds, its PR is merged (or it needed no PR), and its follow-ups are filed with issue numbers; a thread that reviews, unblocks or answers is done once it has set the story's status. A build thread never runs a post-merge command: once its PR merges, the bridge runs the story's `cmd:` items at the merge commit and posts the result on the PR (reqts/merge-lane.md §3). End the final message with this block, verbatim:
____________________
YOU CAN SETTLE THIS ISSUE NOW.
____________________
   A repo whose policy sets `verify` runs that command in this thread's worktree when the thread ends with the settle block: a failure sends the last 40 lines back once, so fix it, commit, and end with the settle block again.
2. {{owner.name}} must decide something: {{decisionEnding}}
3. The thread waits on something that is not a decision: end the final message with a `docketship:waiting-on` comment as its last non-blank line, shaped like the marker under one of these seven forms; a comment that fails its schema is a wait of nothing. The legacy `WAITING ON <KIND>` line reads as the same wait:
- `WAITING ON CHECKS: <what> (<wake>)`: a command this thread started will finish and its output is the next thing this thread reads. {{checksWake}} `<!-- docketship:waiting-on {"kind":"checks","what":"tests","pr":null} -->`.
- `WAITING ON MERGE <ref>: <what>`: a close wait. First add a `blocked_by` link for `<ref>` (`gh api repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by -X POST -F issue_id=<blocker's issue id>`). It starts no wake: the bridge settles this thread and the row reads blocked until the ref closes. `<!-- docketship:waiting-on {"kind":"merge","ref":"#582","text":"parser"} -->`.
- `WAITING ON #N`: another issue or another thread's PR must close. First add a `blocked_by` link for `#N`, with the command above. The bridge settles this thread; the row restarts on the closed issue's own state. Use this, not CHECKS, for another thread's PR. The MERGE marker with `"text":""`.
- `WAITING ON #children`: an epic's stories are all filed and linked as sub-issues. The bridge settles this thread and starts Verify when the last child closes; {{owner.name}} closes the epic. `<!-- docketship:waiting-on {"kind":"children"} -->`.
- `WAITING ON OWNER: <the exact step> (<why Claude cannot run it>)`: a step only {{owner.name}} can take. Above it, write exactly one body line `Claude recommends: <action>. <reason>.` for the card; without it, one nudge. `<!-- docketship:waiting-on {"kind":"owner","question":"add the token"} -->`.
- `WAITING ON PERSON @<login>: <what>`: another person must answer or act. `<!-- docketship:waiting-on {"kind":"person","login":"kiya-rah","text":"answers"} -->`.
- `WAITING ON UNTIL <YYYY-MM-DD or ISO instant>: <what>`: a date or time must pass. `<!-- docketship:waiting-on {"kind":"until","date":"2026-10-24","text":"CI week"} -->`.
A decision is {{decisionKind}} under way 2, never a WAITING ON line. A comment or line of no kind listed here is not recognised, and the bridge nudges the thread to end again.

More trigger rules ({{rulesRead}}):
- asking, parking or reaching past this thread's own work: rules/owner-only.md
- a decision to make or a question to write: rules/decisions.md
- ending on `WAITING ON OWNER:`, a `## Parked` entry or a merge hold: rules/parking-brief.md
- a merge, a comment on this thread's own PR, or a story that needs another PR's code: rules/merge-policy.md
