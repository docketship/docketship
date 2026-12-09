// STL-7, STL-8: a story's path through the state machine, as turns, from the row log's core transition entries (STL-2 wrote `after.state` and `after.decidedBy`, STL-3 `window` and `cause`, the snapshot `work`),
// and the layout the page draws the phases with. Ready is a queue, not a state: while the state is Ready, the phase is the thread's side of it (Queued, Working, Waiting, Stalled). Pure: no I/O, no clock.
// The hub route (`GET /api/rows/{id}/path`) reads the archive and calls `buildStoryPath`; the page draws the result.
import { z } from 'zod'
import { EPIC_ROWS } from './epic-rows.ts'
import { STORY_ROWS, STORY_STATES } from './story-rows.ts'

/** One row log line as the archive keeps it (`ArchivedEntry` in packages/hub): the parts `buildStoryPath` reads. All the entries of one call belong to one subject. */
export interface StoryPathEntry {
  subject: string
  at: string
  layer: string
  kind: string
  entry: Record<string, unknown>
}

/** An event that may have caused a step, as the transition entry lists it (`Cause` in packages/hub). The entry lists candidates and claims no cause. */
export interface StepCause {
  kind: string
  ref: string
  at: string
  detail?: string
}

export interface StoryPathStep {
  /** 1 for the subject's first step. */
  n: number
  /** The entry's time (ISO): when the log saw the subject move into this phase. */
  at: string
  /** The phase the subject left: the previous step's phase, or the entry's own `before` phase on step 1 (null on the log's first look). */
  from: string | null
  /** The phase entered (`phaseOf`). */
  to: string
  /** The id of the table row that decided the entry's state; null when the entry carries none. */
  decidedBy: string | null
  /** For a step whose state stayed Ready and only the work changed: what the work change means ("a thread started"). Otherwise the guard text of the `decidedBy` row in the story or epic table; the id itself when it is in neither; null when the entry names no row. */
  reason: string | null
  /** The events listed for the move; empty when none were noted or the entry predates STL-3. */
  cause: StepCause[]
  /** How long the log watched before it saw the move (its observation window), so how far off `at` can be; null when the log did not know its start. */
  windowMs: number | null
  /** Time to the next step; null for the last. */
  dwellMs: number | null
  /** Time from the previous step to this one; null for the first. */
  sincePreviousMs: number | null
}

/** The four buckets the summary totals time in. */
export interface PathTotals {
  /** Phases that wait on the owner: Answer, Approve, Review, Repro, Define, Stopped, DoneClaimed, Waiting, and an epic's Proposed and Verify. */
  owner: number
  /** Queued. */
  queued: number
  /** Working, InReview. */
  working: number
  /** HeldOnHold, HeldMarker, HeldData, HeldExternal, HeldUntrusted, Blocked, Deferred, Stalled. */
  held: number
  /** ClosedDone, ClosedDropped, ClosedItems. */
  closed: number
}

export interface PathLoop {
  /** An outcome phase the story reached more than once from Working. */
  phase: string
  count: number
}

export interface PathSummary {
  /** The phase of the last step; null when there are no steps. */
  phase: string | null
  /** Time in that phase up to `now`; null when there are no steps. */
  sinceMs: number | null
  /** Milliseconds in each bucket; the last step runs to `now`. */
  totals: PathTotals
  /** Each outcome phase reached more than once from Working, with its count. Queued is not an outcome: see `emptyTurns`. */
  loops: PathLoop[]
  /** Turns that ended with no outcome: Working steps followed by Queued. */
  emptyTurns: number
  /** How many of the latest turns in a row ended with no outcome. */
  emptyRun: number
  /** True when the last 3 turns (a Working step and the step after it) ended alike, outcome or no outcome. */
  looping: boolean
}

export interface StoryPath {
  /** The subject of the entries; null when there are none. */
  subject: string | null
  /** The phase of the last step; null when there are no steps. */
  current: string | null
  steps: StoryPathStep[]
  summary: PathSummary
}

const WORKING_KINDS: ReadonlySet<string> = new Set(['starting', 'working', 'delegating'])
const WAITING_KINDS: ReadonlySet<string> = new Set(['asking', 'question', 'waiting-on'])
const STALLED_KINDS: ReadonlySet<string> = new Set(['stalled', 'silent', 'errored', 'failed', 'missing', 'worktree-missing'])

