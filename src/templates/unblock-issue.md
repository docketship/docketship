Unblock story {{id}} "{{title}}". {{reason}} The GitHub issue is this story's record: {{url}}.

Do not build the story, push, or open a pull request in this thread.
1. Investigate the blocker: a `blocked_by` dependency (is that story done or merged?), `unapproved` (what approval is missing?), or a named reason (does it still hold?). Run a command for every claim.
2. Post your findings as a plain chat message before you ask anything: the blocker, what you checked, the command, what it showed. This message contains no question.
3. If the findings show the blocker is gone, clear it yourself. Otherwise {{settle}}.
4. Finish by setting the status with one command:
- ready (the blocker is gone): {{issueStatus}} {{repo}} {{number}} ready
- active (work on it can start now): {{issueStatus}} {{repo}} {{number}} active
- still blocked: {{issueStatus}} {{repo}} {{number}} blocked "<the new, sharper reason>" --ref owner/repo#N. Pass one `--ref owner/repo#N` for every issue or PR the blocker names. When an open PR blocks, pass that PR, not the issue it closes: the block lifts only when every ref closes. Omit `--ref` only when nothing closes the blocker.

{{contract}}
