// docketship#4086 (reqts/merge-batch.md, "The picker shows the merge lane"; mockup reqts/mockups/merge-batch-2026-11-24.html): the view behind the picker's Merge lane card, one lane per repo that
// batches. Folded from the batch records, the repo policy, the PR rows and the candidate's check read. Pure: records, rows and `now` are arguments, so the hub's `GET /api/merge-lane` and a test fold the
// same inputs to the same answer. Every PR carries the `actions` its row offers (minus `merge` and `merge-now`), so the page derives none.
import { foldBatches, isOpenBatch, parseBatchState, type BatchFold, type OpenBatchState } from './batch-state.js'
import { batchSettingsOf, batchTargetOf, type CandidateContext } from './batch-lane.js'
import { rollupVerdict } from './checks.js'
import { freezeAt, laneSubject, pauseOf, WORKSPACE_LANE } from './merge-pause.js'
import type { Action, AutomationRecord, PolicySnapshot } from './model.js'

/** A tone is one of the mockup's card colors. */
type LaneTone = 'green' | 'blue' | 'amber' | 'red' | 'gray'

/** The ops a row offers that the lane card never shows: a PR leaves a batch only through the lifecycle (the story's Won't), so a batch PR has no merge button. */
const NO_MERGE_OPS: ReadonlySet<string> = new Set(['merge', 'merge-now'])

/** What the card needs of a PR row: its key (`pr:<owner/repo>#<n>`), title, link and the actions its presentation offers. */
interface LaneRow {
  key: string
  title: string
  url: string
  actions: readonly Action[]
  /** True when the PR's facts read `auto`: it waits for the merge lane to take it. */
  auto?: boolean
}

export interface LanePr {
  number: number
  title: string
  url: string
  /** The chip at the right of the row (`in batch`, `suspect`, `lands (prefix 2 green)`). */
  tag: string
  /** Set when the tag names an instant: the page prints it in the viewer's time zone after the tag. */
  tagAt?: string
  tone: LaneTone
  actions: Action[]
}

interface LaneCheck {
  name: string
  state: 'passed' | 'running' | 'queued' | 'failed'
}

interface LaneStep {
  label: string
  kind: 'ok' | 'bad' | 'now'
}

export interface LaneBatch {
  id: string
  base: string
  state: 'forming' | 'testing' | 'green' | 'landing' | 'bisecting'
  tone: LaneTone
  /** `at` of the record the state came from. */
  since: string
  prs: LanePr[]
  branch?: string
  candidateSha?: string
  baseSha?: string
  /** The form deadline while forming, the test deadline while testing or bisecting. */
  deadline?: string
  /** One entry per `checks.batch` name while the batch tests its candidate; empty in every other state. */
  checks: LaneCheck[]
  /** The share of the required checks that passed, 0 to 1; set with `checks`. */
  progress?: number
  bisect?: { greenPrefix: number; redPrefix: number; probe: number; redAt: string; rounds: number; steps: LaneStep[] }
  /** The number of the PR a bisect blamed, once it did. */
  guilty?: number
  /** The sentence under the PRs that says what the next result does. */
  outcome?: string
}

interface LanePause {
  scope: 'repo' | 'workspace'
  reason: string
  at: string
}

export interface LaneView {
  repo: string
  /** The repo's switch, else the workspace's; null when the lane is not paused. */
  paused: LanePause | null
  /** The freeze window in force now, or null. */
  frozen: { until: string; reason: string } | null
  /** The `checks.batch` names a candidate must pass. */
  checks: string[]
  formWindowMs: number
  testTimeoutMs: number
  batches: LaneBatch[]
  /** PRs eligible for the lane (an `auto` PR row of the repo) that sit in none of its open batches. Absent when the caller passed no `auto` flag on its rows. */
  waiting?: number
}

interface LaneInput {
  records: readonly AutomationRecord[]
  policy: PolicySnapshot
  /** The PR rows of the repos' open batches; a PR with no row here shows its number as the title and offers no action. */
  rows: readonly LaneRow[]
  /** The batch's candidate check contexts as the hub last read them, or undefined when it has read none. */
  checks: (batchId: string, candidateSha: string) => readonly CandidateContext[] | undefined
  now: Date
}

/** The order the mockup draws the batches in: the one under test first, then a bisect, then the PRs waiting to form. */
const STATE_RANK: Record<LaneBatch['state'], number> = { testing: 0, green: 0, landing: 0, bisecting: 1, forming: 2 }

const QUEUED = new Set(['QUEUED', 'PENDING', 'WAITING', 'REQUESTED'])

