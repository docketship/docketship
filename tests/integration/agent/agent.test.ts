import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ThreadReader } from '../../../packages/agent/src/index.js'
import { tmpDir } from '../../helpers/tmp.js'
import { createFixture, fakeClient, startAgent, T1, T2 } from './agent-fixture.js'

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function connected(opts: { bufferSize?: number; setup?: (fx: ReturnType<typeof createFixture>) => void } = {}) {
  const fx = createFixture()
  fx.thread('thr-a', T1)
  fx.message('thr-a', 'user', T1, 'first')
  opts.setup?.(fx)
  const { client, calls } = fakeClient()
  const run = await startAgent({ dbPath: fx.dbPath, client, ...(opts.bufferSize === undefined ? {} : { bufferSize: opts.bufferSize }) })
  stops.push(run.stop, async () => fx.close())
  await run.hub.waitFor((m) => m.kind === 'snapshot')
  return { fx, calls, ...run }
}

const kinds = (hub: { received: Array<{ kind: string }> }): string[] => hub.received.map((m) => m.kind)

describe('agent registry and ledger sync (#2072)', () => {
  const launch = { threadId: 'thr-l', subjectKey: 'story:acme/app#7', kind: 'start', createdAt: T1 }

  it('puts the registry in hello and sends a registry message with the ledger after the snapshot, then again on each sync', async () => {
    const fx = createFixture()
    fx.thread('thr-a', T1)
    let repos = ['acme/app']
    let ledger: { launches: Array<typeof launch>; adopted: Record<string, string> } | undefined = { launches: [launch], adopted: { 'thr-x': 'story:acme/app#2' } }
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: fx.dbPath, client, extra: { registry: () => repos, ledger: () => ledger, syncIntervalMs: 0 } })
    stops.push(run.stop, async () => fx.close())
    await run.hub.waitFor((m) => m.kind === 'registry')
    expect(kinds(run.hub)).toEqual(['hello', 'health', 'snapshot', 'registry'])
    expect(run.hub.received[0]).toMatchObject({ kind: 'hello', registry: ['acme/app'] })
    expect(run.hub.received[3]).toEqual({ v: 1, kind: 'registry', registry: ['acme/app'], launches: [launch], adopted: { 'thr-x': 'story:acme/app#2' } })

    repos = ['acme/app', 'Beta/Thing']
    ledger = undefined
    await run.agent.sync()
    const second = await run.hub.waitFor((m) => m.kind === 'registry', 4)
    expect(second).toEqual({ v: 1, kind: 'registry', registry: ['acme/app', 'Beta/Thing'] })
  })

  it('sends the registry every syncIntervalMs', async () => {
    const fx = createFixture()
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: fx.dbPath, client, extra: { registry: () => ['acme/app'], syncIntervalMs: 20 } })
    stops.push(run.stop, async () => fx.close())
    await run.hub.waitFor((m) => m.kind === 'registry', 4)
    expect(run.hub.received.filter((m) => m.kind === 'registry').length).toBeGreaterThanOrEqual(2)
  })

  it('logs a source that throws, sends the rest, and keeps the link up', async () => {
    const fx = createFixture()
    const { client } = fakeClient()
    const lines: string[] = []
    const run = await startAgent({ dbPath: fx.dbPath, client, log: (m) => lines.push(m), extra: { registry: () => { throw new Error('registry file missing') }, ledger: () => ({ launches: [launch] }), syncIntervalMs: 0 } })
    stops.push(run.stop, async () => fx.close())
    const message = await run.hub.waitFor((m) => m.kind === 'registry')
    expect(message).toEqual({ v: 1, kind: 'registry', launches: [launch] })
    expect(lines.some((l) => l.includes('registry file missing'))).toBe(true)
  })
})

describe('agent tailnet addresses', () => {
  it('puts the machine\'s tailnet addresses in hello', async () => {
    const fx = createFixture()
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: fx.dbPath, client, extra: { tailnetAddresses: () => ['100.64.0.1'] } })
    stops.push(run.stop, async () => fx.close())
    const hello = await run.hub.waitFor((m) => m.kind === 'hello')
    expect(hello).toMatchObject({ kind: 'hello', tailnetAddresses: ['100.64.0.1'] })
  })
})

