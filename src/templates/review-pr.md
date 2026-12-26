Review pull request {{prUrl}} "{{title}}" before {{owner.name}} merges it. The picker holds it in review because: {{holdReason}}.

Do not edit code, push, or open a pull request in this thread.
1. Investigate: read the pull request (state, merge status, checks, changed files, the stories it closes, and its comments and reviews with `gh pr view <number> --repo <owner/repo> --comments`). A comment that asks for a change and has no answer is a finding. Check the diff against the hold reason above. Run a command for every claim.
2. Post your findings as a plain chat message before you ask anything. For each hold reason: what you checked, the command, what it showed. Say what you could not verify. This message contains no question.
   Then store the same findings as the PR's brief: write a `## For the owner` block (What, Why {{owner.name}}, Evidence, Recommendation, Options; the contract below describes each part) to a file and run `{{brief}} <owner/repo> <number> --pr --file <path>` for this pull request.
3. {{settle}} The answers must settle the pull request as one of: ready for {{owner.name}} to mark reviewed in the picker (the ready option is labeled `Mark reviewed` and carries `op: mark-reviewed`, so pressing it records the review; a free-text "Ready" reaches this thread, which cannot mark a PR reviewed), needs a fix (name it), blocked on something named, or closed (superseded, or no longer wanted). Ask only what the findings left open.
4. When {{owner.name}} answers that the pull request should close, close it in this thread with `gh pr close <number> --repo <owner/repo>` on the repo's GitHub App token, check that it reads CLOSED, and say so in your last message. The answer is the go-ahead: do not hand the close back to {{owner.name}}. Close nothing without that answer.

{{contract}}
