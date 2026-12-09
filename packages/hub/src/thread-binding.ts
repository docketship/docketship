// docketship#2908: the hub keeps each thread's bound subjects between derive passes, so a pass that one thread's change started rebinds that thread and no other.
// The subjects a thread binds to come from `threadBinds` (the rule `bind` applies); this index holds the result per thread id and answers `bind`'s per-subject lists from it.
// docketship#4267: two machines can report one thread id (the live hub held 8 on 2026-11-26). Such an id keeps one entry per copy beside its union, and a sync still rebinds only the ids it names.
import type { LedgerSnapshot, SubjectKey, ThreadFacts } from '../../../src/core/model.ts'
import { createdAtMs, launchCovers, threadBinds } from '../../../src/core/work.ts'

interface Held {
  /** The subjects the thread binds to (none for a subagent thread). */
  subjects: SubjectKey[]
  /** The child thread ids its subagents point at (none while the thread binds to no subject). */
  children: string[]
}

/** docketship#2941: what the caller already knows about the ledger, so a sync reads no launch record: the cover of a thread's launch, and the thread ids whose cover moved. */
interface LedgerHints {
  coversOf(threadId: string): readonly SubjectKey[] | undefined
  coversMoved: Iterable<string>
  /** False when the ledger's adopted bindings cannot have moved since the last sync, so they are not compared. */
  adoptedMoved: boolean
}

export interface ThreadBinding {
  /**
   * Brings the index to `threads` and `ledger`. `touched` names the thread ids whose facts moved: only those are rebound, plus each thread a ledger adoption or launch cover moved for.
   * `undefined` rebinds every thread, and so does a thread list whose size differs from the index's.
   * Without `hints` the ledger's launch records are read for their covers, and compared with the last sync's.
   */
  sync(threads: readonly ThreadFacts[], ledger: LedgerSnapshot, touched: Iterable<string> | undefined, hints?: LedgerHints): void
  /** The thread with this id in the list of the last sync. */
  threadById(threadId: string): ThreadFacts | undefined
  /** The subjects a thread id binds to, or its parent's subjects when it is a subagent's child; now and as of before the last sync, so a thread that left a subject still names it. */
  subjectsOfThread(threadId: string): SubjectKey[]
  /** What `bind(threads, ledger).get(subject)` answers over the threads of the last sync: newest first, ties in input order. */
  boundOf(subject: SubjectKey): readonly ThreadFacts[]
  /** Rebinds every thread from `threads` and `ledger`, and returns the thread ids whose held answer differed from the rebind (a change nothing told the index of). */
  verify(threads: readonly ThreadFacts[], ledger: LedgerSnapshot): string[]
}

