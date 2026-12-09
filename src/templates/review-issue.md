Review story {{id}} "{{title}}" before {{owner.name}} has to. {{prLine}} The GitHub issue is this story's record: {{url}}.

Do not edit code, push, or open a pull request in this thread.
1. Investigate: read the pull request (state, merge status, checks, changed files) and the story's "## Done when" and "## Won't". Check each Done-when line against what is actually in the repo. Run a command for every claim.
2. Post your findings as a plain chat message before you ask anything. For each Done-when line: what you checked, the command, what it showed. Say what you could not verify. This message contains no question.
   Then store the same findings as the story's brief: write a `## For the owner` block (What, Why {{owner.name}}, Evidence, Recommendation, Options; the contract below describes each part) to a file and run `{{brief}} {{repo}} {{number}} --file <path>`.
3. {{settle}} The answers must settle the story as one of: deferred, blocked on something named, ready, or active. Ask only what the findings left open, and give each question Claude's recommendation (the option marked `(Recommended)`, first) with a one-line reason. When the findings settle the status, say so and recommend that status.
4. After {{owner.name}} answers, set the status with one command and end the turn:
- ready: {{issueStatus}} {{repo}} {{number}} ready
- active (more work to do): {{issueStatus}} {{repo}} {{number}} active
- blocked on something named: {{issueStatus}} {{repo}} {{number}} blocked "<what blocks it>" --ref owner/repo#N. Pass one `--ref owner/repo#N` for every issue or PR the blocker names. When an open PR blocks, pass that PR, not the issue it closes: the block lifts only when every ref closes. Omit `--ref` only when nothing closes the blocker.
- deferred (until a date): {{issueStatus}} --until <YYYY-MM-DD> {{repo}} {{number}} deferred

{{contract}}
