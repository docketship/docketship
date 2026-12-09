// docketship#2232: `restore` and `retire` of `rows/{id}`, the bridge's two worktree actions (`src/app/actions.ts:296-329`). Both act on a row whose ending is `worktree-missing`.
// The machine-local part (git, the worktree folder, the thread's settle) runs on the agent that holds the thread; the shared part (the launch records' dismissal) runs here through `RowWrites`.
// The bridge's `backupDb()` copy of picker.db has no counterpart: the agent writes no picker.db, and the hub's store is the only writer of these dismissals.
import { BadRequest, Conflict, NotImplemented } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { LaunchRecord } from '../../../src/core/model.ts'
import { currentThreadIdOf } from './rows/page-rows.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { RetireCandidate, ThreadVerb } from './agent-link.ts'
import type { RowWrites } from './row-writes.ts'

export interface RowWorktreeVerbDeps {
  /** The row after the action: the rows service's `get`, which takes the percent-encoded key. */
  get(id: string): Promise<PageRow>
  threads: { get(threadId: string): Promise<{ machineId: string } | undefined>; command(threadId: string, verb: ThreadVerb, text?: string, modelSelection?: undefined, candidates?: readonly RetireCandidate[]): Promise<{ dismiss?: string[] | undefined }> }
  /** The subject's launch records, merged across machines and the hub's own. */
  launches(subject: string): readonly LaunchRecord[]
  /** The thread ids a machine's agent reported from its picker.db: the launches that machine owns. */
  reportedLaunches(machineId: string): ReadonlySet<string>
  /** The shared-store writer; without one `retire` answers 501. */
  writes?: RowWrites
  /** Reads the shared store again, so the answer holds the write. */
  settle?: () => Promise<void>
  now: () => Date
}

/** The verbs this block adds to `rows`; `app.ts` lists them in `COMMAND_VERBS` so `allowCommands` gates each. */
export const ROW_WORKTREE_VERBS: readonly string[] = ['restore', 'retire']

const recordId = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a row id: POST /api/rows/{id}:<verb>')
  return id
}

export const createRowWorktreeVerbs = (deps: RowWorktreeVerbDeps) => {
  /** The row and its thread; a row whose ending is not `worktree-missing`, or that has no thread, is a Conflict, as the bridge's 409. */
  const target = async (params: Params, verb: string): Promise<{ row: PageRow; threadId: string }> => {
    const row = await deps.get(recordId(params))
    const missing = row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'worktree-missing'
    const threadId = currentThreadIdOf(row)
    if (!missing || threadId === null) throw new Conflict(`${row.key} has no missing worktree to ${verb}`)
    return { row, threadId }
  }

  return {
    async restore(_data: unknown, params: Params): Promise<PageRow> {
      const { row, threadId } = await target(params, 'restore')
      await deps.threads.command(threadId, 'restore')
      return deps.get(encodeURIComponent(row.key))
    },

    async retire(_data: unknown, params: Params): Promise<PageRow> {
      const writes = deps.writes
      if (writes === undefined) throw new NotImplemented('This hub has no shared store to write a retirement to')
      // The shared store is read first, so the candidates hold a launch another machine just wrote.
      await deps.settle?.()
      const { row, threadId } = await target(params, 'retire')
      // The merged ledger holds launches from every machine, and an agent names any candidate it does not know as an orphan. Only the target machine's own launches go, tagged with it.
      const machineId = (await deps.threads.get(threadId))?.machineId
      const owned = machineId === undefined ? new Set<string>() : deps.reportedLaunches(machineId)
      const candidates = machineId === undefined ? [] : deps.launches(row.key).filter((l) => l.dismissedAt === null && owned.has(l.threadId)).map((l) => ({ threadId: l.threadId, branch: l.branch ?? null, machineId }))
      // The agent settles the thread first; nothing is dismissed when it fails.
      const result = await deps.threads.command(threadId, 'retire', undefined, undefined, candidates)
      const at = deps.now().toISOString()
      for (const id of new Set([threadId, ...(result.dismiss ?? [])])) await writes.dismissLaunch(row.key, id, at)
      await deps.settle?.()
      return deps.get(encodeURIComponent(row.key))
    },
  }
}
