// #1140: the one place that reads GitHub to fill a mirror. The core never calls it directly; `docketship mirror sync`
// (`src/cli/commands/mirror-sync-cli.ts`) builds a backfiller with `createBackfiller` and runs it, and this adapter turns the
// `Graph`/`RepoWork` the picker already fetches into mirror records. A healthy mirror makes no call.
import type { MirrorStore } from './store.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from './types.js'

/** The GitHub read a backfill needs; the picker adapter implements it with `fetchGraphAsync` and `fetchRepoWork`. */
export interface MirrorBackfillSource {
  issues(repo: string): Promise<{ issues: MirrorIssue[]; etag: string | null; defaultBranch: string | null; /** The resolved states of the issues a `blocked` marker names in other repos; saved on the meta as the picker's publish saves them. */ markerRefs?: MirrorMeta['markerRefs']; /** #3274: the state and base of the PRs open stories' Run steps name; saved on the meta beside the marker refs. */ runPrs?: MirrorMeta['runPrs'] }>
  prs(repo: string): Promise<MirrorPr[]>
  /** The open PRs and the branch heads of one work read. Preferred over `prs` when present: the heads land in the meta, where env rows derive from them. */
  work?(repo: string): Promise<{ prs: MirrorPr[]; branches: ReadonlyArray<{ name: string; sha: string; checks: unknown }>; /** docketship#425: the repo's other branches with their commits ahead of the default branch; absent when the read of them failed, so the held ones stay. */ pushedBranches?: ReadonlyArray<unknown> }>
  /**
   * #2632: the issues of `repo` updated since `since` (an ISO time, inclusive), as `{ number, updatedAt }`; `null` when the list is cut off by the page size, so the caller reads the repo whole.
   * With `issue`, it makes a forced backfill of a filled mirror a cursor read.
   */
  changedIssues?(repo: string, since: string): Promise<Array<{ number: number; updatedAt: string }> | null>
  /** #2632: one issue read alone; `null` when GitHub no longer has it as an issue (deleted, transferred, or a pull request). */
  issue?(repo: string, number: number): Promise<MirrorIssue | null>
  /**
   * #2646: the resolved states of the issues the open `issues` name in `blocked` markers and the held issues cannot answer (other repos, or outside the closed window), as a whole read resolves them.
   * A since read lists only this repo's changed issues, so a blocker in another repo that closed leaves `markerRefs` stale until this runs. `null` when the read failed: the held refs stay.
   */
  markerRefs?(repo: string, issues: readonly MirrorIssue[], defaultBranch: string | null): Promise<MirrorMeta['markerRefs'] | null>
  /** #3274: the state and base of the PRs the open `issues` name in `after-merge` Run steps that their closing lists do not hold, as a since read resolves them again. `null` when the read failed: the held states stay. */
  runPrs?(repo: string, issues: readonly MirrorIssue[], defaultBranch: string | null): Promise<MirrorMeta['runPrs'] | null>
  /**
   * #2646: the numbers GitHub lists for `repo`: every open issue and the issues closed or updated since `closedSince` (an ISO time). A since list never names a deleted or transferred issue, so a held issue absent
   * from this list is read alone to learn whether it is gone. `null` when the list could not be read whole.
   */
  liveIssueNumbers?(repo: string, closedSince: string): Promise<ReadonlySet<number> | null>
}

interface BackfillResult {
  issues: boolean
  prs: boolean
}

export interface BackfillerOptions {
  store: MirrorStore
  source: MirrorBackfillSource
  /** Clock for the cooldown, in epoch milliseconds. Default `Date.now`. */
  now?: () => number
  /** At most one backfill per repo in this window. Default 60 s. */
  cooldownMs?: number
  log?: (message: string) => void
  /**
   * Also write what a picker publish writes to the meta: the marker refs, `ext.issues` and `ext.branches` (from `source.work`). Default false: the bridge reads those flags
   * as "a picker publish landed", so only a store the hub owns sets this. `docketship mirror sync`, which backfills the bridge's store, leaves it off.
   */
  pickerMeta?: boolean
  /** #2646: the longest a deleted or transferred issue stays in the mirror once a since read runs: a since read checks the held issues against GitHub's list when this much time has passed since the last check. Default 6 h. */
  sweepMs?: number
  /** #3143: the longest a removed `blocked_by` link stays on a held issue once a since read runs: each held open issue with an open blocker is read alone when this much time has passed since the last such read. Default 10 min. */
  blockerSweepMs?: number
  /**
   * #3377: true for a held issue whose record lacks a field its readers need (the hub's: an `ext.author` with no `association`, written before #3347). A since read reads such an issue alone, once per process,
   * so the record gains the field without waiting for an edit that bumps `updatedAt`. Default: none.
   */
  needsReread?: (issue: MirrorIssue) => boolean
  /**
   * docketship#4513: true for a held closed issue that stays in the mirror past the 30-day window (the hub's: a story whose merge sha waits on a deploy, so its card stays). A since read keeps it, and a whole read
   * carries it over from the held copy. An issue it does not flag leaves as before. Default: none.
   */
  keepClosed?: (issue: MirrorIssue, repo: string) => boolean
  /** docketship#154: called with the issues a backfill wrote to the store (the changed ones), after the write and its change entry. Not awaited; a throw is the caller's to contain. Default: none. */
  onIssuesWritten?: (repo: string, written: readonly MirrorIssue[]) => void
}

