// docketship#4113: the agent's reply to the hub carries every field a command's result holds, so the hub reads `worktreeDirty`, `worktreeClear` and `archived` from a real agent.
import { afterEach, describe, expect, it } from 'vitest'
import type { T3Commands } from '../../../packages/agent/src/index.js'
import { createFixture, fakeClient, startAgent } from './agent-fixture.js'

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function linkAnswering(result: Awaited<ReturnType<T3Commands['run']>>) {
  const fx = createFixture()
  const { client } = fakeClient()
  const commands: T3Commands = { run: async () => result }
  const run = await startAgent({ dbPath: fx.dbPath, client, extra: { commands } })
  stops.push(run.stop, async () => fx.close())
  await run.hub.waitFor((m) => m.kind === 'snapshot')
  return run.hub
}

describe('agent reply fields (#4113)', () => {
  it.each([
    ['worktree-dirty', { v: 1, kind: 'worktree-dirty', requestId: 'req-dirty', repo: 'acme/app', branch: 'story/x' }, { worktreeDirty: true }],
    ['worktree-clear', { v: 1, kind: 'worktree-clear', requestId: 'req-clear', repo: 'acme/app', id: '7', title: 't' }, { worktreeClear: true }],
    ['settle', { v: 1, kind: 'settle', requestId: 'req-settle', threadId: 'thr-a' }, { archived: true }],
  ] as const)('a %s reply carries %j in result', async (_kind, command, result) => {
    const hub = await linkAnswering(result)
    hub.send(command)
    const reply = await hub.waitFor((m) => m.kind === 'reply')
    expect(reply).toMatchObject({ kind: 'reply', requestId: command.requestId, ok: true, result })
  })

  it('a worktrees-dirty reply carries dirtyBranches, an empty list included (docketship#5328)', async () => {
    for (const [requestId, dirtyBranches] of [['req-dirties', ['story/x']], ['req-none', []]] as const) {
      const hub = await linkAnswering({ dirtyBranches: [...dirtyBranches] })
      hub.send({ v: 1, kind: 'worktrees-dirty', requestId, repo: 'acme/app', branches: ['story/x'] })
      const reply = await hub.waitFor((m) => m.kind === 'reply')
      expect(reply).toMatchObject({ requestId, ok: true, result: { dirtyBranches } })
    }
  })

  it('keeps a false worktreeDirty and a false worktreeClear in the reply', async () => {
    const hub = await linkAnswering({ worktreeDirty: false, worktreeClear: false })
    hub.send({ v: 1, kind: 'worktree-dirty', requestId: 'req-false', repo: 'acme/app', branch: 'story/x' })
    const reply = await hub.waitFor((m) => m.kind === 'reply')
    expect(reply).toMatchObject({ result: { worktreeDirty: false, worktreeClear: false } })
  })
})
