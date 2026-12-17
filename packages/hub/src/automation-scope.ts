// docketship#2648 (reqts/hub-event-derive.md, rule 5): the bridge's `due()` input for a subset of subjects.
// A runner names the subjects it evaluates (the feed's changed subjects plus the subjects it still owes work on). `scopedDueInput` widens them to the subjects that share a thread with them,
// because `due()` picks one action per thread across the rows that carry it, then builds `rows`, `bound` and `allThreads` from those subjects alone. The rule code is the bridge's own and unchanged.
import type { DueInput } from '../../../src/core/automation.ts'
import { DEFAULT_BUDGETS, type Row, type SubjectKey, type ThreadFacts } from '../../../src/core/model.ts'
import { bind, subjectOf } from '../../../src/core/work.ts'
import { isAttemptSubject, storyOfSubject } from '../../../src/core/attempt-launch.ts'
import type { HubWorld } from './automation-world.ts'
import { allLaunches } from './launch-lists.ts'

/** What the scoping reads of a world: a runner that has no policy (the budget runner) passes these four. */
export type ScopeWorld = Pick<HubWorld, 'at' | 'threads' | 'github' | 'ledger'>

export interface ScopeOptions {
  /**
   * Also evaluate every live thread (not settled, archived or deleted) and the subjects bound to it. The message rules (nudge, wake, stalled, hand idle) fire when a clock passes a deadline with no row change,
   * and a thread-level rule acts only on a live thread, so the live threads are the whole set a clock can newly make due. Default false: the settle rules read no clock.
   */
  live?: boolean
}

export interface ScopedDue {
  /** The subjects evaluated: the ones asked for, plus every subject that shares a thread with one of them. */
  subjects: ReadonlySet<SubjectKey>
  /** The rows of `subjects` that have one, in no order the rules depend on. */
  rows: Row[]
  /** `due()`'s input over those rows and their threads. */
  input: DueInput
  /** Every thread's subjects, as `bind()` gives them (`due()`'s `bound` for the whole world). A caller that needs the bound map of all threads reads it here instead of binding again. */
  boundAll: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>
}

/** The thread id a row's work names, or undefined for a row with no thread. Same reading as `threadIdOfRow` in src/core/automation.ts. */
const threadOfRow = (row: Row): string | undefined => {
  const work = row.state.kind === 'busy' ? row.state.work : null
  return work !== null && 'thread' in work ? work.thread.threadId : undefined
}

/**
 * `due()`'s input for `subjects` on `world`. `rowOf` reads one row by key (the feed's). The widening runs to a fixed point: a subject adds the threads bound to it and the thread its row names,
 * and each thread adds every subject it is bound to. `allThreads` holds those threads, plus the `dk.` threads whose subject is in the set (the orphan rule reads a thread whose story has no row).
 */
/**
 * docketship#2787: each thread's subjects and the threads by id, kept with the bound map they were read from. `bind` hands back one map for the same thread objects, so the
 * runners that scope one world share these too. A different map (the threads or the ledger moved) gets its own.
 */
const indexes = new WeakMap<ReadonlyMap<SubjectKey, readonly ThreadFacts[]>, { subjectsOfThread: ReadonlyMap<string, readonly SubjectKey[]>; kin: ReadonlyMap<SubjectKey, ReadonlySet<SubjectKey>>; threadsById: ReadonlyMap<string, ThreadFacts> }>()