export interface Backfiller {
  /**
   * Fills an empty mirror, or refreshes it with `force`; resolves whether it read each kind. #2632: a forced backfill of a filled mirror reads only the issues changed since the newest held
   * `updatedAt` (or `since`, a cursor the caller took before a delivery moved the mirror) when the source can list them; `whole: true` (an explicit repair) reads the whole repo, and an empty mirror
   * (a fresh install) always does.
   */
  backfill(repo: string, options?: { force?: boolean; whole?: boolean; since?: string }): Promise<BackfillResult>
}

/** JSON with object keys sorted at every depth, so two reads of one record compare equal whatever order GitHub's response listed the fields in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === 'object' && inner !== null && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner,
  )
}

/** The numbers of fetched records that are new or differ from the stored copy, and the stored numbers the fetch no longer holds. */
function diffRecords<T extends { number: number }>(current: readonly T[], fetched: readonly T[]): { changed: number[]; removed: number[] } {
  const stored = new Map(current.map((record) => [record.number, canonicalJson(record)]))
  const fetchedNumbers = new Set(fetched.map((record) => record.number))
  return {
    changed: fetched.filter((record) => stored.get(record.number) !== canonicalJson(record)).map((record) => record.number),
    removed: current.map((record) => record.number).filter((number) => !fetchedNumbers.has(number)),
  }
}

/**
 * #2473: whether `held` is a strictly newer copy of an issue than `read`. A list read that GitHub answers late carries an `updatedAt` older than the copy a write's read-back (or a delivery) already
 * saved, and saving it would put back what the write removed (a released story's `on-hold` label). Equal times, and a time that does not parse, count as not newer: the read wins.
 */
export function heldIsNewer(held: Pick<MirrorIssue, 'updatedAt'> | undefined, read: Pick<MirrorIssue, 'updatedAt'>): boolean {
  if (held === undefined) return false
  const heldAt = Date.parse(held.updatedAt)
  const readAt = Date.parse(read.updatedAt)
  return !Number.isNaN(heldAt) && !Number.isNaN(readAt) && heldAt > readAt
}

/** docketship#4829: true when the held copy waits on an open blocker, listed or only counted. */
const hasOpenBlocker = (issue: MirrorIssue): boolean => (issue.unlistedBlockers ?? 0) > 0 || (issue.blockedBy ?? []).some((blocker) => blocker.state === 'open')

/** docketship#316: true when the issue stores a linked PR (`ext.prs`, the picker's shape) as OPEN and `openPrs` does not hold it: the PR merged or closed, and that moved no `updatedAt` of the issue. */
const hasStaleLink = (issue: MirrorIssue, openPrs: ReadonlySet<number>): boolean => {
  const prs = issue.ext?.prs
  return Array.isArray(prs) && prs.some((pr: unknown) => typeof pr === 'object' && pr !== null && 'state' in pr && pr.state === 'OPEN' && 'number' in pr && typeof pr.number === 'number' && !openPrs.has(pr.number))
}

/** docketship#316: the most issues one pass reads for a stale PR link, and how long an issue GitHub still answers OPEN for (a PR of another repo, or an answer that lags the merge) waits for its next read. */
const LINK_READS_PER_PASS = 25
const LINK_REREAD_MS = 6 * 3_600_000

