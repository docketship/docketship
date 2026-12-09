// docketship#3190: `docketship brief post` keeps the brief comment inside the issue read's last 20 comments, the way a status comment is kept there.
import { parseBriefComment } from '../../core/brief.js';
import { STATUS_COMMENT_FRESH_WINDOW, type IssueComment, type StatusWrite } from './status-comment.js';

/**
 * What putting `text` in the row's brief comment takes, given the comments in posting order. The newest brief comment with
 * STATUS_COMMENT_FRESH_WINDOW or more comments after it is deleted and posted again, even when its text is unchanged:
 * the issue read sees only the last 20 comments, so an edit in place would leave it where the card cannot find it.
 */
export function planBriefWrite(comments: readonly IssueComment[], text: string): StatusWrite {
  let at = -1;
  for (let i = comments.length - 1; i >= 0 && at < 0; i--) if (parseBriefComment(comments[i]?.body ?? '') !== null) at = i;
  const existing = at >= 0 ? comments[at] : undefined;
  if (existing === undefined) return { kind: 'create', text };
  if (comments.length - 1 - at >= STATUS_COMMENT_FRESH_WINDOW) return { kind: 'repost', text, deleteId: existing.id };
  return existing.body === text ? { kind: 'noop', text } : { kind: 'update', text, id: existing.id };
}
