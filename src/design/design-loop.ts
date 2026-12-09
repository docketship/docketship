// docketship#2760 (epic #2389): the render-judge-change loop over injected ports. It owns the round order and the keep and stop rules; the CLI wires the browser, the judge, the change command, the build and the guard (src/cli/commands/design-cli.ts). reqts/design-loop.md.
import type { ScreenshotReport } from '../core/design-judge.ts'
import { changePrompt, keepVerdict, meetsBar, panelOf, type LoopTarget, type Panel } from '../core/design-loop.ts'
import { errorMessage } from '../util/errors.ts'

/** The target's source as the loop found it before a round's change. One snapshot at a time. */
export interface Workspace {
  snapshot(): Promise<void>
  /** True when the snapshot's files differ from the files now. */
  changed(): Promise<boolean>
  restore(): Promise<void>
}

export interface LoopPorts {
  workspace: Workspace
  /** Edits the target's source from the brief. */
  change(brief: string): Promise<void>
  build(): Promise<void>
  /** Throws when the tests a kept change must pass fail. */
  guard(): Promise<void>
  /** Renders and judges the target into `<out>/round-<n>/`; throws when any shot or persona fails. */
  measure(round: number): Promise<{ dir: string; reports: ScreenshotReport[] }>
}

export interface RoundRecord {
  round: number
  outcome: 'baseline' | 'kept' | 'reverted'
  reason: string
  /** Null when the round never reached the judge. */
  panel: Panel | null
  /** The round's screenshots and reports, relative to `--out`; null when the round drew none. */
  dir: string | null
}

export interface LoopRecord {
  target: string
  bar: number
  maxRounds: number
  stop: 'bar' | 'rounds'
  bestRound: number
  best: Panel
  rounds: RoundRecord[]
}

/** The loop could not score the screen as it is, so it has nothing to compare a change with. */
class BaselineError extends Error {
  override name = 'BaselineError'
}

export async function runLoop(ports: LoopPorts, target: LoopTarget, opts: { bar: number; maxRounds: number }): Promise<LoopRecord> {
  const { bar, maxRounds } = opts
  let baseline: Awaited<ReturnType<LoopPorts['measure']>>
  try {
    baseline = await ports.measure(0)
  } catch (error) {
    throw new BaselineError(`the baseline could not be scored: ${errorMessage(error)}`)
  }
  let best = { round: 0, panel: panelOf(baseline.reports), reports: baseline.reports }
  const rounds: RoundRecord[] = [{ round: 0, outcome: 'baseline', reason: 'the screen as it was', panel: best.panel, dir: baseline.dir }]

  const revert = async (round: number, reason: string, panel: Panel | null = null, dir: string | null = null): Promise<void> => {
    await ports.workspace.restore()
    rounds.push({ round, outcome: 'reverted', reason, panel, dir })
  }

  for (let round = 1; round <= maxRounds && !meetsBar(best.panel, bar); round += 1) {
    await ports.workspace.snapshot()
    try {
      await ports.change(changePrompt(target, best.reports, bar))
    } catch (error) {
      await revert(round, `the change command failed: ${errorMessage(error)}`)
      continue
    }
    if (!(await ports.workspace.changed())) {
      await revert(round, 'the change command changed no file')
      continue
    }
    try {
      await ports.build()
    } catch (error) {
      await revert(round, `the build failed: ${errorMessage(error)}`)
      continue
    }
    try {
      await ports.guard()
    } catch (error) {
      await revert(round, `the guard failed: ${errorMessage(error)}`)
      continue
    }
    let measured: Awaited<ReturnType<LoopPorts['measure']>>
    try {
      measured = await ports.measure(round)
    } catch (error) {
      await revert(round, `render or judge failed: ${errorMessage(error)}`)
      continue
    }
    const panel = panelOf(measured.reports)
    const verdict = keepVerdict(best.panel, panel)
    if (verdict.keep) {
      rounds.push({ round, outcome: 'kept', reason: `the panel mean rose from ${best.panel.mean} to ${panel.mean}`, panel, dir: measured.dir })
      best = { round, panel, reports: measured.reports }
    } else {
      await revert(round, verdict.reason, panel, measured.dir)
    }
  }

  return { target: target.name, bar, maxRounds, stop: meetsBar(best.panel, bar) ? 'bar' : 'rounds', bestRound: best.round, best: best.panel, rounds }
}
