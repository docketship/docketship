// docketship#3454, #3457, #3583: what a stored brief breaks in the Recommendation rule, and the instruction that sends its thread back to rewrite it.
// Shared by `docketship brief rewrite` (a one-time sweep of the needs-you cards) and the automation nudge (each poll). Pure.
import { QuestionsSchema } from './brief.js'
import { groupsOfProse, groupsOfQuestions, recommendationProblems } from './brief-check.js'
import { hashOf } from './hash.js'
import { lacksRecommendation } from './needs-served.js'
import type { AutomationRecord, IssueFacts, Row, SubjectKey } from './model.js'

/** What a stored brief breaks: the problems for a brief with a Recommendation, none for a brief that has none. `questions` is the `docketship:questions` array as stored, read through its schema. */
export function storedBriefProblems(brief: { recommendation?: string; options?: string }, questions: unknown): string[] {
  if (brief.recommendation === undefined || brief.recommendation === '') return []
  const structured = QuestionsSchema.safeParse(questions)
  return recommendationProblems(brief.recommendation, structured.success ? groupsOfQuestions(structured.data) : groupsOfProse(brief.options ?? ''))
}

/**
 * The instruction a card's thread gets: the failed rules, and the command that stores the rewritten brief. `post` is the full `brief post` command
 * when the sender knows it; the automation does not, so it names the command the thread's own brief used.
 */
export function rewriteInstruction(ref: string, problems: readonly string[], post?: string): string {
  const [repo, number] = ref.replace(/^[a-z]+:/, '').split('#')
  const flag = ref.startsWith('pr:') ? ' --pr' : ''
  const command = post === undefined ? `the \`brief post\` command your brief used, with \`${repo} ${number}${flag} --file <path>\`` : `\`${post} ${repo} ${number}${flag} --file <path>\``
  return [
    `The brief on this card (${ref}) breaks ${problems.length === 1 ? 'a rule' : 'rules'}: ${problems.join('; ')}.`,
    `Rewrite the brief so the Recommendation opens with the label of the option marked (Recommended), word for word, and the Options give 2 to 4 options per question, each as \`Label: outcome\` or as a docketship:questions comment.`,
    `Write the \`## For the owner\` block to a file and post it with ${command}; the command refuses a block that still breaks a rule.`,
  ].join(' ')
}

/** The needs whose card a thread can recommend on: a review and a done claim. An answer card is the `recommendation-write` rule's; the owner gates (approve, activate, define, repro) carry no pick by design. */
const RECOMMENDED_NEEDS: ReadonlySet<string> = new Set(['review', 'done-claimed'])

/** One story the hub starts a rewrite thread for: the failed rules, and the fingerprint of the stored brief (the `brief-rewrite` record's key). */
export interface BriefRewritePick {
  key: SubjectKey
  problems: string[]
  fingerprint: string
}

export interface BriefRewriteInput {
  rows: readonly Row[]
  issues: readonly IssueFacts[]
  automation: readonly AutomationRecord[]
  /** True for a row whose launch already waits in the start queue. */
  queued: (key: SubjectKey) => boolean
  /** docketship#3795: true when the repo passes the autostart gate; a card with no recommendation goes to a thread only in such a repo. Absent: every repo. */
  gated?: (repo: string) => boolean
  /** docketship#3795: the stories another rule starts a thread on this pass (the `retry` rule), which the no-recommendation route leaves to it. */
  owned?: ReadonlySet<SubjectKey>
}

/**
 * docketship#3583: an open story with no thread whose stored brief breaks the Recommendation rule. The #3457 nudge needs a thread to receive it, so a story with none keeps the broken brief
 * and its card shows no pick. Each such story gets one `thread-on-this` thread per stored brief: the fingerprint of the brief is the key of the `brief-rewrite` record that spends the try,
 * so a rewritten brief that still breaks the rule is a new brief and earns a second thread, and the same brief never earns two. The row must offer `thread-on-this` (a card that cannot start a thread is skipped).
 */
export function pickBriefRewrites(input: BriefRewriteInput): BriefRewritePick[] {
  const issues = new Map(input.issues.map((issue) => [issue.key, issue]))
  return input.rows.flatMap((row) => {
    if (row.kind !== 'story' || row.state.kind !== 'idle' || input.queued(row.key)) return []
    if (!row.presentation.actions.some((action) => action.op === 'thread-on-this' && action.disabled === undefined)) return []
    const issue = issues.get(row.key)
    const brief = issue?.state === 'open' ? issue.brief : undefined
    const decision = row.presentation.decision
    // The card's own brief is current; an expired brief shows nothing and needs no rewrite.
    const stored = decision?.brief === undefined || brief === null || brief === undefined ? null : brief
    const problems = stored === null ? [] : storedBriefProblems(stored.parts, stored.questions)
    const fingerprint = stored === null ? '' : hashOf(JSON.stringify([stored.parts.recommendation ?? '', stored.parts.options ?? '', stored.questions ?? null]))
    if (problems.length > 0) {
      if (input.automation.some((record) => record.rule === 'brief-rewrite' && record.threadId === row.key && record.key === fingerprint)) return []
      return [{ key: row.key, problems, fingerprint }]
    }
    // docketship#3795: a card with no pick and no recommendation, brief or none, goes back to its thread. A review or a done claim only: an answer card is the `recommendation-write` rule's.
    const facts = row.state.facts
    if (decision === undefined || facts.kind !== 'needs-owner' || !RECOMMENDED_NEEDS.has(facts.need) || !lacksRecommendation(row, input.gated ?? (() => true))) return []
    if (input.owned?.has(row.key) === true) return []
    const bare = hashOf(JSON.stringify(['no-recommendation', decision.question]))
    if (input.automation.some((record) => record.rule === 'brief-rewrite' && record.threadId === row.key && record.key === bare)) return []
    return [{ key: row.key, problems: ['the card has no pick and no recommendation'], fingerprint: bare }]
  })
}
