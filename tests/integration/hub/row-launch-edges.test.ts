// docketship#2273: the launch-verb behaviours beyond row-launch-verbs.test.ts: retry and start-new after a failed or ended
// launch, a Start on a failed row, a dismissed failure, the press `requestId`, the repo lock around the agent's answer, the thread cap with a finished thread, and bind on a row that holds a thread.
// The rig is hub + fake agents over the real agent link (tests/helpers/hub-rig.ts). No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readSharedLedger } from '../../../packages/hub/src/index.ts'
import { START_QUEUE_SET, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import { agentWait, auth, iso, issue, keyOf, reconnect, rig, stopRigs, threadOf, verb, type Answer, type Rig, type Sent } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const warn = (): void => undefined
/** The shared store's launch record set, keyed by subject. */
const LAUNCH_SET = 'launch'
const unreachable: Answer = { error: { code: 't3-unreachable', message: 'T3 is not answering' } }
const accepted = (command: Sent, n: number): Answer => ({ threadId: command.threadId ?? `thr-new-${n}` })
const failedRun = { status: 'failed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: 'run-9' }
/** The hub reads the launch set on a poll, so the row shows a failed launch a moment after the failing press answered. Waits until the row lists Retry. */
async function untilFailed(r: Rig, story: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(story))}`, { headers: auth })).json()) as { presentation: { actions: Array<{ op: string }> } }
    if (row.presentation.actions.some((a) => a.op === 'retry')) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`row ${keyOf(story)} never listed retry`)
}
/** Waits until the agent link has carried a message across, as `seen` reads it. */
const delivered = (seen: () => boolean): Promise<void> => vi.waitFor(() => { expect(seen()).toBe(true) }, { timeout: 10_000, interval: 5 })
/** Presses Start on story 7, waits for the agent to receive the launch, then ends the hub's wait for the reply. */
async function startPastWait(r: Rig, wait: ReturnType<typeof agentWait>, body: unknown = {}): Promise<Response> {
  const press = verb(r, 7, 'start', body)
  await delivered(() => r.machines.beta!.launches.length === 1)
  wait.advance(wait.ms)
  return press
}
const messageOf = async (res: Response): Promise<string> => ((await res.json()) as { message?: string }).message ?? ''

describe('retry, Start on a failed row and a dismissed failure', () => {
  it('retry on a row whose Start failed sends a second launch of the same kind and answers 200', async () => {
    const r = await rig()
    const beta = r.machines.beta!
    beta.answer = () => unreachable
    expect((await verb(r, 7, 'start')).status).toBe(503)
    await untilFailed(r, 7)
    beta.answer = accepted
    const res = await verb(r, 7, 'retry')
    expect(res.status).toBe(200)
    expect(beta.launches).toHaveLength(2)
    expect(beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: keyOf(7), kind: 'start' }, { subjectKey: keyOf(7), kind: 'start' }])
  })

  it('retry answers 503 with the agent error and keeps a failed launch record when the retried launch fails again', async () => {
    const r = await rig()
    const beta = r.machines.beta!
    beta.answer = () => unreachable
    await verb(r, 7, 'start')
    await untilFailed(r, 7)
    const res = await verb(r, 7, 'retry')
    expect(res.status).toBe(503)
    expect(await messageOf(res)).toContain('T3 is not answering')
    const failed = (await readSharedLedger(r.raw, warn)).launches.filter((l) => l.subjectKey === keyOf(7) && l.errorCode !== null)
    expect(failed.length).toBeGreaterThanOrEqual(1)
    expect(failed.every((l) => l.errorCode === 't3-unreachable')).toBe(true)
  })

  it('start on a row whose newest launch failed runs as a retry: a second launch is sent and the press is not a 409', async () => {
    const r = await rig()
    const beta = r.machines.beta!
    beta.answer = () => unreachable
    expect((await verb(r, 7, 'start')).status).toBe(503)
    await untilFailed(r, 7)
    beta.answer = accepted
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(beta.launches).toHaveLength(2)
  })

  it('dismiss clears the failed launch, and the next start launches a new thread', async () => {
    const r = await rig()
    const beta = r.machines.beta!
    beta.answer = () => unreachable
    await verb(r, 7, 'start')
    await untilFailed(r, 7)
    expect((await verb(r, 7, 'dismiss')).status).toBe(200)
    const dismissed = (await readSharedLedger(r.raw, warn)).launches.filter((l) => l.subjectKey === keyOf(7))
    expect(dismissed.every((l) => l.dismissedAt !== null)).toBe(true)
    beta.answer = accepted
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(beta.launches).toHaveLength(2)
    expect(beta.launches[1]?.threadId).not.toBe(beta.launches[0]?.threadId)
  })
})

// docketship#4178: on 2026-11-25 an autostart Start timed out waiting for the agent while the worktree step ran. The hub recorded `t3-unreachable`,
// the agent finished and T3 listed the thread, and autostart's Retry launched a second thread on the same worktree 11 seconds after the first.
/** Waits until the row's actions satisfy `done`, and returns them. */
async function untilActions(r: Rig, story: number, done: (ops: string[]) => boolean): Promise<string[]> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(story))}`, { headers: auth })).json()) as { presentation: { actions: Array<{ op: string }> } }
    const ops = row.presentation.actions.map((a) => a.op)
    if (done(ops)) return ops
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`row ${keyOf(story)} never reached the awaited actions`)
}

