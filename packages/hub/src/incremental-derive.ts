// #2584 phase P4 (reqts/hub-event-derive.md, rules 1 to 4 and 9, "Storage: SQLite in the hub"): the hub re-derives only the rows a store change names, plus their dependents.
// The store's change cursors say which issues, PRs, threads and ledger records changed; `edges` name the dependents; one timer set to the store's earliest row deadline replaces every
// time-driven re-derive; and a full derive at a jittered interval of about ten minutes proves the incremental rows equal the full ones. The rules stay `deriveRows` (src/core/derive.ts):
// this module decides which subjects to pass it and persists the rows it returns, each with its earliest timer as `deadline_at`.
import { createRowCache, deriveRows, type RowCache } from '../../../src/core/derive.ts'
import { canonicalJson } from '../../../src/core/canonical-json.ts'
import type { Row, Sources, SubjectKey } from '../../../src/core/model.ts'
import type { AutomationIndex } from '../../../src/core/source-lookup.ts'
import { subjectOf } from '../../../src/core/work.ts'
import { storyOfSubject } from '../../../src/core/attempt-launch.ts'
import { storyNumberOfBranch } from '../../../src/core/story-branch.ts'
import type { HubChangedPage, HubKind, HubStore } from '../../../src/ports/hub-store.ts'
import { createComparisonSchedule, type ComparisonSchedule } from './compare-schedule.ts'
import { createMaintainedLookup, refOfSubject, type NamedChanges } from './source-lookup.ts'
import { createThreadBinding } from './thread-binding.ts'

/** The item kinds whose changes name a subject. `rows` is the driver's own output. */
const SOURCE_KINDS = ['issues', 'prs', 'threads', 'ledger'] as const satisfies readonly HubKind[]
type SourceKind = (typeof SOURCE_KINDS)[number]

/** The edge kinds that make one row depend on another. `stacked-on` is not written yet (the mirror store names `closes`, `parent` and `blocked-by`), so a stacked PR's base comes from the snapshot. */
const DEPENDENT_KINDS = ['closes', 'refs', 'parent', 'blocked-by', 'stacked-on'] as const
const PAGE_LIMIT = 1000
const DEFAULT_PASS_SPACING_MS = 5_000
const DEFAULT_FULL_CHECK_MS = 10 * 60_000
const CONSUMER = 'derive'
const GATE_CURSOR = `${CONSUMER}:gate`
const GLOBAL_CURSOR = `${CONSUMER}:global`
const LEDGER_GATE_CURSOR = `${CONSUMER}:ledger-gate`
const RULES_CURSOR = `${CONSUMER}:rules`

type Change = HubChangedPage['items'][number]
type Cursors = Record<SourceKind, number>

interface ChangeSet {
  items: Record<SourceKind, Change[]>
  /** The cursor each kind reaches once these items are consumed. */
  cursors: Cursors
  count: number
}

/** What the last pass that did work derived. `scope` is every subject it passed to `deriveRows`, `recomputed` the ones whose inputs had changed. */
interface PassStats {
  kind: 'full' | 'incremental'
  scope: SubjectKey[]
  recomputed: SubjectKey[]
}

export interface IncrementalDeriveOptions {
  store: HubStore
  /** The sources a derive reads. Called once per pass that has work, never for a pass with nothing dirty. */
  read: () => Promise<Sources> | Sources
  now: () => Date
  /** A number in [0, 1), for the full check's random phase and jitter. Production passes `Math.random`. */
  random: () => number
  /** Runs `run` once after `delayMs`; returns the function that cancels it. Production wraps `setTimeout`. */
  schedule: (run: () => void, delayMs: number) => () => void
  log: (message: string) => void
  /** Moves when an input the store does not hold moves (the policy, the marker-ref states). A move runs a pass; the pass diffs the sources for what changed and loads every issue, PR and launch record again. Default: never moves. */
  gate?: () => string
  /**
   * docketship#4794: per repo (lowercase), a value for an input of its issue facts that the store does not hold (the feature map). `gate` must move with it. A pass that finds a repo's value moved,
   * added or gone derives each of that repo's issues. Default: none.
   */
  repoInputs?: () => ReadonlyMap<string, string>
  /**
   * docketship#2989: moves when the shared ledger's version moves, which is a snooze, an adopted binding or another bridge's launch. A move runs a pass that diffs those three and reads no issue, PR or launch record it does not name.
   * A caller that folds the ledger's version into `gate` gets the full pass for it. Default: never moves.
   */
  ledgerGate?: () => string
  /**
   * docketship#3137: the version of the rules `deriveRows` applies; the hub passes its build id. A start over stored rows another version wrote derives every row on its first pass, and each
   * pass derives every row until one succeeds, since a build can change any row's value with no store change (80e5a592f added `presentation.decision` to 134 rows). Default: none, and a start trusts the stored rows.
   */
  rulesVersion?: string
  /** The base interval of the full check. Default 10 minutes. */
  fullCheckMs?: number
  /** The least time between two passes started by commits. A caller that needs rows now calls `settle()`, which does not wait. Default 5 s. */
  passSpacingMs?: number
}

