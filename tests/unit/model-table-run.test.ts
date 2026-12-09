// #1098: the nightly contract run settles one scratch story on every cell of DEFAULT_TABLE. This file tests the runner
// (tests/helpers/model-table-run.ts) against a scripted T3Client; tests/contract/model-table.contract.test.ts runs the same
// runner against a live T3.
import { describe, expect, it } from 'vitest'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'
import type { SelectedModel } from '../../src/model-select/types.js'
import type { T3Client } from '../../src/t3/client.js'
import { fakeT3 } from '../helpers/fakes/t3.js'
import { cellLine, runCell, tableCells, type CellResult } from '../helpers/model-table-run.js'

const BANNER = 'YOU CAN SETTLE THIS ISSUE NOW.'
const SELECTION: SelectedModel = DEFAULT_TABLE.menial.claude

interface Script {
  /** What the thread's newest assistant message says once the run ends; null means the thread never replies. */
  reply: string | null
  /** The settle command is accepted but T3 never stamps settledAt. */
  settleIgnored?: true
  launchFails?: true
  /** The thread's `status` in T3's shell; defaults to idle. */
  status?: string
  /** A runtime request the thread waits on. */
  pending?: { id: string; kind: string; createdAt: string }
  /** The role of the newest visible message; defaults to assistant. */
  role?: string
}

function scripted(script: Script) {
  const launched: Array<{ modelSelection: SelectedModel; text: string }> = []
  const settled: string[] = []
  let settledAt: string | null = null
  const t3 = fakeT3({
    launchThread: async (input) => {
      if (script.launchFails) throw new Error('T3 rejected the launch')
      launched.push({ modelSelection: input.modelSelection, text: input.text })
      return { threadId: input.threadId }
    },
    threadShell: async () => ({
      threads:
        launched.length === 0
          ? []
          : [
              {
                id: 'thread-1',
                createdAt: '2026-10-31T00:00:00.000Z',
                updatedAt: '2026-10-31T00:00:00.000Z',
                status: script.status ?? 'idle',
                settledAt,
                pendingRuntimeRequest: script.pending ?? null,
                latestVisibleMessage: script.reply === null ? null : { id: 'm1', role: script.role ?? 'assistant', text: script.reply, updatedAt: '2026-10-31T00:00:00.000Z' },
              },
            ],
    }),
    settleThread: async (input) => {
      settled.push(input.threadId)
      if (script.settleIgnored === undefined) settledAt = '2026-10-31T00:00:05.000Z'
      return { sequence: 1 }
    },
    deleteThread: async () => ({ sequence: 2 }),
  }).t3
  return { t3, launched, settled }
}

let clock = 0
const deps = (t3: T3Client) => ({
  t3,
  projectId: 'project-1',
  newId: (() => { let n = 0; return () => (n += 1) === 1 ? 'thread-1' : `id-${n}` })(),
  now: () => clock,
  sleep: async (ms: number) => { clock += ms },
  timeoutMs: 60_000,
  pollMs: 1_000,
})

describe('the eight cells of DEFAULT_TABLE (#1098, #5100)', () => {
  it('lists each row on both lanes', () => {
    expect(tableCells().map(([label]) => label)).toEqual(['menial/claude', 'menial/openrouter', 'daily-coding/claude', 'daily-coding/openrouter', 'daily-general/claude', 'daily-general/openrouter', 'deep/claude', 'deep/openrouter'])
    expect(tableCells().map(([, selection]) => selection)).toEqual([
      DEFAULT_TABLE.menial.claude, DEFAULT_TABLE.menial.openrouter,
      DEFAULT_TABLE['daily-coding'].claude, DEFAULT_TABLE['daily-coding'].openrouter,
      DEFAULT_TABLE['daily-general'].claude, DEFAULT_TABLE['daily-general'].openrouter,
      DEFAULT_TABLE.deep.claude, DEFAULT_TABLE.deep.openrouter,
    ])
  })
})

