// docketship#4512: a post-merge run that fails three times parks the story its PR closed, and that story is usually closed already. a closed issue's `parked` is empty, and `closedFacts` reads a closed issue as `closed` before it
// reads its labels or its parked questions, so the question reached no card. A closed story that carries `needs-decision` and an unanswered parked post-merge question, for a merge sha with
// an `escalated` record, asks that question instead. Pure.
import { postMergeAsked } from './park-question.js'
import type { AutomationRecord, IssueFacts } from './model.js'

/** The parked post-merge question a closed story still asks, or null: the story is closed, carries `needs-decision`, and a bullet of `## Parked` asks about a merge sha whose runs wrote `escalated`. `recordsOf` reads the automation records of one PR subject key. */
export function closedPostMergeAsk(issue: Pick<IssueFacts, 'kind' | 'state' | 'labels' | 'closedAsks'>, recordsOf: (prSubject: string) => readonly AutomationRecord[]): string | null {
  if (issue.kind !== 'story' || issue.state !== 'closed' || !issue.labels.includes('needs-decision')) return null
  for (const bullet of issue.closedAsks ?? []) {
    const asked = postMergeAsked(bullet)
    if (asked === null) continue
    if (recordsOf(`pr:${asked.repo}#${asked.pr}`).some((r) => r.rule === 'post-merge' && r.key === asked.sha && r.value === 'escalated')) return bullet
  }
  return null
}
