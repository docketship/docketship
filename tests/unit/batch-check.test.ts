// docketship#4685 (reqts/merge-batch.md): the local runner of the `checks.batch` checks of a `docketship/batch/<id>` candidate sha.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runBatchCheck } from '../../src/launch/batch-check.js'
import { BATCH_CHECK_COMMANDS, batchLogName } from '../../src/core/batch-check-commands.js'
import type { DoneCheckIo } from '../../src/done-check/done-check.js'
import { policyFrom } from '../../src/policy/repo-file.js'

const REPO = 'docketship/docketship'
const SHA = 'a'.repeat(40)

interface Posted {
  context: string
  state: string
  description: string
  sha: string
}

let scratch: string

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), 'batch-check-test-'))
})
afterEach(() => rmSync(scratch, { recursive: true, force: true }))

/** A candidate checkout whose repo file names `batch`, and an io that records the statuses posted and the commands run. */
function rig(options: { batch: readonly string[]; exec?: (command: string) => { code: number | null; output: string } }) {
  // docketship#5151: `exec` hands the output to `onLine` one line at a time, as the real runner does, and returns only its last lines.
  const dir = path.join(scratch, 'wt')
  mkdirSync(path.join(dir, '.github'), { recursive: true })
  writeFileSync(path.join(dir, '.github', 'docketship.yml'), `merge_batch:\n  max: 4\nchecks:\n  batch:\n${options.batch.map((n) => `    - ${n}\n`).join('')}`)
  const posted: Posted[] = []
  const ran: Array<{ command: string; cwd: string }> = []
  const events: string[] = []
  const io: DoneCheckIo = {
    gh: {
      run: async (args) => {
        const path = args.find((a) => a.startsWith('repos/')) ?? ''
        const field = (name: string): string => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? ''
        posted.push({ context: field('context'), state: field('state'), description: field('description'), sha: path.split('/statuses/')[1] ?? '' })
        return { stdout: '{}', stderr: '' }
      },
    },
    checkout: async () => {
      throw new Error('a batch check reads a pushed sha, not a PR head')
    },
    checkoutAt: async (sha) => {
      events.push(`checkout ${sha}`)
      return { dir, cleanup: async () => void events.push('cleanup') }
    },
    exec: async (command, opts) => {
      ran.push({ command, cwd: opts.cwd })
      const result = (options.exec ?? (() => ({ code: 0, output: 'ok' })))(command)
      for (const line of result.output.split('\n')) opts.onLine?.(line)
      return { ...result, output: result.output.split('\n').slice(-1).join('\n') }
    },
    nodeBinDir: () => null,
    pathExists: () => false,
    out: () => undefined,
    err: () => undefined,
  }
  return { io, posted, ran, events }
}

describe('runBatchCheck', () => {
  it('posts pending, then success, for every check the repo file names, on the candidate sha', async () => {
    const { io, posted, ran, events } = rig({ batch: ['batch/typecheck', 'batch/lint'] })
    const run = await runBatchCheck(REPO, SHA, io)
    expect(run.passed).toBe(true)
    expect(posted.map((p) => `${p.context} ${p.state}`)).toEqual(['batch/typecheck pending', 'batch/lint pending', 'batch/typecheck success', 'batch/lint success'])
    expect(posted.every((p) => p.sha === SHA)).toBe(true)
    expect(ran.map((r) => r.command)).toEqual([BATCH_CHECK_COMMANDS['batch/typecheck'], BATCH_CHECK_COMMANDS['batch/lint']])
    expect(ran.every((r) => r.cwd.endsWith('wt'))).toBe(true)
    expect(events).toEqual([`checkout ${SHA}`, 'cleanup'])
  })

  it('posts failure for a command that exits non-zero, and still runs the checks after it', async () => {
    const { io, posted } = rig({ batch: ['batch/typecheck', 'batch/lint'], exec: (c) => (c === BATCH_CHECK_COMMANDS['batch/typecheck'] ? { code: 2, output: 'TS2304' } : { code: 0, output: 'ok' }) })
    const run = await runBatchCheck(REPO, SHA, io)
    expect(run.passed).toBe(false)
    const finals = posted.filter((p) => p.state !== 'pending').map((p) => `${p.context} ${p.state}`)
    expect(finals).toEqual(['batch/typecheck failure', 'batch/lint success'])
  })

  it('posts error naming the check when no command is known for it', async () => {
    const { io, posted, ran } = rig({ batch: ['batch/unknown'] })
    const run = await runBatchCheck(REPO, SHA, io)
    expect(run.passed).toBe(false)
    expect(ran).toEqual([])
    expect(posted.at(-1)).toMatchObject({ context: 'batch/unknown', state: 'error' })
    expect(posted.at(-1)?.description).toContain('no command')
  })

  it('posts nothing past the abort when the run is dropped, and cleans up the checkout', async () => {
    const controller = new AbortController()
    const { io, posted, events } = rig({ batch: ['batch/typecheck', 'batch/lint'], exec: () => { controller.abort(new Error('the batch was superseded')); return { code: 0, output: '' } } })
    await expect(runBatchCheck(REPO, SHA, io, { signal: controller.signal })).rejects.toThrow('the batch was superseded')
    expect(posted.filter((p) => p.state !== 'pending')).toEqual([])
    expect(events.at(-1)).toBe('cleanup')
  })

  it('fails the run when the checkout holds no checks.batch names', async () => {
    const { io, posted } = rig({ batch: [] })
    writeFileSync(path.join(scratch, 'wt', '.github', 'docketship.yml'), 'merge_window: "0"\n')
    const run = await runBatchCheck(REPO, SHA, io)
    expect(run.passed).toBe(false)
    expect(run.description).toContain('checks.batch')
    expect(posted).toEqual([])
  })
})

