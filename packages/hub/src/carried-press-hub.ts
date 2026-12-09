// docketship#5139 (reqts/merge-press-behind-base.md): the hub's half of a carried Merge press: the shared `merge-pressed` record set the merge verbs write, and the
// pass that merges each pressed PR once the checks pass on the head GitHub's update made. A pass with an empty set makes no GitHub call.
import { z } from 'zod'
import type { PressDeps, PressOutcome, PressStore } from '../../../src/github-writes/carried-press.ts'
import { createMerger, type MergerDeps } from '../../../src/github-writes/merge-pr.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { ReadTarget } from './github.ts'

export const PRESS_SET = 'merge-pressed'

const PressSchema = z.object({ head: z.string(), updated: z.string().nullable(), base: z.string(), checks: z.array(z.string()), at: z.string() })

export function createPressStore(store: StateStore, warn: (message: string) => void = () => undefined): PressStore {
  return {
    async all() {
      return Object.fromEntries(Object.entries(await store.getAllRecords(PRESS_SET)).flatMap(([id, value]) => {
        const parsed = PressSchema.safeParse(value)
        if (!parsed.success) warn(`merge press: shared record ${id} skipped: not a carried press`)
        return parsed.success ? [[id, parsed.data] as const] : []
      }))
    },
    put: async (id, press) => void (await store.putRecords(PRESS_SET, { [id]: press })),
    drop: async (id) => void (await store.deleteRecords(PRESS_SET, [id])),
  }
}

export interface PressPassDeps extends Pick<MergerDeps, 'gh' | 'writeGh' | 'reviewed' | 'repoFile' | 'landing'> {
  presses: PressDeps
  /** The reads after a write (`HubGithub.readBack`). */
  readBack(repo: string, targets: readonly ReadTarget[]): Promise<{ failed: string[] }>
  log(message: string): void
}

/** One pass over the carried presses. It logs each change, and a waiting press's reason once. It never throws. */
export function createPressPass({ gh, writeGh, reviewed, repoFile, landing, presses, readBack, log }: PressPassDeps): () => Promise<void> {
  const closed: Array<{ repo: string; number: number }> = []
  const merger = createMerger({ gh, ...(writeGh === undefined ? {} : { writeGh }), reviewed, presses, readIssue: async (repo, number) => void closed.push({ repo, number }), ...(repoFile === undefined ? {} : { repoFile }), ...(landing === undefined ? {} : { landing }) })
  const said = new Map<string, string>()

  const report = async ({ id, outcome, reason }: PressOutcome): Promise<void> => {
    const line = `merge press: ${id} ${outcome}${reason === undefined ? '' : `: ${reason}`}`
    if (said.get(id) !== line && (outcome !== 'waiting' || reason !== undefined)) log(line)
    if (outcome === 'waiting') {
      said.set(id, line)
      return
    }
    said.delete(id)
    const match = /^pr:([^#]+)#(\d+)$/.exec(id)
    if (match?.[1] === undefined) return
    const { failed } = await readBack(match[1], [{ kind: 'pr', number: Number(match[2]) }])
    for (const text of failed) log(`merge press: read-back failed, the mirror may not show the write yet: ${text}`)
  }

  return async () => {
    try {
      for (const outcome of await merger.finishPresses()) await report(outcome)
      for (const issue of closed.splice(0)) await readBack(issue.repo, [{ kind: 'issue', number: issue.number }])
    } catch (error) {
      log(`merge press: a pass failed: ${errorMessage(error)}`)
    }
  }
}
