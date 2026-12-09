// docketship#2273: which T3 thread bound to a worktree blocks a `launch` with `worktree.prepare`, and what the agent keeps when T3 refuses the launch. Ported from the bridge's
// start-worktree tests (an archived thread, a settled thread, a subagent of a settled parent, and a failed launchThread). Git runs in temp dirs; T3 is a fake client.
// A live thread on the worktree is the agent's `conflict` (tests/integration/agent/launch-worktree.test.ts); the hub answers a Start on a row that holds one with 409 (row admission).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import type { HubToAgentMessage } from '@docketship/contracts'
import { describe, expect, it } from 'vitest'
import { T3Error } from '../../../src/t3/errors.js'
import { CommandError, createT3Commands } from '../../../packages/agent/src/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'

const NOW = '2026-11-06T12:00:00.000Z'
const REPO = 'acme/app'
const SUBJECT = 'story:acme/app#7'
const THREAD_ID = `dk.${Buffer.from(SUBJECT).toString('base64url')}.0001`
const WORKTREE = '7-story-7'

type Launch = Extract<HubToAgentMessage, { kind: 'launch' }>
const launchOf = (requestId: string): Launch =>
  ({
    v: 1, kind: 'launch', requestId, threadId: THREAD_ID, title: 'Story 7', brief: 'do story 7', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
    worktree: { strategy: 'new', baseBranch: 'main', branch: 'story/7-story-7', prepare: { repo: REPO, id: '7', title: 'Story 7', branchPrefix: 'story' } },
    launch: { subjectKey: SUBJECT, kind: 'start' },
  }) as Launch

interface ListedThread { id: string; projectId: string; worktreePath: string; branch: string | null; archivedAt: string | null; settledAt: string | null; lineage?: { relationshipToParent: string | null; parentThreadId: string | null } | null }

function setup(options: { listed?: (worktree: string) => ListedThread[]; launchFails?: boolean; rejects?: boolean; timesOut?: boolean } = {}) {
  const checkout = realTmpDir('agent-live-checkout-')
  const stateDir = realTmpDir('agent-live-state-')
  git(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'README.md'), 'hello\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-q', '-m', 'seed')
  const { client: base, calls } = fakeClient('thr-from-t3')
  const worktree = join(checkout, '.worktrees', WORKTREE)
  let listing = false
  const client = {
    ...base,
    shell: async () => ({ projects: [{ id: 'proj-local', workspaceRoot: checkout }], threads: listing ? (options.listed?.(worktree) ?? []) : [] }),
    launchThread: async (input: Parameters<typeof base.launchThread>[0]) => {
      if (options.launchFails === true) throw new Error('T3 RPC call failed: 500 boom')
      if (options.rejects === true) throw new T3Error('T3 RPC call failed: 500 boom', { outcome: 'rejected' })
      // `run` in src/t3/rpc.ts throws this on `RpcTimeout`: T3 may have accepted the command, so the error carries no outcome.
      if (options.timesOut === true) throw new T3Error('T3 RPC call to http://127.0.0.1:3773 failed: no answer within 30000 ms', { cause: { _tag: 'RpcTimeout' } })
      return base.launchThread(input)
    },
  } as unknown as Parameters<typeof createT3Commands>[0]['client']
  const commands = createT3Commands({
    client, newId: (() => { let n = 0; return () => `generated-id-${++n}` })(), openThread: async () => {}, environmentId: () => null, warn: () => {},
    worktrees: { git: nodeGitRunner(), checkoutFor: (repo) => (repo === REPO ? checkout : undefined), stateDir, now: () => NOW },
  } as Parameters<typeof createT3Commands>[0])
  return { checkout, worktree, calls, commands, known: new Map(), startListing: () => void (listing = true) }
}

/** The first launch makes the worktree. T3 then lists `listed` bound to it, and the worktree is detached as a settled thread leaves it. */
async function launchTwice(listed: (worktree: string) => ListedThread[]) {
  const t = setup({ listed })
  await t.commands.run(launchOf('req-1'), t.known)
  git(t.worktree, 'checkout', '-q', '--detach')
  t.startListing()
  const second = await t.commands.run(launchOf('req-2'), t.known)
  return { t, second }
}

