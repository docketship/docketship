import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runAuditDaily } from '../../src/cli/commands/audit-daily-cli.js'
import { DEFAULT_REPO_POLICY } from '../../src/core/model.js'
import { createPorts, ports, RunError, type Ports, type RunResult } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import type { RegistryProject } from '../../src/config/registry.js'
import { runVerifyDaily } from '../../src/cli/commands/verify-daily-cli.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#4171: `verify-daily` runs flux's read-only journeys (`scripts/flux-ctl journey --env develop --read-only`) once in the develop checkout,
// records each journey's result, and `audit-daily` lists each one with pass or fail. The real observer runs here; only the ports are fakes.

const NOW = new Date('2026-11-25T09:00:00Z')
const registry: RegistryProject[] = [{ name: 'flux', dir: '/x/flux', tracker: 'github acme/widgets' }]
const SNAPSHOT = { url: 'http://127.0.0.1:8974/', rows: [], banners: [] }

const FEATURE = '# sign-in\n\n## Covers\n\n- actions: start\n\n## Journeys\n\n- rows: rows >= 0\n\n## End state\n\nRows render.\n'

interface FluxCall {
  file: string
  args: string[]
  cwd: string | undefined
  env: NodeJS.ProcessEnv | undefined
}

let previous: Ports
beforeEach(() => {
  previous = installPorts(createPorts())
})
afterEach(() => {
  installPorts(previous)
})

/** Installs ports whose `git worktree add` fills the scratch directory with a feature map and, when `withFluxCtl`, a `scripts/flux-ctl`; `flux` is what that script answers. */
function fakeWorld(opts: { withFluxCtl: boolean; withFeatureMap?: boolean; flux: (call: FluxCall) => RunResult | RunError }) {
  const fluxCalls: FluxCall[] = []
  const otherRuns: string[] = []
  const git = {
    run: async (args: readonly string[]): Promise<RunResult> => {
      const at = args.indexOf('worktree')
      if (at >= 0 && args[at + 1] === 'add') {
        const scratch = args[at + 3]!
        mkdirSync(scratch, { recursive: true })
        if (opts.withFeatureMap !== false) {
          mkdirSync(join(scratch, 'verify', 'features'), { recursive: true })
          mkdirSync(join(scratch, 'src', 'core'), { recursive: true })
          mkdirSync(join(scratch, 'src', 'cli'), { recursive: true })
          writeFileSync(join(scratch, 'verify', 'features', 'sign-in.md'), FEATURE)
          writeFileSync(join(scratch, 'src', 'core', 'action-spec.ts'), "export const ACTION_SPEC = {\n  start: { x: 1 },\n} as const\n")
          writeFileSync(join(scratch, 'src', 'cli', 'commands.ts'), "  name: 'verify-daily',\n")
        }
        if (opts.withFluxCtl) {
          mkdirSync(join(scratch, 'scripts'), { recursive: true })
          writeFileSync(join(scratch, 'scripts', 'flux-ctl'), '#!/bin/sh\n', { mode: 0o755 })
        }
      }
      if (at >= 0 && args[at + 1] === 'remove') rmSync(args[at + 3]!, { recursive: true, force: true })
      return { stdout: args.includes('rev-parse') ? 'abc1234def\n' : '', stderr: '' }
    },
  }
  const env = {
    run: async (file: string, args: readonly string[], runOpts?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<RunResult> => {
      if (file.endsWith('flux-ctl')) {
        const call: FluxCall = { file, args: [...args], cwd: runOpts?.cwd, env: runOpts?.env }
        fluxCalls.push(call)
        const answer = opts.flux(call)
        if (answer instanceof RunError) throw answer
        return answer
      }
      otherRuns.push([file, ...args].join(' '))
      if (args.includes('sandbox') && args.includes('up')) return { stdout: '{"stateDir":"/tmp/state"}', stderr: '' }
      if (args.includes('snapshot')) return { stdout: JSON.stringify(SNAPSHOT), stderr: '' }
      return { stdout: '', stderr: '' }
    },
    all: () => ({}),
    home: () => '/nonexistent-home',
    get: () => undefined,
  }
  installPorts({ ...previous, git: git as unknown as Ports['git'], env: env as unknown as Ports['env'] })
  return { fluxCalls, otherRuns }
}

/** docketship#4776: makes the first fetch of the installed fake git die as git does when another fetch moved the ref. */
function loseTheFirstFetchLock(): { count: () => number } {
  const installed = { ...ports() }
  let fetches = 0
  const git = {
    run: async (args: readonly string[], runOpts?: unknown): Promise<RunResult> => {
      if (args.includes('fetch') && ++fetches === 1) {
        throw new RunError("Command failed: git fetch origin develop\nerror: cannot lock ref 'refs/remotes/origin/develop': is at aaa but expected bbb\n", { code: 1 })
      }
      return installed.git.run([...args], runOpts as never)
    },
  }
  installPorts({ ...installed, git: git as unknown as Ports['git'] })
  return { count: () => fetches }
}

const printed = (over: object): RunResult => ({ stdout: `${JSON.stringify(over)}\n`, stderr: '' })

const JOURNEYS = {
  ok: false,
  result: 'fail',
  passed: 1,
  failed: 2,
  journeys: [
    { journey: 'sign-in/public', result: 'pass', evidence: [] },
    { journey: 'settings/account', result: 'fail', failedStep: 'expect heading "Account"', reason: 'heading not found', evidence: ['/tmp/a.png'] },
    { journey: 'templates/list', result: 'error', reason: 'FLUX_JOURNEY_EMAIL and FLUX_JOURNEY_PASSWORD are unset', evidence: [] },
  ],
}

function harness(extra: Partial<Parameters<typeof runVerifyDaily>[1]> = {}) {
  const out: string[] = []
  const err: string[] = []
  const recordDir = tmpDir('verify-daily-flux-')
  const envFile = join(recordDir, 'env')
  writeFileSync(envFile, 'FLUX_JOURNEY_EMAIL=journey-reader-account\nFLUX_JOURNEY_PASSWORD=pw-for-the-test\n')
  const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t), now: NOW, registry, recordDir, envFile, ...extra }
  return { out, err, recordDir, io }
}