describe('docketship#3686: agent cli path', () => {
  it('puts the cli.js the agent runs from in hello', async () => {
    const fx = createFixture()
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: fx.dbPath, client, extra: { cliPath: () => '/opt/example/live/dist/cli.js' } })
    stops.push(run.stop, async () => fx.close())
    const hello = await run.hub.waitFor((m) => m.kind === 'hello')
    expect(hello).toMatchObject({ kind: 'hello', cliPath: '/opt/example/live/dist/cli.js' })
  })

  it('leaves cliPath out of hello when the agent names none', async () => {
    const fx = createFixture()
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: fx.dbPath, client, extra: { cliPath: () => undefined } })
    stops.push(run.stop, async () => fx.close())
    const hello = (await run.hub.waitFor((m) => m.kind === 'hello')) as Record<string, unknown>
    expect('cliPath' in hello).toBe(false)
  })
})

describe('agent link', () => {
  it('sends hello, health, then a snapshot with reason connect that bumps seq', async () => {
    const { hub } = await connected()
    expect(kinds(hub)).toEqual(['hello', 'health', 'snapshot'])
    const [hello, health, snapshot] = hub.received
    expect(hello).toMatchObject({ kind: 'hello', machineId: 'machine-1', bootId: 'boot-1', lastSeq: 0 })
    expect(health).toMatchObject({ kind: 'health', ok: true, t3Reachable: true })
    expect(snapshot).toMatchObject({ kind: 'snapshot', reason: 'connect', seq: 1 })
    if (snapshot?.kind !== 'snapshot') throw new Error('not a snapshot')
    expect(snapshot.threads.map((t) => [t.threadId, t.title, t.projectId])).toEqual([['thr-a', 'title thr-a', 'proj-1']])
    // #2745: no rule reads a user message's text, so the agent reports it empty.
    expect(snapshot.threads[0]?.messages[0]).toMatchObject({ role: 'user', text: '' })
  })

  it('attaches the scheduled tasks bound to a thread', async () => {
    const { hub } = await connected({ setup: (fx) => { fx.task('task-1', 'check back', 'thr-a'); fx.task('task-2', 'other', 'thr-z') } })
    const snapshot = hub.received.find((m) => m.kind === 'snapshot')
    if (snapshot?.kind !== 'snapshot') throw new Error('not a snapshot')
    expect(snapshot.threads[0]?.scheduledTasks).toEqual([{ id: 'task-1', title: 'check back', threadId: 'thr-a' }])
  })

  it('sends changes with the next seq when a thread changes, and nothing when none does', async () => {
    const { hub, fx, agent } = await connected()
    await agent.poll()
    expect(kinds(hub)).toEqual(['hello', 'health', 'snapshot'])
    fx.message('thr-a', 'assistant', T2, 'second')
    fx.thread('thr-a', T2)
    await agent.poll()
    const changes = await hub.waitFor((m) => m.kind === 'changes')
    if (changes.kind !== 'changes') throw new Error('not changes')
    expect(changes.seq).toBe(2)
    expect(changes.removedThreadIds).toEqual([])
    expect(changes.threads.map((t) => t.threadId)).toEqual(['thr-a'])
    expect(changes.threads[0]?.messages.map((m) => m.text)).toContain('second')
  })

  it('sends no changes before the connect snapshot', async () => {
    const fx = createFixture()
    fx.thread('thr-a', T1)
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: fx.dbPath, client })
    stops.push(run.stop, async () => fx.close())
    await run.hub.waitFor((m) => m.kind === 'hello')
    fx.thread('thr-a', T2)
    await run.agent.poll()
    await run.agent.poll()
    await run.hub.waitFor((m) => m.kind === 'snapshot')
    const order = kinds(run.hub)
    expect(order.indexOf('changes') === -1 || order.indexOf('changes') > order.indexOf('snapshot')).toBe(true)
  })

  it('launches through the T3 client and replies with the same requestId and the new threadId', async () => {
    const { hub, calls } = await connected()
    hub.send({ v: 1, kind: 'launch', requestId: 'req-1', projectId: 'proj-1', title: 'Story', brief: 'do it', modelSelection: { instanceId: 'claude', model: 'sonnet' }, worktree: { strategy: 'none' } })
    const reply = await hub.waitFor((m) => m.kind === 'reply')
    expect(reply).toMatchObject({ kind: 'reply', requestId: 'req-1', ok: true, result: { threadId: 'thr-launched' } })
    expect(calls.launch).toHaveLength(1)
    expect(calls.launch[0]).toMatchObject({ commandId: 'req-1', projectId: 'proj-1', title: 'Story', text: 'do it' })
  })

  it('answers a repeated requestId with the stored reply and runs the command once', async () => {
    const { hub, calls } = await connected()
    const launch = { v: 1, kind: 'launch', requestId: 'req-dup', projectId: 'proj-1', title: 'Story', brief: 'do it', modelSelection: { instanceId: 'claude', model: 'sonnet' }, worktree: { strategy: 'none' } }
    hub.send(launch)
    await hub.waitFor((m) => m.kind === 'reply')
    hub.send(launch)
    await hub.waitFor((m) => m.kind === 'reply', kinds(hub).indexOf('reply') + 1)
    expect(calls.launch).toHaveLength(1)
    const replies = hub.received.filter((m) => m.kind === 'reply')
    expect(replies[1]).toEqual(replies[0])
  })

  it('replies invalid to a command that fails the schema', async () => {
    const { hub } = await connected()
    hub.send({ v: 1, kind: 'settle', requestId: 'req-bad' })
    const reply = await hub.waitFor((m) => m.kind === 'reply')
    expect(reply).toMatchObject({ kind: 'reply', requestId: 'req-bad', ok: false, error: { code: 'invalid' } })
  })

  it('replies not-found to settle and delete for a thread it does not hold', async () => {
    const { hub } = await connected()
    hub.send({ v: 1, kind: 'settle', requestId: 'req-s', threadId: 'thr-zzz' })
    hub.send({ v: 1, kind: 'delete', requestId: 'req-d', threadId: 'thr-zzz' })
    const replies = [await hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-s'), await hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-d')]
    for (const reply of replies) expect(reply).toMatchObject({ kind: 'reply', ok: false, error: { code: 'not-found' } })
  })

  it('interrupts the active run of a held thread', async () => {
    const { hub, calls } = await connected({ setup: (fx) => fx.run('thr-a', 1, 'running', 'run-1') })
    hub.send({ v: 1, kind: 'interrupt', requestId: 'req-i', threadId: 'thr-a' })
    const reply = await hub.waitFor((m) => m.kind === 'reply')
    expect(reply).toMatchObject({ kind: 'reply', requestId: 'req-i', ok: true })
    expect(calls.interrupt).toEqual([{ threadId: 'thr-a', runId: 'run-1' }])
  })

  it('(#2428) reads T3\'s receipt for a message of a held thread, and names it in its hello', async () => {
    const fx = createFixture()
    fx.thread('thr-a', T1)
    const { client } = fakeClient()
    const asked: Array<[string, string]> = []
    const withReceipt: typeof client = { ...client, messageReceipt: async (threadId, messageId) => (asked.push([threadId, messageId]), messageId === 'm-held' ? 'm-held' : null) }
    const run = await startAgent({ dbPath: fx.dbPath, client: withReceipt })
    stops.push(run.stop, async () => fx.close())
    await run.hub.waitFor((m) => m.kind === 'snapshot')
    expect(await run.hub.waitFor((m) => m.kind === 'hello')).toMatchObject({ commandKinds: expect.arrayContaining(['receipt']) })
    run.hub.send({ v: 1, kind: 'receipt', requestId: 'req-r1', threadId: 'thr-a', messageId: 'm-held' })
    run.hub.send({ v: 1, kind: 'receipt', requestId: 'req-r2', threadId: 'thr-a', messageId: 'm-other' })
    run.hub.send({ v: 1, kind: 'receipt', requestId: 'req-r3', threadId: 'thr-zzz', messageId: 'm-held' })
    expect(await run.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-r1')).toMatchObject({ ok: true, result: { receipt: 'm-held' } })
    expect(await run.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-r2')).toMatchObject({ ok: true, result: { receipt: null } })
    expect(await run.hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-r3')).toMatchObject({ ok: false, error: { code: 'not-found' } })
    expect(asked).toEqual([['thr-a', 'm-held'], ['thr-a', 'm-other']])
  })

  it('(#2428) replies invalid to a receipt when the T3 client cannot read one', async () => {
    const { hub } = await connected()
    hub.send({ v: 1, kind: 'receipt', requestId: 'req-r', threadId: 'thr-a', messageId: 'm1' })
    expect(await hub.waitFor((m) => m.kind === 'reply' && m.requestId === 'req-r')).toMatchObject({ ok: false, error: { code: 'invalid' } })
  })

  it('answers a resume older than the buffer with a snapshot of reason resume-gap', async () => {
    const { hub, fx, agent } = await connected({ bufferSize: 2 })
    for (const [i, at] of ['2026-10-09T11:10:00.000Z', '2026-10-09T11:20:00.000Z', T2].entries()) {
      fx.message('thr-a', 'assistant', at, `m${i}`)
      fx.thread('thr-a', at)
      await agent.poll()
    }
    await hub.waitFor((m) => m.kind === 'changes' && m.seq === 4)
    const from = hub.received.length
    hub.send({ v: 1, kind: 'resume', afterSeq: 0 })
    const gap = await hub.waitFor((m) => m.kind === 'snapshot', from)
    expect(gap).toMatchObject({ kind: 'snapshot', reason: 'resume-gap', seq: 4 })
  })

  it('replays the buffered batches after afterSeq when the buffer covers them', async () => {
    const { hub, fx, agent } = await connected()
    for (const at of ['2026-10-09T11:10:00.000Z', '2026-10-09T11:20:00.000Z']) {
      fx.message('thr-a', 'assistant', at, at)
      fx.thread('thr-a', at)
      await agent.poll()
    }
    await hub.waitFor((m) => m.kind === 'changes' && m.seq === 3)
    const from = hub.received.length
    hub.send({ v: 1, kind: 'resume', afterSeq: 2 })
    const replay = await hub.waitFor((m) => m.kind === 'changes', from)
    expect(replay).toMatchObject({ kind: 'changes', seq: 3 })
  })

  it('reports a thread with deletedAt set as a changed thread, not as removed (#2090)', async () => {
    const { hub, fx, agent } = await connected()
    fx.thread('thr-a', T2, { deletedAt: T2 })
    await agent.poll()
    const changes = await hub.waitFor((m) => m.kind === 'changes')
    if (changes.kind !== 'changes') throw new Error('not changes')
    expect(changes.removedThreadIds).toEqual([])
    expect(changes.threads.map((t) => [t.threadId, t.deletedAt])).toEqual([['thr-a', T2]])
  })

  it('does not report a thread that left the read window as removed', async () => {
    const { hub, fx, agent } = await connected()
    fx.thread('thr-a', '2026-09-01T00:00:00.000Z', { archivedAt: '2026-09-01T00:00:00.000Z' })
    fx.thread('thr-b', T2)
    await agent.poll()
    const changes = await hub.waitFor((m) => m.kind === 'changes')
    expect(changes).toMatchObject({ kind: 'changes', removedThreadIds: [] })
    if (changes.kind !== 'changes') throw new Error('not changes')
    expect(changes.threads.map((t) => t.threadId)).toEqual(['thr-b'])
  })

  it('sends health ok:false on connect, and no snapshot, when T3 cannot be read', async () => {
    const { client } = fakeClient()
    const run = await startAgent({ dbPath: join(tmpDir('agent-missing-'), 'absent.sqlite'), client })
    stops.push(run.stop)
    const health = await run.hub.waitFor((m) => m.kind === 'health')
    expect(health).toMatchObject({ kind: 'health', ok: false, t3Reachable: false })
    await run.agent.poll()
    expect(kinds(run.hub)).toEqual(['hello', 'health'])
  })

  it('logs a reader exception and sends health ok:false', async () => {
    const { client } = fakeClient()
    const logs: string[] = []
    const reader: ThreadReader = { read: async () => { throw new Error('boom') } }
    const run = await startAgent({ dbPath: '', client, reader, log: (m) => logs.push(m) })
    stops.push(run.stop)
    const health = await run.hub.waitFor((m) => m.kind === 'health')
    expect(health).toMatchObject({ kind: 'health', ok: false })
    expect(logs.join('\n')).toContain('boom')
    expect(kinds(run.hub)).not.toContain('snapshot')
  })
})

describe('launch-progress (docketship#2292)', () => {
  const launch = { v: 1, kind: 'launch', requestId: 'req-p', projectId: 'proj-1', title: 'Story', brief: 'do it', modelSelection: { instanceId: 'claude', model: 'sonnet' }, worktree: { strategy: 'none' } } as const

  it('sends no launch-progress to a hub that has not said it accepts it', async () => {
    const { hub } = await connected()
    hub.send(launch)
    await hub.waitFor((m) => m.kind === 'reply')
    expect(kinds(hub)).not.toContain('launch-progress')
  })

  it('names welcome in its hello, and sends launch-progress once the hub welcomes it', async () => {
    const { hub } = await connected()
    expect(hub.received.find((m) => m.kind === 'hello')).toMatchObject({ commandKinds: expect.arrayContaining(['welcome']) })
    hub.send({ v: 1, kind: 'welcome', accepts: ['launch-progress'] })
    await new Promise((resolve) => setTimeout(resolve, 100))
    hub.send(launch)
    await hub.waitFor((m) => m.kind === 'reply')
    expect(kinds(hub)).toContain('launch-progress')
  })
})
