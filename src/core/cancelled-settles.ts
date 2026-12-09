// docketship#2255: the settle-cancelled rule's pure half, read by the hub's settle class (packages/hub/src/automation-settle.ts).
import { isLiveRun, type AutomationAction, type AutomationRecord, type LedgerSnapshot, type Row, type T3Snapshot } from './model.js'
import { buildLedgerFacts, type LedgerFacts } from './ledger-facts.js'
import { activeRun, newestMessage, openSubagents } from './work.js'

type CancelledSettle = Extract<AutomationAction, { rule: 'settle-cancelled' }>

/** The newest `stop-request` record that is not dropped for this run: a person pressed docketship's Stop on it. A run with no id has none. */
export const stopRequestFor = (automation: readonly AutomationRecord[], threadId: string, runId: string | null): AutomationRecord | undefined =>
  runId === null ? undefined : [...automation].reverse().find((r) => r.rule === 'stop-request' && r.threadId === threadId && r.key === runId && r.status !== 'dropped')

/** The first item of `items` for each thread id, as `find` would return it. */
export function firstBy<T extends { threadId: string }>(items: readonly T[]): Map<string, T> {
  const out = new Map<string, T>()
  for (const item of items) if (!out.has(item.threadId)) out.set(item.threadId, item)
  return out
}

/** Cancellation is terminal only after all queued work and subagents drain. One action per bound thread. `foreign` says a thread belongs to a remote environment this process did not launch. */
export function cancelledSettles({ rows, ledger, t3, foreign, facts }: { rows: readonly Row[]; ledger: LedgerSnapshot; t3: T3Snapshot; foreign: (threadId: string) => boolean; /** docketship#4743: the facts of this ledger when the caller holds them; absent, the ledger is read here. */ facts?: LedgerFacts }): CancelledSettle[] {
  if (t3.problem !== null) return []
  // docketship#4628: each list is read once into a map, so a derive over many ended threads does not search the ledger and the thread list once per row.
  const ledgerFacts = facts ?? buildLedgerFacts(ledger.automation)
  const threads = firstBy(t3.threads)
  // docketship#4926: indexed on the first row that needs a launch, so a pass with no cancelled thread reads no launch.
  let launches: Map<string, LedgerSnapshot['launches'][number]> | undefined
  const brokenEnvironments = new Set((t3.environments ?? []).filter((environment) => environment.problem !== null).map((environment) => environment.id))
  const seen = new Set<string>()
  const result: CancelledSettle[] = []
  // Story rows win over PR rows when both refer to the same thread.
  for (const row of [...rows].sort((a, b) => Number(b.kind === 'story') - Number(a.kind === 'story'))) {
    if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended' || row.state.work.draining || row.state.work.ending.kind === 'question-cancelled') continue
    const threadId = row.state.work.thread.threadId
    if (seen.has(threadId) || ledgerFacts.settledCancelled(threadId)) continue
    const thread = threads.get(threadId)
    if (thread === undefined || thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null || thread.openUserInput !== null || openSubagents(thread).length > 0 || newestMessage(thread)?.role === 'user') continue
    if (foreign(threadId) || (thread.environmentId !== undefined && brokenEnvironments.has(thread.environmentId))) continue
    const run = activeRun(thread)
    if (run === null || thread.runs.some((r) => isLiveRun(r.status))) continue
    const stop = run.runId === null ? undefined : ledgerFacts.stopFor(threadId, run.runId)
    if (run.status !== 'cancelled' && !(run.status === 'interrupted' && stop !== undefined)) continue
    launches ??= firstBy(ledger.launches)
    const launch = launches.get(threadId)
    const subject = launch?.subjectKey.startsWith('story:') ? launch.subjectKey : row.key
    // docketship#3260: a Fix thread whose run T3 cancelled settles too, so its PR row leaves `busy` and the next tick can launch Fix again (live: prediction#2126 sat busy for 13 days).
    // A docketship Stop on the run is a person's choice to stop Fix, so that thread keeps waiting for the owner.
    const fixCancelledByT3 = launch?.kind === 'fix' && stop === undefined
    if (!subject.startsWith('story:') && launch?.kind !== 'cleanup' && !fixCancelledByT3) continue
    seen.add(threadId)
    result.push({ rule: 'settle-cancelled', threadId, subject, ordinal: run.ordinal, cleanup: launch?.kind === 'cleanup', ...(stop?.value == null ? {} : { actor: stop.value }) })
  }
  return result
}