/** The newest `updatedAt` among `issues` (the cursor of a since read), or null when none parses. */
function newestUpdatedAt(issues: readonly Pick<MirrorIssue, 'updatedAt'>[]): string | null {
  let newest: string | null = null
  for (const { updatedAt } of issues) if (!Number.isNaN(Date.parse(updatedAt)) && (newest === null || Date.parse(updatedAt) > Date.parse(newest))) newest = updatedAt
  return newest
}

/**
 * docketship#5050: a child's close delivery patches the child alone, so its parent's sub-issue entry can still read open. As a closed child leaves the window, its state and close reason go into
 * each held entry that lists it: that copy is the last one the mirror has, and the epic's done count reads the entry from then on. An issue in `fresh` was just read whole, so its list is left alone.
 */
function settleEntries(repo: string, issues: readonly MirrorIssue[], dropped: ReadonlyMap<number, MirrorIssue>, fresh: ReadonlySet<MirrorIssue>): MirrorIssue[] {
  if (dropped.size === 0) return [...issues]
  return issues.map((parent) => {
    if (fresh.has(parent)) return parent
    let changed = false
    const subIssues = parent.subIssues?.map((entry) => {
      const child = entry.repo === undefined || entry.repo.toLowerCase() === repo.toLowerCase() ? dropped.get(entry.number) : undefined
      if (child === undefined || (entry.state === child.state && entry.stateReason === child.stateReason)) return entry
      changed = true
      return { ...entry, state: child.state, stateReason: child.stateReason }
    })
    return changed && subIssues !== undefined ? { ...parent, subIssues } : parent
  })
}

/** #2646: the window of closed issues a whole read holds (`CLOSED_WINDOW_DAYS` in `src/producer/issue-graph/fetch.ts`, which filters closed issues by `updatedAt`). */
const CLOSED_WINDOW_MS = 30 * 86_400_000

