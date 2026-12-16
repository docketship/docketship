// docketship#4318: every park writes its question under the story's `## Parked`, so a `needs-decision` card shows what it asks. Pure.
// A bullet is one line, in the shape `parseParkedQuestion` reads; the line under it is a hidden marker, so one park writes one bullet.
import { LOOKS_DONE_BULLET_RE } from './looks-done.js'
import { bulletBody, isAnswerChild } from './md-lines.js'
import { ownerName } from './owner.js'

/** `id` names the one park the bullet records; `text` is the bullet without its `- `. */
export interface ParkQuestion {
  id: string
  text: string
}

const POST_MERGE_LEAD = 'Should a thread find why the post-merge check of '
const POST_MERGE_MID = ' did not pass, and fix it? At merge commit `'
const POST_MERGE_AFTER_SHA = '` it ended with '
const POST_MERGE_END = '; the merge stays'

export function postMergeQuestion({ repo, pr, sha, what }: { repo: string; pr: number; sha: string; what: string }): ParkQuestion {
  return {
    id: `post-merge ${repo}#${pr} ${sha}`,
    text: `${POST_MERGE_LEAD}${repo}#${pr}${POST_MERGE_MID}${sha}${POST_MERGE_AFTER_SHA}${what}${POST_MERGE_END} and the story is not reopened. Options: (a) Find the cause and fix it in a new PR; (b) Accept the merged change as it is. Claude's default: (a), because no run passed at the merge commit.`,
  }
}