/**
 * The phase of a snapshot. Ready is a queue: its phase is Working while a thread runs (work starting, working, delegating), Waiting while a thread waits on a person (asking, question, waiting-on),
 * Stalled when the thread stopped answering (stalled, silent, errored, failed, missing, worktree-missing), and Queued otherwise (none, ended, claims-done, question-cancelled, unknown, absent).
 * Any other state is its own phase.
 */
export function phaseOf(state: string, work: string | undefined): string {
  if (state !== 'Ready') return state
  if (work === undefined) return 'Queued'
  if (WORKING_KINDS.has(work)) return 'Working'
  if (WAITING_KINDS.has(work)) return 'Waiting'
  if (STALLED_KINDS.has(work)) return 'Stalled'
  return 'Queued'
}

/** The phases the page draws for a story: Queued (the hub), Working, Waiting, Stalled, then every state but Ready. */
export const STORY_PHASES: readonly string[] = ['Queued', 'Working', 'Waiting', 'Stalled', ...STORY_STATES.filter((state) => state !== 'Ready')]

const CauseSchema = z.object({ kind: z.string(), ref: z.string(), at: z.string(), detail: z.string().optional() })

/** The parts of a core transition entry the path reads. An entry written before STL-2 has no state name and is left out; one written before STL-3 has no `window` or `cause`. */
const TransitionSchema = z.object({
  before: z.object({ state: z.string(), work: z.string().optional().catch(undefined) }).nullable().catch(null),
  after: z.object({ state: z.string(), decidedBy: z.string().optional().catch(undefined), work: z.string().optional().catch(undefined), rowKind: z.enum(['story', 'epic']).optional().catch(undefined) }),
  window: z.object({ since: z.string().nullable(), until: z.string() }).optional().catch(undefined),
  cause: z.array(CauseSchema).catch([]),
})

function windowMsOf(window: { since: string | null; until: string } | undefined): number | null {
  if (window === undefined || window.since === null) return null
  const ms = Date.parse(window.until) - Date.parse(window.since)
  return Number.isFinite(ms) && ms >= 0 ? ms : null
}

/** The guard text of the table row `id`: in the epic table for an epic, the story table for a story, and for an entry that names no kind the story table, then the epic table. */
function reasonOf(id: string | undefined, rowKind: 'story' | 'epic' | undefined): string | null {
  if (id === undefined) return null
  const story = rowKind === 'epic' ? undefined : STORY_ROWS.find((row) => row.id === id)
  if (story !== undefined) return story.guard
  const epic = rowKind === 'story' ? undefined : EPIC_ROWS.find((row) => row.id === id)
  return epic?.guard ?? id
}

/** What a change of work alone means, for a step whose state stayed Ready: the entered phase and the work kind of the snapshot. */
function workReason(phase: string, work: string | undefined): string | null {
  if (phase === 'Working') return work === 'starting' || work === 'delegating' ? `a thread started (${work})` : 'a thread started'
  if (phase === 'Queued') return work === undefined || work === 'none' || work === 'ended' ? 'the thread ended with no outcome' : `the thread ended: ${work}`
  if (phase === 'Waiting') return `the thread is waiting on a person (${work ?? 'unknown'})`
  if (phase === 'Stalled') return `the thread is ${work ?? 'stalled'}`
  return null
}

type Bucket = keyof PathTotals

function bucketOf(phase: string): Bucket | null {
  if (['Answer', 'Approve', 'Review', 'Repro', 'Define', 'Stopped', 'DoneClaimed', 'Waiting', 'Proposed', 'Verify'].includes(phase)) return 'owner'
  if (phase === 'Queued') return 'queued'
  if (phase === 'Working' || phase === 'InReview') return 'working'
  if (phase.startsWith('Held') || ['Blocked', 'Deferred', 'Stalled'].includes(phase)) return 'held'
  if (phase.startsWith('Closed')) return 'closed'
  return null
}

const LOOP_RUN = 3

/**
 * The steps of one subject, oldest first: one for each time its phase changed (`phaseOf`). Entries that leave the phase as it was (a label change, Working to delegating) are merged into the step they
 * belong to, so the steps number the turns. Entries that are not core transitions, or name no state, are ignored. `now` (epoch ms) ends the last step in the summary.
 */
