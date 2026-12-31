// docketship#405: the nightly eval run of the status review (epic #404). `night(dueAt)` runs `evals/run.ts` once with 3 trials per case and at most 2 sessions at a time, writes its transcripts and `summary.json` under
// `<state dir>/evals/<dueAt>/` (never inside the repo), and returns the night's per-case scores next to the last night that scored. A run that exits non-zero, is stopped, leaves no readable summary or ends with every
// trial inconclusive is a night with no score, which the report says; it is never recorded as a zero. The process and the files come through ports, so the test runs no `claude`.
import { join } from 'node:path'
import { compareNights, hasScore, nightOf, readEvalSummary, type EvalCaseScore, type EvalNightReport } from '../../../src/core/eval-scores.ts'
import { errorMessage } from '../../../src/util/errors.ts'

/** Trials per case. The first baseline (PR #392) ran 8 cases at 3 trials for $1.88. */
const NIGHTLY_EVAL_TRIALS = 3
/** Sessions at once; the runner itself caps this at 4, and the hub machine runs other threads. */
const NIGHTLY_EVAL_CONCURRENCY = 2
/** A run past this is stopped and the night has no score; the runner's own per-trial timeout is 15 minutes. */
const NIGHTLY_EVAL_TIMEOUT_MS = 2 * 60 * 60_000

export interface NightlyEvalFiles {
  exists(path: string): boolean
  /** The file's text, or null when it is missing or unreadable. */
  read(path: string): string | null
  /** The names directly under `dir`; empty when it does not exist. */
  list(dir: string): string[]
}

export interface NightlyEvalsOptions {
  /** The directory that holds `evals/run.ts`: the checkout the hub runs from. */
  root: string
  /** Where each night's output goes: `<state dir>/evals`. */
  dir: string
  files: NightlyEvalFiles
  /** Runs the eval script with `args` in `opts.cwd` and the variables of `opts.env` added to the hub's own; resolves the exit code (null when the process was stopped), rejects when it cannot start. */
  run(args: string[], opts: { cwd: string; timeoutMs: number; env: Record<string, string> }): Promise<{ exitCode: number | null }>
}

export interface NightlyEvals {
  night(dueAt: string): Promise<EvalNightReport>
}

/** The folder name of a night: the due instant with `:` and `.` replaced, so names sort in time order. */
const nameOf = (dueAt: string): string => dueAt.replace(/[:.]/g, '-')

function parse(text: string | null): unknown {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function createNightlyEvals(options: NightlyEvalsOptions): NightlyEvals {
  const script = join(options.root, 'evals', 'run.ts')

  /** The scores of the newest stored night before `own` that scored at least one case. */
  function lastScored(own: string): EvalCaseScore[] {
    for (const name of options.files.list(options.dir).filter((n) => n < own).sort().reverse()) {
      const summary = readEvalSummary(parse(options.files.read(join(options.dir, name, 'summary.json'))))
      if (summary !== null && hasScore(summary.cases)) return summary.cases
    }
    return []
  }

  return {
    async night(dueAt) {
      if (!options.files.exists(script)) return { kind: 'no-score', reason: `evals/run.ts is not in ${options.root}, so the hub cannot run the evals` }
      const own = nameOf(dueAt)
      const out = join(options.dir, own)
      const last = lastScored(own)
      // docketship#418: each trial's sandbox sits under `<out>/sandbox`, inside the state directory. The system temp directory has no `claude-swap` account mapping, so the wrapper refused every trial there.
      const env = { DOCKETSHIP_EVAL_SANDBOX_ROOT: join(out, 'sandbox') }
      let exitCode: number | null
      try {
        ;({ exitCode } = await options.run([script, '--trials', String(NIGHTLY_EVAL_TRIALS), '--concurrency', String(NIGHTLY_EVAL_CONCURRENCY), '--out', out], { cwd: options.root, timeoutMs: NIGHTLY_EVAL_TIMEOUT_MS, env }))
      } catch (error) {
        return { kind: 'no-score', reason: `the eval run failed to start: ${errorMessage(error)}` }
      }
      return compareNights(nightOf({ exitCode, summary: parse(options.files.read(join(out, 'summary.json'))) }), last)
    },
  }
}
