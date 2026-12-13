// docketship#2941: the lookups `deriveRows` makes into the sources (src/core/source-lookup.ts), kept between the incremental derive's passes.
// Each source read hands the driver new arrays of issues, PRs and launch records. A full load reads every element once. After that, a pass reads only the elements a store change names:
// a slot per key says where the element sits in the new array, and a lookup checks that slot against the element's own key before using it (a slot that no longer holds its key rescans the array once).
// The snoozes and the other bridges' launches are not in the store: the ledger's version moves when either changes. A pass whose ledger gate moved (`ledgerMoved`) reads those two lists again and nothing else;
// a pass whose other gate moved loads everything again (docketship#2989).
// docketship#2990, #3032: the automation records are indexed by thread, subject, head sha and rule by a full load. A store change that names an automation record puts that record into the index; any other pass leaves it as it was.
import { AutomationRecordSchema, type AutomationRecord, type IssueFacts, type LaunchRecord, type PrSnapshot, type SnoozeRecord, type Sources, type SubjectKey, type ThreadFacts } from '../../../src/core/model.ts'
import { storyOfSubject } from '../../../src/core/attempt-launch.ts'
import { storyNumberOfBranch } from '../../../src/core/story-branch.ts'
import { isStackParent } from '../../../src/core/facts.ts'
import { AutomationIndex, launchSubjects, type PrBrief, type SourceLookup } from '../../../src/core/source-lookup.ts'

/** The store key (`repo#number`, lowercase repo) of a story, epic or PR subject, or undefined for any other subject. */
export function refOfSubject(subject: string): string | undefined {
  if (!/^(story|epic|pr):/.test(subject)) return undefined
  const bare = subject.replace(/^[a-z]+:/, '')
  const hash = bare.lastIndexOf('#')
  return hash < 0 ? undefined : `${bare.slice(0, hash).toLowerCase()}${bare.slice(hash)}`
}

/** The array positions of a list's elements by key. A lookup reads the one element its slot points at; a stale slot rescans the list. */
class Slots<T> {
  private list: readonly T[] = []
  private at = new Map<string, number[]>()
  private keyed = 0
  /** True from a scan until the list is replaced: every key the list holds is in `at`. */
  private exact = false

  constructor(private readonly keyOf: (item: T) => string | undefined) {}

  /** Points at a new array and reads every element's key. */
  load(list: readonly T[]): void {
    this.list = list
    this.scan()
  }

  /** Points at a new array that holds the same keys in the same places, unless something changed it. Reads nothing. */
  point(list: readonly T[]): void {
    this.list = list
    this.exact = false
  }

  items(): readonly T[] {
    return this.list
  }

  private scan(): void {
    const at = new Map<string, number[]>()
    let keyed = 0
    this.list.forEach((item, index) => {
      const key = this.keyOf(item)
      if (key === undefined) return
      keyed++
      const held = at.get(key)
      if (held === undefined) at.set(key, [index])
      else held.push(index)
    })
    this.at = at
    this.keyed = keyed
    this.exact = true
  }

  /** The elements with this key, in list order. */
  all(key: string): T[] {
    for (let attempt = 0; attempt < 2; attempt++) {
      const slots = this.at.get(key)
      if (slots === undefined) return []
      const items: T[] = []
      for (const index of slots) {
        const item = this.list[index]
        if (item === undefined || this.keyOf(item) !== key) break
        items.push(item)
      }
      if (items.length === slots.length) return items
      this.scan()
    }
    return []
  }

  /** The last element with this key (a map built from the list keeps the last). */
  get(key: string): T | undefined {
    const items = this.all(key)
    return items[items.length - 1]
  }

  /** Where the last element with this key sits, for ordering; call after the lookups, which may rescan. */
  position(key: string): number {
    const slots = this.at.get(key)
    return slots === undefined ? Number.POSITIVE_INFINITY : (slots[slots.length - 1] ?? Number.POSITIVE_INFINITY)
  }

  /** A key a change named. A known key is checked; an unknown one is taken from the tail when the list grew by one element, and otherwise the list is scanned (once, whatever the number of unknown keys). */
  admit(key: string): void {
    if (this.at.has(key)) {
      this.all(key)
      return
    }
    if (this.exact) return
    const tail = this.list.length - 1
    const item = this.list[tail]
    if (this.list.length === this.keyed + 1 && item !== undefined && this.keyOf(item) === key) {
      this.at.set(key, [tail])
      this.keyed++
      return
    }
    this.scan()
  }
}

