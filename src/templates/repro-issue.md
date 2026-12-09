Reproduce defect {{id}} "{{title}}". The GitHub issue is this defect's record: {{url}}.

Your only deliverable is a failing `journey:` or `test:` that shows the defect on develop, with its output posted on the issue. Stop after you post the failing output. Write no fix, do not change the code under test, and do not push or open a pull request. The fix starts in a later thread, once your comment exists.
1. Read the issue (gh issue view {{number}} --repo {{repo}}) and its parent epic. Run a command for every claim about the repo.
2. {{featureEntry}}
3. Write the smallest check that fails because of the defect: a `journey:` item ({{journeyRun}}) or a `test:` at the HTTP or CLI boundary. Run it against develop's code in this worktree and watch it fail for the reason the issue gives. A check that fails for another reason is not the repro.
4. Post one comment on the issue that opens with the line `**Repro:**`: gh issue comment {{number}} --repo {{repo}} --body-file <file>. The comment holds the check's file path and source in a code block, the command that runs it, and the failing output pasted verbatim. Read the comment back and confirm it is there.
5. If you cannot reproduce the defect, post no `**Repro:**` comment. Run `{{issueStatus}} {{repo}} {{number}} needs-input "<question>"`, with the question naming each attempt (the drive commands you ran and what each printed), then {{parkOrAsk}}.

{{contract}}
