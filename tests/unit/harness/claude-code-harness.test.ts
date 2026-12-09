import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentCli, type AgentCliDeps } from '../../../packages/agent/src/cli.js'
import { createClaudeProcessRunner } from '../../../src/adapters/claude-harness.js'
import { createClaudeCodeHarness, type ClaudeProcessRunner, type ClaudeRunFailure, type ClaudeRunResult } from '../../../src/harness/claude-code/index.js'

const SESSION = '99999999-8888-4777-8666-555555555555'
const OTHER = '11111111-2222-4333-8444-555555555555'

interface FakeRun {
  args: readonly string[]
  cwd: string | undefined
  aborted: boolean
  /** Ends the process with an exit code. */
  exit(code: number, stderr?: string): void
  /** Ends the process by a signal, as the abort does. */
  crash(error: Error): void
}

/** A process runner that records every `claude` process the harness starts and lets the test end each one. */
function fakeRunner(spawnError?: Error): { runner: ClaudeProcessRunner; runs: FakeRun[] } {
  const runs: FakeRun[] = []
  const runner: ClaudeProcessRunner = {
    spawn: (args, opts) => {
      if (spawnError !== undefined) throw spawnError
      let resolve!: (result: ClaudeRunResult) => void
      let reject!: (error: Error) => void
      const done = new Promise<ClaudeRunResult>((res, rej) => ((resolve = res), (reject = rej)))
      const run: FakeRun = {
        args,
        cwd: opts.cwd,
        aborted: false,
        exit: (code, stderr = '') => resolve({ exitCode: code, signal: null, stderr }),
        crash: (error) => reject(error),
      }
      runs.push(run)
      return {
        done,
        abort: () => {
          run.aborted = true
          resolve({ exitCode: null, signal: 'SIGINT', stderr: '' })
        },
      }
    },
  }
  return { runner, runs }
}

/** Lets the harness's promise chain reach its next `await` after a fake run ends. */
const settleTurns = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

describe('createClaudeCodeHarness: argv', () => {
  it('starts a session as claude -p <brief> with stream-json output, the caller session id, a model and the worktree as cwd', async () => {
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner })
    await harness.start({ sessionId: SESSION, title: 'Story 1', prompt: 'build it', cwd: '/work/tree', model: { id: 'sonnet', model: 'claude-sonnet-5-5' } })
    expect(runs).toHaveLength(1)
    expect(runs[0]?.args).toEqual(['-p', 'build it', '--output-format', 'stream-json', '--session-id', SESSION, '--permission-mode', 'bypassPermissions', '--model', 'claude-sonnet-5-5'])
    expect(runs[0]?.cwd).toBe('/work/tree')
  })

  it('uses the default model and permission mode of the options when the spec names none, and omits --model when neither exists', async () => {
    const withDefaults = fakeRunner()
    await createClaudeCodeHarness({ runner: withDefaults.runner, defaultModel: 'opus', permissionMode: 'acceptEdits' }).start({ sessionId: SESSION, title: 't', prompt: 'p' })
    expect(withDefaults.runs[0]?.args).toEqual(['-p', 'p', '--output-format', 'stream-json', '--session-id', SESSION, '--permission-mode', 'acceptEdits', '--model', 'opus'])
    expect(withDefaults.runs[0]?.cwd).toBeUndefined()

    const bare = fakeRunner()
    await createClaudeCodeHarness({ runner: bare.runner }).start({ sessionId: SESSION, title: 't', prompt: 'p' })
    expect(bare.runs[0]?.args).not.toContain('--model')
  })

  it('sends by resuming the session in the directory it started in, on the model it started with', async () => {
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p', cwd: '/work/tree', model: { id: 'sonnet', model: 'claude-sonnet-5-5' } })
    runs[0]?.exit(0)
    await settleTurns()
    await harness.send(SESSION, 'one more thing')
    await settleTurns()
    expect(runs).toHaveLength(2)
    expect(runs[1]?.args).toEqual(['-p', 'one more thing', '--resume', SESSION, '--output-format', 'stream-json', '--permission-mode', 'bypassPermissions', '--model', 'claude-sonnet-5-5'])
    expect(runs[1]?.cwd).toBe('/work/tree')
  })

  it('forwards an answer as a resumed message that names the request and each question', async () => {
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    runs[0]?.exit(0)
    await settleTurns()
    await harness.answer(SESSION, { requestId: 'req-1', answers: { q1: 'yes', q2: 'the second one' } })
    await settleTurns()
    const text = runs[1]?.args[1]
    expect(runs[1]?.args.slice(2, 4)).toEqual(['--resume', SESSION])
    expect(text).toContain('req-1')
    expect(text).toContain('q1: yes')
    expect(text).toContain('q2: the second one')
  })

  it('queues a message sent during a run and starts it when the run ends', async () => {
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    await harness.send(SESSION, 'queued')
    await settleTurns()
    expect(runs).toHaveLength(1)
    runs[0]?.exit(0)
    await settleTurns()
    expect(runs).toHaveLength(2)
    expect(runs[1]?.args[1]).toBe('queued')
  })
})

