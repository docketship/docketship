// reqts/no-invented-pick.md: an idle story's answer card with no thread recommendation goes to a thread that writes one. Pure.
import { hashOf } from './hash.js'
import type { AutomationRecord, Row, SubjectKey } from './model.js'

/** The first message of the thread: write the recommendation into the parked question, answer nothing. */
export const RECOMMENDATION_WRITE_TEXT =
  "This story's question has no recommendation, and a card without one stays off the owner's Needs page. Read the question in `## Parked` in the story's issue and the repo, decide what Claude recommends, and add one sentence to that bullet: `Claude recommends <option>, because <one fact>.` Do not answer the question or change the story's labels (an owner-only question stays the owner's), then end the turn."

/** One story the hub starts a recommendation thread for: the fingerprint of its question is the key of the `recommendation-write` record that spends the try. */
export interface RecommendationWritePick {
  key: SubjectKey
  fingerprint: string
}

export interface RecommendationWriteInput {
  rows: readonly Row[]
  automation: readonly AutomationRecord[]
  /** True for a row whose launch already waits in the start queue. */
  queued: (key: SubjectKey) => boolean
  /** True when the repo passes the gate autostart uses. */
  gated: (repo: string) => boolean
  /** The stories the `parked-answer` rule picks this pass; that thread decides the question itself. */
  parkedAnswerKeys: ReadonlySet<SubjectKey>
}

/**
 * A story row with no live thread (`idle`) whose facts ask for an answer and whose card carries no recommendation, in the card or its brief.
 * One question (by `hashOf(detail)`) earns one launch, ever.
 */
export function pickRecommendationWrites(input: RecommendationWriteInput): RecommendationWritePick[] {
  return input.rows.flatMap((row) => {
    if (row.kind !== 'story' || row.state.kind !== 'idle') return []
    const facts = row.state.facts
    if (facts.kind !== 'needs-owner' || facts.need !== 'answer' || facts.onClosed === true) return []
    const decision = row.presentation.decision
    if (decision === undefined) return []
    // docketship#55: a recommendation the hub drafted is not a thread's; the thread still gets asked to write one.
    if (((decision.recommendation ?? '').trim() !== '' && decision.recommendationDrafted === undefined) || (decision.brief?.recommendation ?? '').trim() !== '') return []
    if (!input.gated(row.repo) || input.queued(row.key) || input.parkedAnswerKeys.has(row.key)) return []
    const fingerprint = hashOf(facts.detail)
    if (input.automation.some((record) => record.rule === 'recommendation-write' && record.threadId === row.key && record.key === fingerprint)) return []
    return [{ key: row.key, fingerprint }]
  })
}
