// docketship#2257: the hub's `recoverStaleChecks` input of the GitHub class. A thread that ended on
// "WAITING ON CHECKS" for a PR whose checks finished more than 30 minutes ago gets one wake when a fresh PR read shows the same checks and merge state the mirror holds. The read is a github-class rule and
// the wake is a message-class effect (`staleRecoveryRunner`), so the github runner calls this only while the hub holds both leases, and the wake goes out through the message runner (`recoveryWake`).
// The bridge arms a timer heap entry for each retry; the hub's github runner passes every minute, and the `wake-observation` probe record holds the next read time, so no timer is armed here.
import { withReadyChecks } from '../../../src/core/checks.ts'
import type { AutomationAction, AutomationRecord, CheckTiers, LedgerSnapshot, Row, ThreadFacts } from '../../../src/core/model.ts'
import { nextActor, progressFingerprint } from '../../../src/core/wake-gate.ts'
import { newestAssistantMessage } from '../../../src/core/work.ts'
import { prsOfChecksWait } from '../../../src/core/checks-wait.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { StaleChecksInput } from './automation-github.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

/** What a fresh PR read answers (`readPrChecks`, `packages/hub/src/github-read/pr-state.ts`). */
export interface PrChecksRead {
  headSha: string
  checks: 'success' | 'failure' | 'pending' | 'none'
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  completedAt: string | null
}

type WakeAction = Extract<AutomationAction, { rule: 'wake' }>

export interface StaleChecksRecoveryOptions {
  /** The thread facts the derive reads (the agent link's list, as facts). */
  threads: () => Promise<readonly ThreadFacts[]>
  /** A fresh read of one PR's checks and merge state. docketship#4563: `tiers` is passed only for a repo whose `checks.ready` is set; the read then counts those contexts alone. */
  prChecks: (pr: { repo: string; number: number; url: string }, tiers?: CheckTiers) => Promise<PrChecksRead>
  /** Sends the wake through the message class. */
  wake: (action: WakeAction, event: string, value: string) => Promise<{ outcome: string; detail?: string }>
  /** The shared `automation` set's writer (the journaled one), for the probe record. */
  automation: Pick<AutomationWriter, 'record'>
  /** True while the store names this hub the github class's owner; asked right before each write. */
  holds: () => Promise<boolean>
  now: () => Date
  newId: () => string
  warn: (message: string) => void
}

const FIVE_MINUTES = 5 * 60_000
/** The wait after the newest check finished before a missed wake is repaired (the bridge's 30 minutes). */
const CHECKS_SETTLED_MS = 30 * 60_000

/** As the bridge's `foreignThread`: a thread another bridge launched and this ledger holds no launch of. */
const foreignIn = (ledger: LedgerSnapshot, threadId: string): boolean =>
  (ledger.foreign ?? []).some((l) => l.threadId === threadId) && !ledger.launches.some((l) => l.threadId === threadId)