/** One required check on the candidate: a name the hub has not seen reads queued; a run that has not finished reads running (or queued, while GitHub has not started it). */
function checkState(context: CandidateContext | undefined): LaneCheck['state'] {
  if (context === undefined) return 'queued'
  const verdict = rollupVerdict([context.state === null || context.state === undefined ? { status: context.status ?? 'IN_PROGRESS', conclusion: context.conclusion ?? null, completedAt: context.completedAt ?? null } : { state: context.state }])
  if (verdict === 'failure') return 'failed'
  if (verdict === 'success') return 'passed'
  return context.status !== undefined && context.status !== null && QUEUED.has(context.status) ? 'queued' : context.state === 'PENDING' ? 'queued' : 'running'
}

function checkProgress(names: readonly string[], contexts: readonly CandidateContext[] | undefined): { checks: LaneCheck[]; progress: number } {
  const checks = names.map((name) => ({ name, state: checkState(contexts?.find((c) => c.name === name)) }))
  const passed = checks.filter((c) => c.state === 'passed').length
  return { checks, progress: checks.length === 0 ? 0 : passed / checks.length }
}

const pr = (rows: ReadonlyMap<string, LaneRow>, repo: string, number: number, tag: string, tone: LaneTone, tagAt?: string): LanePr => {
  const row = rows.get(`pr:${repo.toLowerCase()}#${number}`)
  return {
    number,
    title: row?.title ?? `#${number}`,
    url: row?.url ?? `https://github.com/${repo}/pull/${number}`,
    tag,
    ...(tagAt === undefined ? {} : { tagAt }),
    tone,
    actions: (row?.actions ?? []).filter((a) => !NO_MERGE_OPS.has(a.op)).map((a) => ({ ...a })),
  }
}

/** When the batch first read red: the oldest of its `bisecting` records (each probe result writes a newer one). Falls back to `fallback`. */
function redAtOf(records: readonly AutomationRecord[], id: string, fallback: string): string {
  const times = records.filter((r) => r.rule === 'batch' && r.key === id && parseBatchState(r.value)?.kind === 'bisecting').map((r) => r.at).sort()
  return times[0] ?? fallback
}

/** The first red PR is found in `ceil(log2(red - green))` more rounds: each probe halves the range. */
const roundsLeft = (greenPrefix: number, redPrefix: number): number => Math.max(1, Math.ceil(Math.log2(Math.max(2, redPrefix - greenPrefix))))

function batchView(fold: BatchFold & { state: OpenBatchState }, repo: string, base: string, names: readonly string[], rows: ReadonlyMap<string, LaneRow>, input: LaneInput): LaneBatch {
  const state: OpenBatchState = fold.state
  const head = { id: fold.id, base, since: fold.at, checks: [] as LaneCheck[] }
  switch (state.kind) {
    case 'forming':
      return { ...head, state: 'forming', tone: 'gray', deadline: state.formedBy, prs: state.prs.map((p) => pr(rows, repo, p.number, 'due', 'gray', state.formedBy)) }
    case 'testing':
    case 'green': {
      const testing = state.kind === 'testing'
      const progress = checkProgress(names, input.checks(fold.id, state.candidateSha))
      return {
        ...head,
        state: state.kind,
        tone: testing ? 'blue' : 'green',
        prs: state.prs.map((p) => pr(rows, repo, p.number, testing ? 'in batch' : 'tested green', testing ? 'blue' : 'green')),
        branch: testing ? state.branch : `docketship/batch/${fold.id}`,
        candidateSha: state.candidateSha,
        baseSha: state.baseSha,
        ...(testing ? { deadline: state.testBy } : {}),
        ...progress,
        outcome: `If green, ${state.prs.length} PRs land in this order: ${state.prs.length} merges, 1 CI round.`,
      }
    }
    case 'bisecting': {
      const { greenPrefix, redPrefix, probe } = state
      // docketship#5244: the probe of prefix 0 is the base alone, run before the bisect blames PR 1.
      const baseAlone = probe.prefix === 0
      const steps: LaneStep[] = [{ label: `prefix ${redPrefix}: red`, kind: 'bad' }, ...(greenPrefix > 0 ? [{ label: `prefix ${greenPrefix}: green`, kind: 'ok' as const }] : []), { label: baseAlone ? 'the base alone: running' : `prefix ${probe.prefix}: running`, kind: 'now' }]
      const suspectBelow = baseAlone ? redPrefix : probe.prefix
      const tagOf = (index: number): { tag: string; tone: LaneTone } =>
        index < greenPrefix ? { tag: `lands (prefix ${greenPrefix} green)`, tone: 'green' } : index < suspectBelow ? { tag: 'suspect', tone: 'amber' } : { tag: 'not probed yet', tone: 'gray' }
      const next = state.prs[probe.prefix - 1]
      const first = state.prs[0]
      // A probe that reads red names a PR only when the range is down to one PR above the green prefix.
      const outcome = baseAlone && first !== undefined
        ? `When the base alone reads green, #${first.number} gets a Fix thread with the batch log tail and the PRs after it re-form. When it reads red, no PR is blamed and the PRs merge on their own checks.`
        : probe.prefix - greenPrefix === 1 && next !== undefined
          ? `When prefix ${probe.prefix} reads red, #${next.number} gets a Fix thread with the batch log tail; the PRs before it land; the PRs after it re-form.`
          : `Each probe halves the range: the first red PR is found in at most ${roundsLeft(greenPrefix, redPrefix)} more rounds.`
      return {
        ...head,
        state: 'bisecting',
        tone: 'red',
        deadline: state.testBy,
        baseSha: state.baseSha,
        prs: state.prs.map((p, index) => pr(rows, repo, p.number, tagOf(index).tag, tagOf(index).tone)),
        bisect: { greenPrefix, redPrefix, probe: probe.prefix, redAt: redAtOf(input.records, fold.id, fold.at), rounds: roundsLeft(greenPrefix, redPrefix), steps },
        outcome,
      }
    }
    case 'landing': {
      const nextToLand = state.prs.find((p) => !state.landed.includes(p.number))?.number
      const tagOf = (n: number): { tag: string; tone: LaneTone } => (state.landed.includes(n) ? { tag: 'landed', tone: 'green' } : n === nextToLand ? { tag: 'lands next', tone: 'green' } : { tag: 'lands in order', tone: 'green' })
      const landing = state.prs.map((p) => pr(rows, repo, p.number, tagOf(p.number).tag, tagOf(p.number).tone))
      return {
        ...head,
        state: 'landing',
        tone: state.guilty === null ? 'green' : 'red',
        baseSha: state.baseSha,
        ...(state.candidateSha === undefined ? {} : { candidateSha: state.candidateSha }),
        prs: state.guilty === null ? landing : [...landing, pr(rows, repo, state.guilty.number, 'guilty: Fix thread', 'red')],
        ...(state.guilty === null ? {} : { guilty: state.guilty.number }),
      }
    }
  }
}

