// reqts/automation-liveness.md: whether the answer pass is off, or silent, while a thread question waits for it. Pure: no I/O, no clock read.
import { keptWithOwner, OWNER_ONLY_DEFAULT, type AskSubject } from './answer-pass.js'

/** How long an enabled pass may have started nothing while an eligible question sits open. */
const SILENT_PASS_MS = 24 * 60 * 60_000

export interface OpenThreadQuestion {
  kind: AskSubject['kind']
  repo: string
  text: string
  askedAt: string
}

export interface AnswerPassFaultInput {
  enabled: boolean
  started: number
  /** The open questions of the threads the pass takes that carry no typed ask. */
  questions: readonly OpenThreadQuestion[]
  /** The repo's owner-only list, or undefined for the default list. */
  ownerOnly: (repo: string) => readonly string[] | undefined
  now: Date
}

/** The fault for a pass that is off, or enabled and never started, while a question it would take is open; null otherwise. `since` is the oldest such question's `askedAt`. */
export function answerPassFault(input: AnswerPassFaultInput): { reason: string; since: string } | null {
  const eligible = input.questions.filter((q) => keptWithOwner(q.text, input.ownerOnly(q.repo) ?? OWNER_ONLY_DEFAULT, q.kind) === null)
  const oldest = eligible.reduce<OpenThreadQuestion | null>((best, q) => (best === null || Date.parse(q.askedAt) < Date.parse(best.askedAt) ? q : best), null)
  if (oldest === null) return null
  const noun = eligible.length === 1 ? 'question waits' : 'questions wait'
  if (!input.enabled) return { reason: `answer pass is off while ${eligible.length} thread ${noun} for it`, since: oldest.askedAt }
  if (input.started === 0 && input.now.getTime() - Date.parse(oldest.askedAt) >= SILENT_PASS_MS) return { reason: `answer pass has not started in 24 hours while ${eligible.length} thread ${noun} for it`, since: oldest.askedAt }
  return null
}