/** Creates the backfiller; one instance tracks its own cooldowns per repo. */
export function createBackfiller({ store, source, now = Date.now, cooldownMs = 60_000, log = () => undefined, pickerMeta = false, sweepMs = 6 * 3_600_000, blockerSweepMs = 600_000, needsReread, keepClosed, onIssuesWritten }: BackfillerOptions): Backfiller {
  const lastAt = new Map<string, number>()
  const running = new Map<string, Promise<BackfillResult>>()
  /** #2646: when each repo's held issues last matched GitHub's list (a whole read, or a sweep). A restart empties it, so the first since read after one sweeps. */
  const sweptAt = new Map<string, number>()
  /** #3143: when each repo's blocked issues last had their blockers read again. A restart empties it, so the first since read after one reads them. */
  const blockersAt = new Map<string, number>()
  /** docketship#316: when each issue (`repo#number`) was last read for a stale PR link. */
  const linksAt = new Map<string, number>()
  /** #3377: per repo, the issue numbers `needsReread` already had read alone in this process. An issue GitHub answers without the field is not read on every pass. */
  const rereadNumbers = new Map<string, Set<number>>()

  /** #2646: true for a closed issue last updated before `windowStart`, which a whole read leaves out. docketship#4513: `keepClosed` exempts one. */
  const pastWindow = (repo: string, issue: MirrorIssue, windowStart: number): boolean => issue.state === 'closed' && Date.parse(issue.updatedAt) < windowStart && keepClosed?.(issue, repo) !== true

  /** #2632: the held issues with only the ones changed since `since` read again; null when the source cannot list them (the caller reads whole). */
  const readSince = async (repo: string, since: string, held: readonly MirrorIssue[]): Promise<MirrorIssue[] | null> => {
    if (source.changedIssues === undefined || source.issue === undefined) return null
    const listed = await source.changedIssues(repo, since)
    if (listed === null) return null
    const byNumber = new Map(held.map((issue) => [issue.number, issue]))
    // GitHub's `since` is inclusive, so the newest held issue is listed again; an issue listed at the time the mirror holds is not read.
    const newer = listed.filter((entry) => {
      const have = byNumber.get(entry.number)
      return have === undefined || Number.isNaN(Date.parse(entry.updatedAt)) || Date.parse(entry.updatedAt) > Date.parse(have.updatedAt)
    })
    for (const { number } of newer) {
      const read = await source.issue(repo, number)
      if (read === null) byNumber.delete(number)
      else if (!heldIsNewer(byNumber.get(number), read)) byNumber.set(number, read)
    }
    /** The numbers this pass has read alone; a later step does not read one again. */
    const readAlone = new Set(newer.map((entry) => entry.number))
    await rereadIncomplete(repo, byNumber, readAlone)
    // #2646: a whole read holds a closed issue only while it was updated inside the window, so a since read lets the old ones go.
    const windowStart = now() - CLOSED_WINDOW_MS
    for (const [number, held] of byNumber) if (pastWindow(repo, held, windowStart)) byNumber.delete(number)
    await sweepGone(repo, byNumber, new Date(windowStart).toISOString())
    await sweepBlockers(repo, byNumber, readAlone)
    return [...byNumber.values()].sort((a, b) => a.number - b.number)
  }

  /**
   * #3377: a held issue `needsReread` flags is read alone, once per process, and the read replaces the held copy (its `updatedAt` is the same, so no since list names it). A failed read keeps the held copy,
   * logs, and leaves the issue unmarked so the next since read tries again.
   */
  const rereadIncomplete = async (repo: string, byNumber: Map<number, MirrorIssue>, alreadyRead: Set<number>): Promise<void> => {
    if (needsReread === undefined || source.issue === undefined) return
    const key = repo.toLowerCase()
    const done = rereadNumbers.get(key) ?? new Set<number>()
    rereadNumbers.set(key, done)
    for (const [number, held] of [...byNumber]) {
      if (alreadyRead.has(number) || done.has(number) || !needsReread(held)) continue
      try {
        const read = await source.issue(repo, number)
        done.add(number)
        alreadyRead.add(number)
        if (read === null) byNumber.delete(number)
        else if (!heldIsNewer(held, read)) byNumber.set(number, read)
      } catch (error) {
        log(`[mirror] ${repo}: reading #${number} again failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * #2646: GitHub's `since` list never names a deleted or transferred issue, so a held issue that nothing else touches stays in the mirror. Once per `sweepMs` the held issues are checked against
   * GitHub's list of live numbers, and each one the list lacks is read alone: gone from GitHub leaves the mirror, still found stays (the list may lag a write). Each live number the mirror lacks is read alone and added.
   */
  const sweepGone = async (repo: string, byNumber: Map<number, MirrorIssue>, closedSince: string): Promise<void> => {
    const key = repo.toLowerCase()
    const last = sweptAt.get(key)
    if (source.liveIssueNumbers === undefined || source.issue === undefined || (last !== undefined && now() - last < sweepMs)) return
    const live = await source.liveIssueNumbers(repo, closedSince)
    if (live === null) return
    sweptAt.set(key, now())
    for (const number of [...byNumber.keys()]) {
      if (live.has(number)) continue
      const read = await source.issue(repo, number)
      if (read === null) byNumber.delete(number)
      else if (!heldIsNewer(byNumber.get(number), read)) byNumber.set(number, read)
    }
    // A live issue the mirror never held (its `opened` delivery was lost, and a newer held issue moved the cursor past it) is in no since list, so it is read alone and added.
    for (const number of [...live].sort((a, b) => a - b)) {
      if (byNumber.has(number)) continue
      const read = await source.issue(repo, number)
      if (read !== null) byNumber.set(number, read)
    }
  }

  /**
   * #3143: removing a `blocked_by` link changes neither the issue's `updated_at` nor sends a delivery, so a since read never lists the issue and the held `blockedBy` stays. Once per `blockerSweepMs`
   * each held open issue that stores an open blocker, listed or only counted (docketship#4829: a counted one closes in a repo that sends no delivery), and was not read in this pass, is read alone, and the read replaces the held copy, so a link GitHub no longer returns drops. The cost is one read per
   * open blocked issue. A failed read keeps the held copy, logs, and leaves the interval unstamped so the next since read tries again.
   */
  const sweepBlockers = async (repo: string, byNumber: Map<number, MirrorIssue>, alreadyRead: ReadonlySet<number>): Promise<void> => {
    const key = repo.toLowerCase()
    const last = blockersAt.get(key)
    if (source.issue === undefined || (last !== undefined && now() - last < blockerSweepMs)) return
    let failed = false
    for (const [number, held] of [...byNumber]) {
      if (alreadyRead.has(number) || held.state !== 'open' || !hasOpenBlocker(held)) continue
      try {
        const read = await source.issue(repo, number)
        if (read === null) byNumber.delete(number)
        else if (!heldIsNewer(held, read)) byNumber.set(number, read)
      } catch (error) {
        failed = true
        log(`[mirror] ${repo}: reading the blockers of #${number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (!failed) blockersAt.set(key, now())
  }

  /** docketship#316: the since read's issues, each one with a stale PR link read alone and replaced. A failed read keeps the held copy, logs, and is tried on the next pass. */
  const sweepLinks = async (repo: string, issues: readonly MirrorIssue[], openPrs: ReadonlySet<number>): Promise<MirrorIssue[]> => {
    if (source.issue === undefined) return [...issues]
    const byNumber = new Map(issues.map((issue) => [issue.number, issue]))
    const idOf = (number: number): string => `${repo.toLowerCase()}#${number}`
    const due = issues.filter((issue) => hasStaleLink(issue, openPrs) && now() - (linksAt.get(idOf(issue.number)) ?? Number.NEGATIVE_INFINITY) >= LINK_REREAD_MS)
    for (const held of due.slice(0, LINK_READS_PER_PASS)) {
      try {
        const read = await source.issue(repo, held.number)
        linksAt.set(idOf(held.number), now())
        if (read === null) byNumber.delete(held.number)
        else if (!heldIsNewer(held, read)) byNumber.set(held.number, read)
      } catch (error) {
        log(`[mirror] ${repo}: reading the linked PRs of #${held.number} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return [...byNumber.values()]
  }

  const run = async (repo: string, force: boolean, whole: boolean, cursor: string | undefined): Promise<BackfillResult> => {
    const currentIssues = await store.loadIssues(repo)
    const currentPrs = await store.loadPrs(repo)
    const meta = await store.loadMeta(repo)
    // #1140: rows plus meta say the mirror holds state. The etag does not gate this: the gh source carries none
    // (`fetchGraphAsync` reads unconditionally), so requiring one would read a healthy mirror on every call.
    const filled = currentIssues.length > 0 && meta !== null
    if (!force && filled) return { issues: false, prs: false }

    const since = !whole && filled ? (cursor ?? newestUpdatedAt(currentIssues)) : null
    const sinceIssues = since === null ? null : await readSince(repo, since, currentIssues)
    // #2646: a since read lists only this repo's changed issues, so the marker refs (blockers in other repos) are resolved again for the issues it now holds. A failed read leaves the held refs.
    const sinceRefs = sinceIssues !== null && pickerMeta && source.markerRefs !== undefined ? ((await source.markerRefs(repo, sinceIssues, meta?.defaultBranch ?? null)) ?? undefined) : undefined
    const sinceRunPrs = sinceIssues !== null && pickerMeta && source.runPrs !== undefined ? ((await source.runPrs(repo, sinceIssues, meta?.defaultBranch ?? null)) ?? undefined) : undefined
    const [readNext, nextWork] = await Promise.all([
      sinceIssues !== null && meta !== null ? Promise.resolve({ issues: sinceIssues, etag: meta.etag, defaultBranch: meta.defaultBranch, markerRefs: sinceRefs, runPrs: sinceRunPrs }) : source.issues(repo),
      !pickerMeta || source.work === undefined ? source.prs(repo).then((prs) => ({ prs, branches: undefined, pushedBranches: undefined })) : source.work(repo),
    ])
    const nextPrs = nextWork.prs
    const nextIssues = sinceIssues === null ? readNext : { ...readNext, issues: await sweepLinks(repo, readNext.issues, new Set(nextPrs.map((pr) => pr.number))) }
    // #2473: an issue the mirror holds at a newer `updatedAt` than the list read keeps the held copy.
    // A delivery that landed while the read ran (a link under an epic, a new issue) is newer than the read, whatever `updatedAt` says (GitHub does not bump a child's `updatedAt` for a sub-issue link), so the copy the delivery wrote stays.
    const latestIssues = await store.loadIssues(repo)
    const startedWith = new Map(currentIssues.map((issue) => [issue.number, JSON.stringify(issue)]))
    const latestByNumber = new Map(latestIssues.map((issue) => [issue.number, issue]))
    const writtenDuring = (number: number): MirrorIssue | undefined => {
      const latest = latestByNumber.get(number)
      return latest !== undefined && startedWith.get(number) !== JSON.stringify(latest) ? latest : undefined
    }
    const heldByNumber = new Map(currentIssues.map((issue) => [issue.number, issue]))
    const readIssues = nextIssues.issues.map((issue) => writtenDuring(issue.number) ?? (heldIsNewer(heldByNumber.get(issue.number), issue) ? (heldByNumber.get(issue.number) as MirrorIssue) : issue))
    // docketship#4513: a whole read leaves a closed issue past the window out; one `keepClosed` flags is carried over from the held copy.
    const wholeWindowStart = now() - CLOSED_WINDOW_MS
    const kept = keepClosed === undefined || sinceIssues !== null ? [] : currentIssues.filter((issue) => issue.state === 'closed' && Date.parse(issue.updatedAt) < wholeWindowStart && !nextIssues.issues.some((read) => read.number === issue.number) && keepClosed(issue, repo))
    const readNumbers = new Set([...readIssues, ...kept].map((issue) => issue.number))
    const addedDuring = latestIssues.filter((issue) => !startedWith.has(issue.number) && !readNumbers.has(issue.number))
    const merged = [...readIssues, ...kept, ...addedDuring].sort((a, b) => a.number - b.number)
    // docketship#5050: it runs on the merged list, so a parent that kept a held copy, or one a delivery wrote during the read, gets it too.
    const mergedNumbers = new Set(merged.map((issue) => issue.number))
    const leftWindow = latestIssues.filter((issue) => !mergedNumbers.has(issue.number) && pastWindow(repo, issue, wholeWindowStart))
    const savedIssues = settleEntries(repo, merged, new Map(leftWindow.map((issue) => [issue.number, issue])), new Set(sinceIssues === null ? nextIssues.issues : []))
    // Only the records that differ from the stored copy are written and named in a change entry; an unchanged pass writes no record and appends no entry. A kept copy equals the stored one, so it never counts.
    const issueDiff = diffRecords(latestIssues, savedIssues)
    const prDiff = diffRecords(currentPrs, nextPrs)
    if (issueDiff.changed.length > 0 || issueDiff.removed.length > 0) await store.saveIssues(repo, savedIssues, issueDiff.changed, issueDiff.removed)
    if (prDiff.changed.length > 0 || prDiff.removed.length > 0) await store.savePrs(repo, nextPrs, prDiff.changed, prDiff.removed)
    // The meta is shared with the picker's publishes (the work etags, the consumer's `ext`), so a backfill overwrites only the fields it read (#1180).
    // The issues side (`ext.issues`, the marker refs) and the work side (`ext.branches`) are the fields a picker publish writes; a backfill that read them writes them the same way.
    const ext = { ...meta?.ext, ...(nextWork.branches === undefined ? {} : { issues: true, branches: nextWork.branches }), ...(nextWork.pushedBranches === undefined ? {} : { pushedBranches: nextWork.pushedBranches }) }
    await store.saveMeta(repo, {
      ...meta,
      repo,
      defaultBranch: nextIssues.defaultBranch,
      etag: nextIssues.etag,
      ...(!pickerMeta || nextIssues.markerRefs === undefined ? {} : { markerRefs: nextIssues.markerRefs }),
      ...(!pickerMeta || nextIssues.runPrs === undefined ? {} : { runPrs: nextIssues.runPrs }),
      ...(Object.keys(ext).length === 0 ? {} : { ext }),
    })
    if (issueDiff.changed.length > 0 || issueDiff.removed.length > 0) await store.appendChange({ repo, kind: 'issues', numbers: issueDiff.changed, removed: issueDiff.removed })
    if (onIssuesWritten !== undefined && issueDiff.changed.length > 0) onIssuesWritten(repo, savedIssues.filter((issue) => issueDiff.changed.includes(issue.number)))
    if (prDiff.changed.length > 0 || prDiff.removed.length > 0) await store.appendChange({ repo, kind: 'prs', numbers: prDiff.changed, removed: prDiff.removed })
    if (sinceIssues === null) {
      sweptAt.set(repo.toLowerCase(), now())
      blockersAt.set(repo.toLowerCase(), now())
    }
    log(`[mirror] ${repo}: backfilled ${nextIssues.issues.length} issues and ${nextPrs.length} PRs (${issueDiff.changed.length} issues and ${prDiff.changed.length} PRs changed, ${issueDiff.removed.length} issues and ${prDiff.removed.length} PRs removed)`)
    return { issues: true, prs: true }
  }

  return {
    async backfill(repo, options = {}) {
      const key = repo.toLowerCase()
      const at = now()
      const previous = lastAt.get(key)
      if (options.force !== true && previous !== undefined && at - previous < cooldownMs) return { issues: false, prs: false }
      const inflight = running.get(key)
      if (inflight !== undefined) return inflight
      lastAt.set(key, at)
      const work = run(repo, options.force === true, options.whole === true, options.since).finally(() => running.delete(key))
      running.set(key, work)
      return work
    },
  }
}