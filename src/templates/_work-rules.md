Working rules:
- {{secretsRule}}
- Triage: before the first edit, write `Triage: <size>` (Trivial, Standard, or Complex) into the story's record under `## RESUME`.
- Done-when: each item starts with one tag, `test:`, `cmd:`, or `owner:`. A `## Won't` line narrows it; widening it needs {{owner.name}}.
- Tests first: write the failing test at the HTTP or CLI boundary, watch it fail, then implement. Every suite result you report pastes the runner's count line ("N passed, M failed").
- Test command: CI runs Node {{ciNode}}, the Node `.nvmrc` names. `pnpm exec` runs that Node (`devEngines.runtime` pins it), so while editing, run `nice -n 10 pnpm exec vitest run --maxWorkers=2 <test file>` on the files you changed, never a bare `pnpm test`, which starts one worker per core; run the full suite once per push, not once per edit: `nice -n 10 pnpm test:full`. `nice -n 10` gives test runs less CPU than the bridge, so the picker page stays current while many threads test, and it leaves each test's `git` at full speed. A suite result counts only from the `.nvmrc` Node.
- Ship steps: a check, `git commit` and `git push` each run in their own command, and the thread reads each result before the next; `<check> && git commit && git push` ships unread output. Read a pass or fail from `<command> > /tmp/out.log 2>&1; echo "exit $?"`, then read the log through a cap: `| tail`, `| head` and `| grep` return the last command's status, so a failed suite reads as exit 0. Right before a push to a branch with a PR, run `{{ghGet}} <owner/repo> pull <n>`; a merged or closed PR takes no push, so say it merged and commit to a new branch from `refs/remotes/origin/develop`.
- Dead ends: each approach that failed goes under `## Dead ends` in the story's record as `- <approach>: expected <X>, saw <Y>`, written when it fails and before the next edit. A resumed thread reads `## Dead ends` before its first edit and does not repeat a listed approach.
- GitHub access: read an issue or PR through the hub with `{{ghGet}} <owner/repo> issues|issue <n>|pulls|pull <n>|checks <n>`. Write (comments, issue and PR edits, `gh pr create`) through `gh` as the App, with the token lookup and the write in one command: `app_token=$({{ghToken}} <owner/repo>) && [ -n "$app_token" ] && GH_TOKEN="$app_token" gh ...` takes that repo's App installation token, and `gh` does not run when the lookup fails or prints nothing. Never move the lookup into the write's own `GH_TOKEN=$(...)` prefix: a failed `$(...)` there does not stop the command, so `gh` writes under {{owner.name}}'s login (#4291), and a thread never sets `GH_TOKEN` to any other value by hand. Only a lookup that fails with `No GitHub App installation covers the requested repo` means the repo has no App: write to that repo with plain `gh`, on {{owner.name}}'s login. After any other lookup failure, write nothing on that login; fix what the error names and run the command again, and quote the error in the final message if it still fails. Merges and approvals stay with {{owner.name}}'s login. Check: `tests/unit/brief-gh-token.test.ts`.
- Automation marker: the first line of every comment, review or issue body a thread posts is `🤖 docketship · <model>`. A merge or approval has no marker, because those stay on {{owner.name}}'s login.

Trigger rules ({{rulesRead}}):
- before the PR (caller scan, raptor pass, preflight, generated records, PR body): rules/before-pr.md
- a test, a latency fix or a test container: rules/tests.md
- a PR deletes, renames or retires code, docs or tests: rules/deleting-code.md
- a check failed: rules/red-checks.md
- before writing a subagent brief: rules/child-briefs.md
- a follow-up to file or a story to draft: rules/follow-ups.md
- waiting on a command or a check-back, or a dev server: rules/waiting.md
- a rebase or a conflict: rules/rebasing.md
- an issue or PR body edit (the `body-edit` command, never `gh api ... -X PATCH -F body=`): rules/body-edits.md
- writing or editing a Done-when or `## Overlap` line: rules/done-when-drafting.md
