// docketship#3983 (reqts/queue-dropped-fix.md): invariant `queue-ejected`. GitHub's merge queue can drop a PR it accepted (a failed `merge_group` run, a conflict with the queue ahead). The PR stays open at the
// same head with its snapshot reading `auto` or `mergeable`, and the `merge-queued` record that `merge-landing.ts` wrote at the enqueue still stands with no `merge-landed` record after it.
// Each such PR row gets one deadline (`RowDeadlines`) at the record's time plus 3 minutes, cancelled when the row stops qualifying (the snapshot shows a queue entry, the row went red or draft, the PR closed).
// When it fires, one single-PR live read decides, because the REST etag reuse and the webhook path can leave a snapshot stale: open, same head and out of the queue writes one `heal:queue-ejected` record keyed
// at the head sha. `prFacts` reads that record as `red` with the reason `removed from the merge queue`, and the Fix rule starts one thread per red head sha.
// The record is written directly, not through `HubHeal.run`: its 24 h cap per subject would drop the second ejection of a PR that got a new head inside a day. One record per sha, no retry on the sha.
// docketship#5009: after the write it hands the record to `escalate` (`HubHeal.escalate`), so a repair that repeats files or comments its `self-heal` story like every other repair.
// docketship#107: the hand-off to `escalate` happens only for a PR in docketship's own repo. A queue ejection in another repo comes from that repo's failing checks, so the record is written and no docketship story is filed or commented.
// docketship#5308: a live read that finds an auto-merge request and no queue entry looks again 5 minutes on: GitHub adds such a PR to the queue only after its checks pass.
import { healRecord, HEAL_INVARIANTS, type HealRepair } from '../../../src/core/heal.ts'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.ts'
import { ownRepo } from '../../../src/core/own-repo.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { RowDeadlines } from './row-deadlines.ts'

/** How long after the `merge-queued` record the snapshot may still lack a queue entry before the live read looks. */
const GRACE_MS = 3 * 60_000
/** How long after a live read that found the PR queued (or failed) the next look waits. */
const RECHECK_MS = 5 * 60_000
const INVARIANT = 'queue-ejected'
const SUBJECT = /^pr:(.+)#(\d+)$/

/** What one live single-PR read returns. */
export interface LivePr {
  /** GitHub's PR state: `OPEN`, `CLOSED` or `MERGED`. */
  state: string
  headSha: string | null
  /** `isInMergeQueue`: the PR holds a queue entry now. */
  inQueue: boolean
  /** docketship#5308: `autoMergeRequest` is set. On a merge-queue base, GitHub holds a PR whose checks still run this way and adds it to the queue once they pass. */
  autoMerge: boolean
}

export interface QueueEjectedOptions {
  deadlines: RowDeadlines
  /** The automation records whose thread id is this PR row, from the maintained index. */
  recordsOf: (subject: SubjectKey) => readonly AutomationRecord[]
  /** One live GraphQL read of one PR (state, head sha, queue membership); it throws when the read fails. */
  readPr: (repo: string, number: number) => Promise<LivePr>
  /** Writes the heal record. */
  record: (record: AutomationRecord, commandId: string) => Promise<void>
  /** Runs after a write so the merged ledger holds it before the next read. */
  afterWrite?: () => Promise<void>
  /** docketship#5009: files or comments the invariant's story for the record just written (`HubHeal.escalate`). Absent: no story. */
  escalate?: (repair: HealRepair) => Promise<void>
  /** The clock in epoch ms. */
  now: () => number
  newId: () => string
  warn: (message: string) => void
}

export interface QueueEjected {
  /** Arms a deadline for each `auto`, `needs-review` or unqueued `mergeable` PR row that has a `merge-queued` record at some head sha and no `merge-landed` record, and cancels the deadline of a row that stopped qualifying. Call it with the rows a pass just read. */
  sync(rows: readonly Row[]): void
  /** Runs the check for one PR now (the deadline calls it). */
  fire(subject: SubjectKey): void
  /** Resolves when every check a deadline started has finished. */
  settled(): Promise<void>
}

/** The head sha a `merge-queued` record names (its value is JSON `{ headSha, via }`), or null when the value does not parse. */
function queuedHead(record: AutomationRecord): string | null {
  try {
    const value = JSON.parse(record.value ?? '') as { headSha?: unknown }
    return typeof value.headSha === 'string' && value.headSha !== '' ? value.headSha : null
  } catch {
    return null
  }
}

