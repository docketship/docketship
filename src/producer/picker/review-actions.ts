// New (PICKER-35 follow-up): wires the picker's accept surface to GitHub. `acceptReviewItem`
// marks one James:-tagged Done-when item accepted on its issue by posting a comment with review-items.ts's
// accepted marker line, one comment per item (#903: it no longer rewrites the issue body). `fileFollowUpStory` files a separate issue for a
// review item the owner wants tracked instead of accepted now (the former ladder-close.ts `fileIssueForClose`// pattern: repo from the option's issue URL, `gh issue create`, the created issue's number parsed
// off stdout); it never marks the original item accepted.

import type { ActionTarget } from '../../../packages/hub/src/rows/action-target.js';
import type { GitHubPort } from '../../ports/index.js';
import { ghPort } from '../issue-graph/fetch.js';
import { ports } from '../../ports/index.js';
import { REVIEW_FOLLOW_UPS_EPIC } from '../../github-writes/story-epics.js';
import { ensureEpic, fileStory, hasRoom } from '../../github-writes/story-file.js';
import { acceptedItemComment } from '../../core/review-items.js';
import { parseIssueUrl } from '../../github-writes/issue-ref.js';

const PARENT_ID_EPIC_RE = /#(\d+)$/;

/** `{ repo, number }` parsed from a story's tracker issue URL, or `null` when `url` has no `/issues/<n>` shape. */
function issueRefOf(url: string | undefined): { repo: string; number: number } | null {
  return parseIssueUrl(url, 'any-host-prefix');
}

/** The epic's issue number parsed off `parentId`'s trailing `#<digits>`, or `null` for no epic (a `null` parentId or a vision id, which carries no `#`). */
function epicNumberOf(parentId: string | null | undefined): number | null {
  const match = parentId == null ? null : PARENT_ID_EPIC_RE.exec(parentId);
  return match ? Number(match[1]) : null;
}

/**
 * Marks `itemText`'s James:-tagged Done-when item accepted on `option`'s GitHub issue by posting a comment that carries its accepted marker
 * (#903). The issue body is neither read nor written, so a human edit to it cannot be erased. A second accept posts a second comment, which is harmless: the graph reads
 * an old accept past its newest-20 comment window too (#908), so no re-accept is needed to restore one.
 */
export async function acceptReviewItem(option: Pick<ActionTarget, 'url' | 'id'>, itemText: string, gh: Pick<GitHubPort, 'run'> = ghPort): Promise<void> {
  const ref = issueRefOf(option.url);
  if (ref === null) {
    throw new Error(`acceptReviewItem: option ${option.id} has no issue URL to parse an issue number from (url: ${option.url ?? '(none)'})`);
  }
  await gh.run(['api', `repos/${ref.repo}/issues/${ref.number}/comments`, '-f', `body=${acceptedItemComment(itemText)}`]);
}

/**
 * docketship#3860: records the owner's answer to one `## Owner inputs` item as a comment starting `**Answer:** <input name>: <text>`, the form `parseOwnerInputs` matches to an input by the text before its first colon.
 * The issue body is neither read nor written. The caller has checked that the input is unanswered and is not a secret.
 */
export async function answerOwnerInput(option: Pick<ActionTarget, 'url' | 'id'>, inputName: string, text: string, gh: Pick<GitHubPort, 'run'> = ghPort): Promise<void> {
  const ref = issueRefOf(option.url);
  if (ref === null) {
    throw new Error(`answerOwnerInput: option ${option.id} has no issue URL to parse an issue number from (url: ${option.url ?? '(none)'})`);
  }
  await gh.run(['api', `repos/${ref.repo}/issues/${ref.number}/comments`, '-f', `body=**Answer:** ${inputName}: ${text.trim()}`]);
}

/** `text` trimmed to 60 characters for an issue title, breaking on the last space when one falls past character 50. */
function shortTitle(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 60) return trimmed;
  const cut = trimmed.slice(0, 60);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 50 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Files a follow-up GitHub issue for `itemText` (the one review item the owner picked, since a row can
 * carry 2+), carrying the owner's typed `text` and a back-reference to the original issue. Does NOT
 * mark that review item accepted; it stays open for a later accept. `gh issue create`'s stdout is
 * the created issue's URL; its issue number is parsed from the same `/issues/<n>` shape `issueRefOf`
 * reads off a story's own issue URL. #4312: the issue files through `fileStory`, under the epic `option.parentId` names
 * (`owner/repo#N`) or, when it names none (a `null` parentId or a vision id) or that epic is full (#4597), under the review follow-ups epic.
 */
export async function fileFollowUpStory(
  option: Pick<ActionTarget, 'url' | 'id' | 'parentId'>,
  itemText: string,
  text: string,
  gh: Pick<GitHubPort, 'run'> = ghPort,
): Promise<{ issueUrl: string }> {
  const ref = issueRefOf(option.url);
  if (ref === null) {
    throw new Error(`fileFollowUpStory: option ${option.id} has no issue URL to parse an issue number from (url: ${option.url ?? '(none)'})`);
  }
  const body = `${itemText}\n\n${text}\n\nFiled as a review follow-up on #${ref.number}\n\n## Done when\n\n- test: the review item above holds, pinned by a test this story adds\n`;
  // #4312: a follow-up files under an epic. The story's own epic when the option names one with room, else the review follow-ups epic.
  try {
    const own = epicNumberOf(option.parentId);
    const parent = own !== null && (await hasRoom(gh, ref.repo, own)) ? own : await ensureEpic(gh, ref.repo, REVIEW_FOLLOW_UPS_EPIC);
    const filed = await fileStory(gh, { repo: ref.repo, parent, title: shortTitle(itemText), body }, new Date(ports().clock.now()));
    return { issueUrl: filed.url };
  } catch (error) {
    throw new Error(`fileFollowUpStory: filing the follow-up for ${option.id} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