/** What a store change names, for a pass that does not load everything again. */
export interface NamedChanges {
  /** The refs (`repo#number`, lowercase repo) of the issues and PRs the store reported. */
  issueRefs: readonly string[]
  prRefs: readonly string[]
  /** The ledger items the store reported: `launch:<subject key>` items name a launch record; others are ignored here. */
  ledger: readonly { key: string; data: unknown }[]
  /** docketship#2989: the shared ledger's version moved, so the snoozes and the other bridges' launches (which the store does not hold) are read again. Their records are the only ones this reads beyond the named ones. */
  ledgerMoved: boolean
}

interface PrHeld {
  key: SubjectKey
  repo: string
  number: number
  headRef: string
  baseRef: string
  headSha: string | null
  closes: SubjectKey[]
}

interface LaunchHeld {
  /** The subjects the record counts for (`launchSubjects`). */
  counting: SubjectKey[]
  /** The subjects it names a thread for: its own and every cover. */
  named: SubjectKey[]
  own: SubjectKey
  covers: readonly SubjectKey[] | undefined
}

export interface MaintainedLookup extends SourceLookup {
  /** Points the index at `sources`. With `named`, only the elements it names are read (and the snoozes and foreign launches when `named.ledgerMoved`); without it every issue, PR, launch record, snooze and foreign launch is. Returns the thread ids whose cleanup-launch covers moved. */
  sync(sources: Sources, named: NamedChanges | undefined): { coversMoved: string[] }
  /** The subject key of the issue or PR with this ref, when the snapshot holds it. */
  issueSubjectOf(ref: string): SubjectKey | undefined
  prSubjectOf(ref: string): SubjectKey | undefined
  /** The PRs whose head sha is this one. */
  prsOfHeadSha(sha: string): SubjectKey[]
  /** The PRs stacked on, or under, the PR with this key (a base branch that is another PR's head branch). */
  stackedWith(prKey: SubjectKey): SubjectKey[]
  /** The subjects a launch record names a thread for, now and as of before the last sync. */
  launchSubjectsOfThread(threadId: string): SubjectKey[]
  /** The `covers` of this thread's launch record, for the thread index. */
  coversOf(threadId: string): readonly SubjectKey[] | undefined
  /** docketship#3032: the automation records' index as the last pass left it; undefined until a full load has read the ledger. */
  automation(): AutomationIndex | undefined
  /** #2739: the stories whose marker refs name the issue or PR with this ref. A ref's state moves with no change to the story's own record, so a change to the ref names these stories too. */
  markedBy(ref: string): SubjectKey[]
}

const add = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
  const held = map.get(key)
  if (held === undefined) map.set(key, new Set([value]))
  else held.add(value)
}
const drop = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
  const held = map.get(key)
  held?.delete(value)
  if (held?.size === 0) map.delete(key)
}
/** The automation record a stored item holds, or undefined when it holds none (a removed record has no data). */
const automationRecordOf = (data: unknown): AutomationRecord | undefined => AutomationRecordSchema.safeParse(data).data
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const briefOf = ({ repo, number, headRef, createdAt }: PrSnapshot): PrBrief => ({ repo, number, headRef, createdAt })
const sameCovers = (a: readonly SubjectKey[] | undefined, b: readonly SubjectKey[] | undefined): boolean => (a === undefined || b === undefined ? a === b : a.join('\n') === b.join('\n'))