/** The `auto` PR rows of `repo` whose number is in none of the lane's open batches. */
function waitingOf(rows: readonly LaneRow[], repo: string, batches: ReadonlyArray<{ state: OpenBatchState }>): number {
  const batched = new Set(batches.flatMap((fold) => fold.state.prs.map((p) => p.number)))
  const prefix = `pr:${repo.toLowerCase()}#`
  return rows.filter((row) => {
    const key = row.key.toLowerCase()
    return row.auto === true && key.startsWith(prefix) && !batched.has(Number(key.slice(prefix.length)))
  }).length
}

/**
 * One lane per repo whose policy turns batching on, or that still holds an open batch, sorted by repo. A repo with neither has no lane: nothing of it would show on the card.
 * An ended batch (`landed`, `abandoned`) is not drawn: the PR rows carry what it left.
 */
export function laneViews(input: LaneInput): LaneView[] {
  const rows = new Map(input.rows.map((row) => [row.key.toLowerCase(), row]))
  const open = foldBatches(input.records).flatMap((fold) => (isOpenBatch(fold.state) ? [{ ...fold, state: fold.state }] : []))
  const byRepo = new Map<string, Array<(typeof open)[number] & { base: string }>>()
  for (const fold of open) {
    const target = batchTargetOf(fold.subject)
    if (target === null) continue
    const key = target.repo.toLowerCase()
    byRepo.set(key, [...(byRepo.get(key) ?? []), { ...fold, base: target.base }])
  }
  const repos = new Set([...Object.keys(input.policy.repos).filter((repo) => batchSettingsOf(input.policy.repos[repo]) !== null), ...byRepo.keys()])
  return [...repos].sort().map((repo) => {
    const policy = input.policy.repos[repo]
    const settings = batchSettingsOf(policy)
    const names = settings?.checks ?? []
    const batches = byRepo.get(repo) ?? []
    // The batch subject keeps the repo as the lane wrote it; the first batch's spelling names the lane, else the policy key.
    const name = batches[0] === undefined ? repo : (batchTargetOf(batches[0].subject)?.repo ?? repo)
    const own = pauseOf(input.records, laneSubject(repo))
    const workspace = pauseOf(input.records, WORKSPACE_LANE)
    const frozen = freezeAt(policy?.mergeFreeze ?? [], input.now)
    return {
      repo: name,
      paused: own !== null ? { scope: 'repo' as const, ...own } : workspace !== null ? { scope: 'workspace' as const, ...workspace } : null,
      frozen: frozen === null ? null : { until: frozen.to, reason: frozen.reason },
      checks: names,
      formWindowMs: policy?.mergeBatch?.formWindowMs ?? 0,
      testTimeoutMs: policy?.mergeBatch?.testTimeoutMs ?? 0,
      ...(input.rows.some((row) => row.auto !== undefined) ? { waiting: waitingOf(input.rows, name, batches) } : {}),
      batches: batches.map((fold) => batchView(fold, name, fold.base, names, rows, input)).sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    }
  })
}



