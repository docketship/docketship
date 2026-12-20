# Approvals gate: a reviewer's reply moves the PR to the owner and wakes the story

Status: live

Story: docketship/docketship#306 (epic #80). Applies design principle 0 (`reqts/design-principles.md`): the work starts from one webhook delivery and reads only the PR or issue it names.

## Problem

A gate in `approvals:` holds a PR for named reviewers by label (`when.labels`). When a reviewer answers, nothing changes: the waiting label stays on the PR, `needs-you/fix` stays on the row, and no thread reads the answer. In the consuming repo, seven PRs kept `needs-a` for up to 20 days after review replies.

## Policy field

A gate gains `reviewer_labels`: a map from a login in the gate's `reviewers` to the label in the gate's `when.labels` that waits on that login.

```yaml
approvals:
  - id: domain
    when: { stage: pr, labels: [needs-a, needs-b] }
    reviewers: [reviewer-a, Reviewer-B]
    reviewer_labels: { reviewer-a: needs-a, Reviewer-B: needs-b }
    cleared_by: label:release-ok
```

- Every key names a login in `reviewers` (any case); every value is an entry of `when.labels` (any case). A gate that breaks either rule fails policy validation.
- A gate without `reviewer_labels` behaves as before. The hub maps no login to a label by name.
- `reviewer_labels` is read from the resolved policy (`ApprovalGate.reviewerLabels`), so the workspace layer and the repo file merge as for every other gate field.

## Behavior

A webhook delivery is a reviewer reply when all of these hold:

| Delivery | Condition |
|---|---|
| `pull_request_review` | action `submitted`, state `commented` (any case), PR open |
| `issue_comment` on a PR | action `created`, PR open |
| `issue_comment` on an issue | action `created`, issue open (the label write also needs an open PR that closes it) |

The author must be a `User` (not a bot, not `[bot]`), and the text must carry no docketship marker. A delivery whose reply is older than 15 minutes is a replay and acts on nothing.

For each target PR (the PR itself, or each open PR that closes the issue) the hub reads the PR's labels and the resolved gates. When the author matches (case-insensitively) a `reviewer_labels` login whose label the PR carries:

1. One label write on the PR: add `needs-review`, then remove the reviewer's label. Another reviewer's label on the same PR stays.
2. One wake to the story: the PR's single closing story, or the issue itself for an issue comment. The story's newest thread gets a message carrying the reply's URL (`reply` verb). A story with no thread gets one Answer launch (`answer-with-text`) carrying the same text.

A reply with no matching label (author not in `reviewers`, no `reviewer_labels` entry, or the label already removed) writes nothing and wakes nothing. A second delivery of the same reply id sends nothing: the in-process seen set holds the id, and after a restart the removed label holds the same line.

A wake is skipped when the story's thread has a live run (the thread reads the labels itself) or when the thread was active after the reply.

Both effects run only on the hub that holds the `launch` automation lease.

### A reply from the login a thread waits on

A thread can end `WAITING ON PERSON @<login>` (or report `waitsOn: <login>`), which routes its row to that login. When the author of a reply matches that login (case-insensitively) on the story issue, or on a PR whose single closing issue is the story, the hub wakes the story's newest thread:

1. The thread must have ended: no live run, and its ending (the story's typed report first, then the thread's prose) is a person wait on that login.
2. The thread gets one message carrying the reply's URL (`reply` verb). A story with no thread gets nothing; no thread waits.
3. No label is written, unless the author is also a gate reviewer whose waiting label the PR carries. That case writes the labels as above and sends one message.
4. The same seen set, freshness window, lease, and "active after the reply" rule apply. A second delivery of the same reply id sends nothing.

## Non-goals

- The hub does not clear the gate. `cleared_by` still decides the merge.
- The hub does not judge whether the reply answers every question. The woken thread decides and re-adds the reviewer's label when it asks again.
- A `pull_request_review` of state `approved` or `changes_requested` is not a reply here. `cleared_by: approval` already covers an approval; a changes-requested review already reads `needs-you/fix`.
- A PR that closes no single story gets the label write and no wake.

## Where it lives

- `src/policy/approvals.ts`: `reviewer_labels` in the schema, `reviewerLabels` in `approvalGatesOf`.
- `src/core/reviewer-reply.ts`: pure plan (`reviewerReplyPlan`) and the ended thread's person wait (`personWaitLogin`), no I/O.
- `packages/hub/src/github.ts`: `onReviewerReply` option, `reviewerReplyOf` payload reader.
- `packages/hub/src/reviewer-reply.ts`: the hook (freshness, seen set, lease, label write, wake).
- `packages/hub/src/serve.ts`: wires the hook next to `onPrComment`.
