// docketship#4678: a post-merge check that ends failed starts its fix thread instead of asking the owner. This is the pick for the stories already parked with that question: a closed story whose
// card asks "Should a thread find why the post-merge check ... did not pass, and fix it?" gets the thread the question's recommended option names, and the bullet is answered. Pure.
import { postMergeAsked } from './park-question.js'
import type { AutomationRecord, Row, SubjectKey } from './model.js'

/** One closed story the hub starts a post-merge fix thread for; the `post-merge-fix` record (key: the merge sha, thread id: the PR's subject) spends the try. */
interface PostMergeFixPick {
  key: SubjectKey
  repo: string
  pr: number
  sha: string
  what: string
}

/** The subject key the `post-merge` records of a PR carry as their `threadId`. */
export const postMergeSubjectOf = (repo: string, pr: number): SubjectKey => `pr:${repo}#${pr}` as SubjectKey

/** True when the hub already started the fix thread for this merge sha. */
export const postMergeFixStarted = (automation: readonly AutomationRecord[], subject: string, sha: string): boolean =>
  automation.some((record) => record.rule === 'post-merge-fix' && record.threadId === subject && record.key === sha)

interface PostMergeFixInput {
  rows: readonly Row[]
  automation: readonly AutomationRecord[]
  /** True for a row whose launch already waits in the start queue. */
  queued: (key: SubjectKey) => boolean
  /** True when the repo passes the gate autostart uses (`gatedPolicy` leaves it an `autostart`). */
  gated: (repo: string) => boolean
}

/**
 * A closed story row whose card asks a parked post-merge question (`facts.onClosed`), in a gated repo, not queued, with no `post-merge-fix` record for the merge sha it names.
 * One merge sha earns one thread, whichever story's bullet names it.
 */
export function pickPostMergeFixes(input: PostMergeFixInput): PostMergeFixPick[] {
  const seen = new Set<string>()
  return input.rows.flatMap((row) => {
    if (row.kind !== 'story' || row.state.kind !== 'idle') return []
    const facts = row.state.facts
    if (facts.kind !== 'needs-owner' || facts.need !== 'answer' || facts.onClosed !== true) return []
    const asked = postMergeAsked(facts.detail)
    if (asked === null || !input.gated(row.repo) || input.queued(row.key)) return []
    const subject = postMergeSubjectOf(asked.repo, asked.pr)
    if (postMergeFixStarted(input.automation, subject, asked.sha) || seen.has(`${subject}\0${asked.sha}`)) return []
    seen.add(`${subject}\0${asked.sha}`)
    return [{ key: row.key, repo: asked.repo, pr: asked.pr, sha: asked.sha, what: asked.what }]
  })
}