export interface IncrementalDerive {
  /**
   * Loads the stored rows and cursors, derives what changed since (everything, on an empty store), subscribes to store commits, arms the deadline timer and the full check.
   * With `firstPassGraceMs` and stored rows, the stored rows load at once, the first pass waits for `release()` (or the grace, whichever comes first), and the returned promise resolves when the first pass ends.
   * `servesStored()` is true from the load until then. Without stored rows the grace is ignored: there is nothing to serve, so the first pass runs now.
   */
  start(options?: { firstPassGraceMs?: number }): Promise<void>
  /** True while the stored rows loaded at start are the only rows, because the first pass has not finished. */
  servesStored(): boolean
  /** Lets a deferred first pass begin. A call with no deferred first pass, or after it began, does nothing. */
  release(): void
  /** The rows as they stand, without waiting for the first pass while `servesStored()`; after it, `derived()`. The rows service reads this so a restarted hub answers from its stored rows. */
  derivedStored(): Promise<{ rows: Row[]; nextChangeAt: string | null }>
  stop(): void
  /** Runs a pass now when a commit, a due deadline or the gate asks for one, and resolves when the rows are current. */
  settle(): Promise<void>
  /** The rows as the last pass left them, in subject-key order. */
  rows(): Row[]
  /** `settle()`, then `rows()` with the next deadline: the shape `deriveRows` returns. */
  derived(): Promise<{ rows: Row[]; nextChangeAt: string | null }>
  /** Runs a full derive, compares it with the stored rows, logs each mismatch, replaces the stored row with the full result, and returns the mismatch count. */
  fullCheck(): Promise<number>
  lastPass(): PassStats
  /**
   * #2648: calls `listener` after each pass or full check that touched rows, with the subjects it touched: every subject the pass derived (the named subjects and their dependents, a superset of the rows
   * whose value changed, so a runner reads a dependent whose own row held still) and every subject whose row the pass removed. A restart loads the stored rows and calls nothing; a consumer seeds from `rows()`.
   * Returns the function that removes the listener.
   */
  onChanged(listener: (subjects: ReadonlySet<SubjectKey>) => void): () => void
  /** The stored row of a subject, or undefined when it has none. One map lookup. */
  rowOf(key: SubjectKey): Row | undefined
  /** Moves each time the held rows are replaced. */
  version(): number
  /** docketship#3032: the index of the ledger's automation records as the last pass left it, which the rows service reads its stale notes and fix endings from; undefined before the first pass has read the ledger. */
  automation(): AutomationIndex | undefined
  /** 1 while the queue's single timer is armed for the store's next deadline, else 0. */
  deadlineTimers(): number
}

const SUBJECT_PREFIX = /^(story|epic|pr|env):/

