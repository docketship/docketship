// docketship#4082 (reqts/merge-pause.md): the merge lane's pause switch and freeze windows. Pure: the lane's hold on a repo is folded from
// `merge-pause` / `merge-resume` automation records (subject `lane:<owner/repo>`, or `lane:*` for the workspace) and from the repo's
// `merge_freeze` windows. Nothing here reads a clock or a store; `now` and the records arrive as arguments.
import type { AutomationRecord, MergeFreeze } from './model.js'

/** The subject of the workspace-wide switch: it holds every repo's lane. */
export const WORKSPACE_LANE = 'lane:*'

/** The subject of one repo's switch (lowercase, as policy keys the repo). */
export const laneSubject = (repo: string): string => `lane:${repo.toLowerCase()}`

export interface LanePause {
  reason: string
  at: string
}

/** The newest pause of `subject` that no later resume ended, or null. Records are read in `at` order; a tie keeps the later entry of `records`. */
export function pauseOf(records: readonly AutomationRecord[], subject: string): LanePause | null {
  let held: LanePause | null = null
  const own = records.map((record, index) => ({ record, index })).filter(({ record }) => record.threadId === subject && (record.rule === 'merge-pause' || record.rule === 'merge-resume'))
  own.sort((a, b) => Date.parse(a.record.at) - Date.parse(b.record.at) || a.index - b.index)
  for (const { record } of own) held = record.rule === 'merge-pause' ? { reason: record.value ?? '', at: record.at } : null
  return held
}

/** The window that holds the lane at `now` (`from` inclusive, `to` exclusive), or null. Of several, the one that closes last. */
export function freezeAt(windows: readonly MergeFreeze[], now: Date): MergeFreeze | null {
  const at = now.getTime()
  let found: MergeFreeze | null = null
  for (const window of windows) {
    if (!(Date.parse(window.from) <= at && at < Date.parse(window.to))) continue
    if (found === null || Date.parse(window.to) > Date.parse(found.to)) found = window
  }
  return found
}

/**
 * Why the lane lands nothing in `repo` now, in the words the row shows: `paused: <reason>` (the repo's switch, then the workspace's) or
 * `frozen until <to>: <reason>`; null when the lane may merge. A pause outranks a freeze, because a pause has no end the lane can name.
 */
export function laneHoldOf(repo: string, records: readonly AutomationRecord[], windows: readonly MergeFreeze[], now: Date): string | null {
  const pause = pauseOf(records, laneSubject(repo)) ?? pauseOf(records, WORKSPACE_LANE)
  if (pause !== null) return pause.reason === '' ? 'paused' : `paused: ${pause.reason}`
  const frozen = freezeAt(windows, now)
  return frozen === null ? null : `frozen until ${frozen.to}: ${frozen.reason}`
}

/** The instants after `now` at which some window of `windows` opens or closes, soonest first. A caller arms one deadline per instant. */
export function freezeEdges(windows: readonly MergeFreeze[], now: Date): number[] {
  const at = now.getTime()
  const edges = windows.flatMap((window) => [Date.parse(window.from), Date.parse(window.to)]).filter((edge) => !Number.isNaN(edge) && edge > at)
  return [...new Set(edges)].sort((a, b) => a - b)
}
