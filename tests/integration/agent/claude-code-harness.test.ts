// docketship#5573: `docketship agent run --harness claude-code` runs end to end with no T3 Code. The agent CLI is started with an injected fake `ClaudeProcessRunner` (no `claude` process,
// no T3 server, no T3 database) and a fake hub; the test drives launch, message, interrupt and settle as the hub's commands and reads the thread back from the agent's own snapshots and changes.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentLinkThread, AgentToHubMessage } from '@docketship/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { wsSocketFactory } from '../../../packages/agent/src/index.js'
import { agentCli, type AgentCliDeps } from '../../../packages/agent/src/cli.js'
import { createClaudeCodeBackend } from '../../../packages/agent/src/claude-code-backend.js'
import type { LaunchWorktrees } from '../../../packages/agent/src/index.js'
import type { ClaudeProcessRunner, ClaudeRunResult } from '../../../src/harness/claude-code/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { startFakeHub, type FakeHub } from './fake-hub.js'

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const THREAD = 'dk.c3Rvcnk6YWNtZS9hcHAjNQ.0001'

interface FakeRun {
  args: readonly string[]
  cwd: string | undefined
  aborted: boolean
  exit(code: number, stderr?: string): void
}

/** A `claude` stand-in: each spawn is one run that stays active until the test ends it or the harness aborts it. */
function fakeRunner(): { runner: ClaudeProcessRunner; runs: FakeRun[] } {
  const runs: FakeRun[] = []
  const runner: ClaudeProcessRunner = {
    spawn(args, opts) {
      let resolve!: (result: ClaudeRunResult) => void
      const done = new Promise<ClaudeRunResult>((res) => (resolve = res))
      const run: FakeRun = { args, cwd: opts.cwd, aborted: false, exit: (code, stderr = '') => resolve({ exitCode: code, signal: null, stderr }) }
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

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function startClaudeAgent(extra: { worktrees?: LaunchWorktrees } = {}) {
  const hub: FakeHub = await startFakeHub()
  const { runner, runs } = fakeRunner()
  const cwd = realTmpDir('claude-agent-cwd-')
  mkdirSync(join(cwd, 'tree'))
  let stop!: () => void
  const stopped = new Promise<void>((resolve) => (stop = resolve))
  let ids = 0
  const backendCalls: unknown[] = []
  const deps: AgentCliDeps = {
    // No DOCKETSHIP_TOKEN: the claude-code harness needs no T3 session token.
    env: { DOCKETSHIP_HUB_TOKEN: 'hub-token' },
    hostname: () => 'machine-1',
    out: () => undefined,
    err: () => undefined,
    newId: () => `boot-${(ids += 1)}`,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
    untilStopped: () => stopped,
    createSocket: () => wsSocketFactory,
    // 0: no timed poll, so every change the test reads reached the hub through the harness's own change signal.
    pollIntervalMs: 0,
    t3: async (_hub, options) => {
      backendCalls.push(options)
      return createClaudeCodeBackend({ runner, newId: () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, '0')}`, now: () => new Date('2026-12-08T12:00:00.000Z'), warn: () => undefined, ...(extra.worktrees === undefined ? {} : { worktrees: extra.worktrees }) })
    },
  }
  const exit = agentCli(['run', '--hub', hub.url, '--harness', 'claude-code'], deps)
  stops.push(async () => {
    stop()
    await exit
    await hub.close()
  })
  return { hub, runs, cwd: join(cwd, 'tree'), exit, stop, backendCalls }
}

type Hub = FakeHub
const threadIn = (message: AgentToHubMessage | undefined, id = THREAD): AgentLinkThread | undefined =>
  message !== undefined && (message.kind === 'snapshot' || message.kind === 'changes') ? message.threads.find((t) => t.threadId === id) : undefined

/** The first `changes` or `snapshot` message from index `from` on that carries the thread in a state `match` accepts. */
const threadWhere = async (hub: Hub, match: (t: AgentLinkThread) => boolean, from = 0): Promise<AgentLinkThread> => {
  const message = await hub.waitFor((m) => {
    const thread = threadIn(m)
    return thread !== undefined && match(thread)
  }, from)
  return threadIn(message) as AgentLinkThread
}

const replyTo = (hub: Hub, requestId: string) => hub.waitFor((m) => m.kind === 'reply' && m.requestId === requestId)

describe('agent run --harness claude-code', () => {
  it('names its command kinds in the hello and reports an empty snapshot with no T3', async () => {
    const { hub, backendCalls } = await startClaudeAgent()
    const hello = await hub.waitFor((m) => m.kind === 'hello')
    expect(hello).toMatchObject({ kind: 'hello', machineId: 'machine-1', t3EnvironmentId: null })
    const kinds = (hello as { commandKinds: string[] }).commandKinds
    expect(kinds).toEqual(expect.arrayContaining(['answer', 'stop-wakes']))
    // The hello names no command the claude-code backend cannot run.
    expect(kinds).not.toContain('check')
    expect(kinds).not.toContain('machine')
    expect(await hub.waitFor((m) => m.kind === 'snapshot')).toMatchObject({ kind: 'snapshot', threads: [] })
    expect(backendCalls).toEqual([{ harness: 'claude-code' }])
  })

  it('launches a session as one claude -p process in the worktree, under the hub\'s thread id, and reports it as a running thread', async () => {
    const { hub, runs, cwd } = await startClaudeAgent()
    await hub.waitFor((m) => m.kind === 'snapshot')
    hub.send({ v: 1, kind: 'launch', requestId: 'req-launch', threadId: THREAD, title: 'Story 5', brief: 'build story 5', modelSelection: { instanceId: 'claudeAgent', model: 'sonnet' }, worktree: { strategy: 'existing', path: cwd }, launch: { subjectKey: 'story:acme/app#5', kind: 'start' } })
    const reply = await replyTo(hub, 'req-launch')
    expect(reply).toMatchObject({ kind: 'reply', ok: true, result: { threadId: THREAD, launch: { threadId: THREAD, subjectKey: 'story:acme/app#5', kind: 'start', step: 'thread' } } })
    expect(runs).toHaveLength(1)
    const args = runs[0]?.args ?? []
    expect(args.slice(0, 2)).toEqual(['-p', 'build story 5'])
    expect(args[args.indexOf('--session-id') + 1]).toMatch(SESSION_UUID)
    expect(args[args.indexOf('--model') + 1]).toBe('sonnet')
    expect(runs[0]?.cwd).toBe(cwd)
    const thread = await threadWhere(hub, (t) => t.runs.some((r) => r.status === 'running'))
    expect(thread).toMatchObject({ threadId: THREAD, title: 'Story 5', worktreePath: cwd, settledAt: null, archivedAt: null, deletedAt: null, parentThreadId: null })
    expect(thread.messages).toMatchObject([{ role: 'user', text: 'build story 5', streaming: false }])
    expect(thread.runs).toMatchObject([{ status: 'running', ordinal: 1 }])
  })

  it('observes a finished run as completed, a failed run with its stderr, and sends a message as the next resumed turn', async () => {
    const { hub, runs, cwd } = await startClaudeAgent()
    await hub.waitFor((m) => m.kind === 'snapshot')
    hub.send({ v: 1, kind: 'launch', requestId: 'req-launch', threadId: THREAD, title: 'Story 5', brief: 'first', worktree: { strategy: 'existing', path: cwd }, modelSelection: { instanceId: 'claudeAgent', model: 'sonnet' } })
    await replyTo(hub, 'req-launch')
    hub.send({ v: 1, kind: 'message', requestId: 'req-msg', threadId: THREAD, text: 'second' })
    expect(await replyTo(hub, 'req-msg')).toMatchObject({ ok: true })
    // The message queues behind the running first turn.
    expect(runs).toHaveLength(1)
    const queued = await threadWhere(hub, (t) => t.runs.some((r) => r.status === 'queued'))
    expect(queued.runs).toMatchObject([{ status: 'running', ordinal: 1 }, { status: 'queued', ordinal: 2 }])
    expect(queued.messages.map((m) => m.text)).toEqual(['first', 'second'])
    runs[0]?.exit(0)
    await threadWhere(hub, (t) => t.runs.length === 2 && t.runs[0]?.status === 'completed' && t.runs[1]?.status === 'running')
    expect(runs).toHaveLength(2)
    const resumed = runs[1]?.args ?? []
    expect(resumed.slice(0, 2)).toEqual(['-p', 'second'])
    expect(resumed[resumed.indexOf('--resume') + 1]).toBe(runs[0]?.args[(runs[0]?.args.indexOf('--session-id') ?? 0) + 1])
    runs[1]?.exit(1, 'Error: session not found')
    const failed = await threadWhere(hub, (t) => t.runs[1]?.status === 'failed')
    expect(failed.runs[1]).toMatchObject({ status: 'failed', error: expect.stringContaining('session not found') })
  })

  it('interrupts the running turn, replies conflict when no turn is running, and reports the turn as interrupted', async () => {
    const { hub, runs, cwd } = await startClaudeAgent()
    await hub.waitFor((m) => m.kind === 'snapshot')
    hub.send({ v: 1, kind: 'launch', requestId: 'req-launch', threadId: THREAD, title: 'Story 5', brief: 'first', worktree: { strategy: 'existing', path: cwd }, modelSelection: { instanceId: 'claudeAgent', model: 'sonnet' } })
    await replyTo(hub, 'req-launch')
    await threadWhere(hub, (t) => t.runs.some((r) => r.status === 'running'))
    hub.send({ v: 1, kind: 'interrupt', requestId: 'req-int', threadId: THREAD })
    expect(await replyTo(hub, 'req-int')).toMatchObject({ ok: true })
    expect(runs[0]?.aborted).toBe(true)
    const interrupted = await threadWhere(hub, (t) => t.runs[0]?.status === 'interrupted')
    expect(interrupted.runs).toMatchObject([{ status: 'interrupted' }])
    hub.send({ v: 1, kind: 'interrupt', requestId: 'req-int-2', threadId: THREAD })
    expect(await replyTo(hub, 'req-int-2')).toMatchObject({ ok: false, error: { code: 'conflict' } })
  })

  it('settles the session: the thread carries settledAt and the harness runs no further turn', async () => {
    const { hub, runs, cwd } = await startClaudeAgent()
    await hub.waitFor((m) => m.kind === 'snapshot')
    hub.send({ v: 1, kind: 'launch', requestId: 'req-launch', threadId: THREAD, title: 'Story 5', brief: 'first', worktree: { strategy: 'existing', path: cwd }, modelSelection: { instanceId: 'claudeAgent', model: 'sonnet' } })
    await replyTo(hub, 'req-launch')
    hub.send({ v: 1, kind: 'settle', requestId: 'req-settle', threadId: THREAD })
    expect(await replyTo(hub, 'req-settle')).toMatchObject({ ok: true })
    const settled = await threadWhere(hub, (t) => t.settledAt !== null)
    expect(settled.settledAt).toBe('2026-12-08T12:00:00.000Z')
    expect(runs).toHaveLength(1)
    expect(runs[0]?.aborted).toBe(true)
    // A message to a settled session fails; the agent names the thread it holds no session for.
    hub.send({ v: 1, kind: 'message', requestId: 'req-late', threadId: THREAD, text: 'too late' })
    expect(await replyTo(hub, 'req-late')).toMatchObject({ ok: false })
    expect(runs).toHaveLength(1)
  })

  it('prepares the worktree on this machine for a launch with worktree.prepare, and starts claude in it on the new branch', async () => {
    const checkout = realTmpDir('claude-agent-checkout-')
    git(checkout, 'init', '-q', '-b', 'main')
    writeFileSync(join(checkout, 'README.md'), 'hello\n')
    git(checkout, 'add', '.')
    git(checkout, 'commit', '-q', '-m', 'seed')
    const { hub, runs } = await startClaudeAgent({ worktrees: { git: nodeGitRunner(), checkoutFor: (repo) => (repo === 'acme/app' ? checkout : undefined), stateDir: realTmpDir('claude-agent-state-'), now: () => '2026-12-08T12:00:00.000Z' } })
    await hub.waitFor((m) => m.kind === 'snapshot')
    hub.send({ v: 1, kind: 'launch', requestId: 'req-prep', threadId: THREAD, title: 'Story 5', brief: 'build story 5', modelSelection: { instanceId: 'claudeAgent', model: 'sonnet' }, worktree: { strategy: 'new', baseBranch: 'main', branch: 'story/5-story-5', prepare: { repo: 'acme/app', id: '5', title: 'Story 5', branchPrefix: 'story' } }, launch: { subjectKey: 'story:acme/app#5', kind: 'start' } })
    const reply = await replyTo(hub, 'req-prep')
    expect(reply).toMatchObject({ ok: true, result: { threadId: THREAD, launch: { branch: expect.stringMatching(/^story\//) } } })
    const cwd = runs[0]?.cwd ?? ''
    expect(cwd.startsWith(join(checkout, '.worktrees'))).toBe(true)
    expect(existsSync(cwd)).toBe(true)
    expect(git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toMatch(/^story\//)
    const thread = await threadWhere(hub, (t) => t.worktreePath === cwd)
    expect(thread.branch).toBe(git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').trim())
  })

  it('fails a launch with worktree.prepare when the agent has no registry, and starts no process', async () => {
    const { hub, runs } = await startClaudeAgent()
    await hub.waitFor((m) => m.kind === 'snapshot')
    hub.send({ v: 1, kind: 'launch', requestId: 'req-nope', threadId: THREAD, title: 'Story 5', brief: 'b', modelSelection: { instanceId: 'claudeAgent', model: 'sonnet' }, worktree: { strategy: 'new', prepare: { repo: 'acme/app', id: '5', title: 'Story 5', branchPrefix: 'story' } } })
    expect(await replyTo(hub, 'req-nope')).toMatchObject({ ok: false, error: { code: 'invalid' } })
    expect(runs).toHaveLength(0)
  })

  it('fails a command for a thread the agent holds no session for with not-found, and exits 0 when stopped', async () => {
    const { hub, exit, stop } = await startClaudeAgent()
    await hub.waitFor((m) => m.kind === 'snapshot')
    hub.send({ v: 1, kind: 'settle', requestId: 'req-none', threadId: 'dk.nobody' })
    expect(await replyTo(hub, 'req-none')).toMatchObject({ ok: false, error: { code: 'not-found' } })
    stop()
    expect(await exit).toBe(0)
  })
})
