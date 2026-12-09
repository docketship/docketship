// docketship#5579: a `StateStore` whose `launch` and `automation` record sets live in the hub's SQLite store (the shared `ledger` table, row `<set>:<id>`) and nowhere else. Reads and writes of those
// two sets go to `hub`; every other set, key and log passes through to `inner`. A write that fails throws: the hub store is the only copy, so nothing logs and carries on.
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { isLedgerSet, ledgerId, ledgerItem } from './hub-records.ts'

export function createHubLedgerStore(inner: StateStore, hub: HubStore, log: (message: string) => void): StateStore {
  return {
    ...inner,
    async putRecords(set, records) {
      if (!isLedgerSet(set)) return inner.putRecords(set, records)
      const items = Object.entries(records).flatMap(([id, value]) => {
        const item = ledgerItem(set, id, value)
        if (item === undefined) log(`hub store: ${set} record ${id} skipped: it does not parse`)
        return item === undefined ? [] : [item]
      })
      hub.upsert('ledger', items)
    },
    async deleteRecords(set, ids) {
      if (!isLedgerSet(set)) return inner.deleteRecords(set, ids)
      return hub.remove('ledger', ids.map((id) => ({ id: ledgerId(set, id) }))).length
    },
    async getRecords(set, ids) {
      if (!isLedgerSet(set)) return inner.getRecords(set, ids)
      return Object.fromEntries(ids.flatMap((id) => {
        const row = hub.ledgerRecord(ledgerId(set, id))
        return row === undefined ? [] : [[id, row.data] as const]
      }))
    },
    async getAllRecords(set) {
      if (!isLedgerSet(set)) return inner.getAllRecords(set)
      const prefix = `${set}:`
      return Object.fromEntries(hub.listLedger(prefix).map((row) => [row.id.slice(prefix.length), row.data]))
    },
  }
}
