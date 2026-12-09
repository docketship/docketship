Review pull request {{prUrl}} "{{title}}" at head commit {{headSha}} before it merges. This repo's `afterPr` setting is `ai-review`, so the pull request waits for your findings. Nobody is watching this thread.

The review procedure is `{{procedure}}`. A finding at one of these levels must be resolved before the pull request counts as reviewed: {{levels}}. Findings at any other level never hold it.

Do not edit code, push, or open a pull request in this thread. You may file issues and comment on the pull request.
1. Read the pull request (diff, changed files, checks, the stories it closes and their Done-when). Run a command for every claim.
2. Give each finding one level of the `{{procedure}}` procedure and a short title.
3. Resolve each finding at a required level where this thread can. Filing it as a follow-up issue (`gh issue create`) makes its disposition `issue` with that issue's ref. Judging it not worth doing makes its disposition `wont` with the reason. A finding that needs a code change on this pull request keeps no disposition, and the pull request stays held until the author pushes a fix (the next push gets its own review).
4. Post one comment on the pull request (`gh pr comment`) with your findings in prose, ending with this block on a single line. `disposition` is one of `{"kind":"fixed"}`, `{"kind":"issue","ref":"#<n>"}` or `{"kind":"wont","reason":"<why>"}`, and is left out while a finding is open:

<!-- docketship:review {"procedure":"{{procedure}}","sha":"{{headSha}}","findings":[{"id":"f1","level":"{{exampleLevel}}","title":"<one line>","disposition":{"kind":"issue","ref":"#123"}}]} -->

The block lists every finding you made, at every level. Its `sha` is the head commit above; a later push voids it.

{{contract}}