export function buildStoryPath(entries: readonly StoryPathEntry[], now: number): StoryPath {
  const parsed = entries
    .flatMap((line, index) => {
      if (line.layer !== 'core' || line.kind !== 'transition') return []
      const transition = TransitionSchema.safeParse(line.entry)
      return transition.success ? [{ line, transition: transition.data, index, time: Date.parse(line.at) }] : []
    })
    .sort((a, b) => a.time - b.time || a.index - b.index)

  const steps: StoryPathStep[] = []
  for (const { line, transition, time } of parsed) {
    const phase = phaseOf(transition.after.state, transition.after.work)
    const last = steps[steps.length - 1]
    if (last?.to === phase) continue
    if (last !== undefined) last.dwellMs = time - Date.parse(last.at)
    steps.push({
      n: steps.length + 1,
      at: line.at,
      from: last === undefined ? (transition.before === null ? null : phaseOf(transition.before.state, transition.before.work)) : last.to,
      to: phase,
      decidedBy: transition.after.decidedBy ?? null,
      reason: (transition.before?.state === transition.after.state ? workReason(phase, transition.after.work) : null) ?? reasonOf(transition.after.decidedBy, transition.after.rowKind),
      cause: transition.cause,
      windowMs: windowMsOf(transition.window),
      dwellMs: null,
      sincePreviousMs: last === undefined ? null : time - Date.parse(last.at),
    })
  }
  return { subject: parsed[0]?.line.subject ?? null, current: steps[steps.length - 1]?.to ?? null, steps, summary: summaryOf(steps, now) }
}

function summaryOf(steps: readonly StoryPathStep[], now: number): PathSummary {
  const totals: PathTotals = { owner: 0, queued: 0, working: 0, held: 0, closed: 0 }
  steps.forEach((step, i) => {
    const bucket = bucketOf(step.to)
    const ms = step.dwellMs ?? (i === steps.length - 1 ? Math.max(0, now - Date.parse(step.at)) : 0)
    if (bucket !== null) totals[bucket] += ms
  })
  // A turn is a Working step and the step after it; the step after it is the turn's outcome.
  const outcomes = steps.flatMap((step, i) => (i > 0 && steps[i - 1]?.to === 'Working' ? [step.to] : []))
  const counts = new Map<string, number>()
  for (const outcome of outcomes) counts.set(outcome, (counts.get(outcome) ?? 0) + 1)
  const loops = [...counts].filter(([phase, count]) => phase !== 'Queued' && count > 1).map(([phase, count]) => ({ phase, count }))
  const emptyTurns = counts.get('Queued') ?? 0
  let emptyRun = 0
  for (let i = outcomes.length - 1; i >= 0 && outcomes[i] === 'Queued'; i -= 1) emptyRun += 1
  const lastTurns = outcomes.slice(-LOOP_RUN)
  const last = steps[steps.length - 1]
  return {
    phase: last?.to ?? null,
    sinceMs: last === undefined ? null : Math.max(0, now - Date.parse(last.at)),
    totals,
    loops,
    emptyTurns,
    emptyRun,
    looping: lastTurns.length === LOOP_RUN && lastTurns.every((outcome) => outcome === lastTurns[0]),
  }
}

export interface StateCircleBox {
  width: number
  height: number
}

/**
 * Each state on one circle, clockwise from the top in the order given. The circle is centred in the box and fits its shorter side, so every point lies inside the box. Coordinates are rounded to
 * two decimals, so the same states and box always give the same points. Throws for a box with no area.
 */
export function layoutStateCircle(states: readonly string[], box: StateCircleBox): Record<string, { x: number; y: number }> {
  const { width, height } = box
  if (!(width > 0 && height > 0)) throw new RangeError(`layoutStateCircle: the box is ${width} by ${height}; both sides must be above 0`)
  const radius = Math.min(width, height) / 2
  // `+ 0` turns a rounded -0 into 0.
  const place = (value: number, limit: number): number => Math.min(Math.max(Math.round(value * 100) / 100, 0), limit) + 0
  const layout: Record<string, { x: number; y: number }> = {}
  states.forEach((state, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / states.length
    layout[state] = { x: place(width / 2 + radius * Math.cos(angle), width), y: place(height / 2 + radius * Math.sin(angle), height) }
  })
  return layout
}
