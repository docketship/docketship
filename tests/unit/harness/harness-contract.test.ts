import { describe, expect, it } from 'vitest'
import { createClaudeCodeHarness, type ClaudeProcessRunner, type ClaudeRunResult } from '../../../src/harness/claude-code/index.js'
import { createT3Harness, type T3HarnessClient } from '../../../src/harness/t3/index.js'
import type { HarnessLaunchSpec, SessionHarness } from '../../../src/harness/types.js'

const ENV_ID = '11111111-2222-4333-8444-555555555555'
const SESSION = '99999999-8888-4777-8666-555555555555'

interface Rig {
  harness: SessionHarness
  /** What the harness did to its backend, in order: `<verb> <session>`. */
  calls: string[]
  /** Makes `interrupt` find a running run. */
  running(sessionId: string): void
}

/** A fake T3 client that records the calls the adapter makes and holds one thread's run state. */
function t3Rig(environmentId: string | null = ENV_ID): Rig {
  const calls: string[] = []
  const threads: { id: string; latestRunId: string | null; status: string }[] = []
  let n = 0
  const client: T3HarnessClient = {
    launchThread: async (input) => {
      calls.push(`start ${input.threadId}`)
      return { threadId: input.threadId }
    },
    dispatchMessage: async (input) => {
      calls.push(`send ${input.threadId}`)
      return { sequence: 1 }
    },
    settleThread: async (input) => {
      calls.push(`settle ${input.threadId}`)
      return { sequence: 2 }
    },
    interruptRun: async (input) => {
      calls.push(`interrupt ${input.threadId}`)
      return { sequence: 3 }
    },
    respondRuntimeRequest: async (input) => {
      calls.push(`answer ${input.threadId} ${input.requestId}`)
      return { sequence: 4 }
    },
    threadShell: async () => ({ threads: threads.map((t) => ({ createdAt: '', updatedAt: '', ...t })) }),
    serverConfigUsage: async () => ({ providers: [{ instanceId: 'claudeAgent', driver: 'claudeAgent', displayName: 'Claude', enabled: true }, { instanceId: 'codex', driver: 'codex', enabled: false }] }),
  }
  const harness = createT3Harness({
    client,
    newId: () => `id-${++n}`,
    environmentId: () => environmentId,
    projectIdFor: async () => 'project-1',
    defaultModel: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
  })
  return { harness, calls, running: (id) => void threads.push({ id, latestRunId: 'run-1', status: 'running' }) }
}

/** A process runner whose runs stay active until the test ends them: `claude -p` runs hold the session's turn until they exit. */
function neverExitingRunner(): ClaudeProcessRunner {
  return { spawn: () => ({ done: new Promise<ClaudeRunResult>(() => {}), abort: () => {} }) }
}

/**
 * The real `createClaudeCodeHarness` over a fake process runner. `calls` records each harness verb the caller made (an `interrupt` only when it stopped a run),
 * because Claude Code has no per-verb backend call to record: a start, a send and an answer are each one `claude` process.
 */
function claudeCodeRig(): Rig {
  const calls: string[] = []
  const inner = createClaudeCodeHarness({ runner: neverExitingRunner() })
  const harness: SessionHarness = {
    kind: inner.kind,
    listModels: () => inner.listModels(),
    start: async (spec) => (calls.push(`start ${spec.sessionId}`), inner.start(spec)),
    send: async (id, text) => (calls.push(`send ${id}`), inner.send(id, text)),
    interrupt: async (id) => {
      const stopped = await inner.interrupt(id)
      if (stopped) calls.push(`interrupt ${id}`)
      return stopped
    },
    answer: async (id, answer) => (calls.push(`answer ${id} ${answer.requestId}`), inner.answer(id, answer)),
    settle: async (id) => (calls.push(`settle ${id}`), inner.settle(id)),
    openTarget: (id) => inner.openTarget(id),
  }
  // A run is active once the session has started; the contract's `interrupt` test needs one without logging the start.
  return { harness, calls, running: (id) => void inner.start({ ...SPEC, sessionId: id }) }
}

const SPEC: HarnessLaunchSpec = { sessionId: SESSION, title: 'Story 1', prompt: 'build it', cwd: '/work/tree', branch: 'story/1-x' }

