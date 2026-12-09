// docketship#2610 (reqts/self-healing.md): invariant `record-not-final`. A runner that drops or marks one automation record id a second time in the same hub process left the record not final in
// the store (live incident, 2026-11-08: dropped settle records stayed `pending` and 1,400 of 3,000 log lines were the same drop; #2583 fixed that cause). The guard wraps the automation writer the
// settle and message runners share. Its event is the second successful `mark` of one id: it then writes the final status together with the record and logs once, through the hub heal runner
// (one repair per record id per 24 h). A third mark inside 24 h is passed to the writer as before. A `record` call for the id starts the id's life over, because a resend writes the record again.
import type { AutomationRecord } from '../../../src/core/model.ts'
import type { HubHeal } from './heal.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

const RECORD_NOT_FINAL = 'record-not-final'

export interface RecordFinalGuard {
  writer: AutomationWriter
  heal: Pick<HubHeal, 'run' | 'log'>
}

export function guardRecordFinal({ writer, heal }: RecordFinalGuard): AutomationWriter {
  /** The ids this process marked, and the record each was written with (`record` or `mark` handed it over). */
  const marked = new Set<string>()
  const known = new Map<string, AutomationRecord>()
  return {
    async record(id, record) {
      await writer.record(id, record)
      marked.delete(id)
      known.set(id, record)
    },
    async mark(id, status, record) {
      const base = record ?? known.get(id)
      if (!marked.has(id) || base === undefined) {
        await writer.mark(id, status, record)
        marked.add(id)
        if (record !== undefined) known.set(id, record)
        return
      }
      const outcome = await heal.run(
        { subject: `record:${id}`, invariant: RECORD_NOT_FINAL, cause: `${base.rule}:${status}`, reversal: `Mark the record pending again in the shared automation set (id ${id})` },
        async () => {
          await writer.record(id, { ...base, status })
          heal.log(RECORD_NOT_FINAL, `hub heal: record ${id} (${base.rule} for ${base.threadId}) was marked ${status} a second time; wrote its final status with the record`)
        },
      )
      // A repair that did not run (the 24 h cap) leaves the writer as it was.
      if (outcome === 'capped') await writer.mark(id, status, record)
    },
  }
}
