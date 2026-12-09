// #897: a status write goes to the story's `docketship:status` comment (common/status-comment.ts) and never PATCHes the issue body.
import { z } from 'zod';

import type { GitHubPort } from '../../ports/index.js';
import { ghPort } from '../issue-graph/fetch.js';
import { STATUSES, type OptionStatus } from '../common/option-status.js';
import { mergeMarker, planStatusWrite, planTextWrite, statusCommentText, storyMarkerOf, type IssueComment, type MarkerInput, type StatusWrite } from '../common/status-comment.js';
import type { IssueFacts } from '../../core/model.js';
import { UNTYPED_ENDING_REASON } from '../../core/retry.js';

export type { MarkerInput };
export type MarkerStatus = OptionStatus;

export function isMarkerStatus(value: string): value is MarkerStatus {
  return (STATUSES as readonly string[]).includes(value);
}

const CommentLineSchema = z.object({
  id: z.number().int(),
  body: z.string().nullable(),
  user: z.string().nullable().optional(),
  userType: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
});

/** The `gh` argv that reads an issue's body, and the one that lists its comments (one JSON object per line). */
export const issueBodyArgs = (repo: string, number: number): string[] => ['api', `repos/${repo}/issues/${number}`, '--jq', '.body'];
export const issueCommentsArgs = (repo: string, number: number): string[] => ['api', '--paginate', `repos/${repo}/issues/${number}/comments`, '--jq', '.[] | {id, body, user: .user.login, userType: .user.type, createdAt: .created_at}'];

/** `gh api --jq .body` ends its output with a newline, and prints `null` for an empty body. */
export function bodyOfGhOutput(raw: string): string {
  return raw === 'null\n' ? '' : raw.endsWith('\n') ? raw.slice(0, -1) : raw;
}

export function commentsOfGhOutput(raw: string): IssueComment[] {
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const parsed = CommentLineSchema.parse(JSON.parse(line));
      return { ...parsed, body: parsed.body ?? '' };
    });
}

/** The `gh` calls a status write makes, in order. A repost posts the new comment before it deletes the old one, so a failure between the two leaves two status comments and the newest wins. */
export function statusWriteCalls(repo: string, number: number, write: StatusWrite): string[][] {
  const create = ['api', `repos/${repo}/issues/${number}/comments`, '-f', `body=${write.text}`];
  switch (write.kind) {
    case 'noop':
      return [];
    case 'create':
      return [create];
    case 'update':
      return [['api', `repos/${repo}/issues/comments/${write.id}`, '-X', 'PATCH', '-f', `body=${write.text}`]];
    case 'repost':
      return [create, ['api', `repos/${repo}/issues/comments/${write.deleteId}`, '-X', 'DELETE']];
  }
}

/** Do not replace a status changed since the snapshot; an already-review marker needs no second write. */
export function planUntypedReviewWrite(body: string, comments: readonly IssueComment[], snapshot: IssueFacts['marker']): StatusWrite | null {
  const live = storyMarkerOf(body, comments.map((c) => c.body));
  if (live.kind === 'valid' && live.rawStatus === 'needs-review') return { kind: 'noop', text: '' };
  if (live.kind === 'valid' ? snapshot === null || live.rawStatus !== snapshot.rawStatus || live.reason !== snapshot.reason || live.until !== snapshot.until || (live.confirmedAt ?? null) !== snapshot.confirmedAt || JSON.stringify(live.refs ?? []) !== JSON.stringify(snapshot.refs ?? []) : snapshot !== null || live.kind !== 'missing') return null;
  // The reader normalizes this legacy marker to needs-input but uses rawStatus to select the review lane.
  const marker = mergeMarker(live, { status: 'needs-input', reason: UNTYPED_ENDING_REASON });
  const text = statusCommentText(marker).replace('"status":"needs-input"', '"status":"needs-review"').replace('Story status: needs-input', 'Story status: needs-review');
  return planTextWrite(comments, text);
}

/** Writes `marker` as the story's status comment. Never PATCHes the issue body. `write.kind` is `noop` when the comment already says it. */
export function setStoryStatus(repo: string, number: number, marker: MarkerInput, gh: Pick<GitHubPort, 'runSync'> = ghPort): StatusWrite {
  const body = bodyOfGhOutput(gh.runSync(issueBodyArgs(repo, number)).stdout);
  const write = planStatusWrite(body, commentsOfGhOutput(gh.runSync(issueCommentsArgs(repo, number)).stdout), marker);
  for (const call of statusWriteCalls(repo, number, write)) gh.runSync(call);
  return write;
}

export async function setStoryStatusAsync(repo: string, number: number, marker: MarkerInput, gh: Pick<GitHubPort, 'run'>): Promise<StatusWrite> {
  const body = bodyOfGhOutput((await gh.run(issueBodyArgs(repo, number))).stdout);
  const write = planStatusWrite(body, commentsOfGhOutput((await gh.run(issueCommentsArgs(repo, number))).stdout), marker);
  for (const call of statusWriteCalls(repo, number, write)) await gh.run(call, { repo });
  return write;
}

/** Return a cancelled run's open story to ready without reviving a deliberately retired story. */
export async function setCancelledStoryReady(repo: string, number: number, actor: string, gh: Pick<GitHubPort, 'run'>): Promise<StatusWrite | null> {
  const { stdout: raw } = await gh.run(['api', `repos/${repo}/issues/${number}`, '--jq', '{body,state,state_reason}']);
  const live = z.object({ body: z.string().nullable(), state: z.enum(['open', 'closed']) }).parse(JSON.parse(raw));
  if (live.state !== 'open') return null;
  const body = live.body ?? '';
  const comments = commentsOfGhOutput((await gh.run(issueCommentsArgs(repo, number))).stdout);
  const previous = storyMarkerOf(body, comments.map((comment) => comment.body));
  if (previous.kind === 'valid' && previous.status !== 'active' && previous.status !== 'ready') return null;
  const write = planStatusWrite(body, comments, { status: 'ready', reason: `run cancelled by ${actor}` });
  for (const call of statusWriteCalls(repo, number, write)) await gh.run(call, { repo });
  return write;
}