const thread = (over: Partial<ListedThread> & { worktree: string }): ListedThread => ({ id: 'thr-old', projectId: 'proj-local', branch: null, archivedAt: null, settledAt: null, ...over, worktreePath: over.worktree })

describe('docketship#2273: a thread T3 lists on the worktree blocks a launch only while it is live and belongs to the same project', () => {
  it('launches a fresh thread on the existing worktree when the only thread there is archived (START-OPEN)', async () => {
    const { t, second } = await launchTwice((worktree) => [thread({ worktree, archivedAt: '2026-09-30T10:00:00.000Z' })])
    expect(t.calls.launch).toHaveLength(2)
    expect(t.calls.launch[1]).toMatchObject({ worktreePath: t.worktree })
    expect(second.threadId).toBe('thr-from-t3')
  })

  it('launches a fresh thread when the only thread there is settled and unarchived (#285)', async () => {
    const { t } = await launchTwice((worktree) => [thread({ worktree, settledAt: '2026-09-30T10:00:00.000Z' })])
    expect(t.calls.launch).toHaveLength(2)
    expect(t.calls.launch[1]).toMatchObject({ worktreePath: t.worktree })
  })

  it('launches a fresh thread when the only unsettled thread there is a subagent of a settled parent (#737)', async () => {
    const { t } = await launchTwice((worktree) => [
      thread({ worktree, id: 'thr-parent', settledAt: '2026-09-30T10:00:00.000Z' }),
      thread({ worktree, id: 'thr-sub', lineage: { relationshipToParent: 'subagent', parentThreadId: 'thr-parent' } }),
    ])
    expect(t.calls.launch).toHaveLength(2)
  })

  it('launches on the existing worktree when the live thread there belongs to another T3 project (#757)', async () => {
    const { t } = await launchTwice((worktree) => [thread({ worktree, projectId: 'proj-9' })])
    expect(t.calls.launch).toHaveLength(2)
    expect(t.calls.launch[1]).toMatchObject({ worktreePath: t.worktree })
  })

  it('launches on the existing worktree when the live thread is bound to another worktree of the project (#757)', async () => {
    const { t } = await launchTwice((worktree) => [thread({ worktree: `${worktree}-other` })])
    expect(t.calls.launch).toHaveLength(2)
    expect(t.calls.launch[1]).toMatchObject({ worktreePath: t.worktree })
  })
})

describe('docketship#2273: a launch T3 refuses', () => {
  it('keeps the worktree and the branch it created, and rethrows the T3 error', async () => {
    const t = setup({ launchFails: true })
    await expect(t.commands.run(launchOf('req-1'), t.known)).rejects.toThrow('boom')
    expect(existsSync(t.worktree)).toBe(true)
    expect(git(t.checkout, 'branch', '--list', 'story/7-story-7')).toContain('story/7-story-7')
    expect(git(t.checkout, 'worktree', 'list', '--porcelain')).toContain(t.worktree)
  })

  // docketship#2292: the reply carries T3's rejection, so the hub records `t3-rejected` as the bridge does.
  it('answers with the T3 rejection outcome when T3 refuses the launch, and keeps the worktree', async () => {
    const t = setup({ rejects: true })
    const error = await t.commands.run(launchOf('req-1'), t.known).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CommandError)
    expect(error).toMatchObject({ code: 'internal', outcome: 'rejected' })
    expect(existsSync(t.worktree)).toBe(true)
  })

  // docketship#4467: a timeout leaves T3's answer unknown, so the reply says so and the hub records no failure for a thread that can still land.
  it('answers with an unknown outcome when the launchThread call times out, and keeps the worktree', async () => {
    const t = setup({ timesOut: true })
    const error = await t.commands.run(launchOf('req-1'), t.known).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CommandError)
    expect(error).toMatchObject({ code: 'internal', outcome: 'unknown' })
    expect(existsSync(t.worktree)).toBe(true)
  })

  it('answers with no outcome when the failure is not a T3 error', async () => {
    const t = setup({ launchFails: true })
    const error = await t.commands.run(launchOf('req-1'), t.known).catch((e: unknown) => e)
    expect((error as CommandError).outcome).toBeUndefined()
  })
})