function indexOf(boundAll: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>, threads: readonly ThreadFacts[]) {
  const held = indexes.get(boundAll)
  if (held !== undefined) return held
  const subjectsOfThread = new Map<string, SubjectKey[]>()
  for (const [subject, bound] of boundAll) {
    for (const thread of bound) {
      const list = subjectsOfThread.get(thread.threadId)
      if (list === undefined) subjectsOfThread.set(thread.threadId, [subject])
      else list.push(subject)
    }
  }
  // docketship#4101: a story and the attempts of it, each way. The budget ends every run a story's call lacks, so a story and all its attempts are evaluated together.
  const kin = new Map<SubjectKey, Set<SubjectKey>>()
  for (const subject of boundAll.keys()) {
    if (!isAttemptSubject(subject)) continue
    const family = kin.get(storyOfSubject(subject)) ?? new Set<SubjectKey>([storyOfSubject(subject)])
    family.add(subject)
    kin.set(storyOfSubject(subject), family)
  }
  const index = { subjectsOfThread, kin, threadsById: new Map(threads.map((t) => [t.threadId, t])) }
  indexes.set(boundAll, index)
  return index
}

export function scopedDueInput(world: ScopeWorld, subjects: ReadonlySet<SubjectKey>, rowOf: (key: SubjectKey) => Row | undefined, options: ScopeOptions = {}): ScopedDue {
  const boundAll = bind(world.threads, world.ledger)
  const { subjectsOfThread, kin, threadsById } = indexOf(boundAll, world.threads)
  const widened = new Set<SubjectKey>(subjects)
  const threadIds = new Set<string>()
  const queue = [...subjects]
  if (options.live === true) {
    for (const thread of world.threads) {
      if (thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null || thread.relationshipToParent === 'subagent') continue
      threadIds.add(thread.threadId)
      for (const subject of subjectsOfThread.get(thread.threadId) ?? []) {
        if (widened.has(subject)) continue
        widened.add(subject)
        queue.push(subject)
      }
    }
  }
  // docketship#292: a story's closing moves its epic's verify verdict (`settle-superseded` on a passing verify thread that predates the close) without changing the epic row, so a story widens to its epic.
  const epicOf = new Map<SubjectKey, SubjectKey>()
  for (const issue of world.github.issues) if (issue.epic !== null) epicOf.set(issue.key, issue.epic)
  const addThread = (threadId: string): void => {
    if (threadIds.has(threadId)) return
    threadIds.add(threadId)
    for (const other of subjectsOfThread.get(threadId) ?? []) {
      if (widened.has(other)) continue
      widened.add(other)
      queue.push(other)
    }
  }
  for (const subject of queue) {
    for (const other of kin.get(storyOfSubject(subject)) ?? []) {
      if (widened.has(other)) continue
      widened.add(other)
      queue.push(other)
    }
    const epic = epicOf.get(subject)
    if (epic !== undefined && !widened.has(epic)) {
      widened.add(epic)
      queue.push(epic)
    }
    for (const thread of boundAll.get(subject) ?? []) addThread(thread.threadId)
    const row = rowOf(subject)
    const named = row === undefined ? undefined : threadOfRow(row)
    if (named !== undefined) addThread(named)
  }
  // A `dk.` thread names its story in its id; when that story is evaluated the thread is read even if nothing binds it there (the story left the snapshot, so no row carries it).
  for (const thread of world.threads) {
    const named = subjectOf(thread.threadId)
    if (named !== null && widened.has(named)) threadIds.add(thread.threadId)
  }
  const rows: Row[] = []
  for (const subject of widened) {
    const row = rowOf(subject)
    if (row !== undefined) rows.push(row)
  }
  const bound = new Map<SubjectKey, readonly ThreadFacts[]>()
  for (const subject of widened) {
    const threads = boundAll.get(subject)
    if (threads !== undefined) bound.set(subject, threads)
  }
  const allThreads = new Map<string, ThreadFacts>()
  for (const threadId of threadIds) {
    const thread = threadsById.get(threadId)
    if (thread !== undefined) allThreads.set(threadId, thread)
  }
  const input: DueInput = {
    rows,
    rowOf,
    bound,
    allThreads,
    launches: allLaunches(world.ledger),
    automation: world.ledger.automation,
    prs: world.github.prs,
    issues: world.github.issues,
    budgets: DEFAULT_BUDGETS,
    now: world.at,
  }
  return { subjects: widened, rows, input, boundAll }
}