describe('createClaudeCodeHarness: interrupt and settle', () => {
  it('aborts the active run and reports true, then false once no run is active', async () => {
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    expect(await harness.interrupt(SESSION)).toBe(true)
    expect(runs[0]?.aborted).toBe(true)
    await settleTurns()
    expect(await harness.interrupt(SESSION)).toBe(false)
  })

  it('reports false for a session it never started', async () => {
    expect(await createClaudeCodeHarness({ runner: fakeRunner().runner }).interrupt(OTHER)).toBe(false)
  })

  it('does not report an interrupted run as a failure', async () => {
    const failures: ClaudeRunFailure[] = []
    const { runner } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner, onRunFailed: (failure) => void failures.push(failure) })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    await harness.interrupt(SESSION)
    await settleTurns()
    expect(failures).toEqual([])
  })

  it('settle aborts the active run, drops the queued messages and forgets the session', async () => {
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    await harness.send(SESSION, 'queued')
    await harness.settle(SESSION)
    await settleTurns()
    expect(runs).toHaveLength(1)
    expect(runs[0]?.aborted).toBe(true)
    expect(harness.openTarget(SESSION)).toBeNull()
    await expect(harness.send(SESSION, 'after settle')).rejects.toThrow(/unknown session/)
  })

  it('settle on an idle or unknown session resolves', async () => {
    const harness = createClaudeCodeHarness({ runner: fakeRunner().runner })
    await expect(harness.settle(OTHER)).resolves.toBeUndefined()
  })
})

