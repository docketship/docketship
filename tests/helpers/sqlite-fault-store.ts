// docketship#2867, #5127: a state store that fails the way a sqlite file another process holds locked fails. 'hang': a call never settles (a write waiting on the file's busy timeout).
// 'reject': a call rejects at once (`database is locked`, once the busy timeout ends). 'up': the store answers.
import type { StateStore } from '../../src/state/state-store.js'

export type StoreLink = 'hang' | 'reject' | 'up'

export interface SqliteFaultStore {
  store: StateStore
  set(link: StoreLink): void
  /** How many calls reached the inner store. */
  reached(): number
  /** The methods whose call was refused while the link was 'reject', with the first argument of each. */
  refused(): string[]
}

export function sqliteFaultStore(inner: StateStore, initial: StoreLink = 'hang'): SqliteFaultStore {
  let link: StoreLink = initial
  let reached = 0
  const refused: string[] = []
  // A call that hung rejects when the link changes: the busy timeout ends, as sqlite's does.
  const hung: Array<(error: Error) => void> = []
  const guard = <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    if (link === 'hang') return new Promise<R>((_, reject) => void hung.push(reject))
    if (link === 'reject') {
      refused.push(`${name}(${String(args[0])})`)
      return Promise.reject(new Error('database is locked'))
    }
    reached += 1
    return call(...args)
  }
  const store: StateStore = {
    get: guard('get', inner.get),
    set: guard('set', inner.set),
    delete: guard('delete', inner.delete),
    setIfAbsent: guard('setIfAbsent', inner.setIfAbsent),
    claimLease: guard('claimLease', inner.claimLease),
    renewLease: guard('renewLease', inner.renewLease),
    releaseLease: guard('releaseLease', inner.releaseLease),
    claimFenced: guard('claimFenced', inner.claimFenced),
    writeFenced: guard('writeFenced', inner.writeFenced),
    releaseFenced: guard('releaseFenced', inner.releaseFenced),
    putRecords: guard('putRecords', inner.putRecords),
    deleteRecords: guard('deleteRecords', inner.deleteRecords),
    getRecords: guard('getRecords', inner.getRecords),
    getAllRecords: guard('getAllRecords', inner.getAllRecords),
    append: guard('append', inner.append),
    readAfter: guard('readAfter', inner.readAfter),
    lastCursor: guard('lastCursor', inner.lastCursor),
    firstCursor: guard('firstCursor', inner.firstCursor),
    inventory: guard('inventory', inner.inventory),
    close: () => inner.close(),
    traffic: () => inner.traffic(),
  }
  return {
    store,
    set: (next) => {
      link = next
      if (next !== 'hang') for (const reject of hung.splice(0)) reject(new Error('database is locked'))
    },
    reached: () => reached,
    refused: () => refused,
  }
}
