// STL-10b, STL-11: whether a comment body is one docketship wrote. `MARKER_COMMENT_KINDS` lists every kind of comment docketship writes;
// a new writer adds its kind here, and `tests/unit/hub/marker-comment.test.ts` fails for a `<!-- docketship:NAME` literal with no kind
// and for a kind whose writer's output `matches` does not read.
import { parseBriefComment } from '../../../src/core/brief.ts'
import { DONE_CHECK_COMMENT_MARKER } from '../../../src/core/done-when-line.ts'
import { REVIEW_BLOCK_MARKER } from '../../../src/core/review-standard.ts'
import { parseRunComment } from '../../../src/core/run-step.ts'
import { parseStatusComment } from '../../../src/producer/common/status-comment.ts'

export interface MarkerCommentKind {
  /** The marker's name (`status` for `<!-- docketship:status ... -->`), or a label for a kind with no marker. */
  name: string
  matches(body: string): boolean
}

/** A comment that opens with `<!-- docketship:NAME`; a quoted copy in a reply does not count. */
const opensWith = (name: string) => {
  const opening = new RegExp(`^\\s*<!--\\s*docketship:${name}\\b`)
  return (body: string): boolean => opening.test(body)
}

export const MARKER_COMMENT_KINDS: readonly MarkerCommentKind[] = [
  { name: 'status', matches: (body) => parseStatusComment(body) !== null },
  { name: 'brief', matches: (body) => parseBriefComment(body) !== null },
  { name: 'run', matches: (body) => parseRunComment(body) !== null },
  { name: 'run-output', matches: opensWith('run-output') },
  // The brief's Options sit in a second marker inside the brief comment (`questionsCommentText`).
  { name: 'questions', matches: (body) => /<!--\s*docketship:questions\b/.test(body) },
  // A review thread ends its PR comment with the findings block, so the marker need not open the comment.
  { name: 'review', matches: (body) => new RegExp(`<!--\\s*${REVIEW_BLOCK_MARKER}\\s`).test(body) },
  { name: 'cmd-not-a-command', matches: opensWith('cmd-not-a-command') },
  { name: 'cmd-lint-backfill', matches: opensWith('cmd-lint-backfill') },
  { name: 'cmd-line-skipped', matches: opensWith('cmd-line-skipped') },
  // docketship#5402: the done-check comment opens with its head line, so its marker ends it.
  { name: 'done-check', matches: (body) => body.trimEnd().endsWith(DONE_CHECK_COMMENT_MARKER) },
  { name: 'post-merge-unset', matches: opensWith('post-merge-unset') },
  // docketship#370: the hub's clear-day result on epic #80's configured epic.
  { name: 'clear-day', matches: opensWith('clear-day') },
  // `src/github-writes/merge-pr.ts` posts this note, with no marker, when Mark reviewed is pressed.
  { name: 'marked-reviewed', matches: (body) => body.startsWith('Marked reviewed by ') },
]

export const isMarkerComment = (body: string): boolean => MARKER_COMMENT_KINDS.some((kind) => kind.matches(body))

/** The comment or review text a webhook delivery's state patch carries (`issue_comment`, `pull_request_review_comment`, `pull_request_review`); '' for any other event or a patch with no string body. */
export function commentBodyOf(delivery: { event?: string; state?: unknown }): string {
  const state = delivery.state as { comment?: { body?: unknown }; review?: { body?: unknown } } | null | undefined
  const body = delivery.event === 'pull_request_review' ? state?.review?.body : delivery.event === 'issue_comment' || delivery.event === 'pull_request_review_comment' ? state?.comment?.body : undefined
  return typeof body === 'string' ? body : ''
}