describe('a launch whose agent reply times out', () => {
  it('records no failure, so a second Start and a Retry before its thread is listed launch nothing more', async () => {
    const wait = agentWait()
    const r = await rig({ hubOver: wait.hubOver })
    const beta = r.machines.beta!
    // The agent never replies inside the hub's wait; it is still preparing the worktree, and its thread lands in T3 later.
    beta.answer = () => new Promise<Answer>(() => undefined)
    expect((await startPastWait(r, wait, { autostart: true })).status).toBe(408)
    // The row has read the launch record once Start is gone from it.
    await untilActions(r, 7, (ops) => !ops.includes('start'))
    beta.answer = accepted
    const again = await verb(r, 7, 'start', { autostart: true })
    const retried = await verb(r, 7, 'retry', { autostart: true })
    expect(beta.launches).toHaveLength(1)
    expect(again.status).toBe(409)
    expect(retried.status).toBe(409)
    const failed = (await readSharedLedger(r.raw, warn)).launches.filter((l) => l.subjectKey === keyOf(7) && l.errorCode !== null)
    expect(failed).toEqual([])
    // The first launch's thread lands, and the row shows it.
    beta.push([threadOf(7, 'p-beta', { threadId: beta.launches[0]!.threadId! })])
    expect(await untilActions(r, 7, (ops) => ops.includes('open'))).not.toContain('retry')
  })
})