export function createMaintainedLookup(options: { threadById: (threadId: string) => ThreadFacts | undefined }): MaintainedLookup {
  const issues = new Slots<IssueFacts>((issue) => refOfSubject(issue.key))
  const prs = new Slots<PrSnapshot>((pr) => refOfSubject(pr.key))
  const launches = new Slots<LaunchRecord>((launch) => launch.threadId)
  let loaded = false

  // The PRs' derived indexes, kept for each PR as it was when last read.
  let prHeld = new Map<string, PrHeld>()
  let closing = new Map<SubjectKey, Set<string>>()
  let byHead = new Map<string, Set<string>>()
  let byBase = new Map<string, Set<string>>()
  let bySha = new Map<string, Set<string>>()
  let byNumber = new Map<number, Set<string>>()
  // docketship#4861: PR refs by the issue number their `story/` head branch names.
  let byStoryNumber = new Map<number, Set<string>>()

  // Each issue's marker-ref targets (lowercase refs), and the issues that name a target.
  let markerTargets = new Map<string, string[]>()
  let markedByRef = new Map<string, Set<string>>()

  // The launch records' derived indexes, by thread id.
  let launchHeld = new Map<string, LaunchHeld[]>()
  let launchBySubject = new Map<SubjectKey, Set<string>>()
  let launchByOwn = new Map<SubjectKey, Set<string>>()
  let before = new Map<string, SubjectKey[]>()
  let beforeAll: ((threadId: string) => SubjectKey[]) | undefined

  // docketship#2990, #3032: the automation records' index, built by a full load. A store change that names an automation record puts that record in; a change that names one the index cannot take (a removal, a record of another shape) drops the index, and the first lookup after builds it from the list.
  let automationList: readonly AutomationRecord[] = []
  let automation: AutomationIndex | undefined
  const automationIndex = (): AutomationIndex => (automation ??= new AutomationIndex(automationList))

  // What only a full load reads: the snoozes, and the other bridges' launches.
  let snoozes = new Map<SubjectKey, SnoozeRecord>()
  let foreignBy = new Map<SubjectKey, LaunchRecord[]>()
  let foreignNamed = new Map<string, Set<SubjectKey>>()

  const placePr = (ref: string, pr: PrSnapshot): void => {
    const held: PrHeld = { key: pr.key, repo: pr.repo, number: pr.number, headRef: pr.headRef, baseRef: pr.baseRef, headSha: pr.headSha, closes: [...pr.closes] }
    prHeld.set(ref, held)
    for (const key of new Set(held.closes)) add(closing, key, ref)
    add(byHead, held.headRef, ref)
    add(byBase, held.baseRef, ref)
    if (held.headSha !== null) add(bySha, held.headSha, ref)
    add(byNumber, held.number, ref)
    const story = storyNumberOfBranch(held.headRef)
    if (story !== null) add(byStoryNumber, story, ref)
  }
  const unplacePr = (ref: string): void => {
    const held = prHeld.get(ref)
    if (held === undefined) return
    for (const key of new Set(held.closes)) drop(closing, key, ref)
    drop(byHead, held.headRef, ref)
    drop(byBase, held.baseRef, ref)
    if (held.headSha !== null) drop(bySha, held.headSha, ref)
    drop(byNumber, held.number, ref)
    const story = storyNumberOfBranch(held.headRef)
    if (story !== null) drop(byStoryNumber, story, ref)
    prHeld.delete(ref)
  }

  const placeMarkers = (ref: string, issue: IssueFacts): void => {
    const targets = issue.markerRefs.map((entry) => entry.ref.toLowerCase())
    if (targets.length === 0) return
    markerTargets.set(ref, targets)
    for (const target of targets) add(markedByRef, target, ref)
  }
  const unplaceMarkers = (ref: string): void => {
    for (const target of markerTargets.get(ref) ?? []) drop(markedByRef, target, ref)
    markerTargets.delete(ref)
  }

  /** The subjects a record names, failed or not: a change of its thread re-derives each. docketship#4101: an attempt's thread moves its story's row, which holds its sub-row. */
  const namedBy = (record: LaunchRecord): SubjectKey[] => [record.subjectKey, storyOfSubject(record.subjectKey), ...(record.covers ?? [])]
  const describe = (record: LaunchRecord): LaunchHeld => ({ counting: [...launchSubjects(record)], named: namedBy(record), own: record.subjectKey, covers: record.covers })
  const placeLaunch = (id: string, records: readonly LaunchRecord[]): void => {
    const held = records.map(describe)
    launchHeld.set(id, held)
    for (const entry of held) {
      for (const subject of entry.counting) add(launchBySubject, subject, id)
      add(launchByOwn, entry.own, id)
    }
  }
  const unplaceLaunch = (id: string): void => {
    for (const entry of launchHeld.get(id) ?? []) {
      for (const subject of entry.counting) drop(launchBySubject, subject, id)
      drop(launchByOwn, entry.own, id)
    }
    launchHeld.delete(id)
  }
  const namedOfLaunch = (held: ReadonlyMap<string, LaunchHeld[]>, foreign: ReadonlyMap<string, ReadonlySet<SubjectKey>>, id: string): SubjectKey[] => [...new Set([...(held.get(id)?.flatMap((entry) => entry.named) ?? []), ...(foreign.get(id) ?? [])])]
  const coversOfHeld = (held: readonly LaunchHeld[] | undefined): readonly SubjectKey[] | undefined => held?.map((entry) => entry.covers).filter((covers) => covers !== undefined).at(-1)

  /** Reads the snoozes and the other bridges' launches, the two sets only the ledger holds. */
  const loadExtras = (sources: Sources): void => {
    snoozes = new Map(sources.ledger.snoozes.map((s) => [s.subjectKey, s]))
    foreignBy = new Map()
    foreignNamed = new Map()
    for (const record of sources.ledger.foreign ?? []) {
      for (const subject of launchSubjects(record)) foreignBy.set(subject, [...(foreignBy.get(subject) ?? []), record])
      for (const subject of namedBy(record)) add(foreignNamed, record.threadId, subject)
    }
  }

  const load = (sources: Sources): { coversMoved: string[] } => {
    const oldHeld = launchHeld
    const oldForeign = foreignNamed
    beforeAll = (id) => namedOfLaunch(oldHeld, oldForeign, id)
    before = new Map()
    issues.load(sources.github.issues)
    prs.load(sources.github.prs)
    launches.load(sources.ledger.launches)
    prHeld = new Map()
    closing = new Map()
    byHead = new Map()
    byBase = new Map()
    bySha = new Map()
    byNumber = new Map()
    byStoryNumber = new Map()
    for (const pr of sources.github.prs) {
      const ref = refOfSubject(pr.key)
      if (ref === undefined) continue
      // A map built from the list keeps the last PR of a ref.
      unplacePr(ref)
      placePr(ref, pr)
    }
    markerTargets = new Map()
    markedByRef = new Map()
    for (const issue of sources.github.issues) {
      const ref = refOfSubject(issue.key)
      if (ref === undefined) continue
      unplaceMarkers(ref)
      placeMarkers(ref, issue)
    }
    launchHeld = new Map()
    launchBySubject = new Map()
    launchByOwn = new Map()
    const byId = new Map<string, LaunchRecord[]>()
    for (const record of sources.ledger.launches) {
      const held = byId.get(record.threadId)
      if (held === undefined) byId.set(record.threadId, [record])
      else held.push(record)
    }
    for (const [id, records] of byId) placeLaunch(id, records)
    loadExtras(sources)
    const moved: string[] = []
    for (const id of new Set([...oldHeld.keys(), ...launchHeld.keys()])) if (!sameCovers(coversOfHeld(oldHeld.get(id)), coversOfHeld(launchHeld.get(id)))) moved.push(id)
    loaded = true
    return { coversMoved: moved }
  }

  const refreshLaunch = (id: string, moved: string[]): void => {
    const was = launchHeld.get(id)
    before.set(id, namedOfLaunch(launchHeld, foreignNamed, id))
    unplaceLaunch(id)
    launches.admit(id)
    const records = launches.all(id)
    if (records.length > 0) placeLaunch(id, records)
    if (!sameCovers(coversOfHeld(was), coversOfHeld(launchHeld.get(id)))) moved.push(id)
  }

  const sync: MaintainedLookup['sync'] = (sources, named) => {
    automationList = sources.ledger.automation
    if (named === undefined || !loaded) {
      // A full load reads every record once, the automation records with the rest.
      automation = new AutomationIndex(automationList)
      return load(sources)
    }
    // A named ledger item that is not a launch record is an automation record, new or changed: it goes into the index by its time, whatever its place in the list.
    if (automation !== undefined) {
      for (const item of named.ledger) {
        if (item.key.startsWith('launch:')) continue
        const record = item.key.startsWith('automation:') ? automationRecordOf(item.data) : undefined
        if (record === undefined) {
          automation = undefined
          break
        }
        automation.admit(record)
      }
    }
    beforeAll = undefined
    before = new Map()
    issues.point(sources.github.issues)
    prs.point(sources.github.prs)
    launches.point(sources.ledger.launches)
    for (const ref of named.issueRefs) {
      issues.admit(ref)
      unplaceMarkers(ref)
      const issue = issues.get(ref)
      if (issue !== undefined) placeMarkers(ref, issue)
    }
    for (const ref of named.prRefs) {
      prs.admit(ref)
      unplacePr(ref)
      const pr = prs.get(ref)
      if (pr !== undefined) placePr(ref, pr)
    }
    const moved: string[] = []
    const refreshed = new Set<string>()
    for (const item of named.ledger) {
      if (!item.key.startsWith('launch:')) continue
      const ids = new Set(launchByOwn.get(item.key.slice('launch:'.length)))
      if (isRecord(item.data) && typeof item.data.threadId === 'string') ids.add(item.data.threadId)
      for (const id of ids) {
        if (refreshed.has(id)) continue
        refreshed.add(id)
        refreshLaunch(id, moved)
      }
    }
    if (named.ledgerMoved) {
      // A thread's foreign launches name it too: answer with the subjects they named before this read as well as after.
      const oldForeign = foreignNamed
      loadExtras(sources)
      beforeAll = (id) => namedOfLaunch(launchHeld, oldForeign, id)
    }
    return { coversMoved: moved }
  }

  const inOrder = <T>(slots: Slots<T>, keys: Iterable<string>, pick: (item: T) => boolean = () => true): T[] => {
    const found: Array<{ key: string; item: T }> = []
    for (const key of keys) {
      const item = slots.get(key)
      if (item !== undefined && pick(item)) found.push({ key, item })
    }
    return found.sort((a, b) => slots.position(a.key) - slots.position(b.key)).map((entry) => entry.item)
  }
  const refsOf = (scope: ReadonlySet<SubjectKey>, prefixes: RegExp): string[] => [...scope].flatMap((key) => (prefixes.test(key) ? [refOfSubject(key)] : [])).filter((ref): ref is string => ref !== undefined)

  const prByHeld = (refs: Iterable<string> | undefined): PrSnapshot[] => inOrder(prs, refs ?? [])

  return {
    sync,
    issue: (key) => {
      const ref = refOfSubject(key)
      const found = ref === undefined || key.startsWith('pr:') ? undefined : issues.get(ref)
      return found?.key === key ? found : undefined
    },
    issueByRef: (ref) => issues.get(ref),
    pr: (key) => {
      const ref = key.startsWith('pr:') ? refOfSubject(key) : undefined
      const found = ref === undefined ? undefined : prs.get(ref)
      return found?.key === key ? found : undefined
    },
    prsClosing: (key) => prByHeld(closing.get(key)),
    prsOfStoryBranch: (repo, number) => {
      const lower = repo.toLowerCase()
      return inOrder(prs, byStoryNumber.get(number) ?? [], (pr) => pr.repo.toLowerCase() === lower)
    },
    issues: (scope) => (scope === undefined ? [...issues.items()] : inOrder(issues, refsOf(scope, /^(story|epic):/), (issue) => scope.has(issue.key))),
    prs: (scope) => (scope === undefined ? [...prs.items()] : inOrder(prs, refsOf(scope, /^pr:/), (pr) => scope.has(pr.key))),
    launchesOf: (subject) => {
      const found: LaunchRecord[] = []
      for (const id of launchBySubject.get(subject) ?? []) for (const record of launches.all(id)) if (launchSubjects(record).has(subject)) found.push(record)
      found.sort((a, b) => launches.position(a.threadId) - launches.position(b.threadId))
      return [...found, ...(foreignBy.get(subject) ?? [])]
    },
    snoozeOf: (subject) => snoozes.get(subject),
    prBrief: (repo, number) => {
      const lower = repo.toLowerCase()
      const first = inOrder(prs, byNumber.get(number) ?? [], (pr) => pr.repo.toLowerCase() === lower)[0]
      return first === undefined ? undefined : briefOf(first)
    },
    prsNumbered: (numbers) => {
      const refs = new Set<string>()
      for (const number of numbers) for (const ref of byNumber.get(number) ?? []) refs.add(ref)
      return prByHeld(refs).map(briefOf)
    },
    openPrOfHead: (repo, headRef) => inOrder(prs, byHead.get(headRef) ?? [], (other) => other.repo === repo)[0],
    openBaseOf: (pr) => inOrder(prs, byHead.get(pr.baseRef) ?? [], (other) => other.repo === pr.repo && other.key !== pr.key && isStackParent(other))[0],
    thread: (id) => options.threadById(id),
    launchedHere: (id) => launches.all(id).length > 0,
    automation: () => (loaded ? automationIndex() : undefined),
    automationOfThreads: (ids) => automationIndex().ofThreads(ids),
    retriesOf: (subject) => automationIndex().retriesOf(subject),
    restoreFailureOf: (subject) => automationIndex().restoreFailureOf(subject),
    mergesAt: (sha) => automationIndex().mergesAt(sha),
    issueSubjectOf: (ref) => issues.get(ref)?.key,
    prSubjectOf: (ref) => prs.get(ref)?.key,
    prsOfHeadSha: (sha) => [...(bySha.get(sha) ?? [])].flatMap((ref) => prHeld.get(ref)?.key ?? []),
    stackedWith: (prKey) => {
      const own = prHeld.get(refOfSubject(prKey) ?? '')
      if (own === undefined) return []
      const keys = [...(byBase.get(own.headRef) ?? []), ...(byHead.get(own.baseRef) ?? [])].flatMap((ref) => prHeld.get(ref)?.key ?? [])
      return keys.filter((key) => key !== prKey)
    },
    launchSubjectsOfThread: (id) => [...new Set([...namedOfLaunch(launchHeld, foreignNamed, id), ...(before.get(id) ?? beforeAll?.(id) ?? [])])],
    coversOf: (id) => coversOfHeld(launchHeld.get(id)),
    markedBy: (ref) => [...(markedByRef.get(ref) ?? [])].flatMap((marked) => issues.get(marked)?.key ?? []),
  }
}