describe('createClaudeCodeHarness: observe', () => {
  const clock = (): { now: () => Date; tick: () => void } => {
    let n = 0
    return { now: () => new Date(Date.UTC(2026, 11, 8, 12, 0, n)), tick: () => void (n += 1) }
  }

  it('reports a started session with its title, cwd, branch, first message and a running first run', async () => {
    const { runner } = fakeRunner()
    const { now } = clock()
    const harness = createClaudeCodeHarness({ runner, now })
    await harness.start({ sessionId: SESSION, title: 'Story 1', prompt: 'build it', cwd: '/work/tree', branch: 'story/1-x' })
    expect(await harness.observe?.()).toEqual([
      {
        id: SESSION, title: 'Story 1', cwd: '/work/tree', branch: 'story/1-x', createdAt: '2026-12-08T12:00:00.000Z', updatedAt: '2026-12-08T12:00:00.000Z', settledAt: null,
        runs: [{ runId: `${SESSION}:1`, ordinal: 1, status: 'running', requestedAt: '2026-12-08T12:00:00.000Z' }],
        messages: [{ id: `${SESSION}:m1`, role: 'user', text: 'build it', createdAt: '2026-12-08T12:00:00.000Z' }],
      },
    ])
  })

  it('records a queued turn, then completed, failed and interrupted turns, and tells onChange each time', async () => {
    const { runner, runs } = fakeRunner()
    const { now, tick } = clock()
    let changes = 0
    const harness = createClaudeCodeHarness({ runner, now, onChange: () => void (changes += 1) })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'one' })
    await harness.send(SESSION, 'two')
    await harness.send(SESSION, 'three')
    expect((await harness.observe?.())?.[0]?.runs.map((r) => r.status)).toEqual(['running', 'queued', 'queued'])
    const before = changes
    tick()
    runs[0]?.exit(0)
    await settleTurns()
    expect((await harness.observe?.())?.[0]?.runs.map((r) => r.status)).toEqual(['completed', 'running', 'queued'])
    expect(changes).toBeGreaterThan(before)
    runs[1]?.exit(1, 'boom\n')
    await settleTurns()
    expect((await harness.observe?.())?.[0]?.runs).toMatchObject([{ status: 'completed' }, { status: 'failed', error: 'boom' }, { status: 'running' }])
    await harness.interrupt(SESSION)
    await settleTurns()
    expect((await harness.observe?.())?.[0]?.runs[2]?.status).toBe('interrupted')
    expect((await harness.observe?.())?.[0]?.messages.map((m) => m.text)).toEqual(['one', 'two', 'three'])
  })

  it('keeps only the newest messages', async () => {
    const { runner } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner, now: clock().now })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'm0' })
    for (let i = 1; i <= 9; i += 1) await harness.send(SESSION, `m${i}`)
    const [session] = (await harness.observe?.()) ?? []
    expect(session?.messages.map((m) => m.text)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9'])
    expect(session?.runs).toHaveLength(10)
  })

  it('keeps a settled session with settledAt and its unstarted turns cancelled, and refuses a send to it', async () => {
    const { runner, runs } = fakeRunner()
    const { now, tick } = clock()
    const harness = createClaudeCodeHarness({ runner, now })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'one' })
    await harness.send(SESSION, 'two')
    tick()
    await harness.settle(SESSION)
    await settleTurns()
    expect(runs).toHaveLength(1)
    const [session] = (await harness.observe?.()) ?? []
    expect(session).toMatchObject({ id: SESSION, settledAt: '2026-12-08T12:00:01.000Z', runs: [{ status: 'interrupted' }, { status: 'cancelled' }] })
    await expect(harness.send(SESSION, 'late')).rejects.toThrow(/unknown session/)
  })

  it('forgets the oldest settled sessions beyond the 200 it keeps', async () => {
    const { runner } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner, now: clock().now })
    for (let i = 0; i < 205; i += 1) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      await harness.start({ sessionId: id, title: String(i), prompt: 'p' })
      await harness.settle(id)
    }
    const kept = (await harness.observe?.()) ?? []
    expect(kept).toHaveLength(200)
    expect(kept[0]?.title).toBe('5')
  })
})

describe('createClaudeCodeHarness: open target and models', () => {
  it('opens a started session with claude --resume in its worktree, and names no target for an unknown one', async () => {
    const harness = createClaudeCodeHarness({ runner: fakeRunner().runner })
    expect(harness.openTarget(SESSION)).toBeNull()
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p', cwd: '/work/tree' })
    expect(harness.openTarget(SESSION)).toEqual({ kind: 'command', argv: ['claude', '--resume', SESSION], cwd: '/work/tree' })
    await harness.start({ sessionId: OTHER, title: 't', prompt: 'p' })
    expect(harness.openTarget(OTHER)).toEqual({ kind: 'command', argv: ['claude', '--resume', OTHER] })
  })

  it('lists sonnet, opus and haiku as enabled anthropic models by default, and the configured list when given one', async () => {
    const defaults = await createClaudeCodeHarness({ runner: fakeRunner().runner }).listModels()
    expect(defaults.map((m) => m.id)).toEqual(['sonnet', 'opus', 'haiku'])
    expect(defaults.every((m) => m.provider === 'anthropic' && m.enabled)).toBe(true)
    const custom = [{ id: 'fable', label: 'Fable', provider: 'anthropic', enabled: false }]
    expect(await createClaudeCodeHarness({ runner: fakeRunner().runner, models: custom }).listModels()).toEqual(custom)
  })
})