async function digest(recordDir: string): Promise<string> {
  const body: string[] = []
  const code = await runAuditDaily(['--dry-run'], {
    out: (t) => body.push(t),
    err: () => undefined,
    now: new Date('2026-11-25T10:00:00Z'),
    registry,
    verifyDir: recordDir,
    load: async () => ({ threads: [], ledger: [], prs: [], issues: [], merged: [], policy: DEFAULT_REPO_POLICY }),
    threads: () => ({ verdicts: [], ok: true, counts: { working: 0, 'waiting-on-person': 0, 'typed-wait': 0, tidy: 0, hand: 0, unknown: 0, inconsistent: 0, silent: 0 } }),
  })
  expect(code).toBe(0)
  return body.join('')
}

describe('verify-daily and audit-daily list flux read-only journeys (#4171)', () => {
  it('runs `scripts/flux-ctl journey --env develop --read-only` once in the develop checkout, with the journey account from the env file', async () => {
    const world = fakeWorld({ withFluxCtl: true, flux: () => RunErrorOf(printed(JOURNEYS), 1) })
    const { io } = harness()
    expect(await runVerifyDaily(['acme/widgets', '--dry-run'], io)).toBe(0)
    expect(world.fluxCalls).toHaveLength(1)
    expect(world.otherRuns).toEqual([])
    const call = world.fluxCalls[0]!
    expect(call.args).toEqual(['journey', '--env', 'develop', '--read-only'])
    expect(call.cwd).toMatch(/docketship-verify-daily-/)
    expect(call.env?.FLUX_JOURNEY_EMAIL).toBe('journey-reader-account')
    expect(call.env?.FLUX_JOURNEY_PASSWORD).toBe('pw-for-the-test')
  })

  it('fetches origin/develop again when the fetch loses a ref lock, and still runs the journeys (#4776)', async () => {
    const world = fakeWorld({ withFluxCtl: true, flux: () => RunErrorOf(printed(JOURNEYS), 1) })
    const fetches = loseTheFirstFetchLock()
    const { io } = harness()
    expect(await runVerifyDaily(['acme/widgets', '--dry-run'], io)).toBe(0)
    expect(fetches.count()).toBe(2)
    expect(world.fluxCalls).toHaveLength(1)
  })

  it('prints one journey line per read-only journey, and a journey that errored reads as fail', async () => {
    fakeWorld({ withFluxCtl: true, flux: () => RunErrorOf(printed(JOURNEYS), 1) })
    const { out, io } = harness()
    await runVerifyDaily(['acme/widgets', '--dry-run'], io)
    const lines = out.join('').trim().split('\n')
    expect(lines).toEqual([
      'journey sign-in/public: pass',
      'journey settings/account: fail (failed at step: expect heading "Account"; heading not found)',
      'journey templates/list: fail (FLUX_JOURNEY_EMAIL and FLUX_JOURNEY_PASSWORD are unset)',
    ])
  })

  it('records each journey result, and audit-daily --dry-run lists each one with pass or fail', async () => {
    fakeWorld({ withFluxCtl: true, flux: () => RunErrorOf(printed(JOURNEYS), 1) })
    const { io, recordDir } = harness()
    expect(await runVerifyDaily(['acme/widgets'], { ...io, gh: { run: async () => ({ stdout: '', stderr: '' }) } })).toBe(0)
    const record = JSON.parse(readFileSync(join(recordDir, 'acme__widgets.json'), 'utf8')) as { journeys: Array<{ journey: string; result: string }> }
    expect(record.journeys.map((j) => `${j.journey} ${j.result}`)).toEqual(['sign-in/public pass', 'settings/account fail', 'templates/list fail'])

    const text = await digest(recordDir)
    expect(text).toContain('read-only journeys on develop')
    expect(text).toMatch(/^sign-in\/public\s+pass$/m)
    expect(text).toMatch(/^settings\/account\s+fail/m)
    expect(text).toMatch(/^templates\/list\s+fail/m)
  })

  it('records a command that printed no JSON as one failed run, and audit-daily says so', async () => {
    fakeWorld({ withFluxCtl: true, flux: () => RunErrorOf({ stdout: '', stderr: 'flux-ctl: no such env\n' }, 2) })
    const { io, recordDir, out } = harness()
    expect(await runVerifyDaily(['acme/widgets', '--dry-run'], io)).toBe(0)
    expect(out.join('')).toContain('journeys: fail (scripts/flux-ctl journey exited 2: flux-ctl: no such env)')
    await runVerifyDaily(['acme/widgets'], { ...io, gh: { run: async () => ({ stdout: '', stderr: '' }) } })
    expect(await digest(recordDir)).toContain('journeys: fail (scripts/flux-ctl journey exited 2: flux-ctl: no such env)')
  })

  it('names the error flux-ctl printed when the command itself failed, not the tail of its stderr', async () => {
    fakeWorld({ withFluxCtl: true, flux: () => RunErrorOf({ stdout: '{"ok":false,"result":"error","error":"journey takes <feature>/<name>, got \\"--env\\""}\n', stderr: 'Done in 6.4s using pnpm\n' }, 1) })
    const { io, out } = harness()
    await runVerifyDaily(['acme/widgets', '--dry-run'], io)
    expect(out.join('')).toBe('journeys: fail (scripts/flux-ctl journey exited 1: journey takes <feature>/<name>, got "--env")\n')
  })

  it('runs no journey and prints no journey line for a repo whose checkout has no scripts/flux-ctl', async () => {
    const world = fakeWorld({ withFluxCtl: false, flux: () => printed(JOURNEYS) })
    const { io, out, recordDir } = harness()
    await runVerifyDaily(['acme/widgets'], { ...io, gh: { run: async () => ({ stdout: '', stderr: '' }) } })
    expect(world.fluxCalls).toEqual([])
    expect(out.join('')).toBe('sign-in: pass (sign-in/rows)\n')
    expect(await digest(recordDir)).not.toContain('read-only journeys')
  })

  it('prints one line saying the repo has no feature map and exits 0 for a repo with neither action-spec.ts nor scripts/flux-ctl (#4172)', async () => {
    const world = fakeWorld({ withFluxCtl: false, withFeatureMap: false, flux: () => printed(JOURNEYS) })
    const { io, out, err } = harness()
    expect(await runVerifyDaily(['acme/widgets', '--dry-run'], io)).toBe(0)
    expect(out.join('')).toBe('acme/widgets has no feature map\n')
    expect(err.join('')).toBe('')
    expect(world.fluxCalls).toEqual([])
    expect(world.otherRuns).toEqual([])
  })

  it('exits 0 on a registry-wide run when one repo has no feature map, and records it without filing an issue (#4172)', async () => {
    fakeWorld({ withFluxCtl: false, withFeatureMap: false, flux: () => printed(JOURNEYS) })
    const { io, out, recordDir } = harness()
    const filed: string[][] = []
    expect(await runVerifyDaily([], { ...io, gh: { run: async (args) => (filed.push([...args]), { stdout: '', stderr: '' }) } })).toBe(0)
    expect(out.join('')).toBe('acme/widgets has no feature map\n')
    expect(filed).toEqual([])
    const record = JSON.parse(readFileSync(join(recordDir, 'acme__widgets.json'), 'utf8')) as { results: unknown[] }
    expect(record.results).toEqual([])
  })
})

/** A `flux-ctl` that printed `result` and exited `code`: a non-zero exit rejects the run as a `RunError`, which carries the stdout. */
function RunErrorOf(result: RunResult, code: number): RunError {
  return new RunError(`Command failed: scripts/flux-ctl journey (exit ${code})`, { stdout: result.stdout, stderr: result.stderr, code })
}
