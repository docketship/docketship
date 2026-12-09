// docketship#2953 (reqts/picker-home-redesign.md, piece 1; "Data the hub does not have yet"): the hub records the epic's story count when its phase changes, as the growth
// factor (#2955) reads it. `epic_phase_log` is a record set in the state store, one record per phase entry. The hub reads the phase from the epic issue's `phase:*` label
// and writes a record when the label differs from the epic's newest record, so a repeat sync of the same label writes nothing, and a restart reads the held log first.
import { epicPhaseOf, type EpicPhase } from '../../../src/core/epic-phase.ts'
import type { IssueFacts } from '../../../src/core/model.ts'
import type { RecordSets } from '../../../src/state/state-store.ts'
import { errorMessage } from '../../../src/util/errors.ts'

export const EPIC_PHASE_LOG_SET = 'epic_phase_log'

/** One entry of the log: the epic entered `phase` at `at` with `storyCount` stories (open and closed) filed under it. */
export interface EpicPhaseRow {
  repo: string
  epic: number
  phase: EpicPhase
  storyCount: number
  at: string
}

export interface EpicPhaseLogDeps {
  store: Pick<RecordSets, 'getAllRecords' | 'putRecords'>
  now: () => Date
  warn: (message: string) => void
}

export interface EpicPhaseLog {
  /** Writes a row for each open epic whose phase label differs from its newest row. A store failure warns and leaves the epic unrecorded, so the next call tries again. */
  observe(issues: readonly IssueFacts[]): Promise<void>
}

const epicId = (repo: string, epic: number): string => `${repo.toLowerCase()}#${epic}`
const isRow = (value: unknown): value is EpicPhaseRow =>
  typeof value === 'object' && value !== null && typeof (value as EpicPhaseRow).repo === 'string' && typeof (value as EpicPhaseRow).epic === 'number' && typeof (value as EpicPhaseRow).at === 'string'

/** Every row of the log, oldest first. */
export async function readEpicPhaseRows(store: Pick<RecordSets, 'getAllRecords'>): Promise<EpicPhaseRow[]> {
  return Object.values(await store.getAllRecords(EPIC_PHASE_LOG_SET)).filter(isRow).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
}

export function createEpicPhaseLog(deps: EpicPhaseLogDeps): EpicPhaseLog {
  /** The phase of each epic's newest row; read from the store once, then kept in step with this process's writes. */
  let latest: Map<string, EpicPhase> | null = null
  let seq = 0
  const load = async (): Promise<Map<string, EpicPhase>> => {
    if (latest !== null) return latest
    const rows = await readEpicPhaseRows(deps.store)
    latest = new Map(rows.map((row) => [epicId(row.repo, row.epic), row.phase]))
    return latest
  }
  return {
    async observe(issues) {
      try {
        const held = await load()
        for (const issue of issues) {
          if (issue.kind !== 'epic' || issue.state !== 'open') continue
          const phase = epicPhaseOf(issue.labels)
          const id = epicId(issue.repo, issue.number)
          if (phase === null || held.get(id) === phase) continue
          const row: EpicPhaseRow = { repo: issue.repo, epic: issue.number, phase, storyCount: issue.children.length, at: deps.now().toISOString() }
          try {
            seq += 1
            await deps.store.putRecords(EPIC_PHASE_LOG_SET, { [`${id}:${row.at}:${seq}`]: row })
            held.set(id, phase)
          } catch (error) {
            deps.warn(`epic phase log: ${issue.repo}#${issue.number} entering ${phase} not recorded: ${errorMessage(error)}`)
          }
        }
      } catch (error) {
        deps.warn(`epic phase log: the held log was not read: ${errorMessage(error)}`)
      }
    },
  }
}

export interface EpicPhaseSyncDeps {
  log: Pick<EpicPhaseLog, 'observe'>
  /** The issues as the mirror holds them now. */
  read: () => Promise<readonly IssueFacts[]>
  warn: (message: string) => void
}

/**
 * The mirror-change hook: `wake()` reads the issues and observes them. One read runs at a time; a wake during a read runs one more read after it, so a burst of
 * deliveries costs two reads at most. A failed read warns and waits for the next wake. The returned promise resolves when the work this wake owes is done.
 */
export function createEpicPhaseSync(deps: EpicPhaseSyncDeps): { wake(): Promise<void> } {
  let running: Promise<void> | null = null
  let again = false
  const pass = async (): Promise<void> => {
    do {
      again = false
      try {
        await deps.log.observe(await deps.read())
      } catch (error) {
        deps.warn(`epic phase log: the issues were not read: ${errorMessage(error)}`)
      }
    } while (again)
  }
  return {
    wake() {
      if (running !== null) {
        again = true
        return running
      }
      running = pass().finally(() => {
        running = null
      })
      return running
    },
  }
}
