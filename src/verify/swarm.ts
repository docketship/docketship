// docketship#953: the pure half of `docketship swarm` (reqts/swarm.md). N runs of one journey become a pass rate, p50 and p95.
// A run that drops out is a gap: it stays in the denominator, never in the pass count, and has no time.
import { errorMessage } from '../util/errors.js'

/** What `POST /journey/run` answers for a run that finished. */
export interface RemoteRun {
  ref: string
  /** The commit the remote worktree held. */
  sha: string
  ok: boolean
  detail: string
  /** Sandbox start, page read and checks. */
  ms: number
  /** Install and build. */
  buildMs: number
}

/** What a journey host answers for one request: a finished run, or the news that the feature map at that sha has no such journey. */
export type JourneyRunOutcome = { kind: 'unknown-ref'; detail: string } | ({ kind: 'result' } & RemoteRun)

export interface SwarmRun {
  /** 1-based. */
  index: number
  status: 'pass' | 'fail' | 'gap'
  /** The sha the remote ran; the requested sha for a gap. */
  sha: string
  ms: number | null
  buildMs: number | null
  detail: string
}

interface SwarmSummary {
  n: number
  pass: number
  fail: number
  gap: number
  /** Runs that finished, pass or fail. */
  completed: number
  /** `pass / n`; a gap counts against it. */
  passRate: number
  p50: number | null
  p95: number | null
}

/** Nearest-rank percentile of `values`; null for an empty list. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1] ?? null
}

export function summarizeSwarm(runs: readonly SwarmRun[]): SwarmSummary {
  const count = (status: SwarmRun['status']): number => runs.filter((r) => r.status === status).length
  const times = runs.flatMap((r) => (r.status === 'gap' || r.ms === null ? [] : [r.ms]))
  return {
    n: runs.length,
    pass: count('pass'),
    fail: count('fail'),
    gap: count('gap'),
    completed: times.length,
    passRate: runs.length === 0 ? 0 : count('pass') / runs.length,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
  }
}

const msText = (ms: number | null): string => (ms === null ? '-' : `${ms} ms`)

export function formatSwarm(ref: string, env: string, runs: readonly SwarmRun[]): string {
  const summary = summarizeSwarm(runs)
  const lines = [`swarm ${ref} n=${runs.length} env=${env}`]
  for (const r of runs) {
    if (r.status === 'gap') lines.push(`run ${r.index}: gap sha ${r.sha} (requested): ${r.detail}`)
    else lines.push(`run ${r.index}: ${r.status} ${msText(r.ms)} (build ${msText(r.buildMs)}) sha ${r.sha}${r.status === 'fail' ? `: ${r.detail}` : ''}`)
  }
  lines.push(`pass rate: ${summary.pass}/${summary.n} (${Math.round(summary.passRate * 100)}%), fail ${summary.fail}, gap ${summary.gap}`)
  lines.push(`p50: ${msText(summary.p50)}, p95: ${msText(summary.p95)} (${summary.completed} completed run${summary.completed === 1 ? '' : 's'})`)
  return `${lines.join('\n')}\n`
}

interface SwarmOptions {
  n: number
  /** Calls in flight at once. */
  parallel: number
  /** The sha the swarm asked for; it labels a gap. */
  sha: string
  /** One request; a throw is a gap. */
  call(index: number): Promise<RemoteRun>
}

/** Runs `n` calls, `parallel` at a time, and returns one run per call in index order. */
export async function runSwarm(options: SwarmOptions): Promise<SwarmRun[]> {
  const runs: SwarmRun[] = new Array<SwarmRun>(options.n)
  let next = 1
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index > options.n) return
      try {
        const done = await options.call(index)
        runs[index - 1] = { index, status: done.ok ? 'pass' : 'fail', sha: done.sha, ms: done.ms, buildMs: done.buildMs, detail: done.detail }
      } catch (error) {
        runs[index - 1] = { index, status: 'gap', sha: options.sha, ms: null, buildMs: null, detail: errorMessage(error) }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.parallel, options.n) }, worker))
  return runs
}