// docketship#4405: past the 5-minute unsent deadline the row reads `not-listed`, but nothing says the first launch failed: its thread can still land. A Retry that drew a new thread id then left two threads.
describe('a Retry after a timed-out launch passes the unsent deadline', () => {
  const silent = (): Promise<Answer> => new Promise<Answer>(() => undefined)
  /** A rig whose clock the test moves, with the hub's first Start past its wait for the agent. `pastDeadline` moves it past the unsent deadline. */
  async function timedOut(launchOver: Record<string, unknown> = {}): Promise<{ r: Rig; pastDeadline: () => Promise<void> }> {
    let clock = Date.parse('2026-11-06T12:00:00.000Z')
    const wait = agentWait()
    const r = await rig({ launchOver, hubOver: { ...wait.hubOver, now: () => clock, rows: { now: () => new Date(clock) } } })
    r.machines.beta!.answer = silent
    expect((await startPastWait(r, wait)).status).toBe(408)
    await untilActions(r, 7, (ops) => !ops.includes('start'))
    return {
      r,
      pastDeadline: async () => {
        clock += 5 * 60_000 + 1_000
        await untilActions(r, 7, (ops) => ops.includes('retry'))
      },
    }
  }
  const launchRecordOf = async (r: Rig, story: number) => (await readSharedLedger(r.raw, warn)).launches.find((l) => l.subjectKey === keyOf(story))
  const idsOf = (sent: { threadId?: string; requestId?: string } | undefined) => ({ threadId: sent?.threadId, requestId: sent?.requestId })
  /** The first machine comes back, and the Retry the row still offers goes to it. Returns what that press sent. */
  async function retryOnReconnect(r: Rig) {
    await untilActions(r, 7, (ops) => ops.includes('retry'))
    const back = await reconnect(r, 'beta', 'env-beta')
    back.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(back.launches).toHaveLength(1)
    return back.launches[0]
  }

  it('ends with one thread when the first thread lands after the Retry', async () => {
    const { r, pastDeadline } = await timedOut()
    const beta = r.machines.beta!
    await pastDeadline()
    beta.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(beta.launches).toHaveLength(2)
    const [first, second] = beta.launches
    // The agent joins a repeated requestId to the launch it is still running, and T3 replays a repeated command id, so both ids must repeat.
    expect(second!.threadId).toBe(first!.threadId)
    expect(second!.requestId).toBe(first!.requestId)
    // T3 holds one thread per thread id: the first launch's thread lands, and the Retry's too.
    const landed = [...new Set(beta.launches.map((l) => l.threadId!))]
    beta.push(landed.map((threadId) => threadOf(7, 'p-beta', { threadId })))
    await untilActions(r, 7, (ops) => ops.includes('open'))
    const held = (await (await fetch(`${r.hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data: Array<{ threadId: string; branch: string }> }
    expect(held.data.filter((t) => t.branch === 'story/7-x').map((t) => t.threadId)).toEqual([first!.threadId])
  })

  it('offers Retry when the thread never lands, and the press sends the launch again and answers 200', async () => {
    const { r, pastDeadline } = await timedOut()
    const beta = r.machines.beta!
    await pastDeadline()
    beta.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: keyOf(7), kind: 'start' }, { subjectKey: keyOf(7), kind: 'start' }])
    expect((await launchRecordOf(r, 7))?.attempts).toBe(2)
  })

  it('runs the Retry on the first machine, even when the machine pick has moved to another', async () => {
    let idle = 'beta'
    const candidate = (machine: string) => ({ machine, load: machine === idle ? 0.5 : 7, cores: 8, freeMemoryBytes: 64 * 1024 ** 3, pendingStarts: 0, threads: 0, maxThreads: null, maxLoad: 16 })
    const { r, pastDeadline } = await timedOut({ autoMachines: async () => [candidate('beta'), candidate('venus')] })
    await pastDeadline()
    idle = 'venus'
    r.machines.beta!.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(r.machines.venus!.launches).toEqual([])
    expect(r.machines.beta!.launches).toHaveLength(2)
  })

  it('records no failure when the Retry cannot reach the first machine, so the next Retry sends the same thread id', async () => {
    const { r, pastDeadline } = await timedOut()
    const beta = r.machines.beta!
    const first = beta.launches[0]!
    await pastDeadline()
    beta.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await verb(r, 7, 'retry')).status).toBe(503)
    const record = await launchRecordOf(r, 7)
    expect({ threadId: record?.threadId, errorCode: record?.errorCode }).toEqual({ threadId: first.threadId, errorCode: null })
    expect(idsOf(await retryOnReconnect(r))).toEqual(idsOf(first))
  })

  it('records no failure when the agent disconnects while the Retry waits for its reply', async () => {
    const { r, pastDeadline } = await timedOut()
    const beta = r.machines.beta!
    const first = beta.launches[0]!
    await pastDeadline()
    beta.answer = () => {
      beta.disconnect()
      return silent()
    }
    expect((await verb(r, 7, 'retry')).status).toBe(503)
    expect(beta.launches).toHaveLength(2)
    const record = await launchRecordOf(r, 7)
    expect({ threadId: record?.threadId, errorCode: record?.errorCode }).toEqual({ threadId: first.threadId, errorCode: null })
    expect(idsOf(await retryOnReconnect(r))).toEqual(idsOf(first))
  })

  it('records the failure the agent answers a Retry with, and the Retry after that takes new ids', async () => {
    const { r, pastDeadline } = await timedOut()
    const beta = r.machines.beta!
    await pastDeadline()
    beta.answer = () => unreachable
    expect((await verb(r, 7, 'retry')).status).toBe(503)
    expect((await launchRecordOf(r, 7))?.errorCode).toBe('t3-unreachable')
    await untilFailed(r, 7)
    beta.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(beta.launches[2]!.threadId).not.toBe(beta.launches[0]!.threadId)
    expect(beta.launches[2]!.requestId).not.toBe(beta.launches[0]!.requestId)
  })

  it('keeps the thread id of a record written without a command id or a machine', async () => {
    const { r, pastDeadline } = await timedOut()
    const beta = r.machines.beta!
    const stored = (await r.raw.getAllRecords(LAUNCH_SET))[keyOf(7)] as Record<string, unknown>
    const { commandId: _commandId, machine: _machine, ...before } = stored
    await r.raw.putRecords(LAUNCH_SET, { [keyOf(7)]: before })
    await pastDeadline()
    beta.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(beta.launches[1]!.threadId).toBe(beta.launches[0]!.threadId)
  })
})

// docketship#4343: the hub's wait for a launch reply ran from the press, so a launch that kept reporting progress still answered 408 at the wait's end.
// docketship#4467: a first Start cut off by a dropped agent link, or by the agent's own T3 timeout, has an unknown outcome (reqts/row-lifecycle.md §5): its thread can still land, so no failure is recorded and a Retry keeps its ids.
describe('a first Start whose outcome is unknown', () => {
  const silent = (): Promise<Answer> => new Promise<Answer>(() => undefined)
  const timedOutInT3: Answer = { error: { code: 'internal', message: 'T3 RPC call to http://127.0.0.1:3773 failed: no answer within 30000 ms', outcome: 'unknown' } }
  const launchRecordOf = async (r: Rig) => (await readSharedLedger(r.raw, warn)).launches.find((l) => l.subjectKey === keyOf(7))
  async function clocked(): Promise<{ r: Rig; pastDeadline: () => Promise<void> }> {
    let clock = Date.parse('2026-11-06T12:00:00.000Z')
    const r = await rig({ hubOver: { now: () => clock, rows: { now: () => new Date(clock) } } })
    return {
      r,
      pastDeadline: async () => {
        clock += 5 * 60_000 + 1_000
        await untilActions(r, 7, (ops) => ops.includes('retry'))
      },
    }
  }

  it('records no failure when the agent disconnects during a Start, and a Retry after the unsent deadline sends the first thread id and command id', async () => {
    const { r, pastDeadline } = await clocked()
    const beta = r.machines.beta!
    beta.answer = () => {
      beta.disconnect()
      return silent()
    }
    expect((await verb(r, 7, 'start')).status).toBe(503)
    const first = beta.launches[0]!
    const record = await launchRecordOf(r)
    expect({ threadId: record?.threadId, errorCode: record?.errorCode }).toEqual({ threadId: first.threadId, errorCode: null })
    await pastDeadline()
    const back = await reconnect(r, 'beta', 'env-beta')
    back.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(back.launches).toHaveLength(1)
    expect({ threadId: back.launches[0]!.threadId, requestId: back.launches[0]!.requestId }).toEqual({ threadId: first.threadId, requestId: first.requestId })
  })

  it('records no failure when the agent answers that its T3 call timed out, and a Retry after the unsent deadline sends the first thread id and command id', async () => {
    const { r, pastDeadline } = await clocked()
    const beta = r.machines.beta!
    beta.answer = () => timedOutInT3
    expect((await verb(r, 7, 'start')).status).toBeGreaterThanOrEqual(500)
    const first = beta.launches[0]!
    const record = await launchRecordOf(r)
    expect({ threadId: record?.threadId, errorCode: record?.errorCode }).toEqual({ threadId: first.threadId, errorCode: null })
    await pastDeadline()
    beta.answer = accepted
    expect((await verb(r, 7, 'retry')).status).toBe(200)
    expect(beta.launches).toHaveLength(2)
    expect({ threadId: beta.launches[1]!.threadId, requestId: beta.launches[1]!.requestId }).toEqual({ threadId: first.threadId, requestId: first.requestId })
  })

  it('still records the failure when the agent answers that T3 was unreachable', async () => {
    const { r } = await clocked()
    r.machines.beta!.answer = () => unreachable
    expect((await verb(r, 7, 'start')).status).toBe(503)
    expect((await launchRecordOf(r))?.errorCode).toBe('t3-unreachable')
  })
})

describe('a launch that keeps reporting progress', () => {
  it('answers the Start press 200 with the thread id after longer than the hub wait, and records no failure', async () => {
    const wait = agentWait()
    const r = await rig({ hubOver: wait.hubOver })
    const beta = r.machines.beta!
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    beta.answer = async (command, n) => { await gate; return accepted(command, n) }
    const press = verb(r, 7, 'start')
    await delivered(() => beta.launches.length === 1)
    // Three whole hub waits pass, with a progress message every half wait.
    for (let half = 0; half < 6; half += 1) {
      wait.advance(wait.ms / 2)
      const before = wait.armed()
      beta.progress()
      await delivered(() => wait.armed() > before)
    }
    release()
    const res = await press
    expect(res.status).toBe(200)
    const row = (await res.json()) as { state: { work: { launch: { threadId: string } } } }
    expect(beta.launches).toHaveLength(1)
    expect(row.state.work.launch.threadId).toBe(beta.launches[0]!.threadId)
    const failed = (await readSharedLedger(r.raw, warn)).launches.filter((l) => l.subjectKey === keyOf(7) && l.errorCode !== null)
    expect(failed).toEqual([])
  })

  it('still answers 408 when the agent sends one progress message and then goes silent past the hub wait', async () => {
    const wait = agentWait()
    const r = await rig({ hubOver: wait.hubOver })
    const beta = r.machines.beta!
    beta.answer = () => new Promise<Answer>(() => undefined)
    const press = verb(r, 7, 'start')
    await delivered(() => beta.launches.length === 1)
    wait.advance(wait.ms / 2)
    const before = wait.armed()
    beta.progress()
    await delivered(() => wait.armed() > before)
    wait.advance(wait.ms)
    expect((await press).status).toBe(408)
  })
})

describe('start-new beside an ended thread', () => {
  const ended = () => [threadOf(8, 'p-beta'), threadOf(9, 'p-beta', { runs: [failedRun] })]

  it('launches a second thread for a row whose thread ended errored, with the posted runtime mode, and keeps the first thread', async () => {
    const r = await rig({ betaThreads: ended() })
    const res = await verb(r, 9, 'start-new', { runtimeMode: 'approval-required' })
    expect(res.status).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent).toMatchObject({ kind: 'launch', runtimeMode: 'approval-required', launch: { subjectKey: keyOf(9), kind: 'start' } })
    expect(sent?.threadId).not.toBe(threadOf(9, 'p-beta').threadId)
    const launch = (await readSharedLedger(r.raw, warn)).launches.find((l) => l.subjectKey === keyOf(9))
    expect(launch?.threadId).toBe(sent?.threadId)
  })

  it('start-new answers 503 with the agent error and sends the launch once when the launch fails', async () => {
    const r = await rig({ betaThreads: ended() })
    r.machines.beta!.answer = () => unreachable
    const res = await verb(r, 9, 'start-new')
    expect(res.status).toBe(503)
    expect(await messageOf(res)).toContain('T3 is not answering')
    expect(r.machines.beta?.launches).toHaveLength(1)
  })

  it('start-new on a row with a running thread is a 409 and sends nothing', async () => {
    const r = await rig({ betaThreads: ended() })
    expect((await verb(r, 8, 'start-new')).status).toBe(409)
    expect(r.machines.beta?.launches).toEqual([])
  })
})

describe('the press requestId', () => {
  it('two overlapping presses with one requestId launch once and answer the same row', async () => {
    const r = await rig()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    r.machines.beta!.answer = async (command, n) => { await gate; return accepted(command, n) }
    const a = verb(r, 7, 'start', { requestId: 'press-1' })
    const b = verb(r, 7, 'start', { requestId: 'press-1' })
    await new Promise((resolve) => setTimeout(resolve, 60))
    release()
    const [first, second] = await Promise.all([a, b])
    expect([first.status, second.status]).toEqual([200, 200])
    expect(await second.json()).toEqual(await first.json())
    expect(r.machines.beta?.launches).toHaveLength(1)
  })

  it('the same requestId on a different row launches that row too', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'start', { requestId: 'press-1' })).status).toBe(200)
    expect((await verb(r, 9, 'start', { requestId: 'press-1' })).status).toBe(200)
    expect(r.machines.beta?.launches.map((l) => l.launch?.subjectKey)).toEqual([keyOf(7), keyOf(9)])
  })

  it('a repeat after a failed press with the same requestId launches again', async () => {
    const r = await rig()
    const beta = r.machines.beta!
    beta.answer = () => unreachable
    expect((await verb(r, 7, 'start', { requestId: 'press-1' })).status).toBe(503)
    // docketship#2321: the second press waits for the hub's launch-set poll to show the failed launch; pressing before it raced the poll and answered 409 under load.
    await untilFailed(r, 7)
    beta.answer = accepted
    const repeat = await verb(r, 7, 'start', { requestId: 'press-1' })
    expect(repeat.status, await messageOf(repeat.clone())).toBe(200)
    expect(beta.launches).toHaveLength(2)
  })
})

describe('the repo lock and the thread cap', () => {
  it('a snooze on another story of the repo answers while a launch waits for the agent, so the launch does not hold the repo lock', async () => {
    const r = await rig()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    r.machines.beta!.answer = async (command, n) => { await gate; return accepted(command, n) }
    const start = verb(r, 7, 'start')
    for (let attempt = 0; attempt < 50 && (r.machines.beta?.launches.length ?? 0) === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(r.machines.beta?.launches).toHaveLength(1)
    const snoozed = await Promise.race([verb(r, 9, 'snooze').then((res) => res.status), new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 1500))])
    expect(snoozed).toBe(200)
    release()
    expect((await start).status).toBe(200)
  })

  it('a thread whose run finished does not count against the cap, so a Start at cap 1 launches', async () => {
    const r = await rig({ maxThreads: 1, betaThreads: [threadOf(8, 'p-beta', { runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: 'run-8' }] })] })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([])
  })
})

describe('bind on a row that holds a thread', () => {
  it('answers 409 naming the current thread and binds nothing when the row already has one', async () => {
    const plain = threadOf(11, 'p-beta', { threadId: 't-plain' })
    const r = await rig({ issues: [8, 9, 10, 11].map((n) => issue(n)), betaThreads: [threadOf(8, 'p-beta'), plain] })
    const res = await verb(r, 8, 'bind', { threadId: 't-plain' })
    expect(res.status).toBe(409)
    expect(await messageOf(res)).toContain('already has the current thread')
    expect((await readSharedLedger(r.raw, warn)).adopted['t-plain']).toBeUndefined()
  })
})