/** docketship#4512: the PR and merge sha a parked bullet asks about when it is `postMergeQuestion`'s text, and `what` the run ended with; null for any other bullet. */
export function postMergeAsked(text: string): { repo: string; pr: number; sha: string; what: string } | null {
  const body = text.trim()
  if (!body.startsWith(POST_MERGE_LEAD)) return null
  const afterLead = body.slice(POST_MERGE_LEAD.length)
  const midAt = afterLead.indexOf(POST_MERGE_MID)
  if (midAt === -1) return null
  // `owner/name#N`: no space, and the digits after the last `#` are the PR number.
  const ref = afterLead.slice(0, midAt)
  const hashAt = ref.lastIndexOf('#')
  const digits = ref.slice(hashAt + 1)
  if ([...ref].some((c) => c.trim() === '') || hashAt < 1 || digits === '' || [...digits].some((c) => c < '0' || c > '9')) return null
  const afterMid = afterLead.slice(midAt + POST_MERGE_MID.length)
  const shaEnd = afterMid.indexOf('`')
  if (shaEnd < 1 || !afterMid.startsWith(POST_MERGE_AFTER_SHA.slice(1), shaEnd + 1)) return null
  const afterSha = afterMid.slice(shaEnd + POST_MERGE_AFTER_SHA.length)
  const endAt = afterSha.indexOf(POST_MERGE_END, 1)
  const what = endAt === -1 ? '' : afterSha.slice(0, endAt)
  if (what === '' || [...what].some((c) => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029')) return null
  return { repo: ref.slice(0, hashAt), pr: Number(digits), sha: afterMid.slice(0, shaEnd), what }
}

/**
 * docketship#4678: the first message of the thread the hub starts when a post-merge check ends failed, instead of asking the owner. The merge stays and the story is not reopened,
 * the same terms `postMergeQuestion` offered. Pure.
 */
export function postMergeFixText({ repo, pr, sha, what }: { repo: string; pr: number; sha: string; what: string }): string {
  return `The post-merge check of ${repo}#${pr} did not pass: at merge commit \`${sha}\` it ended with ${what}. Find the cause and fix it in a new PR: run this story's \`cmd:\` Done-when items at that merge commit, read the failing output, and change whichever of the code or the item is wrong. The merge stays and the story is not reopened; do not revert the merge. Name the new branch \`fix/<slug>\`, never \`story/…\`, and write no closing keyword (\`Closes\`, \`Fixes\`, \`Resolves\`) in its body for the story ${repo}#${pr} closed: link that story with \`Refs #N\`. A PR whose branch or body closes only closed stories is never merged. If the cause is outside this repo's code (a deploy that has not happened, a runner fault), say so in one comment on ${repo}#${pr} and end with the settle block.`
}

/** docketship#4678: the answer written under a parked post-merge question once the hub has started its fix thread. `at` is an ISO instant. */
export const postMergeFixAnswer = (at: string): string => `(a) Find the cause and fix it in a new PR: docketship started a fix thread on ${at.slice(0, 10)}.`

export function wakeRepeatQuestion({ threadId, fingerprint }: { threadId: string; fingerprint: string }): ParkQuestion {
  return {
    id: `wake-repeat ${threadId} ${fingerprint}`,
    text: `Should a thread work out why this story stopped moving, then carry on? Thread \`${threadId}\` was woken 3 times in a row while the PR head, its checks, the story status and the newest comment by a person stayed the same (fingerprint ${fingerprint}). Wakes stay off while this question is open. Options: (a) Find what blocks the story and carry on; (b) Leave the story stopped. Claude's default: (a), because another wake on the same facts would show the thread nothing new.`,
  }
}

/** The words the budget park's bullet and its comment share. */
export const BUDGET_STOPPED = 'docketship stopped spending on this story:'
const BUDGET_LEAD = `Owner-only: spend. ${BUDGET_STOPPED}`
const PARKED_BUDGET_COMMENT = new RegExp(`^\\s*\\*\\*Parked:\\*\\*(?= ${BUDGET_STOPPED})`)

/**
 * docketship#4421: the budget park's comment asks the same question as its bullet, so a grant retires it too. `**Log:**` stops the comment counting as parked,
 * and answers no other `**Parked:**` comment. Null for any other comment, a thread's own park included.
 */
export function retiredBudgetParkComment(comment: string, answer: string): string | null {
  if (!PARKED_BUDGET_COMMENT.test(comment)) return null
  return `${comment.replace(PARKED_BUDGET_COMMENT, '**Log:**').trimEnd()}\n\n${answer.charAt(0).toUpperCase()}${answer.slice(1)}`
}

/** `spent` is `describeHit`'s clause (`its hour budget ran out (165.7 of 72 hours)`); `window` is the budget window that parked. */
export function budgetQuestion({ spent, window }: { spent: string; window: string }): ParkQuestion {
  return {
    id: `budget ${window}`,
    text: `${BUDGET_LEAD} ${spent}. Grant it a new budget window? Claude has no basis to prefer either answer: more spending is ${ownerName()}'s choice.`,
  }
}

const UNWRITTEN_LEAD = 'What does this story wait on? It has carried `needs-decision` since'

/** True for the text of a question written for a `needs-decision` label with no question and no readable reason (`park-question-backfill`): it stands in for a missing question, so `parked-answer` starts no thread on it. */
export const isUnwrittenQuestion = (text: string): boolean => text.startsWith(UNWRITTEN_LEAD)

const PARKED_HEADING = /^##\s+Parked\s*$/
const HEADING = /^##\s+/

/** The lines of the first `## Parked` section as `[heading, end)`, matched on a whole line as `parkedBullets` reads it; null when there is none. */
function parkedSection(lines: readonly string[]): [number, number] | null {
  const start = lines.findIndex((line) => PARKED_HEADING.test(line.trim()))
  if (start === -1) return null
  const next = lines.findIndex((line, at) => at > start && HEADING.test(line.trim()))
  return [start, next === -1 ? lines.length : next]
}

/** `from` moved back over blank lines, never above `floor`. */
function lastTextBefore(lines: readonly string[], from: number, floor: number): number {
  let at = from
  while (at > floor && lines[at - 1]!.trim() === '') at -= 1
  return at
}

/** The body with the question as a new last bullet of `## Parked`, or null when the body already records this park (under any heading). */
export function addParkedQuestion(body: string, question: ParkQuestion): string | null {
  const marker = `<!-- docketship:park ${question.id} -->`
  if (body.includes(marker)) return null
  const added = [`- ${question.text}`, `  ${marker}`]
  const lines = body.split('\n')
  const section = parkedSection(lines)
  if (section === null) {
    const head = body.replace(/\s*$/, '')
    return `${head === '' ? '' : `${head}\n\n`}## Parked\n\n${added.join('\n')}\n`
  }
  const [start, end] = section
  const at = lastTextBefore(lines, end, start + 1)
  const gap = at === start + 1 ? [''] : []
  const rest = lines.slice(at)
  return [...lines.slice(0, at), ...gap, ...added, ...(rest.length === 0 ? [''] : rest)].join('\n')
}

/** The body with an `Answer:` child under each unanswered top bullet of `## Parked` that `isOpen` accepts, or null when there is none. */
function answerOpenQuestions(body: string, answer: string, isOpen: (bullet: string) => boolean): string | null {
  const lines = body.split('\n')
  const section = parkedSection(lines)
  if (section === null) return null
  const [start, end] = section
  const tops = lines.flatMap((line, at) => (at > start && at < end && bulletBody(line) !== null ? [at] : []))
  const inserts = tops.flatMap((at, i) => {
    const stop = tops[i + 1] ?? end
    const open = isOpen(bulletBody(lines[at]!) ?? '') && !lines.slice(at + 1, stop).some(isAnswerChild)
    return open ? [lastTextBefore(lines, stop, at + 1)] : []
  })
  if (inserts.length === 0) return null
  const out = [...lines]
  for (const at of inserts.reverse()) out.splice(at, 0, `  - Answer: ${answer}`)
  return out.join('\n')
}

/** The body with an `Answer:` child under each open budget question, or null when none is open. */
export const answerBudgetQuestions = (body: string, answer: string): string | null => answerOpenQuestions(body, answer, (bullet) => bullet.startsWith(BUDGET_LEAD))

/** docketship#4678: the body with an `Answer:` child under each open post-merge question for `sha`, or null when none is open. */
export const answerPostMergeQuestions = (body: string, answer: string, sha: string): string | null =>
  answerOpenQuestions(body, answer, (bullet) => postMergeAsked(bullet)?.sha === sha)

/** docketship#183: the body with an `Answer:` child under each open looks-done question, or null when none is open. */
export const answerLooksDoneQuestions = (body: string, answer: string): string | null => answerOpenQuestions(body, answer, (bullet) => LOOKS_DONE_BULLET_RE.test(bullet))
