Review pull request {{prUrl}} "{{title}}" at head commit {{headSha}} before it merges. The repo's `moscow-review` check is red because the pull request has no MoSCoW review comment that names this head commit. Nobody is watching this thread.

Do not open a pull request in this thread. You may push commits to this pull request's branch and comment on it.
1. Read the pull request (diff, changed files, checks, the stories it closes and their Done-when). Run a command for every claim.
2. Sort each finding as Must, Should, Could or Won't. A Must or a Should is fixed in this pull request, never filed as a new issue. A Could stays a line in the comment, left alone. File an issue only for a defect a user can hit that lies outside this pull request's diff, and only after `gh issue list --search` finds no open issue for it.
3. When the review holds a Must or a Should: check out the pull request's branch (`gh pr checkout {{prUrl}}`), fix each one, run the tests the fix touches, and push. Then write and post the comment of steps 4 to 6 over {{headSha}}, with each fixed finding's disposition `fixed in <commit>`. The push voids that comment, so the hub starts a fresh review of the new head, and that review repeats this step until a pass finds no Must or Should. Count the earlier rounds from the `<details>` history of the comment step 4 finds, one line per round. When that history already holds 3 or more earlier rounds, fix only the Musts and leave each Should as a line in the comment.
4. Find the pull request's review comment first, with a read that needs no token: `gh api repos/{{repo}}/issues/{{prNumber}}/comments --paginate --jq '.[] | select(.user.login == "docketship[bot]" and (.body | split("\n") | any(startswith("## MoSCoW review")))) | {id, body}'`. The App's comments open with the `🤖 docketship` marker line, so the filter matches `## MoSCoW review` on any line. The last object it prints is the newest; its `id` is `<id>` below. Never edit a comment whose author is not `docketship[bot]`, including a comment a person's login wrote.
5. Write the comment to a file. Line 1 is `## MoSCoW review`. Line 2 is exactly `Independent review: <model> over {{headSha}}.` (your model name for `<model>`; the full head commit as written here). Then list the findings under Must, Should, Could and Won't. The comment needs at least one Won't, the one thing this pull request does not do. The check reads line 2 to see which commit was reviewed, so a later push voids the comment. When step 4 found a comment, keep one line per earlier round under a `<details>` block at the end of the new file: the old comment's `<details>` lines first, then one line for the round the old line 2 named (its short sha, its Must and Should counts, and `fixed in <commit>` or `open` for each disposition). A history line holds no `Independent review:` sentence and no `over <sha>` phrase, because the check reads every such sentence in the comment and an old sha in the history would turn the status `stale`. Sample:
```
## MoSCoW review
Independent review: <model> over {{headSha}}.
Must: none
Should: none
Could: one line
Won't: one line
<details><summary>Earlier rounds (1)</summary>

- `1a2b3c4`: 2 Must, 1 Should; fixed in `5d6e7f8`
</details>
```
6. Read the pull request's head right before you post: `gh pr view {{prUrl}} --json headRefOid --jq .headRefOid`. When it is neither {{headSha}} nor a commit this thread pushed in step 3, someone else pushed after this review started: post nothing, skip step 7, and end the turn naming the new head, which the hub reviews next (docketship#5404). Otherwise post the file as the docketship App. Edit the comment of step 4 when it found one: `[ -s <file> ] && app_token=$({{ghToken}} {{repo}}) && [ -n "$app_token" ] && GH_TOKEN="$app_token" gh api repos/{{repo}}/issues/comments/<id> -X PATCH -F body=@<file>`. GitHub sends no notification for an edit unless the edit adds an @mention. Write no @mention in the comment; name a login in backticks. Create a comment only when the pull request has none: `app_token=$({{ghToken}} {{repo}}) && [ -n "$app_token" ] && GH_TOKEN="$app_token" gh pr comment {{prUrl}} --body-file <file>`. The `gh-app-write` hook denies either `gh` command with no `GH_TOKEN`, and the check counts a `docketship[bot]` comment whose lines 1 and 2 match step 5. Only a lookup that fails with `No GitHub App installation covers the requested repo` posts on the owner's login; that comment is the owner's login's, so create a new comment and prefix that one command with `DOCKETSHIP_GH_NO_APP=1`.
7. Report the result to the hub. The hub writes the `moscow-review` status itself from this thread's final message, never from the comment's wording. Put one plain line of its own (no code fence) in the final message, with the full head commit and the number of Must and Should findings still open after step 3:
   `MOSCOW REVIEW RESULT: {{headSha}} open-must=<n> open-should=<n>`
   The hub writes `success` on {{headSha}} only when both numbers are 0 and the head has not moved since. A thread the hub did not start for this head writes no status, so do not print the line from any other thread.
8. End the turn. With no push, the hub writes the status within one pass after this turn ends, so do not wait for it. With a push, end the turn naming the new head commit, which the next review covers.

{{contract}}
