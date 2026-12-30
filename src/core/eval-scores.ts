// docketship#405: the nightly eval night, as the status review report holds it. `evals/run.ts` writes a `summary.json` of per-case pass counts; this file turns one run into a scored night or a night with no score,
// pairs each case with its score on the last scored night, and words each pair for the report. A case or a night with no conclusive trial has no score: it is never recorded as 0/N. Pure: no clock, no I/O.
import { z } from 'zod'

/** One case's result on one night: `passed` of `conclusive` trials avoided the recorded failure. */
export interface EvalCaseScore {
  id: string
  passed: number
  conclusive: number
}

/** A case's score tonight and on the last scored night; `previous` is null when no earlier night scored the case. */
interface EvalCaseReport extends EvalCaseScore {
  previous: { passed: number; conclusive: number } | null
}

/** The first part of a night: what one run produced. */
export type EvalNight = { kind: 'scored'; cases: EvalCaseScore[]; costUsd: number } | { kind: 'no-score'; reason: string }

/** What the report stores for a night. */
export type EvalNightReport = { kind: 'scored'; cases: EvalCaseReport[]; costUsd: number } | { kind: 'no-score'; reason: string }

const SummarySchema = z.object({
  costUsd: z.number().default(0),
  cases: z.array(z.object({ id: z.string(), passed: z.number().int().min(0), conclusive: z.number().int().min(0) })),
})

/** The per-case scores and cost in a parsed `summary.json`, or null for a value that is no summary. */
export function readEvalSummary(value: unknown): { cases: EvalCaseScore[]; costUsd: number } | null {
  const parsed = SummarySchema.safeParse(value)
  return parsed.success ? { cases: parsed.data.cases.map(({ id, passed, conclusive }) => ({ id, passed, conclusive })), costUsd: parsed.data.costUsd } : null
}

/** True when at least one case has a conclusive trial: a night that scored something. */
export const hasScore = (cases: readonly EvalCaseScore[]): boolean => cases.some((c) => c.conclusive > 0)

/** One run as a night. A run that exits non-zero scores nothing whatever it wrote; a run whose trials were all inconclusive scores nothing either. */
export function nightOf(run: { exitCode: number | null; summary: unknown }): EvalNight {
  if (run.exitCode !== 0) return { kind: 'no-score', reason: run.exitCode === null ? 'the eval run was stopped before it finished' : `the eval run exited ${run.exitCode}` }
  const summary = readEvalSummary(run.summary)
  if (summary === null) return { kind: 'no-score', reason: 'the eval run wrote no readable summary.json' }
  if (!hasScore(summary.cases)) return { kind: 'no-score', reason: 'every trial was inconclusive' }
  return { kind: 'scored', cases: summary.cases, costUsd: summary.costUsd }
}

/** Pairs each case of tonight with its score on the last scored night (`last`, empty when there is none). */
export function compareNights(tonight: EvalNight, last: readonly EvalCaseScore[]): EvalNightReport {
  if (tonight.kind === 'no-score') return tonight
  const before = new Map(last.map((c) => [c.id, c]))
  return {
    kind: 'scored',
    costUsd: tonight.costUsd,
    cases: tonight.cases.map((c) => {
      const earlier = before.get(c.id)
      return { ...c, previous: earlier === undefined || earlier.conclusive === 0 ? null : { passed: earlier.passed, conclusive: earlier.conclusive } }
    }),
  }
}

const scoreOf = (s: { passed: number; conclusive: number }): string => `${s.passed}/${s.conclusive}`
const shareOf = (s: { passed: number; conclusive: number }): number => s.passed / s.conclusive

/** One line per case, or one line for a night with no score. */
export function evalLines(night: EvalNightReport): string[] {
  if (night.kind === 'no-score') return [`No eval score tonight: ${night.reason}`]
  return night.cases.map((c) => {
    if (c.conclusive === 0) return `${c.id} has no score tonight (every trial was inconclusive)${c.previous === null ? '' : `; last scored ${scoreOf(c.previous)}`}`
    if (c.previous === null) return `${c.id} scored ${scoreOf(c)} (no earlier night to compare)`
    const [now, then] = [shareOf(c), shareOf(c.previous)]
    if (now < then) return `${c.id} fell from ${scoreOf(c.previous)} to ${scoreOf(c)}`
    if (now > then) return `${c.id} rose from ${scoreOf(c.previous)} to ${scoreOf(c)}`
    return `${c.id} held at ${scoreOf(c)}`
  })
}
