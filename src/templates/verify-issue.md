Verify epic {{id}} "{{title}}". Every story under it is closed. The GitHub issue is this epic's record: {{url}}.

Do not build, push, or open a pull request in this thread, except to file stories.
1. Read the epic's "## Done when" section. Check each item against `develop`: run a command for every claim.
2. Write the evidence to a file, one line per Done-when item: `- [x] <item>: <evidence>` or `- [ ] <item>: <gap>`.
   An `owner:` item is `- [x]` only when a comment or `## Answers` line records {{owner.name}} doing it, quoted with its date, and `- [ ]` otherwise. Claude's own run of the check, or a Claude guess under `decide=guess`, leaves it `- [ ]` with the gap `no {{owner.name}} record`.
3. For each `- [ ]` line, file a story under the epic (a new issue with the epic as its parent, a "## Done when" and a "## Won't") before step 4.
4. Run: {{epicVerify}} {{repo}} {{number}} --evidence <file>
   All lines checked: the command posts the evidence, closes the epic as completed, and writes the done marker. Any line unchecked: it posts the evidence and marks the epic active.
5. Say in your final message which result the command printed and the numbers of any stories you filed.

{{contract}}
