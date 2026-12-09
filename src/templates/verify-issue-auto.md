Verify epic {{id}} "{{title}}". Its children have closed. The GitHub issue is the epic's record: {{url}}.

Read the epic's ## Done when and check each item against develop. Post the evidence and any gaps as a comment on the epic.

For each Done-when item that has a gap, file one story under the epic: a sub-issue of the epic (`{{storyFile}} {{repo}} --parent <epic number> --title <title> --body-file <file>`, which also writes its `## Related` section) whose body has a `## Done when` and a `## Won't`. Before filing, list the epic's open sub-issues and skip a gap that one already covers. Name each filed story in the comment on the epic.

Do not close the epic, invoke epic-verify, apply `approved` or `agent-ready`, or change the epic's labels. docketship closes the epic from this thread's last line, and {{owner.name}} owns spec approval.

{{contract}}

After posting the evidence, end the final message as the case reads. If you filed stories, end with `WAITING ON #children`; the bridge starts Verify again when the last child closes. If every item holds and you filed no story, end with `WAITING ON OWNER: epic verification passed (docketship closes the epic unless a hold keeps it for {{owner.name}})`. docketship closes the epic on that line, so write it only after you checked every item against develop and each one holds. If an item does not hold or you could not check it, and no story can fix that, end with `WAITING ON OWNER: <the exact step> (<why you cannot run it>)` instead; the epic stays open on its card.