/** The repo (lower case) a ledger change's `verify-armed` record names; null for any other record. */
function armedRepoOf(data: unknown): string | null {
  if (typeof data !== 'object' || data === null || !('rule' in data) || data.rule !== 'verify-armed' || !('threadId' in data) || typeof data.threadId !== 'string') return null
  return data.threadId.slice(data.threadId.indexOf(':') + 1)
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** A 53-bit hash of a string (cyrb53), small enough to keep as a store cursor: the store holds the gate and the global key as numbers beside the change cursors, so a restart can tell they moved while the hub was down. */
function hash53(text: string): number {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  // A hash of 0 would read as "never saved".
  return 4294967296 * (2097151 & h2) + (h1 >>> 0) + 1
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const kindOf = (value: unknown): string => (isRecord(value) && typeof value.kind === 'string' ? value.kind : '?')
/** A row state's kinds as the full check logs them: `state busy, work ended, facts in-review`; the work only for a busy state. */
const stateKinds = (state: unknown): string => {
  const work = isRecord(state) && state.kind === 'busy' ? `, work ${kindOf(state.work)}` : ''
  return `state ${kindOf(state)}${work}, facts ${kindOf(isRecord(state) ? state.facts : undefined)}`
}
const sorted =(rows: Iterable<Row>): Row[] => [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

/** The keys whose canonical value differs between two maps (added, removed or changed). */
function changedKeys(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const keys: string[] = []
  for (const [key, value] of after) if (before.get(key) !== value) keys.push(key)
  for (const key of before.keys()) if (!after.has(key)) keys.push(key)
  return keys
}

export function createIncrementalDerive(options: IncrementalDeriveOptions): IncrementalDerive {
  const { store, now, log, schedule } = options
  const passSpacingMs = options.passSpacingMs ?? DEFAULT_PASS_SPACING_MS
  const gate = options.gate ?? ((): string => '')
  const ledgerGate = options.ledgerGate ?? ((): string => '')
  const consumerOf = (kind: SourceKind): string => `${CONSUMER}:${kind}`

  let cache: RowCache = createRowCache()
  let rowMap = new Map<SubjectKey, Row>()
  let sortedRows: Row[] | undefined
  let cursors: Cursors = { issues: 0, prs: 0, threads: 0, ledger: 0 }
  let stopped = false
  let started = false
  let stats: PassStats = { kind: 'incremental', scope: [], recomputed: [] }
  let lastPassEnd = Number.NEGATIVE_INFINITY
  /** The hashes of the gate and of the global inputs (policy, budgets, T3 problem state) at the last pass; 0 before the first. Both are kept in the store beside the cursors. */
  let lastGate = 0
  let lastLedgerGate = 0
  let lastGlobal = 0
  /** docketship#3137: the hash of `rulesVersion`, kept in the store beside the cursors, and whether the stored rows came from other rules with no pass over every row since. */
  const rulesKey = options.rulesVersion === undefined ? undefined : hash53(options.rulesVersion)
  let rulesStale = false
  /** What the last read held that the store does not: adopted bindings, snoozes and the other bridges' launches, by canonical value, and the subjects the snapshot named. */
  let extras: { adopted: Map<string, string>; snoozes: Map<string, string>; foreign: Map<string, string> } | undefined
  let known: Set<SubjectKey> | undefined
  /** #2739: each story's marker refs with their states at the last read, by canonical value. A ref's state moves with no change to the story's own record (a PR merged, an issue in another repo closed), so the snapshot names the story when it differs. */
  let markerStates: Map<SubjectKey, string> | undefined
  // #3710: each PR's `reviewedSha` at the last read, so a mark in the shared `reviewed` set re-derives that PR.
  let reviewedShas: Map<SubjectKey, string> | undefined
  /** docketship#4856: each environment branch's head as the last pass read it. */
  let baseTips: Map<SubjectKey, string> | undefined
  /** docketship#4794: `repoInputs` as the last pass that looked read it. */
  let repoStates: ReadonlyMap<string, string> | undefined
  /** docketship#2908: each thread's bound subjects, kept between passes. A pass rebinds the threads its changes name, and answers a thread that left a subject with that subject too, so a thread that left the sources still names the rows that read it. */
  const binding = createThreadBinding()
  /** docketship#2941: the issue, PR, launch and snooze lookups `deriveRows` makes, kept between passes. A pass reads the records its changes name; a pass whose gate moved loads every record again. */
  const lookup = createMaintainedLookup({ threadById: binding.threadById })
  /** The stored rows' subjects by store ref, so naming a ref reads no row it does not name. */
  const rowsByRef = new Map<string, Set<SubjectKey>>()
  /**
   * docketship#3074: the PR refs a story row reads as its open work (an in-review row's PRs, or the PRs an outside hold names), by story. A PR that names a story with `refs #N` has no `closes` edge, and its removal deletes its
   * `refs` edge, so the removed PR names the story through the row that read it.
   * docketship#3141: a PR whose closing link comes from its story branch (`addClosesEdges` in src/producer/work-graph/build.ts) has no edge either, and a busy row reads its PRs as an idle one does
   * (2026-11-10: the merge of #2795 left story #2745's row in review while its thread had ended unsettled).
   */
  const readPrRefs = new Map<SubjectKey, string[]>()
  const prRefsOfRow = (row: Row | undefined): string[] => {
    const facts = row?.kind === 'story' ? row.state.facts : undefined
    const prs = facts?.kind === 'in-review' ? facts.prs : facts?.kind === 'held' && facts.why.code === 'external' ? (facts.why.prs ?? []) : []
    return prs.map((pr) => `${pr.repo.toLowerCase()}#${pr.number}`)
  }
  const place = (ref: string, key: SubjectKey): void => {
    const held = rowsByRef.get(ref)
    if (held === undefined) rowsByRef.set(ref, new Set([key]))
    else held.add(key)
  }
  const unplace = (ref: string, key: SubjectKey): void => {
    const held = rowsByRef.get(ref)
    held?.delete(key)
    if (held?.size === 0) rowsByRef.delete(ref)
  }
  const indexRow = (key: SubjectKey, row?: Row): void => {
    for (const ref of readPrRefs.get(key) ?? []) unplace(ref, key)
    readPrRefs.delete(key)
    const prRefs = prRefsOfRow(row)
    if (prRefs.length > 0) readPrRefs.set(key, prRefs)
    for (const ref of prRefs) place(ref, key)
    const ref = refOfSubject(key)
    if (ref !== undefined) place(ref, key)
  }
  const unindexRow = (key: SubjectKey): void => {
    for (const ref of readPrRefs.get(key) ?? []) unplace(ref, key)
    readPrRefs.delete(key)
    const ref = refOfSubject(key)
    if (ref !== undefined) unplace(ref, key)
  }
  /** The subjects each ledger record named when it was last seen, so a removed record (no data) still names them. */
  const ledgerSubjects = new Map<string, SubjectKey[]>()
  let chain: Promise<unknown> = Promise.resolve()
  let ready: Promise<void> = Promise.resolve()
  /** #2763: true from a start that loaded stored rows until the first pass ends. */
  let storedOnly = false
  let releaseFirstPass: (() => void) | undefined
  let unsubscribe: (() => void) | undefined
  let debounceCancel: (() => void) | undefined
  let deadlineCancel: (() => void) | undefined
  let deadlineFor: number | undefined
  let fullSchedule: ComparisonSchedule | undefined
  const changedListeners = new Set<(subjects: ReadonlySet<SubjectKey>) => void>()

  /** #2631: moves whenever the held rows are replaced; the rows service reads it in its stamp, so a derive that finished after the commit that asked for it reaches the page. */
  let rowsVersion = 0
  const setRows = (next: Map<SubjectKey, Row>): void => {
    rowMap = next
    rowsVersion += 1
    sortedRows = undefined
  }

  /** Tells each `onChanged` listener which subjects a pass touched. A listener that throws is logged and does not stop the pass or the other listeners. */
  const emitChanged = (subjects: ReadonlySet<SubjectKey>): void => {
    if (subjects.size === 0) return
    for (const listener of changedListeners) {
      try {
        listener(subjects)
      } catch (error) {
        log(`incremental derive: an onChanged listener threw: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Serializes passes: one runs at a time, and a failure does not stop the next. */
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work)
    chain = run.catch(() => undefined)
    return run
  }

  // --- reading the store ---

  const readChanges = (from: Cursors): ChangeSet => {
    const items = { issues: [], prs: [], threads: [], ledger: [] } as Record<SourceKind, Change[]>
    const next = { ...from }
    let count = 0
    for (const kind of SOURCE_KINDS) {
      for (;;) {
        const page = store.changedSince(kind, next[kind], PAGE_LIMIT)
        items[kind].push(...page.items)
        next[kind] = page.cursor
        count += page.items.length
        if (!page.more) break
      }
    }
    return { items, cursors: next, count }
  }

  const saveCursors = (next: Cursors): void => {
    cursors = next
    for (const kind of SOURCE_KINDS) store.saveCursor(consumerOf(kind), next[kind])
  }

  const readStoredRows = (): Map<SubjectKey, unknown> => {
    const out = new Map<SubjectKey, unknown>()
    let cursor = 0
    for (;;) {
      const page = store.changedSince('rows', cursor, PAGE_LIMIT)
      for (const item of page.items) {
        if (item.deleted) out.delete(item.key)
        else out.set(item.key, item.data)
      }
      cursor = page.cursor
      if (!page.more) return out
    }
  }

  // --- naming the subjects a change touches ---

  interface Index {
    subjectsOfRef(ref: string): SubjectKey[]
    subjectsOfThread(threadId: string): SubjectKey[]
    prsOfHeadSha(sha: string): SubjectKey[]
    /** The PRs stacked on, or under, the PR with this key (a base branch that is another PR's head branch). */
    stackedWith(prKey: SubjectKey): SubjectKey[]
    /** #2739: the stories whose marker refs name this issue or PR. */
    markedBy(ref: string): SubjectKey[]
  }

  /**
   * `touched` names the thread ids whose facts moved since the last index (see `ThreadBinding.sync`); `undefined` rebinds every thread.
   * docketship#2941: `named` names the issues, PRs and launch records the store reported; `undefined` reads every one of them again.
   */
  const buildIndex = (sources: Sources, touched: Iterable<string> | undefined, named: NamedChanges | undefined): Index => {
    const synced = lookup.sync(sources, named)
    // A row reads its bound threads and the child threads their subagents point at: the binding holds those, thread by thread.
    binding.sync(sources.t3.threads, sources.ledger, touched, { coversOf: lookup.coversOf, coversMoved: synced.coversMoved, adoptedMoved: named === undefined })
    return {
      subjectsOfRef: (ref) => {
        const found = new Set<SubjectKey>(rowsByRef.get(ref))
        const issue = lookup.issueSubjectOf(ref)
        if (issue !== undefined) found.add(issue)
        const pr = lookup.prSubjectOf(ref)
        if (pr !== undefined) found.add(pr)
        return [...found]
      },
      subjectsOfThread: (threadId) => {
        const found = new Set<SubjectKey>([...binding.subjectsOfThread(threadId), ...lookup.launchSubjectsOfThread(threadId)])
        const own = subjectOf(threadId)
        if (own !== null) found.add(own)
        return [...found]
      },
      prsOfHeadSha: lookup.prsOfHeadSha,
      stackedWith: lookup.stackedWith,
      markedBy: lookup.markedBy,
    }
  }

  const namedOf = (changes: ChangeSet, ledgerMoved: boolean): NamedChanges => ({
    issueRefs: changes.items.issues.map((item) => item.key),
    prRefs: changes.items.prs.map((item) => item.key),
    ledger: changes.items.ledger.map((item) => ({ key: item.key, data: item.data })),
    ledgerMoved,
  })

  /** The thread ids a change set names (a thread item's key is its machine and its id). */
  const changedThreadIds = (changes: ChangeSet): string[] =>
    changes.items.threads.map((item) => {
      const data: unknown = item.data
      return isRecord(data) && typeof data.threadId === 'string' ? data.threadId : item.key.slice(item.key.indexOf('/') + 1)
    })

  const ledgerSubjectsOf = (item: Change, index: Index): SubjectKey[] => {
    const data: unknown = item.data
    if (!isRecord(data)) return ledgerSubjects.get(item.key) ?? []
    const found = new Set<SubjectKey>()
    const subject = data.subjectKey
    // docketship#4101: an attempt's launch record also moves its story's row.
    if (typeof subject === 'string') found.add(subject).add(storyOfSubject(subject))
    if (Array.isArray(data.covers)) for (const covered of data.covers) if (typeof covered === 'string') found.add(covered)
    const threadId = data.threadId
    if (typeof threadId === 'string') for (const s of index.subjectsOfThread(threadId)) found.add(s)
    // A record whose key is a subject (a `retry` or a restore failure) belongs to that row; an `auto-merge` record is keyed by the PR head sha it refused.
    const key = data.key
    if (typeof key === 'string' && SUBJECT_PREFIX.test(key)) found.add(key)
    if (data.rule === 'auto-merge' && typeof key === 'string') for (const s of index.prsOfHeadSha(key)) found.add(s)
    // A record may name its row as its thread id, and the row reads it: a PR row's `heal:queue-ejected` (docketship#3983) and `heal:batch-failed` (docketship#4085) records, its Fix records and its
    // `status-rerun` and `fix-closed` ones (docketship#4856), and a story's `story-reopened`.
    if (typeof threadId === 'string' && SUBJECT_PREFIX.test(threadId)) found.add(threadId)
    return [...found]
  }

  /** Which of the sources' own differences a pass looks for: `all` (the gate moved, or the first read), `ledger` (the adopted bindings, snoozes and foreign launches, when only the ledger gate moved), or `none`. */
  type SourceDiffs = 'all' | 'ledger' | 'none'

  /** `owner/repo#N` of the story a story branch names (`story/<N>-slug`, `story/<EPIC>-<N>-slug`, or an attempt's `story/...-<N>-...-a<i>`), from the repo of the PR's `owner/repo#M` key; null for any other PR. */
  const storyRefOfBranch = (prRef: string, data: unknown): string | null => {
    const headRef = isRecord(data) && typeof data.headRef === 'string' ? data.headRef : ''
    const number = storyNumberOfBranch(headRef)
    return number === null ? null : `${prRef.slice(0, prRef.lastIndexOf('#'))}#${number}`
  }

  /** The subjects `changes`, the due rows, the gate's moves and the snapshot's own differences name, plus their dependents. */
  const dirtySubjects = (changes: ChangeSet, due: readonly { key: string }[], sources: Sources, index: Index, diffs: SourceDiffs, repoNow?: ReadonlyMap<string, string>): Set<SubjectKey> => {
    const subjects = new Set<SubjectKey>()
    const refs = new Set<string>()
    for (const kind of ['issues', 'prs'] as const) {
      for (const item of changes.items[kind]) {
        refs.add(item.key)
        for (const subject of index.subjectsOfRef(item.key)) subjects.add(subject)
        for (const subject of index.markedBy(item.key)) subjects.add(subject)
        // docketship#4101: an attempt PR closes nothing, so its head branch is what names the story whose sub-row holds it.
        // docketship#4861: any story-branch PR names its story the same way; a settled done claim reads in-review while that PR is open.
        const storyRef = kind === 'prs' ? storyRefOfBranch(item.key, item.data) : null
        if (storyRef !== null) for (const subject of index.subjectsOfRef(storyRef)) subjects.add(subject)
      }
    }
    for (const threadId of changedThreadIds(changes)) for (const subject of index.subjectsOfThread(threadId)) subjects.add(subject)
    const ledgerKeys: string[] = []
    for (const item of changes.items.ledger) {
      ledgerKeys.push(item.key)
      const named = ledgerSubjectsOf(item, index)
      if (item.deleted) ledgerSubjects.delete(item.key)
      else ledgerSubjects.set(item.key, named)
      for (const subject of named) subjects.add(subject)
    }
    // docketship#4824: a `verify-armed` record names a repo, and every story row of that repo reads it.
    const armedRepos = new Set(changes.items.ledger.flatMap((item) => armedRepoOf(item.data) ?? []))
    if (armedRepos.size > 0) for (const issue of sources.github.issues) if (armedRepos.has(issue.repo.toLowerCase())) subjects.add(issue.key)
    // A launch record names its subject by a `launched` edge as well.
    if (ledgerKeys.length > 0) for (const ref of store.dependents(ledgerKeys, ['launched'])) for (const subject of index.subjectsOfRef(ref)) subjects.add(subject)
    for (const row of due) subjects.add(row.key)
    for (const subject of baseTipDiff(sources)) subjects.add(subject)
    if (diffs !== 'none') {
      for (const subject of extrasDiff(sources, index)) subjects.add(subject)
      if (diffs === 'all') for (const subject of snapshotDiff(sources)) subjects.add(subject)
      if (diffs === 'all' && repoNow !== undefined) for (const subject of repoInputsDiff(repoNow, sources)) subjects.add(subject)
      // Every environment is checked each pass (an environment is not a stored item), and so is each stored environment row whose environment left the snapshot.
      for (const env of sources.github.envs) subjects.add(env.key)
      for (const key of rowMap.keys()) if (key.startsWith('env:')) subjects.add(key)
    }

    // Dependents: one query over `edges` in both directions for the stories, epics and PRs named so far, then the stacked PRs from the snapshot.
    for (const subject of subjects) {
      const ref = refOfSubject(subject)
      if (ref !== undefined) refs.add(ref)
    }
    const named = new Set(subjects)
    if (refs.size > 0) for (const ref of store.dependents([...refs], DEPENDENT_KINDS)) for (const subject of index.subjectsOfRef(ref)) subjects.add(subject)
    for (const subject of named) if (subject.startsWith('pr:')) for (const stacked of index.stackedWith(subject)) subjects.add(stacked)
    return subjects
  }

  /** The subjects whose adopted binding, snooze or foreign launch differs from the last read. The first read sets the baseline and names none. */
  const extrasDiff = (sources: Sources, index?: Index): SubjectKey[] => {
    const adopted = new Map(Object.entries(sources.ledger.adopted).map(([threadId, subject]) => [threadId, subject]))
    const snoozes = new Map(sources.ledger.snoozes.map((s) => [s.subjectKey, canonicalJson(s)]))
    const foreign = new Map((sources.ledger.foreign ?? []).map((l) => [l.threadId, canonicalJson(l)]))
    const before = extras
    extras = { adopted, snoozes, foreign }
    if (before === undefined) return []
    const out = new Set<SubjectKey>()
    for (const threadId of changedKeys(before.adopted, adopted)) {
      for (const subject of [before.adopted.get(threadId), adopted.get(threadId)]) if (subject !== undefined) out.add(subject)
    }
    for (const subject of changedKeys(before.snoozes, snoozes)) out.add(subject)
    const foreignById = new Map((sources.ledger.foreign ?? []).map((l) => [l.threadId, l]))
    for (const threadId of changedKeys(before.foreign, foreign)) {
      const record = foreignById.get(threadId)
      if (record !== undefined) {
        out.add(record.subjectKey).add(storyOfSubject(record.subjectKey))
        for (const covered of record.covers ?? []) out.add(covered)
      }
      for (const subject of index?.subjectsOfThread(threadId) ?? []) out.add(subject)
    }
    return [...out]
  }

  /** The subjects the snapshot gained or lost since the last read (a repo switched off, an issue the store never reported), and the stories whose marker refs changed state. The first read sets the baseline. */
  const snapshotDiff = (sources: Sources): SubjectKey[] => {
    const now_ = new Set<SubjectKey>([...sources.github.issues.map((i) => i.key), ...sources.github.prs.map((p) => p.key), ...sources.github.envs.map((e) => e.key)])
    const before = known
    known = now_
    // #3274: a Run step's PR state moves a story's gate the same way a marker ref moves its blocker.
    const refStates = new Map<SubjectKey, string>(sources.github.issues.filter((i) => i.markerRefs.length > 0 || i.run !== undefined).map((i) => [i.key, canonicalJson([i.markerRefs, i.run?.prState ?? null])]))
    const refsBefore = markerStates
    markerStates = refStates
    const reviewedNow = new Map<SubjectKey, string>(sources.github.prs.map((p) => [p.key, p.reviewedSha ?? '']))
    const reviewedBefore = reviewedShas
    reviewedShas = reviewedNow
    if (before === undefined) return []
    const out: SubjectKey[] = []
    for (const key of now_) if (!before.has(key)) out.push(key)
    for (const key of before) if (!now_.has(key)) out.push(key)
    if (refsBefore !== undefined) out.push(...changedKeys(refsBefore, refStates))
    if (reviewedBefore !== undefined) out.push(...changedKeys(reviewedBefore, reviewedNow))
    return out
  }

  /**
   * docketship#4856: the red PR rows on each base branch whose head moved since the last look, since a red card reads that head and it is no stored item of the PR's. The first read sets the baseline.
   * Every pass looks: a move of an environment head moves no gate, and the look walks the PRs only when one moved.
   */
  const baseTipDiff = (sources: Sources): SubjectKey[] => {
    const now_ = new Map<SubjectKey, string>(sources.github.envs.map((e) => [e.key, e.sha]))
    const before = baseTips
    baseTips = now_
    const movedKeys = before === undefined ? [] : changedKeys(before, now_)
    if (movedKeys.length === 0) return []
    const moved = new Set<string>(movedKeys.map((key) => key.toLowerCase()))
    return sources.github.prs.filter((pr) => moved.has(`env:${pr.repo}@${pr.baseRef}`.toLowerCase()) && rowMap.get(pr.key)?.state.facts.kind === 'red').map((pr) => pr.key)
  }

  /**
   * docketship#4794: the issue subjects of each repo whose `repoInputs` value moved since the last look. The first read sets the baseline and names none. `now_` is read before the sources,
   * so the sources hold it or a newer value; a newer one moves the gate again and the next pass names the repo again.
   */
  const repoInputsDiff = (now_: ReadonlyMap<string, string>, sources: Sources): SubjectKey[] => {
    const before = repoStates
    repoStates = now_
    if (before === undefined) return []
    const moved = new Set(changedKeys(before, now_))
    return moved.size === 0 ? [] : sources.github.issues.filter((issue) => moved.has(issue.repo.toLowerCase())).map((issue) => issue.key)
  }

  const globalKeyOf = (sources: Sources): number => hash53(canonicalJson([sources.policy, sources.budgets ?? null, sources.t3.problem, sources.t3.environments ?? null]))

  // --- writing rows ---

  const deadlineOf = (from: RowCache, subject: SubjectKey): number | null => {
    const timers = from.entries.get(subject)?.timers ?? []
    return timers.length === 0 ? null : Math.min(...timers)
  }

  /** Persists the rows of `scope` from `result`: each existing row with its earliest timer, and a removal for each stored row the derive no longer produces. */
  const writeScope = (from: RowCache, result: { rows: Row[] }, scope: Iterable<SubjectKey>): void => {
    const derived = new Map(result.rows.map((row) => [row.key, row]))
    const upserts: Array<{ key: string; data: Row; deadlineAt: number | null }> = []
    const removals: Array<{ key: string }> = []
    const next = new Map(rowMap)
    for (const key of scope) {
      const row = derived.get(key)
      if (row === undefined) {
        if (next.delete(key)) {
          removals.push({ key })
          unindexRow(key)
        }
      } else {
        upserts.push({ key, data: row, deadlineAt: deadlineOf(from, key) })
        next.set(key, row)
        indexRow(key, row)
      }
    }
    store.transaction((tx) => {
      tx.upsert('rows', upserts)
      tx.remove('rows', removals)
    })
    setRows(next)
  }

  const fullDerive = (sources: Sources, at: Date, changes: ChangeSet): void => {
    const fresh = createRowCache()
    const result = deriveRows(sources, at, fresh, undefined, binding.boundOf)
    cache = fresh
    const scope = new Set<SubjectKey>([...result.rows.map((row) => row.key), ...rowMap.keys()])
    writeScope(fresh, result, scope)
    saveCursors(changes.cursors)
    lastGlobal = globalKeyOf(sources)
    stats = { kind: 'full', scope: [...scope].sort(), recomputed: [...fresh.recomputed] }
    emitChanged(scope)
  }

  // --- the pass ---

  /** One pass: derive what a commit, a due deadline, the gate or the sources' own differences name. A pass with none of those reads nothing but the store's indexes. */
  const runPass = async (force: boolean): Promise<void> => {
    const at = now()
    const changes = readChanges(cursors)
    const due = store.rowsDueBy(at.getTime())
    const gateNow = hash53(gate())
    const gateMoved = gateNow !== lastGate
    const ledgerNow = hash53(ledgerGate())
    const ledgerMoved = ledgerNow !== lastLedgerGate
    if (!force && !rulesStale && changes.count === 0 && due.length === 0 && !gateMoved && !ledgerMoved) {
      armDeadline()
      return
    }
    const repoNow = options.repoInputs?.() ?? new Map<string, string>()
    const sources = await options.read()
    lastGate = gateNow
    lastLedgerGate = ledgerNow
    const global = globalKeyOf(sources)
    // A global key never saved (0) is a store from before this driver; it adopts the current one.
    // docketship#3137: rows another build stored are not trusted; the first pass that succeeds after it derives every row.
    const everyRow = force || rulesStale || (lastGlobal !== 0 && global !== lastGlobal)
    // docketship#2908: an incremental pass rebinds the threads its changes name; a pass over every row rebinds every thread.
    // docketship#2941: the sources' own differences (an adopted binding, a snooze, another bridge's launch, the snapshot's keys) are looked for when the gate moved, which is what the gate is for, and on the first read, which sets their baseline.
    // Any other pass reads the issues, PRs and launch records its changes name and no others.
    // docketship#2989: a pass whose only moved gate is the ledger's looks for the adopted bindings, snoozes and foreign launches, which the ledger holds, and reads no other record than the ones its changes name.
    const everything = everyRow || gateMoved || extras === undefined || known === undefined
    const diffs: SourceDiffs = everything ? 'all' : ledgerMoved ? 'ledger' : 'none'
    const index = buildIndex(sources, everyRow ? undefined : changedThreadIds(changes), everything ? undefined : namedOf(changes, ledgerMoved))
    if (everyRow) {
      // A global change (policy, budgets, the T3 problem state) touches every row: one full derive.
      extrasDiff(sources)
      snapshotDiff(sources)
      baseTipDiff(sources)
      repoInputsDiff(repoNow, sources)
      fullDerive(sources, at, changes)
      rulesStale = false
    } else {
      lastGlobal = global
      const subjects = dirtySubjects(changes, due, sources, index, diffs, repoNow)
      if (subjects.size > 0) {
        const result = deriveRows(sources, at, cache, subjects, binding.boundOf, lookup)
        writeScope(cache, result, result.scope ?? subjects)
        stats = { kind: 'incremental', scope: [...(result.scope ?? subjects)].sort(), recomputed: [...cache.recomputed] }
        emitChanged(new Set(stats.scope))
        // A due row that did not move on (its subject left the sources with its row kept, say) must not keep the queue spinning.
        const stuck = store.rowsDueBy(at.getTime())
        if (stuck.length > 0) {
          log(`incremental derive: ${stuck.length} row(s) still due after a pass, clearing their deadline: ${stuck.slice(0, 3).map((row) => row.key).join(', ')}`)
          store.transaction((tx) => void tx.upsert('rows', stuck.map((row) => ({ key: row.key, data: row.data, deadlineAt: null }))))
        }
      }
      saveCursors(changes.cursors)
    }
    store.saveCursor(GATE_CURSOR, lastGate)
    store.saveCursor(LEDGER_GATE_CURSOR, lastLedgerGate)
    store.saveCursor(GLOBAL_CURSOR, lastGlobal)
    if (rulesKey !== undefined) store.saveCursor(RULES_CURSOR, rulesKey)
    lastPassEnd = now().getTime()
    armDeadline()
  }

  // --- the deadline queue: one timer, set to the store's earliest row deadline ---

  const cancelDeadline = (): void => {
    deadlineCancel?.()
    deadlineCancel = undefined
    deadlineFor = undefined
  }

  function armDeadline(): void {
    if (stopped) return
    const next = store.nextDeadline()
    if (next === undefined) return cancelDeadline()
    if (deadlineFor === next && deadlineCancel !== undefined) return
    cancelDeadline()
    deadlineFor = next
    deadlineCancel = schedule(() => {
      deadlineCancel = undefined
      deadlineFor = undefined
      void settle().catch((error: unknown) => log(`incremental derive: a deadline pass failed: ${error instanceof Error ? error.message : String(error)}`))
    }, Math.max(0, next - now().getTime()) + 1)
  }

  const settle = (): Promise<void> => enqueue(() => runPass(false))

  /** A commit asks for a pass, at least `passSpacingMs` after the last one, so a burst of mirror writes is one pass. */
  const request = (): void => {
    if (stopped || debounceCancel !== undefined) return
    const wait = Math.max(0, lastPassEnd + passSpacingMs - now().getTime())
    debounceCancel = schedule(() => {
      debounceCancel = undefined
      void settle().catch((error: unknown) => log(`incremental derive: a pass failed: ${error instanceof Error ? error.message : String(error)}`))
    }, wait)
  }

  // --- the full check ---

  const doFullCheck = async (): Promise<number> => {
    // Catch up first, so the stored rows hold every change the store has seen.
    await runPass(false)
    const at = now()
    const sources = await options.read()
    const fresh = createRowCache()
    const full = deriveRows(sources, at, fresh)
    // Commits that landed while the sources were read are not in the stored rows yet: leave those subjects to the next pass.
    const late = readChanges(cursors)
    // docketship#2908: the check rebinds every thread from the sources it just read and compares that with what the passes held; a thread the held index had wrong is healed here and logged.
    const drifted = binding.verify(sources.t3.threads, sources.ledger)
    const skip = late.count === 0 ? new Set<SubjectKey>() : dirtySubjects(late, [], sources, buildIndex(sources, changedThreadIds(late), undefined), 'none')
    const lateThreads = new Set(changedThreadIds(late))
    const unexplained = drifted.filter((id) => !lateThreads.has(id))
    if (unexplained.length > 0) log(`incremental derive: the thread index differed from a full rebind for ${unexplained.length} thread(s), rebuilt: ${unexplained.slice(0, 3).join(', ')}`)
    const stored = readStoredRows()
    const fullByKey = new Map(full.rows.map((row) => [row.key, plain(row) as unknown]))
    let mismatches = 0
    const mismatched = new Set<SubjectKey>()
    for (const key of new Set([...stored.keys(), ...fullByKey.keys()])) {
      if (skip.has(key)) continue
      const have = stored.get(key)
      const want = fullByKey.get(key)
      let what: string | undefined
      if (have === undefined) what = '(missing from the store)'
      else if (want === undefined) what = '(not in the full derive)'
      else if (isRecord(have) && isRecord(want)) {
        const differing = [...new Set([...Object.keys(have), ...Object.keys(want)])].filter((field) => canonicalJson(have[field] ?? null) !== canonicalJson(want[field] ?? null))
        if (differing.length > 0) what = differing.join(', ')
        // docketship#3141: a differing state names both sides' kinds, so the log carries what the incremental pass missed.
        if (differing.includes('state')) what = `${what} (stored: ${stateKinds(have.state)}; derived: ${stateKinds(want.state)})`
      } else if (canonicalJson(have) !== canonicalJson(want)) what = '(not a row)'
      if (what === undefined) continue
      mismatches++
      mismatched.add(key)
      log(`incremental derive mismatch: row ${key} field ${what}`)
    }
    log(`incremental derive full check: ${mismatches} mismatch${mismatches === 1 ? '' : 'es'} in ${fullByKey.size} rows`)
    // The full result replaces the stored rows and the cache. Every row is written, so each row's deadline matches its timers; a row equal to the stored one keeps its seq.
    const scope = new Set<SubjectKey>([...fullByKey.keys(), ...stored.keys()])
    for (const key of skip) scope.delete(key)
    cache = fresh
    writeScope(fresh, full, scope)
    emitChanged(mismatched)
    extrasDiff(sources)
    snapshotDiff(sources)
    baseTipDiff(sources)
    lastGlobal = globalKeyOf(sources)
    armDeadline()
    return mismatches
  }

  const loadStoredRows = (): void => {
    const loaded = new Map<SubjectKey, Row>()
    rowsByRef.clear()
    readPrRefs.clear()
    for (const [key, data] of readStoredRows()) {
      loaded.set(key, data as Row)
      indexRow(key, data as Row)
    }
    setRows(loaded)
  }

  const start = async (startOptions?: { firstPassGraceMs?: number }): Promise<void> => {
    if (started) return ready
    started = true
    // The stored rows and cursors load before anything awaits, so `servesStored()` is true when `start()` returns its promise.
    loadStoredRows()
    for (const kind of SOURCE_KINDS) cursors[kind] = store.readCursor(consumerOf(kind))
    lastGate = store.readCursor(GATE_CURSOR)
    lastLedgerGate = store.readCursor(LEDGER_GATE_CURSOR)
    lastGlobal = store.readCursor(GLOBAL_CURSOR)
    // A gate never saved (0) adopts the current one; a saved one that differs makes the first pass read the sources.
    if (lastGate === 0) lastGate = hash53(gate())
    if (lastLedgerGate === 0) lastLedgerGate = hash53(ledgerGate())
    const full = rowMap.size === 0
    rulesStale = rulesKey !== undefined && store.readCursor(RULES_CURSOR) !== rulesKey
    if (rulesStale && !full) log(`incremental derive: the stored rows were derived by a build other than ${options.rulesVersion}, so the first pass derives every row`)
    const grace = startOptions?.firstPassGraceMs
    storedOnly = !full && grace !== undefined
    const held = storedOnly ? new Promise<void>((resolve) => { releaseFirstPass = resolve }) : undefined
    const cancelGrace = storedOnly && grace !== undefined ? schedule(() => releaseFirstPass?.(), grace) : undefined
    ready = enqueue(async () => {
      await held
      cancelGrace?.()
      // With no stored rows the first pass is a full derive: this is a fresh install, or the first start since the store held nothing.
      // A failed first pass leaves the cursors where they were, so the next pass derives everything the store holds.
      const began = now().getTime()
      await runPass(full).catch((error: unknown) => log(`incremental derive: the first pass failed, the next pass retries: ${error instanceof Error ? error.message : String(error)}`))
      // #2763: the step timing a restart's log carries, so the slow step of a restart reads from the log.
      if (!full) log(`incremental derive: the first pass over ${rowMap.size} stored row(s) took ${now().getTime() - began} ms`)
      storedOnly = false
    })
    unsubscribe = store.onCommit((commit) => {
      if (commit.kinds.some((kind) => (SOURCE_KINDS as readonly string[]).includes(kind))) request()
    })
    const period = options.fullCheckMs ?? DEFAULT_FULL_CHECK_MS
    fullSchedule = createComparisonSchedule({ random: options.random, schedule, periodMs: period, spacingMs: 0 })
    fullSchedule.start(() => enqueue(doFullCheck).catch((error: unknown) => log(`incremental derive: the full check failed: ${error instanceof Error ? error.message : String(error)}`)))
    await ready
  }

  // docketship#3269: a rows read whose pass cannot read the store (the state store does not answer) serves the rows the hub holds, since the pass retries on the next read or commit; the runners' `settle()` still rejects.
  let servingHeldRows = false
  /** `settle()`, then the rows with the next deadline. It lets a deferred first pass begin and waits for it. */
  const derived = async (): Promise<{ rows: Row[]; nextChangeAt: string | null }> => {
    releaseFirstPass?.()
    await ready
    await settle().then(
      () => { servingHeldRows = false },
      (error: unknown) => {
        if (!servingHeldRows) log(`incremental derive: a rows read serves the rows the hub holds, because its pass failed: ${error instanceof Error ? error.message : String(error)}`)
        servingHeldRows = true
      },
    )
    const next = store.nextDeadline()
    return { rows: (sortedRows ??= sorted(rowMap.values())), nextChangeAt: next === undefined ? null : new Date(next).toISOString() }
  }

  return {
    start,
    stop() {
      stopped = true
      unsubscribe?.()
      debounceCancel?.()
      cancelDeadline()
      fullSchedule?.stop()
    },
    settle: async () => {
      releaseFirstPass?.()
      await ready
      await settle()
    },
    servesStored: () => storedOnly,
    release: () => releaseFirstPass?.(),
    derivedStored: async () => {
      if (!storedOnly) return derived()
      const next = store.nextDeadline()
      return { rows: (sortedRows ??= sorted(rowMap.values())), nextChangeAt: next === undefined ? null : new Date(next).toISOString() }
    },
    rows: () => (sortedRows ??= sorted(rowMap.values())),
    derived,
    fullCheck: async () => {
      await ready
      return enqueue(doFullCheck)
    },
    lastPass: () => stats,
    onChanged(listener) {
      changedListeners.add(listener)
      return () => void changedListeners.delete(listener)
    },
    rowOf: (key) => rowMap.get(key),
    version: () => rowsVersion,
    automation: lookup.automation,
    deadlineTimers: () => (deadlineCancel === undefined ? 0 : 1),
  }
}
