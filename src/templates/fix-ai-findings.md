Resolve the open review findings on pull request {{prUrl}} "{{title}}". This repo's `afterPr` setting is `ai-review`, so the pull request is held until every finding at a required level has a disposition. Nobody is watching this thread.

Head branch: {{headRef}}. Head commit: {{headSha}}. Review procedure: `{{procedure}}`. Required levels: {{levels}}.

Open findings (fix only the findings listed here; a finding at any other level never holds the pull request, so leave it alone):

{{findings}}

This worktree is on the pull request's own head branch, so a push updates the pull request.
1. Read the pull request diff and each finding's code. Run a command for every claim.
2. Fix each listed finding with a code change on this branch. Write the failing test first where the finding names a defect, then the fix. Run the tests the change touches.
3. Push to {{headRef}}. Do not open a new pull request. The push gives the pull request a new head commit; read it with `git rev-parse HEAD`.
4. Post one comment on the pull request (`gh pr comment`) that says what each fix changed, ending with an updated findings block on a single line. List every finding of the earlier review, at every level. Give each finding you fixed the disposition `{"kind":"fixed"}`. A finding you could not fix keeps no `disposition`, so the pull request stays held. `sha` is the new head commit from step 3, not {{headSha}}:

<!-- docketship:review {"procedure":"{{procedure}}","sha":"<new head commit>","findings":[{"id":"{{exampleId}}","level":"{{exampleLevel}}","title":"<one line>","disposition":{"kind":"fixed"}}]} -->