describe('createClaudeCodeHarness: errors', () => {
  it('rejects a start whose session id is not a UUID, because claude --session-id takes only a UUID', async () => {
    const { runner, runs } = fakeRunner()
    await expect(createClaudeCodeHarness({ runner }).start({ sessionId: 'root-session', title: 't', prompt: 'p' })).rejects.toThrow(/UUID/)
    expect(runs).toEqual([])
  })

  it('rejects a start when the runner cannot spawn, and leaves no session behind', async () => {
    const harness = createClaudeCodeHarness({ runner: fakeRunner(new Error('spawn claude ENOENT')).runner })
    await expect(harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })).rejects.toThrow('spawn claude ENOENT')
    expect(harness.openTarget(SESSION)).toBeNull()
  })

  it('rejects a send or an answer to a session it never started', async () => {
    const harness = createClaudeCodeHarness({ runner: fakeRunner().runner })
    await expect(harness.send(OTHER, 'hi')).rejects.toThrow(/unknown session/)
    await expect(harness.answer(OTHER, { requestId: 'r', answers: {} })).rejects.toThrow(/unknown session/)
  })

  it('reports a run that exits non-zero with its stderr, and lets the next message start a new run', async () => {
    const failures: ClaudeRunFailure[] = []
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner, onRunFailed: (failure) => void failures.push(failure) })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    runs[0]?.exit(1, 'Error: session not found')
    await settleTurns()
    expect(failures).toEqual([{ sessionId: SESSION, exitCode: 1, signal: null, message: 'Error: session not found' }])
    await harness.send(SESSION, 'again')
    await settleTurns()
    expect(runs).toHaveLength(2)
  })

  it('reports a run whose process fails to start or crashes as a failure carrying the error message', async () => {
    const failures: ClaudeRunFailure[] = []
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner, onRunFailed: (failure) => void failures.push(failure) })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    runs[0]?.crash(new Error('spawn claude ENOENT'))
    await settleTurns()
    expect(failures).toEqual([{ sessionId: SESSION, exitCode: null, signal: null, message: 'spawn claude ENOENT' }])
  })

  it('does not report a run that exits zero', async () => {
    const failures: ClaudeRunFailure[] = []
    const { runner, runs } = fakeRunner()
    const harness = createClaudeCodeHarness({ runner, onRunFailed: (failure) => void failures.push(failure) })
    await harness.start({ sessionId: SESSION, title: 't', prompt: 'p' })
    runs[0]?.exit(0)
    await settleTurns()
    expect(failures).toEqual([])
  })
})