describe('runCell', () => {
  it('starts the thread on the cell\'s own model, reads the banner and settles it', async () => {
    clock = 0
    const s = scripted({ reply: `Probe done.\n${BANNER}` })
    const result = await runCell(deps(s.t3), 'menial/claude', SELECTION)
    expect(s.launched).toHaveLength(1)
    expect(s.launched[0]?.modelSelection).toEqual(SELECTION)
    expect(s.launched[0]?.text).toContain(BANNER)
    expect(s.settled).toEqual(['thread-1'])
    expect(result).toMatchObject({ cell: 'menial/claude', started: true, reported: true, settled: true })
  })

  it('reads the banner from the thread detail when the shell row holds no message (T3 337c5858 sets latestVisibleMessage to null)', async () => {
    clock = 0
    const s = scripted({ reply: null, status: 'completed' })
    const read: string[] = []
    const result = await runCell({ ...deps(s.t3), assistantText: async (threadId) => { read.push(threadId); return BANNER } }, 'menial/claude', SELECTION)
    expect(read.length).toBeGreaterThan(0)
    expect(result).toMatchObject({ started: true, reported: true, settled: true })
    expect(s.settled).toEqual(['thread-1'])
  })

  it('does not report a detail whose assistant text lacks the banner', async () => {
    clock = 0
    const s = scripted({ reply: null, status: 'completed' })
    const result = await runCell({ ...deps(s.t3), assistantText: async () => 'Not logged in.' }, 'menial/claude', SELECTION)
    expect(result).toMatchObject({ started: true, reported: false, settled: false })
    expect(s.settled).toEqual([])
  })

  it('reports a thread that never replies as started and not reported, without settling it', async () => {
    clock = 0
    const s = scripted({ reply: null })
    const result = await runCell(deps(s.t3), 'deep/openrouter', DEFAULT_TABLE.deep.openrouter)
    expect(result).toMatchObject({ started: true, reported: false, settled: false })
    expect(result.failure).toContain('no ending')
    expect(s.settled).toEqual([])
  })

  it('names the thread status, its pending request and its last message when a cell times out', async () => {
    clock = 0
    const pending = { id: 'req-1', kind: 'command_execution_approval', createdAt: '2026-10-31T00:00:00.000Z' }
    const s = scripted({ reply: 'Not logged in. Run /login.', role: 'assistant', status: 'error', pending })
    const result = await runCell(deps(s.t3), 'menial/claude', SELECTION)
    expect(result.failure).toContain('no ending in 60s')
    expect(result.failure).toContain('thread status=error')
    expect(result.failure).toContain('waiting on command_execution_approval')
    expect(result.failure).toContain('last assistant message: Not logged in. Run /login.')
  })

  it('appends the thread detail to a timed-out cell\'s failure', async () => {
    clock = 0
    const s = scripted({ reply: null, status: 'completed' })
    const read: string[] = []
    const result = await runCell({ ...deps(s.t3), detail: async (threadId) => { read.push(threadId); return 'detail messages=1; user: probe' } }, 'menial/claude', SELECTION)
    expect(read).toEqual(['thread-1'])
    expect(result.failure).toContain('thread status=completed, no visible message; detail messages=1; user: probe')
  })

  it('says the thread never appeared when T3 lists no thread at the timeout', async () => {
    clock = 0
    const s = scripted({ reply: null })
    s.launched.length = 0
    const t3 = fakeT3({ launchThread: async (input) => ({ threadId: input.threadId }), threadShell: async () => ({ threads: [] }), deleteThread: async () => ({ sequence: 2 }) }).t3
    const result = await runCell(deps(t3), 'menial/claude', SELECTION)
    expect(result.failure).toContain('T3 lists no such thread')
  })

  it('cuts a long last message to 200 characters', async () => {
    clock = 0
    const s = scripted({ reply: 'x'.repeat(500) })
    const result = await runCell(deps(s.t3), 'menial/claude', SELECTION)
    expect(result.failure).toContain(`last assistant message: ${'x'.repeat(200)}`)
    expect(result.failure).not.toContain('x'.repeat(201))
  })

  it('reports a reply with no banner as not reported', async () => {
    clock = 0
    const s = scripted({ reply: 'I think that is all.' })
    expect(await runCell(deps(s.t3), 'daily/claude', SELECTION)).toMatchObject({ started: true, reported: false, settled: false })
  })

  // Run 43210420139 (2026-11-12): deep/openrouter printed the banner while T3 still held the run at `running`, and T3 answered
  // the settle command with "Thread ... is still running. Stop it before settling."
  it('waits for the thread\'s run to stop before it settles (run 43210420139)', async () => {
    clock = 0
    const statuses = ['running', 'running', 'completed']
    let reads = 0
    const settledWhile: string[] = []
    const t3 = fakeT3({
      launchThread: async (input) => ({ threadId: input.threadId }),
      threadShell: async () => {
        const status = statuses[Math.min(reads, statuses.length - 1)] ?? 'completed'
        reads += 1
        return { threads: [{ id: 'thread-1', createdAt: '2026-10-31T00:00:00.000Z', updatedAt: '2026-10-31T00:00:00.000Z', status, settledAt: settledWhile.length > 0 ? '2026-10-31T00:00:05.000Z' : null, pendingRuntimeRequest: null, latestVisibleMessage: { id: 'm1', role: 'assistant', text: BANNER, updatedAt: '2026-10-31T00:00:00.000Z' } }] }
      },
      settleThread: async () => {
        settledWhile.push(statuses[Math.min(reads - 1, statuses.length - 1)] ?? 'completed')
        return { sequence: 1 }
      },
      deleteThread: async () => ({ sequence: 2 }),
    }).t3
    const result = await runCell(deps(t3), 'deep/openrouter', DEFAULT_TABLE.deep.openrouter)
    expect(settledWhile).toEqual(['completed'])
    expect(result).toMatchObject({ started: true, reported: true, settled: true })
  })

  it('names the live status and sends no settle command when the run never stops', async () => {
    clock = 0
    const s = scripted({ reply: BANNER, status: 'running' })
    const result = await runCell(deps(s.t3), 'deep/openrouter', DEFAULT_TABLE.deep.openrouter)
    expect(s.settled).toEqual([])
    expect(result).toMatchObject({ started: true, reported: true, settled: false })
    expect(result.failure).toContain('run still running')
  })

  it('reports a settle command T3 never stamps as reported and not settled', async () => {
    clock = 0
    const s = scripted({ reply: BANNER, settleIgnored: true })
    const result = await runCell(deps(s.t3), 'daily-coding/openrouter', DEFAULT_TABLE['daily-coding'].openrouter)
    expect(result).toMatchObject({ started: true, reported: true, settled: false })
    expect(result.failure).toContain('settledAt')
  })

  it('returns a failed launch as a result instead of throwing, so the other cells still run', async () => {
    clock = 0
    const s = scripted({ reply: null, launchFails: true })
    const result = await runCell(deps(s.t3), 'menial/openrouter', DEFAULT_TABLE.menial.openrouter)
    expect(result).toMatchObject({ started: false, reported: false, settled: false })
    expect(result.failure).toContain('T3 rejected the launch')
  })
})

describe('cellLine', () => {
  it('prints one line per cell with the model and each step', () => {
    const result: CellResult = { cell: 'menial/claude', model: 'claudeAgent/claude-sonnet-5-5', started: true, reported: true, settled: true, seconds: 42 }
    expect(cellLine(result)).toBe('model-table menial/claude claudeAgent/claude-sonnet-5-5 started=yes reported=yes settled=yes 42s')
  })

  it('appends the failure to a failed cell\'s line', () => {
    const result: CellResult = { cell: 'deep/openrouter', model: 'opencode/openrouter/xiaomi/mimo-v2.6-pro', started: true, reported: false, settled: false, seconds: 60, failure: 'no ending in 60s' }
    expect(cellLine(result)).toBe('model-table deep/openrouter opencode/openrouter/xiaomi/mimo-v2.6-pro started=yes reported=no settled=no 60s: no ending in 60s')
  })
})
