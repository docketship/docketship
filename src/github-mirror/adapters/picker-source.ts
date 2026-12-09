// #1138: the picker's source over a `MirrorStore`. The reader loads a repo's mirror records from it, and every
// fresh whole-repo read lands back in it, so a later bootstrap (here or on another bridge) needs no GitHub read. A
// save diffs against what the store holds and runs one at a time per repo, so two saves never interleave a
// read-modify-write. A single-issue read does not land here: the picker's graph carries comment bodies only, and
// writing them over the mirror's comment records would lose the ids the comment reducers match by.
import { heldIsNewer } from '../backfill.js'
import type { MirrorStore } from '../store.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../types.js'
import type { Graph } from '../../producer/issue-graph/schema.js'
import type { RepoWorkHeld } from '../../producer/pr-graph/fetch.js'
import { keepCommentIds, mergeMirrorMeta, mirrorStateFromGraph, mirrorStateFromWork, type MirrorMetaSide } from './picker.js'

/** A repo's graph with the list etag it was read under, as the reader holds it. */
interface PickerHeldGraph {
  etag: string | null
  graph: Graph
}

/** The picker's loads and saves over the mirror store; the reader's `mirror` dep is this shape. */
export interface PickerMirrorSource {
  /** Every issue the mirror holds for `repo`. */
  issues(repo: string): Promise<MirrorIssue[]>
  /** Every open PR the mirror holds for `repo`. */
  prs(repo: string): Promise<MirrorPr[]>
  /** The repo's meta (the default branch, the list etag, the marker refs, the work etags), or null when none landed. */
  meta(repo: string): Promise<MirrorMeta | null>
  /** Writes a fresh whole-repo read into the mirror; writes only the records that differ. */
  save(repo: string, held: PickerHeldGraph): Promise<void>
  /** Writes a fresh work read into the mirror; writes only the records that differ. */
  saveWork(repo: string, held: RepoWorkHeld): Promise<void>
}

/** Writes one side's meta fields over the repo's single meta record; each side owns its own fields and never erases the other's. */
async function mergeMeta(store: MirrorStore, repo: string, side: MirrorMetaSide): Promise<void> {
  const next = mergeMirrorMeta(await store.loadMeta(repo), side)
  // Meta is read-through, not log-driven: a consumer that needs it reads `meta(repo)`, so no change entry here.
  if (next !== null) await store.saveMeta(repo, next)
}

/** The records of one kind that differ from what the store holds, and the numbers that went away. */
function diff<T extends { number: number }>(current: readonly T[], fresh: readonly T[]): { changed: number[]; removed: number[] } {
  const byNumber = new Map(current.map((record) => [record.number, record]))
  const numbers = new Set(fresh.map((record) => record.number))
  const changed = fresh.filter((record) => JSON.stringify(byNumber.get(record.number)) !== JSON.stringify(record)).map((record) => record.number)
  const removed = current.filter((record) => !numbers.has(record.number)).map((record) => record.number)
  return { changed, removed }
}

export function createPickerMirrorSource({ store, log = () => undefined }: { store: MirrorStore; log?: (message: string) => void }): PickerMirrorSource {
  const chains = new Map<string, Promise<unknown>>()
  /** One save per repo at a time: the diff reads the store's current records. */
  const serialized = <T>(repo: string, run: () => Promise<T>): Promise<T> => {
    const key = repo.toLowerCase()
    const next = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(run)
    chains.set(key, next)
    const clear = (): void => {
      if (chains.get(key) === next) chains.delete(key)
    }
    next.then(clear, clear)
    return next
  }

  const saveKind = async (repo: string, kind: 'issues' | 'prs', read: readonly (MirrorIssue | MirrorPr)[], meta: MirrorMetaSide): Promise<void> => {
    const current = kind === 'issues' ? await store.loadIssues(repo) : await store.loadPrs(repo)
    // A comment the store holds with its GitHub id keeps it: a whole-repo read carries bodies only (#1180).
    const stored = new Map(current.map((record) => [record.number, record]))
    // #2473: an issue the store holds at a newer `updatedAt` than this read (a lagging list after a write's read-back) keeps the held copy.
    const fresh =
      kind === 'issues'
        ? (read as MirrorIssue[]).map((issue) => {
            const held = stored.get(issue.number) as MirrorIssue | undefined
            return heldIsNewer(held, issue) ? (held as MirrorIssue) : keepCommentIds(issue, held)
          })
        : read
    const { changed, removed } = diff(current, fresh)
    if (changed.length > 0 || removed.length > 0) {
      if (kind === 'issues') await store.saveIssues(repo, fresh as MirrorIssue[], changed, removed)
      else await store.savePrs(repo, fresh as MirrorPr[], changed, removed)
      await store.appendChange({ repo, kind, numbers: changed, removed })
      log(`[mirror] ${repo}: saved ${changed.length} ${kind}, removed ${removed.length}`)
    }
    await mergeMeta(store, repo, meta)
  }

  return {
    issues: (repo) => store.loadIssues(repo),
    prs: (repo) => store.loadPrs(repo),
    meta: (repo) => store.loadMeta(repo),
    save: (repo, held) =>
      serialized(repo, async () => {
        const { issues, meta } = mirrorStateFromGraph(held.etag, held.graph)
        await saveKind(repo, 'issues', issues, meta)
      }),
    saveWork: (repo, held) =>
      serialized(repo, async () => {
        const { prs, meta } = mirrorStateFromWork(held)
        await saveKind(repo, 'prs', prs, meta)
      }),
  }
}
