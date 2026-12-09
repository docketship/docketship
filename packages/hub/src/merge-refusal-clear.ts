// docketship#4067: the hub's check for a held PR whose merge refusal named a repo setting. A PR row that reads `needs-review` with a refusal stamp has its repo's `autoMergeAllowed` read (once per repo per
// interval); when the setting now allows auto-merge, one `heal:merge-cause-cleared` record is written at the head sha. `spentMergeRecord` then ignores the refusal, so the merge lane offers the sha again,
// and the refusal moves to the card's History (`refusalHistory`). A failed read writes nothing and is read again at the next interval.
// docketship#5010: the record is written here, not through `HubHeal.run`, so after each write the check hands it to `escalate` (`HubHeal.escalate`) and a repeat files or comments its `self-heal` story.
import { HEAL_INVARIANTS, type HealRepair } from '../../../src/core/heal.ts'
import { clearedValueOf, MERGE_CLEARED_RULE, pickMergeRefusalClears } from '../../../src/core/merge-refusal.ts'
import type { AutomationRecord, Row } from '../../../src/core/model.ts'
import { errorMessage } from '../../../src/util/errors.ts'

/** How long a repo's setting read stands before the next sync reads it again. */
const READ_INTERVAL_MS = 5 * 60_000

/** The heal invariant of the record this check writes: `heal:merge-cause-cleared` (`MERGE_CLEARED_RULE`). */
const INVARIANT = 'merge-cause-cleared'

export interface MergeRefusalClearOptions {
  /** The automation records of one PR row, from the maintained index. */
  recordsOf: (subject: string) => readonly AutomationRecord[]
  /** One read of the repo's `autoMergeAllowed`; it throws when the read fails. */
  readAutoMergeAllowed: (repo: string) => Promise<boolean>
  /** Writes the clear record. */
  record: (record: AutomationRecord, commandId: string) => Promise<void>
  /** Runs after a write so the merged ledger holds it before the next read. */
  afterWrite?: () => Promise<void>
  /** docketship#5010: files or comments the `merge-cause-cleared` story for the record just written (`HubHeal.escalate`). Absent: no story. */
  escalate?: (repair: HealRepair) => Promise<void>
  now: () => number
  newId: () => string
  warn: (message: string) => void
}

export interface MergeRefusalClear {
  /** Looks at the held PR rows that carry a refusal stamp and starts one read for each repo whose last read is older than the interval. */
  sync(rows: readonly Row[]): void
  /** Resolves when every read a sync started has finished. */
  settled(): Promise<void>
}

export function createMergeRefusalClear(options: MergeRefusalClearOptions): MergeRefusalClear {
  /** The newest `sync` input per repo: the PRs to check when the read answers. */
  const pending = new Map<string, Array<{ key: string; repo: string; headSha: string }>>()
  const readAt = new Map<string, number>()
  const running = new Set<Promise<void>>()

  async function check(repo: string): Promise<void> {
    let allowed: boolean
    try {
      allowed = await options.readAutoMergeAllowed(repo)
    } catch (error) {
      options.warn(`merge-refusal-clear: reading ${repo} failed: ${errorMessage(error)}`)
      return
    }
    const prs = pending.get(repo) ?? []
    const picks = pickMergeRefusalClears({ prs, automation: prs.flatMap((p) => options.recordsOf(p.key)), probes: { autoMergeAllowed: () => allowed } })
    for (const pick of picks) {
      const at = new Date(options.now()).toISOString()
      const record: AutomationRecord = { threadId: pick.key, rule: MERGE_CLEARED_RULE, key: pick.sha, value: clearedValueOf(pick.refusal, pick.at), at, messageId: null, status: 'sent' } as AutomationRecord
      const repair: HealRepair = { subject: pick.key, invariant: INVARIANT, cause: pick.sha, reversal: HEAL_INVARIANTS[INVARIANT]?.reversal ?? '', at, commandId: options.newId() }
      try {
        await options.record(record, repair.commandId)
      } catch (error) {
        options.warn(`merge-refusal-clear: writing the record for ${pick.key} failed: ${errorMessage(error)}`)
        continue
      }
      await options.escalate?.(repair)
    }
    if (picks.length > 0) await options.afterWrite?.()
  }

  return {
    sync(rows) {
      pending.clear()
      for (const row of rows) {
        const facts = row.state.facts
        if (row.kind !== 'pr' || facts.kind !== 'needs-review' || facts.refusal === undefined) continue
        pending.set(row.repo, [...(pending.get(row.repo) ?? []), { key: row.key, repo: row.repo, headSha: facts.refusal.sha }])
      }
      for (const repo of pending.keys()) {
        const last = readAt.get(repo)
        if (last !== undefined && options.now() - last < READ_INTERVAL_MS) continue
        readAt.set(repo, options.now())
        const task = check(repo).finally(() => running.delete(task))
        running.add(task)
      }
    },
    async settled() {
      while (running.size > 0) await Promise.all([...running])
    },
  }
}
