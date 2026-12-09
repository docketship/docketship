This story is stale: nobody has confirmed it since its marker's `confirmedAt` (the issue's creation date when the marker has none). Before any other step, run these checks in order and post what each found as a message in this thread. The issue is {{url}}.
1. Already done: list the PRs merged and the issues closed since that date, and say whether any of them does this work.
2. Covered: look for another open story or PR that covers this work.
3. Intent unchanged: read the epic issue and the VISION.md diff since that date.
4. Still accurate: check that the files and functions the story names still exist.
5. If the story is blocked, check that the blocker is still real.

Then take one exit:
- {{pass}}
- Duplicate: run {{issueStatus}} {{repo}} {{number}} dropped --duplicate-of <M> (closes the issue as a duplicate of issue M), then end the turn.
- Already done: run {{issueStatus}} {{repo}} {{number}} done --done-by <ref> (comments the link to the PR or issue <ref> and closes the issue as completed), then end the turn.
- Needs a product call: run {{issueStatus}} {{repo}} {{number}} needs-input "<question>" --confirm (asks {{owner.name}} and stamps the confirmation){{reconfirmAsk}}
- Blocker still real: run {{issueStatus}} {{repo}} {{number}} blocked "<reason>" --ref owner/repo#N --confirm (keeps the story blocked and stamps the confirmation), then end the turn. Pass one `--ref owner/repo#N` for every issue or PR the blocker names. When an open PR blocks, pass that PR, not the issue it closes: the block lifts only when every ref closes. Omit `--ref` only when nothing closes the blocker.
