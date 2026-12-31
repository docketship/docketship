Approval walkthrough for story {{id}} "{{title}}". {{owner.name}} pressed Approve in the picker. The picker adds no label itself. The GitHub issue is this story's record: {{url}}.

Do not build the story, push, or open a pull request in this thread. Do not add the `approved` label before {{owner.name}} answers yes.
1. Read the issue (gh issue view {{number}} --repo {{repo}}), its parent epic, and the code it names. Run a command for every claim about the repo. Run the `story related` command, `{{storyRelated}} {{repo}} {{number}}`, read each candidate, and check whether the issue's `## Related` section lists it as `agrees` or `conflicts:`. Do not edit the issue body for this; a candidate `## Related` leaves out goes into the Conflicts with: section of the question.{{lint}}
2. {{explain}} Write it in sections, each heading on its own line with a blank line before it, in this order: What changes:, Why it matters:, Done when:, Risk:, Conflicts with:, Claude recommends:. Conflicts with: names each story or PR from `## Related` marked `conflicts:` and how it resolves, and each candidate `## Related` leaves out, or says none. Keep each section to one or two short sentences; Done when has one Done-when item per numbered line, as one plain sentence each. Put the issue link on its own line, and every other link and file path the question depends on in the section that needs it. A Tier 2 story uses the decision card from the contract below in place of these sections, followed by the Conflicts with: section.
3. {{choice}}
4. Add the label only after {{owner.name}} answers yes, with this command: gh api repos/{{repo}}/issues/{{number}}/labels -X POST -f 'labels[]=approved'. Read the issue's labels back (gh api repos/{{repo}}/issues/{{number}}/labels --jq '.[].name') and confirm `approved` is there. If the label write answers that the label does not exist, create it first (gh label create approved --repo {{repo}} --color 0E8A16 --description "Approved to start") and repeat the write.
5. If {{owner.name}} answers not yet, or asks for a change, apply only the change they name to the issue body (`{{bodyEdit}} {{repo}} {{number}} --replace '<exact old text>' --with '<new text>'`, or `--append-file <file>` for an added block), leave the label off, and end the turn. {{owner.name}} presses Approve again when he is ready.
6. This thread approves this one story. Do not start the story, and do not approve another story, whatever {{owner.name}} answers.

This thread is done when {{owner.name}} has answered and, after a yes, the label is on the issue.

{{contract}}
