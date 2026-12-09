// docketship#3248: which stories the hub's `close-claimed` rule closed on a thread that did not build them. Pure; `src/cli/commands/close-claimed-audit-cli.ts` reads the journal and prints what this returns.
import type { LaunchKind } from './model.js'
import { claimsStoryDone } from './work.js'

/** The slice of a hub journal event this reads (`packages/hub/src/journal-event.ts`). */
export interface CloseClaimedEvent {
  threadId: string
  subject: string
  kind: string
  at: string
  inputs: Record<string, unknown>
  output: Record<string, unknown>
}

interface ClosedStory {
  /** `story:owner/repo#N`. */
  subject: string
  closedAt: string
  threadId: string
  /** The claiming thread's branch when the event recorded it, else null. */
  branch: string | null
  /** The launch kinds the journal recorded for the thread; empty when the thread had no launch record. */
  launchKinds: string[]
  /** True when the claiming thread had a launch record of a claimant kind, or none and a branch naming the story (`claimsStoryDone`). */
  claimant: boolean
}

const STORY_SUBJECT = /^story:.+#(\d+)$/

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The stories `rule.close-claimed` closed since `sinceMs` (an event whose output value is null is the close; a string value is the reason the rule skipped), newest close per story,
 * each with the claiming thread's launch kinds and branch as the event recorded them. Listed by close time, oldest first.
 */
export function closedByClaim(events: readonly CloseClaimedEvent[], sinceMs: number): ClosedStory[] {
  const newest = new Map<string, ClosedStory>()
  for (const event of events) {
    const match = STORY_SUBJECT.exec(event.subject)
    if (event.kind !== 'rule.close-claimed' || match === null || event.output.value !== null || Date.parse(event.at) < sinceMs) continue
    const thread = isRecord(event.inputs.thread) ? event.inputs.thread : null
    const branch = thread !== null && typeof thread.branch === 'string' ? thread.branch : null
    const launches = Array.isArray(event.inputs.launches) ? event.inputs.launches.filter(isRecord) : []
    const launchKinds = launches.flatMap((l) => (typeof l.kind === 'string' ? [l.kind] : []))
    // The rule reads the first launch record that names the thread (`closeClaimedActions`), and the journal lists them in the ledger's order.
    const kind = launchKinds.length === 0 ? undefined : (launchKinds[0] as LaunchKind)
    const held = newest.get(event.subject)
    if (held === undefined || event.at > held.closedAt) {
      newest.set(event.subject, { subject: event.subject, closedAt: event.at, threadId: event.threadId, branch, launchKinds, claimant: claimsStoryDone(kind, { branch }, Number(match[1])) })
    }
  }
  return [...newest.values()].sort((a, b) => (a.closedAt < b.closedAt ? -1 : a.closedAt > b.closedAt ? 1 : 0))
}
