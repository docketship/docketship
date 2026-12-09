/**
 * docketship#2759 (epic #2389): `docketship design judge <dir>` scores every PNG in `<dir>` with the five personas
 * (`PERSONAS`, src/core/design-judge.ts) and writes `<name>.judge.json` beside each screenshot.
 * docketship#2758: `docketship design render --out <dir>` writes those PNGs from the fixtures in `tests/fixtures/design/` (reqts/design-render.md).
 * docketship#2760: `docketship design loop <target> --out <dir>` changes the screen from the panel's findings and keeps a change only when the scores rise (reqts/design-loop.md).
 * docketship#2972: the loop also writes `<out>/report.html`, every round's before and after screenshots.
 */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import type { Judge } from '../../adapters/design-judge.js'
import { PERSONAS, buildReport, type Persona, type ScreenshotReport, type Verdict } from '../../core/design-judge.js'
import { LOOP_TARGETS, type LoopTarget } from '../../core/design-loop.js'
import { runLoop, type LoopPorts, type Workspace } from '../../design/design-loop.js'
import { renderLoopReport } from '../../design/design-loop-report.js'
import { parseScene, planShots, RenderSetupError, type Shot } from '../../core/design-scenes.js'
import { errorMessage } from '../../util/errors.js'

export interface DesignIo {
  out(line: string): void
  err(line: string): void
}

/** One browser for the whole run; `shoot` returns the PNG bytes of a shot. */
export interface Renderer {
  shoot(shot: Shot): Promise<Uint8Array>
  close(): Promise<void>
}

interface RenderDeps {
  /** The directory of scene files. */
  fixturesDir: string
  /** Opens the browser; throws `RenderSetupError` when the build or the browser is missing. */
  openRenderer(fixturesDir: string): Promise<Renderer>
}

/** The loop's side effects on the checkout: the model that edits the target's source, the build that draws it and the tests a kept change must pass. */
export interface LoopAdapters {
  workspace(target: LoopTarget): Workspace
  change(brief: string): Promise<void>
  build(): Promise<void>
  guard(target: LoopTarget): Promise<void>
}

interface DesignDeps {
  judge?: Judge
  render?: RenderDeps
  loop?: LoopAdapters
}

type Result = { persona: Persona; verdict: Verdict } | { persona: Persona; error: string }

/** The report's name is the screenshot's name with this suffix: `picker-empty-390x844.png` gets `picker-empty-390x844.judge.json`. */
const REPORT_SUFFIX = '.judge.json'

const USAGE = 'usage: design judge <dir> [--config <path>]'
const LOOP_USAGE = 'usage: design loop <frame|picker> --out <dir> [--rounds <n>] [--bar <n>] [--config <path>]'
const RENDER_USAGE = 'usage: design render --out <dir> [--fixtures <dir>] [--only <name>]'

/** Returns the exit code: 0 every screenshot reported, 1 a persona failed on some screenshot, 2 bad arguments or no PNG. */
export async function designMain(args: string[], io: DesignIo, deps: DesignDeps): Promise<number> {
  const [sub, dirArg, ...rest] = args
  if (sub === 'render') return renderMain(args.slice(1), io, deps.render)
  if (sub === 'loop') return loopMain(args.slice(1), io, deps)
  if (sub !== 'judge' || dirArg === undefined || rest.length > 0 || deps.judge === undefined) {
    io.err(USAGE)
    return 2
  }
  const dir = resolve(dirArg)
  const names = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith('.png')).sort()
  if (names.length === 0) {
    io.err(`design judge: no PNG in ${dir}`)
    return 2
  }
  return (await judgeDirectory(dir, names, deps.judge, io)).failed ? 1 : 0
}