/** The contract every `SessionHarness` meets. */
function contract(name: string, make: () => Rig, expectedKind: string): void {
  describe(`SessionHarness contract: ${name}`, () => {
    it('names its kind and lists models with an id, a label, a provider and an enabled flag', async () => {
      const { harness } = make()
      expect(harness.kind).toBe(expectedKind)
      const models = await harness.listModels()
      expect(models.length).toBeGreaterThan(0)
      for (const model of models) expect(model).toEqual({ id: expect.any(String), label: expect.any(String), provider: expect.any(String), enabled: expect.any(Boolean) })
    })

    it('starts a session under the id the caller gave and reports it running', async () => {
      const { harness, calls } = make()
      expect(await harness.start(SPEC)).toEqual({ id: SESSION, status: 'running' })
      expect(calls).toEqual([`start ${SESSION}`])
    })

    it('sends, answers and settles against the session id', async () => {
      const { harness, calls } = make()
      await harness.start(SPEC)
      await harness.send(SESSION, 'one more thing')
      await harness.answer(SESSION, { requestId: 'req-1', answers: { q1: 'yes' } })
      await harness.settle(SESSION)
      expect(calls).toEqual([`start ${SESSION}`, `send ${SESSION}`, `answer ${SESSION} req-1`, `settle ${SESSION}`])
    })

    it('interrupts a running session and reports false for one with no run', async () => {
      const { harness, calls, running } = make()
      expect(await harness.interrupt(SESSION)).toBe(false)
      running(SESSION)
      expect(await harness.interrupt(SESSION)).toBe(true)
      expect(calls).toEqual([`interrupt ${SESSION}`])
    })

    it('names an open target of one of the three kinds', async () => {
      const { harness } = make()
      await harness.start(SPEC)
      const target = harness.openTarget(SESSION)
      expect(target).not.toBeNull()
      expect(['url', 'command', 'uri']).toContain(target?.kind)
    })
  })
}

contract('createT3Harness over a fake T3Client', () => t3Rig(), 't3')
contract('createClaudeCodeHarness over a fake process runner', claudeCodeRig, 'claude-code')

describe('createT3Harness', () => {
  it('maps the session to a t3code link', async () => {
    expect(t3Rig().harness.openTarget(SESSION)).toEqual({ kind: 'uri', uri: `t3code://threads/${ENV_ID}/${SESSION}` })
  })

  it('returns no target while T3 has not reported its environment id', () => {
    expect(t3Rig(null).harness.openTarget(SESSION)).toBeNull()
  })

  it('lists T3 provider instances as models and defaults enabled to true', async () => {
    expect(await t3Rig().harness.listModels()).toEqual([
      { id: 'claudeAgent', label: 'Claude', provider: 'claudeAgent', enabled: true },
      { id: 'codex', label: 'codex', provider: 'codex', enabled: false },
    ])
  })

  it('launches into an existing worktree when the spec names a directory and a branch, and at the project root otherwise', async () => {
    const launches: unknown[] = []
    const harness = createT3Harness({
      client: { launchThread: async (input) => (launches.push(input), { threadId: input.threadId }), dispatchMessage: async () => ({ sequence: 1 }), settleThread: async () => ({ sequence: 1 }) },
      newId: () => 'id',
      environmentId: () => ENV_ID,
      projectIdFor: async () => 'project-1',
      defaultModel: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
    })
    await harness.start(SPEC)
    await harness.start({ sessionId: 'root-session', title: 't', prompt: 'p' })
    expect(launches[0]).toMatchObject({ worktreePath: '/work/tree', branch: 'story/1-x', projectId: 'project-1', modelSelection: { instanceId: 'claudeAgent' }, runtimeMode: 'full-access', text: 'build it' })
    expect(launches[1]).not.toHaveProperty('worktreePath')
  })

  it('does not interrupt a thread whose latest run is finished', async () => {
    const calls: string[] = []
    const harness = createT3Harness({
      client: {
        launchThread: async (input) => ({ threadId: input.threadId }),
        dispatchMessage: async () => ({ sequence: 1 }),
        settleThread: async () => ({ sequence: 1 }),
        interruptRun: async () => (calls.push('interrupt'), { sequence: 1 }),
        threadShell: async () => ({ threads: [{ id: SESSION, createdAt: '', updatedAt: '', latestRunId: 'run-9', status: 'completed' }] }),
      },
      newId: () => 'id',
      environmentId: () => ENV_ID,
      projectIdFor: async () => 'p',
      defaultModel: { instanceId: 'a', model: 'b' },
    })
    expect(await harness.interrupt(SESSION)).toBe(false)
    expect(calls).toEqual([])
  })
})