export function createStaleChecksRecovery(options: StaleChecksRecoveryOptions): (input: StaleChecksInput) => Promise<void> {
  const { warn } = options
  return async ({ rows, github, ledger, actions, policy }) => {
    const facts = await options.threads()
    // #1023: one pass can reach the same thread through two rows; remember what this pass recorded.
    const recorded = new Set<string>()
    for (const row of rows as readonly Row[]) {
      if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended' || row.state.work.draining) continue
      const work = row.state.work
      if (work.ending.kind !== 'waiting-on' || work.ending.wait.kind !== 'checks') continue
      const threadId = work.thread.threadId
      if (foreignIn(ledger, threadId)) continue
      if (actions.some((a) => 'threadId' in a && a.threadId === threadId)) continue
      if (ledger.automation.some((r) => r.threadId === threadId && r.rule === 'wake' && r.status === 'pending')) continue
      const thread = facts.find((t) => t.threadId === threadId)
      const message = thread === undefined ? null : newestAssistantMessage(thread, false)
      if (message === null || !/^\s*WAITING ON CHECKS\b/.test(message.text.trimEnd().split(/\r?\n/).at(-1) ?? '')) continue
      const ref = work.ending.pr
      const matching = prsOfChecksWait(row, ref, github.prs)
      if (matching.length !== 1) continue
      // docketship#4563: the mirror's snapshot and the fresh read are both read through the repo's check tiers, so a batch context never splits them.
      const tiers = policy?.repos[matching[0]!.repo.toLowerCase()]?.checks
      const snap = withReadyChecks(matching[0]!, tiers)
      if (snap.headSha === null) continue
      const key = `checks:${snap.headSha}`
      if (ledger.automation.some((r) => r.rule === 'wake' && r.threadId === threadId && r.key === key)) continue
      const probeKey = `${snap.key}@probe:${snap.headSha}:${message.id}`
      const probe = ledger.automation.filter((r) => r.rule === 'wake-observation' && r.threadId === threadId && r.key === probeKey).at(-1)
      const next = Date.parse(probe?.value ?? '')
      if (Number.isFinite(next) && next > options.now().getTime()) continue
      let retryAt = options.now().getTime() + FIVE_MINUTES
      try {
        const ref = { repo: snap.repo, number: snap.number, url: snap.url }
        const current = tiers?.ready === undefined || tiers.ready.length === 0 ? await options.prChecks(ref) : await options.prChecks(ref, tiers)
        const completed = Date.parse(current.completedAt ?? '')
        if (current.headSha === snap.headSha && (current.checks === 'success' || current.checks === 'failure') && Number.isFinite(completed)) { // tiered: the fresh read goes through readPrChecks with the repo's tiers
          retryAt = completed + CHECKS_SETTLED_MS + 1
          if (retryAt <= options.now().getTime() && current.checks === snap.checks && current.mergeable === snap.mergeable) {
            // #1090: the retry delivers a wake the bridge missed, so the state may read exactly as when the thread ended; it waits while a person acts next.
            const storyRow = rows.find((r) => r.kind === 'story' && r.state.kind === 'busy' && r.state.work.kind === 'ended' && r.state.work.thread.threadId === threadId)
            const issue = github.issues.find((i) => i.key === (storyRow?.key ?? row.key) && i.state === 'open')
            const fingerprint = progressFingerprint(snap, issue)
            if (nextActor(snap, issue, rows.find((r) => r.key === snap.key)?.state.facts) === 'agent') {
              const action: WakeAction = { rule: 'wake', threadId, subject: row.key, pr: { repo: snap.repo, number: snap.number, url: snap.url }, text: '', value: `${snap.checks}|${snap.mergeable}`, recoveryHead: snap.headSha, sourceMessageId: message.id, wakeHead: snap.headSha }
              const sent = await options.wake(action, `checks finished: ${current.checks}; mergeable: ${current.mergeable}`, `${action.value}|${fingerprint}`)
              if (sent.outcome === 'spent') {
                // #1247: a spent story budget sends nothing; the read is tried again in five minutes.
                warn(`stale checks wake for ${threadId} not sent: ${sent.detail ?? 'the story budget is spent'}`)
                retryAt = options.now().getTime() + FIVE_MINUTES
              } else {
                continue
              }
            } else {
              continue
            }
          }
          if (retryAt <= options.now().getTime()) retryAt = options.now().getTime() + FIVE_MINUTES
        }
      } catch (error) {
        warn(`stale checks read failed for ${snap.repo}#${snap.number}: ${errorMessage(error)}`)
      }
      // #1023: one probe record per retry instant is enough.
      const nextProbe = new Date(retryAt).toISOString()
      if (probe?.value !== nextProbe && !recorded.has(probeKey)) {
        if (!(await options.holds())) return
        const record: AutomationRecord = { threadId, rule: 'wake-observation', key: probeKey, value: nextProbe, at: options.now().toISOString(), messageId: null, status: 'sent' }
        await options.automation.record(options.newId(), record)
        recorded.add(probeKey)
      }
    }
  }
}