/** Judges every named PNG in `dir`, writes a report beside each, and returns the reports written. A screenshot with a failed persona gets no report and sets `failed`. */
async function judgeDirectory(dir: string, names: readonly string[], judge: Judge, io: DesignIo): Promise<{ reports: ScreenshotReport[]; failed: boolean }> {
  const reports: ScreenshotReport[] = []
  let failed = false
  for (const name of names) {
    const imagePath = join(dir, name)
    const reportPath = join(dir, `${basename(name, extname(name))}${REPORT_SUFFIX}`)
    const results: Result[] = await Promise.all(
      PERSONAS.map(async (persona) => {
        try {
          return { persona, verdict: await judge(persona, imagePath) }
        } catch (error) {
          return { persona, error: errorMessage(error) }
        }
      }),
    )
    const failures = results.flatMap((r) => ('error' in r ? [`${r.persona.id}: ${r.error}`] : []))
    if (failures.length > 0) {
      failed = true
      await rm(reportPath, { force: true })
      io.err(`design judge: ${name} has no report; ${failures.join('; ')}`)
      continue
    }
    const report = buildReport(name, results.flatMap((r) => ('verdict' in r ? [r] : [])))
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    reports.push(report)
    io.out(`${name}: mean ${report.mean} (${report.personas.map((p) => `${p.id} ${p.score}`).join(', ')})`)
  }
  return { reports, failed }
}

interface RenderArgs {
  out: string
  fixtures: string | undefined
  only: string | undefined
}

/** `--out <dir> [--fixtures <dir>] [--only <name>]`, or null for anything else (a missing value, an unknown flag, a stray operand). */
function parseRenderArgs(args: string[]): RenderArgs | null {
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]
    const value = args[i + 1]
    if ((flag !== '--out' && flag !== '--fixtures' && flag !== '--only') || value === undefined || value.startsWith('--') || values.has(flag)) return null
    values.set(flag, value)
  }
  const out = values.get('--out')
  return out === undefined ? null : { out, fixtures: values.get('--fixtures'), only: values.get('--only') }
}

/** Returns the exit code: 0 every shot written, 1 a shot or the browser failed, 2 bad arguments, a bad fixture or a missing build. */
async function renderMain(args: string[], io: DesignIo, deps: RenderDeps | undefined, skipPrefix?: string): Promise<number> {
  const parsed = parseRenderArgs(args)
  if (parsed === null || deps === undefined) {
    io.err(RENDER_USAGE)
    return 2
  }
  const fixturesDir = resolve(parsed.fixtures ?? deps.fixturesDir)
  let shots: Shot[]
  try {
    const names = (await readdir(fixturesDir)).filter((name) => name.endsWith('.json')).sort()
    if (names.length === 0) throw new Error(`no scene in ${fixturesDir}`)
    const scenes = await Promise.all(names.map(async (name) => parseScene(basename(name, '.json'), await readFile(join(fixturesDir, name), 'utf8'))))
    shots = planShots(scenes)
  } catch (error) {
    io.err(`design render: ${errorMessage(error)}`)
    return 2
  }
  if (parsed.only !== undefined) shots = shots.filter((shot) => shot.file.startsWith(parsed.only ?? ''))
  if (skipPrefix !== undefined) shots = shots.filter((shot) => !shot.file.startsWith(skipPrefix))
  if (shots.length === 0) {
    io.err(`design render: no shot starts with "${parsed.only}"`)
    io.err(RENDER_USAGE)
    return 2
  }
  const outDir = resolve(parsed.out)
  let renderer: Renderer
  try {
    renderer = await deps.openRenderer(fixturesDir)
  } catch (error) {
    io.err(`design render: ${errorMessage(error)}`)
    return error instanceof RenderSetupError ? error.exitCode : 1
  }
  let failed = false
  try {
    await mkdir(outDir, { recursive: true })
    for (const shot of shots) {
      const path = join(outDir, shot.file)
      try {
        await writeFile(path, await renderer.shoot(shot))
        io.out(path)
      } catch (error) {
        failed = true
        await rm(path, { force: true })
        io.err(`design render: ${shot.file} failed: ${errorMessage(error)}`)
      }
    }
  } finally {
    await renderer.close()
  }
  return failed ? 1 : 0
}

interface LoopArgs {
  target: LoopTarget
  out: string
  rounds: number
  bar: number
}

const DEFAULT_ROUNDS = 5
const DEFAULT_BAR = 7

