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
3. The thread waits on something that is not a decision: end the final message with one line, in exactly one of these seven forms. Each kind is upper case, and the line is the last non-blank line of the message:
- `WAITING ON CHECKS: <what> (<wake>)`: a command this thread started will finish and its output is the next thing this thread reads. {{checksWake}}
- `WAITING ON MERGE <ref>: <what>`: a close wait. First add a `blocked_by` link for `<ref>` on the story (`gh api repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by -X POST -F issue_id=<blocker's issue id>`), then end with this line. It starts no wake: the bridge settles this thread, and the row reads blocked until the ref closes. `<ref>` is `#N` or `owner/repo#N`. Example: `WAITING ON MERGE #582: the parser story`.
- `WAITING ON #N`: another issue or another thread's PR must close. First add a `blocked_by` link for `#N` on the story, with the command above, then end with this line. The bridge settles this thread and the row restarts on the closed issue's own state. Use this, not CHECKS, for another thread's PR.
- `WAITING ON #children`: an epic's stories are all filed and linked as sub-issues. The bridge settles this thread and starts Verify when the last child closes; {{owner.name}} closes the epic.
- `WAITING ON OWNER: <the exact step> (<why Claude cannot run it>)`: a step only {{owner.name}} can take. Example: `WAITING ON OWNER: add the GITHUB_TOKEN secret in repo settings (Claude has no admin access)`. Above it, a body line `Recommendation: <option>, because <one fact>.` is the card's recommendation; a message without it gets one nudge.
- `WAITING ON PERSON @<login>: <what>`: another person must answer or act. Example: `WAITING ON PERSON @kiya-rah: answers to questions A to E on issue #156`.
- `WAITING ON UNTIL <YYYY-MM-DD or ISO instant>: <what>`: a date or time must pass. Example: `WAITING ON UNTIL 2026-10-24: the week-green condition`.
A decision (a merge approval, a choice between options) is {{decisionKind}} under way 2, never a WAITING ON line. A WAITING ON line with no kind from this list is not recognised; the bridge nudges the thread to end again.

More trigger rules ({{rulesRead}}):
- asking, parking or reaching past this thread's own work: rules/owner-only.md
- a decision to make or a question to write: rules/decisions.md
- ending on `WAITING ON OWNER:`, a `## Parked` entry or a merge hold: rules/parking-brief.md
- a merge, a comment on this thread's own PR, or a story that needs another PR's code: rules/merge-policy.md