export function createThreadBinding(): ThreadBinding {
  let threads: readonly ThreadFacts[] = []
  let ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }
  let adoptedSeen: LedgerSnapshot['adopted'] = {}
  let coversOf: (threadId: string) => readonly SubjectKey[] | undefined = () => undefined
  /** The covers `threadBinds` reads, through whatever `coversOf` is now. */
  const covers: Pick<ReadonlyMap<string, readonly SubjectKey[]>, 'get'> = { get: (threadId) => coversOf(threadId) }
  /** The covers map of the last sync made without hints, for comparing with the next. */
  let coversSeen: ReadonlyMap<string, readonly SubjectKey[]> = new Map()
  /** Each thread id's last position in `threads`. A slot is checked against the id before it is used. */
  let slots = new Map<string, number>()
  /** docketship#4267: every position of each id that appears more than once in `threads`, in list order. */
  let twinSlots = new Map<string, number[]>()
  /** The positions `twinSlots` holds beyond each id's first, so `slots.size + twinExtra` is the list length the slots were read from. */
  let twinExtra = 0
  /** Per thread id: its subjects and children, the union over its copies for an id that appears twice. */
  let held = new Map<string, Held>()
  /** docketship#4267: each copy's own subjects and children, for an id that appears more than once; a subagent's child takes the subjects of the copy that names it. */
  let twins = new Map<string, Held[]>()
  /** The copies `twins` holds beyond each id's first, so `held.size + heldExtra` is the number of list entries the index holds. */
  let heldExtra = 0
  let bySubject = new Map<SubjectKey, Set<string>>()
  let parents = new Map<string, Set<string>>()
  /** The answers as of before the last sync: the touched ids' own, or after a full rebind the ids whose old answer held a subject the new one lacks. */
  let before = new Map<string, SubjectKey[]>()

  const childrenOf = (thread: ThreadFacts): string[] => thread.subagents.flatMap((agent) => (agent.childThreadId === null ? [] : [agent.childThreadId]))

  const subjectsFrom = (heldBy: ReadonlyMap<string, Held>, twinsBy: ReadonlyMap<string, readonly Held[]>, parentsBy: ReadonlyMap<string, ReadonlySet<string>>, threadId: string): SubjectKey[] => {
    const found = new Set<SubjectKey>(heldBy.get(threadId)?.subjects)
    for (const parent of parentsBy.get(threadId) ?? []) {
      const copies = twinsBy.get(parent)
      if (copies === undefined) for (const subject of heldBy.get(parent)?.subjects ?? []) found.add(subject)
      else for (const copy of copies) if (copy.children.includes(threadId)) for (const subject of copy.subjects) found.add(subject)
    }
    return [...found]
  }

  const link = <K>(map: Map<K, Set<string>>, key: K, id: string): void => {
    const ids = map.get(key)
    if (ids === undefined) map.set(key, new Set([id]))
    else ids.add(id)
  }
  const unlink = <K>(map: Map<K, Set<string>>, key: K, id: string): void => {
    const ids = map.get(key)
    ids?.delete(id)
    if (ids?.size === 0) map.delete(key)
  }

  const heldOf = (thread: ThreadFacts): Held => {
    const subjects = threadBinds(thread, ledger.adopted, covers)
    return { subjects, children: subjects.length === 0 ? [] : childrenOf(thread) }
  }

  /** Holds the copies of one thread id the list has now (none: the id left). */
  const place = (threadId: string, copies: readonly ThreadFacts[]): void => {
    const first = copies[0]
    if (first === undefined) return
    let entry: Held
    if (copies.length === 1) entry = heldOf(first)
    else {
      const each = copies.map(heldOf)
      twins.set(threadId, each)
      heldExtra += each.length - 1
      entry = { subjects: [...new Set(each.flatMap((copy) => copy.subjects))], children: [...new Set(each.flatMap((copy) => copy.children))] }
    }
    held.set(threadId, entry)
    for (const subject of entry.subjects) link(bySubject, subject, threadId)
    for (const child of entry.children) link(parents, child, threadId)
  }

  const unplace = (threadId: string): void => {
    const old = held.get(threadId)
    if (old === undefined) return
    for (const subject of old.subjects) unlink(bySubject, subject, threadId)
    for (const child of old.children) unlink(parents, child, threadId)
    held.delete(threadId)
    const copies = twins.get(threadId)
    if (copies !== undefined) heldExtra -= copies.length - 1
    twins.delete(threadId)
  }

  /** Reads each thread's id into `slots`, and every position of an id that appears more than once into `twinSlots`. */
  const reslot = (): void => {
    slots = new Map()
    twinSlots = new Map()
    twinExtra = 0
    threads.forEach((thread, index) => {
      const last = slots.get(thread.threadId)
      if (last !== undefined) {
        const positions = twinSlots.get(thread.threadId)
        if (positions === undefined) twinSlots.set(thread.threadId, [last, index])
        else positions.push(index)
        twinExtra += 1
      }
      slots.set(thread.threadId, index)
    })
  }

  /** The list's copies of a thread id, read through its slots; undefined when the id has no slot or a slot no longer holds it. */
  const copiesAt = (threadId: string): ThreadFacts[] | undefined => {
    const last = slots.get(threadId)
    if (last === undefined) return undefined
    const copies: ThreadFacts[] = []
    for (const index of twinSlots.get(threadId) ?? [last]) {
      const thread = threads[index]
      if (thread?.threadId !== threadId) return undefined
      copies.push(thread)
    }
    return copies
  }

  /**
   * docketship#2935: the answers a full rebuild changed. `subjectsOfThread` names a subject a thread left, so the rebuild keeps each id's old answer when it holds a subject the new one lacks, and nothing else:
   * a closure over the replaced maps held a whole second generation (1 MB on the live hub) until the next sync.
   */
  const leftBy = (oldHeld: ReadonlyMap<string, Held>, oldTwins: ReadonlyMap<string, readonly Held[]>, oldParents: ReadonlyMap<string, ReadonlySet<string>>): Map<string, SubjectKey[]> => {
    const out = new Map<string, SubjectKey[]>()
    const ids = new Set<string>([...oldHeld.keys(), ...oldParents.keys()])
    for (const id of ids) {
      const was = subjectsFrom(oldHeld, oldTwins, oldParents, id)
      if (was.length === 0) continue
      const now = new Set(subjectsFrom(held, twins, parents, id))
      if (was.some((subject) => !now.has(subject))) out.set(id, was)
    }
    return out
  }

  const fullRebuild = (): void => {
    const oldHeld = held
    const oldTwins = twins
    const oldParents = parents
    before = new Map()
    held = new Map()
    twins = new Map()
    heldExtra = 0
    bySubject = new Map()
    parents = new Map()
    reslot()
    for (const id of slots.keys()) place(id, copiesAt(id) ?? [])
    before = leftBy(oldHeld, oldTwins, oldParents)
  }

  /** The thread ids a launch cover moved between the last sync made without hints and this one. */
  const coversMoves = (nextCovers: ReadonlyMap<string, readonly SubjectKey[]>): Set<string> => {
    const ids = new Set<string>()
    for (const [id, subjects] of nextCovers) if (coversSeen.get(id)?.join('\n') !== subjects.join('\n')) ids.add(id)
    for (const id of coversSeen.keys()) if (!nextCovers.has(id)) ids.add(id)
    return ids
  }

  /** The thread ids an adoption moved between the last sync and this one. */
  const adoptedMoves = (next: LedgerSnapshot): Set<string> => {
    const ids = new Set<string>()
    if (next.adopted !== adoptedSeen) {
      for (const id of Object.keys(next.adopted)) if (adoptedSeen[id] !== next.adopted[id]) ids.add(id)
      for (const id of Object.keys(adoptedSeen)) if (!(id in next.adopted)) ids.add(id)
    }
    return ids
  }

  const sync: ThreadBinding['sync'] = (nextThreads, nextLedger, touched, hints) => {
    let moved: Set<string>
    if (hints === undefined) {
      const nextCovers = launchCovers(nextLedger)
      moved = new Set([...coversMoves(nextCovers), ...adoptedMoves(nextLedger)])
      coversSeen = nextCovers
      coversOf = (id) => nextCovers.get(id)
      adoptedSeen = { ...nextLedger.adopted }
    } else {
      moved = new Set([...hints.coversMoved, ...(hints.adoptedMoved ? adoptedMoves(nextLedger) : [])])
      coversOf = hints.coversOf
      if (hints.adoptedMoved) adoptedSeen = { ...nextLedger.adopted }
    }
    threads = nextThreads
    ledger = nextLedger
    if (touched === undefined || held.size === 0) return fullRebuild()
    before = new Map()
    let rescanned = false
    for (const id of new Set([...touched, ...moved])) {
      let copies = copiesAt(id)
      if (copies === undefined && !rescanned) {
        rescanned = true
        reslot()
        copies = copiesAt(id)
      }
      const now = copies ?? []
      // The thread, and every thread it pointed at or now points at as a child, answers differently after this.
      for (const affected of [id, ...(held.get(id)?.children ?? []), ...now.flatMap(childrenOf)]) if (!before.has(affected)) before.set(affected, subjectsFrom(held, twins, parents, affected))
      unplace(id)
      place(id, now)
    }
    // A thread added or removed with no change naming it: the index no longer matches the list.
    if (held.size + heldExtra !== threads.length) fullRebuild()
  }

  const slotOf = (id: string): number | undefined => {
    const index = slots.get(id)
    if (index !== undefined && threads[index]?.threadId === id) return index
    reslot()
    return slots.get(id)
  }

  const threadById: ThreadBinding['threadById'] = (id) => {
    const index = slots.get(id)
    if (index === undefined && threads.length === slots.size + twinExtra) return undefined
    const at = index !== undefined && threads[index]?.threadId === id ? index : slotOf(id)
    return at === undefined ? undefined : threads[at]
  }

  /** The list's copies of an id for a read, read again from the list when a slot moved. */
  const currentCopies = (id: string): Array<{ at: number; thread: ThreadFacts }> => {
    if (copiesAt(id) === undefined) reslot()
    const last = slots.get(id)
    if (last === undefined) return []
    return (twinSlots.get(id) ?? [last]).flatMap((at) => {
      const thread = threads[at]
      return thread?.threadId === id ? [{ at, thread }] : []
    })
  }

  const boundOf: ThreadBinding['boundOf'] = (subject) => {
    const members: Array<{ at: number; created: number; thread: ThreadFacts }> = []
    for (const id of bySubject.get(subject) ?? []) {
      const copies = currentCopies(id)
      // docketship#4267: of an id that appears more than once, only the copies whose own rule names the subject are bound to it, as `bind` answers.
      for (const { at, thread } of copies) if (copies.length === 1 || threadBinds(thread, ledger.adopted, covers).includes(subject)) members.push({ at, created: createdAtMs(thread.createdAt), thread })
    }
    return members.sort((a, b) => b.created - a.created || a.at - b.at).map((m) => m.thread)
  }

  const subjectsOfThread: ThreadBinding['subjectsOfThread'] = (threadId) => [...new Set([...subjectsFrom(held, twins, parents, threadId), ...(before.get(threadId) ?? [])])]

  const dump = (): Map<string, string> => new Map([...held].map(([id, entry]) => [id, `${[...entry.subjects].sort().join(',')}|${[...entry.children].sort().join(',')}`]))

  const verify: ThreadBinding['verify'] = (nextThreads, nextLedger) => {
    const was = dump()
    sync(nextThreads, nextLedger, undefined)
    const now = dump()
    return [...new Set([...was.keys(), ...now.keys()])].filter((id) => was.get(id) !== now.get(id))
  }

  return { sync, threadById, subjectsOfThread, boundOf, verify }
}