/** `<target> --out <dir> [--rounds <n>] [--bar <n>] [--config <path>]`, or null for anything else (an unknown target, a missing value, a value out of range, an unknown flag). `--config` is read by the command wiring; it is accepted here and ignored. */
function parseLoopArgs(args: string[]): LoopArgs | null {
  const [name, ...flags] = args
  const target = name === undefined ? undefined : LOOP_TARGETS[name]
  if (target === undefined) return null
  const values = new Map<string, string>()
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i]
    const value = flags[i + 1]
    if ((flag !== '--out' && flag !== '--rounds' && flag !== '--bar' && flag !== '--config') || value === undefined || value.startsWith('--') || values.has(flag)) return null
    values.set(flag, value)
  }
  const out = values.get('--out')
  const count = (flag: string, fallback: number, max: number): number | null => {
    const raw = values.get(flag)
    if (raw === undefined) return fallback
    const n = /^\d+$/.test(raw) ? Number(raw) : 0
    return n >= 1 && n <= max ? n : null
  }
  const rounds = count('--rounds', DEFAULT_ROUNDS, 1000)
  const bar = count('--bar', DEFAULT_BAR, 10)
  return out === undefined || rounds === null || bar === null ? null : { target, out, rounds, bar }
}

/** Returns the exit code: 0 the loop reached a stop, 1 the baseline could not be scored or a step the loop cannot undo failed, 2 bad arguments. */
async function loopMain(args: string[], io: DesignIo, deps: DesignDeps): Promise<number> {
  const parsed = parseLoopArgs(args)
  if (parsed === null || deps.judge === undefined || deps.render === undefined || deps.loop === undefined) {
    io.err(LOOP_USAGE)
    return 2
  }
  const { judge, render, loop } = deps
  const { target, rounds, bar } = parsed
  const outDir = resolve(parsed.out)
  const quiet: DesignIo = { out: () => {}, err: (line) => io.err(line) }
  const ports: LoopPorts = {
    workspace: loop.workspace(target),
    change: (brief) => loop.change(brief),
    build: () => loop.build(),
    guard: () => loop.guard(target),
    measure: async (round) => {
      const name = `round-${round}`
      const dir = join(outDir, name)
      const code = await renderMain(['--out', dir, '--only', target.shotPrefix], quiet, render, target.skipPrefix)
      if (code !== 0) throw new Error(`design render exited ${code}`)
      const names = (await readdir(dir)).filter((file) => file.toLowerCase().endsWith('.png')).sort()
      const { reports, failed } = await judgeDirectory(dir, names, judge, io)
      if (failed) throw new Error('a persona failed on a screenshot')
      return { dir: name, reports }
    },
  }
  try {
    await mkdir(outDir, { recursive: true })
    const record = await runLoop(ports, target, { bar, maxRounds: rounds })
    await writeFile(join(outDir, 'loop.json'), `${JSON.stringify(record, null, 2)}\n`)
    const shots = new Map<number, { dir: string; files: string[] }>()
    for (const r of record.rounds) {
      const roundDir = r.dir ?? `round-${r.round}`
      const files = await readdir(join(outDir, roundDir)).then((names) => names.filter((file) => file.toLowerCase().endsWith('.png')).sort(), () => [])
      shots.set(r.round, { dir: roundDir, files })
    }
    await writeFile(join(outDir, 'report.html'), renderLoopReport(record, shots))
    for (const r of record.rounds) io.out(`round ${r.round}: ${r.outcome}${r.panel === null ? '' : ` (mean ${r.panel.mean})`}: ${r.reason}`)
    io.out(`design loop: ${record.stop === 'bar' ? `every persona is at ${bar} or above` : `stopped after ${record.maxRounds} rounds`}; best round ${record.bestRound}, mean ${record.best.mean} (${Object.entries(record.best.scores).map(([id, score]) => `${id} ${score}`).join(', ')})`)
    return 0
  } catch (error) {
    io.err(`design loop: ${errorMessage(error)}`)
    return 1
  }
}
