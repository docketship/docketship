// docketship#3879: follow each "Blocked on #N" chain to the row at its root and flag a root that nothing automatic will move, so a stalled blocker shows once with the count of stories it holds.
// Pure: `now` is an argument and the only imports from src/ are types.
import type { IssueRef, RowState } from '../../../src/core/model.ts'
import { STORY_STATE_EXITS } from './story-rows.ts'
import { storyStateName } from './story-state.ts'

/** A root counts as stalled once its last change is older than this. */
export const ROOT_BLOCKER_MIN_AGE_MS = 24 * 60 * 60 * 1000

/** The slice of a page row the chain walk reads. */
export interface ChainRow {
  /** `story:owner/repo#N`, `pr:owner/repo#N` or `epic:owner/repo#N`. */
  key: string
  kind: string
  /** GitHub `blocked_by` edges. */
  blockedBy: readonly IssueRef[]
  state?: RowState | undefined
  /** A red PR whose Fix is spent or skipped (the row label opens with `Red`, docketship#4320). */
  fixExhausted?: boolean | undefined
  /** The row's last change: an issue's `updatedAt`, a PR's `filedAt`; null when the read carried none. */
  since: string | null
}

/**
 * The automatic exit of a row, as the name of the rule that moves it, or `none`. A row with a running thread exits through the thread (`thread`; `stuckOf` nudges an ended one). A story reads
 * `STORY_STATE_EXITS`. A PR exits through the Fix scan while red with a Fix left, through the auto-merge timer while one is set, and through CI while checks run; every other PR state waits on a person.
 */
export function exitOf(row: Pick<ChainRow, 'kind' | 'state' | 'fixExhausted'>): string {
  const state = row.state
  if (state === undefined) return 'none'
  if (state.kind === 'busy') return 'thread'
  const facts = state.facts
  if (row.kind === 'story') {
    try {
      return STORY_STATE_EXITS[storyStateName(facts as Parameters<typeof storyStateName>[0])].exit
    } catch {
      return 'none'
    }
  }
  if (row.kind !== 'pr') return 'none'
  switch (facts.kind) {
    case 'closed': return 'terminal'
    case 'red': return row.fixExhausted === true ? 'none' : 'fix-scan'
    case 'checking': return 'ci'
    case 'auto': return 'auto-merge'
    default: return 'none'
  }
}

export interface RootBlocker {
  /** The root row's key. */
  key: string
  /** How many rows are blocked, directly or through others, on this root. */
  holds: number
  /** The keys of those rows, sorted. */
  held: string[]
  since: string
}

export interface RootBlockers {
  roots: RootBlocker[]
  /** A blocked row's key to the keys of the flagged roots at the end of its chains. */
  rootOf: Record<string, string[]>
}

const refOf = (key: string): string => key.slice(key.indexOf(':') + 1).toLowerCase()

/**
 * Walks every row's `blockedBy` chain through open refs that have a row. A walk ends at a row with no open blocker that has a row (the root), at a closed or unknown ref, and where a ref repeats (a cycle yields no root).
 * A root is flagged when its exit is `none` and its last change is older than 24 h.
 */
export function rootBlockers(rows: readonly ChainRow[], now: Date): RootBlockers {
  const byRef = new Map<string, ChainRow>()
  for (const row of rows) byRef.set(refOf(row.key), row)
  const nextOf = (row: ChainRow): ChainRow[] => row.blockedBy.filter((b) => b.state === 'open').flatMap((b) => { const next = byRef.get(b.ref.toLowerCase()); return next === undefined ? [] : [next] })
  const walk = (row: ChainRow, path: ReadonlySet<string>): ChainRow[] => {
    const next = nextOf(row)
    if (next.length === 0) return [row]
    const fresh = next.filter((n) => !path.has(n.key))
    return fresh.flatMap((n) => walk(n, new Set([...path, n.key])))
  }
  const held = new Map<string, Set<string>>()
  const found = new Map<string, ChainRow[]>()
  for (const row of rows) {
    if (nextOf(row).length === 0) continue
    const roots = walk(row, new Set([row.key])).filter((r) => r.key !== row.key)
    found.set(row.key, roots)
    for (const root of roots) (held.get(root.key) ?? held.set(root.key, new Set()).get(root.key)!).add(row.key)
  }
  const flagged = new Set<string>()
  const roots: RootBlocker[] = []
  for (const [key, keys] of held) {
    const root = rows.find((r) => r.key === key)
    if (root === undefined || root.since === null || exitOf(root) !== 'none') continue
    if (now.getTime() - new Date(root.since).getTime() <= ROOT_BLOCKER_MIN_AGE_MS) continue
    flagged.add(key)
    roots.push({ key, holds: keys.size, held: [...keys].sort(), since: root.since })
  }
  const rootOf: Record<string, string[]> = {}
  for (const [key, list] of found) {
    const names = [...new Set(list.map((r) => r.key))].filter((k) => flagged.has(k)).sort()
    if (names.length > 0) rootOf[key] = names
  }
  return { roots: roots.sort((a, b) => a.key.localeCompare(b.key)), rootOf }
}
