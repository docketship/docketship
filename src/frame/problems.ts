// FRAME-9 (#1723): `problemsOf()` names what the owner must fix or decide, from facts the rows already carry (the hub's `/api/rows`). It
// carries a kind, an `owner/repo#N` ref, an environment id and minutes; no title, question or body text, so nothing a thread said reaches the LAN.
import type { FrameProblem } from '@docketship/contracts'
import type { PageRow } from '../core/page-rows-types.js'

type ProblemKind = FrameProblem['kind']

export type { FrameProblem }

/** Most urgent first. */
const KIND_ORDER: readonly ProblemKind[] = ['ci', 'failed', 'stalled', 'waiting', 'pr']

/** A thread's problem, as `buildFrame` has already filed it (failed launches outside the window are not passed in). */
export interface ThreadProblemInput {
  ref: string
  envId: string
  state: string
  ageMin: number | null
  /** The launch record id of a failed row. */
  launchId?: string
}

export type ProblemRow = Pick<PageRow, 'key' | 'kind' | 'state' | 'closes'>

const refOf = (key: string): string => key.replace(/^[a-z]+:/, '')

const minutesSince = (iso: string, now: Date): number | null => {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? null : Math.max(0, Math.floor((now.getTime() - at) / 60_000))
}

function prProblemOf(row: ProblemRow, now: Date): FrameProblem | null {
  if (row.kind !== 'pr') return null
  const facts = row.state.facts
  // A PR that closes a story files under that story's ref, so the story's stalled thread and the PR's red checks share one entry.
  const ref = row.closes[0] ?? refOf(row.key)
  if (facts.kind === 'red' && facts.why.includes('checks')) {
    return { kind: 'ci', ref, envId: null, ageMin: facts.staleStatus === undefined ? null : minutesSince(facts.staleStatus.since, now) }
  }
  if (facts.kind === 'needs-review') return { kind: 'pr', ref, envId: null, ageMin: null }
  return null
}

export function problemsOf(sources: { rows: ProblemRow[]; threads: ThreadProblemInput[]; now: Date }): FrameProblem[] {
  const found: FrameProblem[] = []
  for (const t of sources.threads) {
    const kind = t.state === 'stalled' || t.state === 'failed' ? t.state : t.state === 'waiting' ? 'waiting' : null
    if (kind !== null) found.push({ kind, ref: t.ref, envId: t.envId, ageMin: t.ageMin, ...(kind === 'failed' && t.launchId !== undefined ? { launchId: t.launchId } : {}) })
  }
  for (const row of sources.rows) {
    const p = prProblemOf(row, sources.now)
    if (p !== null) found.push(p)
  }
  const byRef = new Map<string, FrameProblem>()
  for (const p of found) {
    const prior = byRef.get(p.ref)
    if (prior === undefined) {
      byRef.set(p.ref, p)
      continue
    }
    const winner = KIND_ORDER.indexOf(p.kind) < KIND_ORDER.indexOf(prior.kind) ? p : prior
    byRef.set(p.ref, { ...winner, envId: prior.envId ?? p.envId })
  }
  return [...byRef.values()].sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      (a.ageMin === null ? 1 : 0) - (b.ageMin === null ? 1 : 0) ||
      (b.ageMin ?? 0) - (a.ageMin ?? 0) ||
      a.ref.localeCompare(b.ref),
  )
}