describe('createClaudeProcessRunner (a shell script stands in for the claude binary)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  /** An executable that writes its argv and cwd to `out`, writes `stderr` to stderr, and exits with `code`. */
  const script = (body: string): { command: string; out: string; dir: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-runner-'))
    dirs.push(dir)
    const command = join(dir, 'fake-claude')
    writeFileSync(command, `#!/bin/sh\n${body}\n`)
    chmodSync(command, 0o755)
    return { command, out: join(dir, 'out.txt'), dir }
  }

  it('runs the command with the harness argv in the given cwd and resolves its exit code', async () => {
    const fake = script(`printf '%s\\n' "$@" > "$OUT"; pwd -P >> "$OUT"; exit 0`)
    const cwd = mkdtempSync(join(tmpdir(), 'claude-runner-cwd-'))
    dirs.push(cwd)
    const runner = createClaudeProcessRunner({ command: fake.command, env: { OUT: fake.out, PATH: '/usr/bin:/bin' } })
    const result = await runner.spawn(['-p', 'hello world', '--session-id', SESSION], { cwd }).done
    expect(result).toMatchObject({ exitCode: 0, signal: null })
    const lines = readFileSync(fake.out, 'utf8').trimEnd().split('\n')
    expect(lines.slice(0, 3)).toEqual(['-p', 'hello world', '--session-id'])
    expect(lines[3]).toBe(SESSION)
    expect(lines[4]).toBe(realpathSync(cwd))
  })

  it('resolves a non-zero exit with the tail of stderr', async () => {
    const fake = script(`echo 'boom' >&2; exit 3`)
    const runner = createClaudeProcessRunner({ command: fake.command, env: { PATH: '/usr/bin:/bin' } })
    expect(await runner.spawn(['-p', 'x'], {}).done).toMatchObject({ exitCode: 3, stderr: expect.stringContaining('boom') })
  })

  it('rejects when the command does not exist', async () => {
    const runner = createClaudeProcessRunner({ command: join(tmpdir(), 'no-such-claude-binary'), env: { PATH: '/usr/bin:/bin' } })
    await expect(runner.spawn(['-p', 'x'], {}).done).rejects.toThrow(/ENOENT/)
  })

  it('abort sends SIGINT to the process', async () => {
    const fake = script(`trap 'exit 130' INT; echo ready > "$OUT"; while true; do sleep 0.05; done`)
    const runner = createClaudeProcessRunner({ command: fake.command, env: { OUT: fake.out, PATH: '/usr/bin:/bin' } })
    const run = runner.spawn(['-p', 'x'], {})
    for (let i = 0; i < 100; i += 1) {
      try {
        if (readFileSync(fake.out, 'utf8').includes('ready')) break
      } catch {
        // The script has not written its marker yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    run.abort()
    const result = await run.done
    expect(result.exitCode === 130 || result.signal === 'SIGINT').toBe(true)
  })
})

describe('docketship agent run --harness', () => {
  /** Runs `agentCli` until `deps.t3` is called, and returns the options it received; `deps.t3` then throws to stop the run. */
  async function harnessPassedTo(argv: string[], env: Record<string, string> = {}): Promise<{ options: unknown; exit: number | 'threw'; err: string[] }> {
    const err: string[] = []
    let options: unknown
    const deps: AgentCliDeps = {
      env: { DOCKETSHIP_HUB_TOKEN: 'token', ...env },
      hostname: () => 'host',
      out: () => undefined,
      err: (line) => void err.push(line),
      newId: () => 'id',
      now: () => new Date('2026-12-08T00:00:00.000Z'),
      untilStopped: () => new Promise<void>(() => {}),
      t3: async (_hub, passed) => {
        options = passed
        throw new Error('stop here')
      },
    }
    const exit = await agentCli(['run', '--hub', 'http://h:1', ...argv], deps).catch(() => 'threw' as const)
    return { options, exit, err }
  }

  it('defaults to the t3 harness', async () => {
    expect((await harnessPassedTo([])).options).toEqual({ harness: 't3' })
  })

  it('passes --harness claude-code to the T3 wiring', async () => {
    expect((await harnessPassedTo(['--harness', 'claude-code'])).options).toEqual({ harness: 'claude-code' })
  })

  it('reads DOCKETSHIP_HARNESS when the flag is absent, and lets the flag win', async () => {
    expect((await harnessPassedTo([], { DOCKETSHIP_HARNESS: 'claude-code' })).options).toEqual({ harness: 'claude-code' })
    expect((await harnessPassedTo(['--harness', 't3'], { DOCKETSHIP_HARNESS: 'claude-code' })).options).toEqual({ harness: 't3' })
  })

  it('exits 2 with the usage for an unknown harness or a flag with no value, before it reads T3', async () => {
    const unknown = await harnessPassedTo(['--harness', 'acp'])
    expect(unknown.exit).toBe(2)
    expect(unknown.options).toBeUndefined()
    expect(unknown.err.join('\n')).toContain('unknown harness acp')
    const missing = await harnessPassedTo(['--harness'])
    expect(missing.exit).toBe(2)
    expect(missing.err.join('\n')).toContain('--harness needs a value')
  })
})
