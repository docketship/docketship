// reqts/parked-answer-pass.md: an idle story whose parked question is not on the owner-only list goes back to its story as an Answer launch. Pure.
import { OWNER_ONLY_DEFAULT, ownerOnlyMatch, questionFingerprint } from './answer-pass.js'
import { APPROVAL, NO_QUESTION } from './decision.js'
import { namesMergeHold } from './merge-hold-text.js'
import { isUnwrittenQuestion } from './park-question.js'
import type { AutomationRecord, Row, SubjectKey } from './model.js'

/** The first message of the Answer launch. */
export const PARKED_ANSWER_TEXT =
  "This question is not on the owner-only list, so it is yours to decide. Take the default the question names (or, if it names none, the narrowest reversible option that meets the Done-when), record the choice and the alternative you turned down under `## Guesses` in the story's issue, remove the question from `## Parked`, and carry on building the story."

/** One story the hub starts an Answer launch for: the fingerprint of its question is the key of the `parked-answer` record that spends the try. */
export interface ParkedAnswerPick {
  key: SubjectKey
  fingerprint: string
}

export interface ParkedAnswerInput {
  rows: readonly Row[]
  automation: readonly AutomationRecord[]
  /** True for a row whose launch already waits in the start queue. */
  queued: (key: SubjectKey) => boolean
  /** True when the repo passes the gate autostart uses (`gatedPolicy` leaves it an `autostart`). */
  gated: (repo: string) => boolean
  /** The repo's `answer_pass.owner_only` policy; undefined falls back to `OWNER_ONLY_DEFAULT`. */
  ownerOnlyOf: (repo: string) => readonly string[] | undefined
  /** reqts/owner-only-rule-version.md: the version of that repo's owner-only rules (`ownerOnlyVersion`). A new version gives a question one more try. */
  ruleVersionOf: (repo: string) => string
}

/**
 * A story row with no live thread (`idle`) whose facts ask for an answer, where the question is a real one (not a stand-in for a missing question, not a bare approval ask) and is not owner-only.
 * One question under one rule version (by `questionFingerprint(detail, version)`) earns one launch.
 */
export function pickParkedAnswers(input: ParkedAnswerInput): ParkedAnswerPick[] {
  return input.rows.flatMap((row) => {
    if (row.kind !== 'story' || row.state.kind !== 'idle') return []
    const facts = row.state.facts
    if (facts.kind !== 'needs-owner' || facts.need !== 'answer' || facts.onClosed === true) return []
    const norm = facts.detail.trim().toLowerCase().replace(/[.?!:\s]+$/, '').trim()
    if (NO_QUESTION.has(norm) || APPROVAL.has(norm) || isUnwrittenQuestion(facts.detail)) return []
    // docketship#380: a merge hold is the owner's to lift; an Answer thread would take "re-run hygiene, then merge" as its own decision.
    if (namesMergeHold(facts.detail)) return []
    if (ownerOnlyMatch(facts.detail, input.ownerOnlyOf(row.repo) ?? OWNER_ONLY_DEFAULT) !== null) return []
    if (!input.gated(row.repo) || input.queued(row.key)) return []
    const fingerprint = questionFingerprint(facts.detail, input.ruleVersionOf(row.repo))
    if (input.automation.some((record) => record.rule === 'parked-answer' && record.threadId === row.key && record.key === fingerprint)) return []
    return [{ key: row.key, fingerprint }]
  })
}