/** The newest `merge-queued` record of one PR subject's records with a head sha, and its sha; null when the PR has none or a `merge-landed` record. `merge-stalled` reads it too (docketship#4545). */
export function queuedOf(records: readonly AutomationRecord[]): { record: AutomationRecord; sha: string } | null {
  if (records.some((r) => r.rule === 'merge-landed')) return null
  let found: { record: AutomationRecord; sha: string } | null = null
  for (const r of records) {
    if (r.rule !== 'merge-queued') continue
    const sha = queuedHead(r)
    if (sha !== null && (found === null || Date.parse(r.at) >= Date.parse(found.record.at))) found = { record: r, sha }
  }
  return found
}

export function createQueueEjected(options: QueueEjectedOptions): QueueEjected {
  /** The head sha each armed row was armed for. */
  const armed = new Map<SubjectKey, string>()
  /** The `subject@sha` pairs this process wrote; the ledger poll can lag the write. */
  const written = new Set<string>()
  const running = new Set<Promise<void>>()

  const healedAt = (subject: SubjectKey, sha: string, records: readonly AutomationRecord[]): boolean => written.has(`${subject}@${sha}`) || records.some((r) => r.rule === `heal:${INVARIANT}` && r.key === sha)

  const arm = (subject: SubjectKey, atMs: number): void => options.deadlines.set(subject, atMs, () => start(subject))

  async function check(subject: SubjectKey): Promise<void> {
    const sha = armed.get(subject)
    const at = SUBJECT.exec(subject)
    if (sha === undefined || at === null) return
    const records = options.recordsOf(subject)
    if (healedAt(subject, sha, records) || records.some((r) => r.rule === 'merge-landed')) return
    let live: LivePr
    try {
      live = await options.readPr(at[1] as string, Number(at[2]))
    } catch (error) {
      options.warn(`hub heal: queue-ejected live read of ${subject} failed, looking again: ${errorMessage(error)}`)
      arm(subject, options.now() + RECHECK_MS)
      return
    }
    // The head moved or the PR closed: the row re-derives and a new head has no record.
    if (live.state !== 'OPEN' || live.headSha !== sha) return
    // docketship#5308: an auto-merge request with no queue entry is a PR waiting on its checks to join the queue, not one the queue dropped.
    if (live.inQueue || live.autoMerge) {
      arm(subject, options.now() + RECHECK_MS)
      return
    }
    const key = `${subject}@${sha}`
    written.add(key)
    const repair: HealRepair = { subject, invariant: INVARIANT, cause: sha, reversal: HEAL_INVARIANTS[INVARIANT]?.reversal ?? '', at: new Date(options.now()).toISOString(), commandId: `hub:heal:${options.newId()}` }
    try {
      await options.record({ ...healRecord(repair), messageId: null, status: 'sent' }, repair.commandId)
    } catch (error) {
      written.delete(key)
      throw error
    }
    await options.afterWrite?.().catch((error: unknown) => options.warn(`hub heal: the ledger was not re-read: ${errorMessage(error)}`))
    // docketship#107 (owner answer, 2026-12-13): a PR that left the queue in another repo failed that repo's own checks, and no docketship code change stops it. The record above stays (the row reads red and the Fix rule starts its thread); only the docketship story is skipped.
    if (at[1] === ownRepo()) await options.escalate?.(repair)
  }

  const start = (subject: SubjectKey): void => {
    const run = check(subject).catch((error: unknown) => options.warn(`hub heal: queue-ejected for ${subject} failed: ${errorMessage(error)}`))
    running.add(run)
    const release = (): void => void running.delete(run)
    void run.then(release, release)
  }

  return {
    sync(rows) {
      const live = new Set<SubjectKey>()
      for (const row of rows) {
        if (row.kind !== 'pr') continue
        const facts = row.state.facts
        if (!(facts.kind === 'auto' || facts.kind === 'needs-review' || (facts.kind === 'mergeable' && facts.queued !== true))) continue
        const records = options.recordsOf(row.key)
        const queued = queuedOf(records)
        if (queued === null || healedAt(row.key, queued.sha, records)) continue
        live.add(row.key)
        if (armed.get(row.key) === queued.sha) continue
        armed.set(row.key, queued.sha)
        arm(row.key, Date.parse(queued.record.at) + GRACE_MS)
      }
      for (const subject of [...armed.keys()]) {
        if (live.has(subject)) continue
        armed.delete(subject)
        options.deadlines.cancel(subject)
      }
    },
    fire: start,
    async settled() {
      while (running.size > 0) await Promise.all([...running])
    },
  }
}
