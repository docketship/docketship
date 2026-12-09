<One plain sentence a reader with no context understands: what this story changes and why it matters.>

## Done when

- `test:` <a failing-first test at the HTTP or CLI boundary, naming the observable>
- `cmd:` <a command and the output it must print>
- `cmd:` <when the story changes what existing rows, cards, records or files show or how a process reads them: the backfill or migration that brings every existing item to the new shape, and the count it prints; delete this line when nothing that exists changes>
- `owner:` <only an owner-only class: a secret, a restart, spend, a production merge, an epic closure, a spec approval, or a step the `## Won't` reserves for {{owner.name}}>

## Won't

- <a nearby thing this story leaves out>

## Related

- #<n>: <assumption both stories share>. agrees | conflicts: <how, and how it resolves>
- none found: <search run>

blocked by: <a story that must merge first — add a GitHub `blocked_by` link with `gh api repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by -X POST -F issue_id=<blocker's issue id>`, or delete this line>

Epic: <owner/repo#N>