describe('a red batch check keeps its output (docketship#5151)', () => {
  const VITEST_RED = [
    ' RUN  v3.2.4 /scratch/wt',
    ' ✓ tests/unit/a.test.ts (3 tests) 12ms',
    ' FAIL  tests/unit/merge-lane.test.ts > the lane > merges in order',
    'AssertionError: expected 2 to be 3',
    ' FAIL  tests/unit/other.test.ts > later failure',
    ' Test Files  2 failed | 1274 passed (1276)',
    ' ELIFECYCLE  Command failed with exit code 1.',
  ].join('\n')

  it('writes the whole output of a red check to a log named for the check and the candidate sha', async () => {
    const { io } = rig({ batch: ['batch/test'], exec: () => ({ code: 1, output: VITEST_RED }) })
    const logDir = path.join(scratch, 'logs')
    const run = await runBatchCheck(REPO, SHA, io, { logDir })
    expect(run.passed).toBe(false)
    const file = path.join(logDir, batchLogName('batch/test', SHA))
    expect(file).toContain(SHA)
    expect(path.basename(file)).toContain('batch-test')
    expect(readFileSync(file, 'utf8')).toBe(`${VITEST_RED}\n`)
    expect(run.results[0]?.logFile).toBe(file)
  })

  it('keeps no log for a check that passed', async () => {
    const { io } = rig({ batch: ['batch/lint'] })
    const logDir = path.join(scratch, 'logs')
    const run = await runBatchCheck(REPO, SHA, io, { logDir })
    expect(run.passed).toBe(true)
    expect(existsSync(logDir) ? readdirSync(logDir) : []).toEqual([])
  })

  it('names the first failing test file in the failure status of a vitest run', async () => {
    const { io, posted } = rig({ batch: ['batch/test'], exec: () => ({ code: 1, output: VITEST_RED }) })
    await runBatchCheck(REPO, SHA, io, { logDir: path.join(scratch, 'logs') })
    const final = posted.filter((p) => p.state === 'failure')
    expect(final).toHaveLength(1)
    expect(final[0]?.description).toContain('tests/unit/merge-lane.test.ts')
    expect(final[0]?.description).not.toContain('other.test.ts')
    expect(final[0]?.description.length).toBeLessThanOrEqual(140)
  })

  it('keeps the exit and last line as the status when the output names no failing file', async () => {
    const { io, posted } = rig({ batch: ['batch/typecheck'], exec: () => ({ code: 2, output: 'src/a.ts(1,1): error TS2304' }) })
    await runBatchCheck(REPO, SHA, io, { logDir: path.join(scratch, 'logs') })
    expect(posted.at(-1)?.description).toBe('exit 2: src/a.ts(1,1): error TS2304')
  })
})

describe('this repo opts in', () => {
  const file = readFileSync(fileURLToPath(new URL('../../.github/docketship.yml', import.meta.url)), 'utf8')
  const policy = policyFrom(REPO, file)

  it('keeps `merge_batch` in .github/docketship.yml', () => {
    expect(file).toMatch(/^merge_batch:/m)
  })

  it('names a checks.batch list in which every check has a command and a docketship-owned context', () => {
    if ('invalid' in policy) throw new Error(policy.invalid)
    const names = policy.policy.checks?.batch ?? []
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      expect(BATCH_CHECK_COMMANDS[name], `no command for ${name}`).toBeDefined()
      expect(name.startsWith('batch/')).toBe(true)
    }
  })

  it('reports every check named in checks.batch on a pushed candidate sha', async () => {
    if ('invalid' in policy) throw new Error(policy.invalid)
    const names = policy.policy.checks?.batch ?? []
    const { io, posted } = rig({ batch: names })
    // the rig writes its own file; point the checkout at this repo's real one
    writeFileSync(path.join(scratch, 'wt', '.github', 'docketship.yml'), file)
    const run = await runBatchCheck(REPO, SHA, io)
    expect(run.passed).toBe(true)
    expect(posted.filter((p) => p.state === 'success').map((p) => p.context).sort()).toEqual([...names].sort())
  })
})
