// #897: a story's status lives in one bridge-owned comment on its issue: <!-- docketship:status {"status":"...","reason":"..."} -->
// The issue body is a shared document (the bridge, threads and the owner all edit it), and GitHub's issue PATCH takes no `If-Match`, so any
// machine write to it can erase a human edit that landed after the machine's read. A comment is edited by its writer only.
// The reader takes the newest status comment, and falls back to the legacy `<!-- conductor: -->` body marker when the issue has no status comment.

import type { OptionStatus } from './option-status.js';
import { parseIssueMarker, parseMarkerJson, type ParsedMarker } from './issue-marker.js';

export interface MarkerInput {
  status: OptionStatus;
  reason?: string;
  /** `YYYY-MM-DD`; required for `deferred`, rejected on any other status. */
  until?: string;
  /** INBOX-5: ISO time the story was confirmed. A write carries the existing value through when this is absent. */
  confirmedAt?: string;
  /** docketship#313: `owner/repo#N` blockers, valid on `blocked` only. A `--confirm` of a blocked status carries the existing refs through. */
  refs?: string[];
  /** docketship#5384: the T3 thread that wrote an `active` status (T3CODE_THREAD_ID), so the hub can tell its own launch from a hand-started thread. Written on `active` only. */
  thread?: string;
}

const STATUS_COMMENT_RE = /^\s*<!--\s*docketship:status\s+([\s\S]*?)\s*-->/;

/** The JSON a status comment holds. `-->` inside a reason is written as the JSON escape `-->`, so it cannot end the comment early. */
function markerJson(marker: MarkerInput): string {
  const payload = {
    status: marker.status,
    ...(marker.reason === undefined ? {} : { reason: marker.reason }),
    ...(marker.until === undefined ? {} : { until: marker.until }),
    ...(marker.refs === undefined || marker.refs.length === 0 || marker.status !== 'blocked' ? {} : { refs: marker.refs }),
    ...(marker.confirmedAt === undefined ? {} : { confirmedAt: marker.confirmedAt }),
    ...(marker.thread === undefined || marker.status !== 'active' ? {} : { thread: marker.thread }),
  };
  return JSON.stringify(payload).replace(/-->/g, '--\\u003e');
}

/** The comment body for `marker`: the hidden JSON, then one visible line so a person reading the issue knows what the comment is. */
export function statusCommentText(marker: MarkerInput): string {
  const reason = marker.reason === undefined ? '' : `: ${marker.reason.replace(/\s+/g, ' ').trim()}`;
  return `<!-- docketship:status ${markerJson(marker)} -->\nStory status: ${marker.status}${reason}. Docketship keeps this comment up to date; change it with \`docketship issue-status\`.`;
}

/** The status in a comment body, or null when the comment is not a status comment. The marker must open the comment, so a quoted copy in a reply does not count. */
export function parseStatusComment(comment: string): ParsedMarker | null {
  const match = STATUS_COMMENT_RE.exec(comment);
  if (match === null) return null;
  return isClearedJson(match[1] ?? '') ? { kind: 'missing' } : parseMarkerJson(match[1] ?? '');
}

/** A cleared status comment, `{"cleared":true}`, says the story has no status. It outranks a legacy body marker, which the bridge cannot remove without PATCHing the body. */
const CLEARED_JSON = '{"cleared":true}';
const isClearedJson = (text: string): boolean => text.trim() === CLEARED_JSON;
const CLEARED_STATUS_TEXT = `<!-- docketship:status ${CLEARED_JSON} -->\nStory status: none. Docketship keeps this comment up to date; change it with \`docketship issue-status\`.`;

/** A story's status: the newest status comment, else the body's legacy `conductor` marker, else `missing`. */
export function storyMarkerOf(body: string, comments: readonly string[]): ParsedMarker {
  for (let i = comments.length - 1; i >= 0; i--) {
    const parsed = parseStatusComment(comments[i] ?? '');
    if (parsed !== null) return parsed;
  }
  return parseIssueMarker(body);
}

/**
 * `marker` with the values a write keeps from the status it replaces. INBOX-5: only `--confirm` moves the clock, so every other write keeps the
 * existing confirmedAt. docketship#313: a `--confirm` of a blocked status keeps the existing refs; any other status drops them.
 */
export function mergeMarker(existing: ParsedMarker, marker: MarkerInput): MarkerInput {
  const valid = existing.kind === 'valid' ? existing : null;
  const withConfirmed = marker.confirmedAt === undefined && valid?.confirmedAt !== undefined ? { ...marker, confirmedAt: valid.confirmedAt } : marker;
  const keepRefs = marker.status === 'blocked' && marker.refs === undefined && marker.confirmedAt !== undefined && valid?.status === 'blocked';
  return keepRefs && valid?.refs !== undefined ? { ...withConfirmed, refs: valid.refs } : withConfirmed;
}

export interface IssueComment {
  id: number;
  body: string;
  /** Author information from GitHub's comment read; absent in older fixtures. */
  user?: string | null;
  userType?: string | null;
  createdAt?: string | null;
}

/** The one GitHub write a status needs. */
export type StatusWrite =
  | { kind: 'noop'; text: string }
  | { kind: 'create'; text: string }
  | { kind: 'update'; text: string; id: number }
  | { kind: 'repost'; text: string; deleteId: number };

/**
 * The issue graph reads an issue's last 20 comments. A status comment with 10 or more comments after it is deleted and posted again, so it
 * stays inside that window; edited in place, it would sit where the graph cannot see it.
 */
export const STATUS_COMMENT_FRESH_WINDOW = 10;

/** What putting `text` in the issue's status comment takes, given its comments in posting order. */
export function planTextWrite(comments: readonly IssueComment[], text: string): StatusWrite {
  let at = -1;
  for (let i = comments.length - 1; i >= 0 && at < 0; i--) if (parseStatusComment(comments[i]?.body ?? '') !== null) at = i;
  const existing = at >= 0 ? comments[at] : undefined;
  if (existing === undefined) return { kind: 'create', text };
  if (existing.body === text) return { kind: 'noop', text };
  return comments.length - 1 - at < STATUS_COMMENT_FRESH_WINDOW ? { kind: 'update', text, id: existing.id } : { kind: 'repost', text, deleteId: existing.id };
}

/** What a status write does, given the issue's body and its comments in posting order. */
export function planStatusWrite(issueBody: string, comments: readonly IssueComment[], marker: MarkerInput): StatusWrite {
  const merged = mergeMarker(storyMarkerOf(issueBody, comments.map((c) => c.body)), marker);
  return planTextWrite(comments, statusCommentText(merged));
}

/** What removing the story's status takes: nothing when it has none, else a cleared status comment. */
export function planClearWrite(issueBody: string, comments: readonly IssueComment[]): StatusWrite {
  if (storyMarkerOf(issueBody, comments.map((c) => c.body)).kind === 'missing') return { kind: 'noop', text: CLEARED_STATUS_TEXT };
  return planTextWrite(comments, CLEARED_STATUS_TEXT);
}
