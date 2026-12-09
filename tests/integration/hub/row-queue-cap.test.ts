// docketship#2273: the thread cap and the shared start queue on `POST /api/rows/{id}:<launch verb>`, ported from the bridge's start-max-threads tests.
// The hub counts the running threads the rows show (any repo) plus launches that answered and whose thread the rows do not show yet; a press at the cap goes to the shared queue.
// The rig is tests/helpers/hub-rig.ts: a hub and fake agents over the real WebSocket agent link. No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it } from 'vitest'
import { readSharedLedger } from '../../../packages/hub/src/index.ts'
import { START_QUEUE_SET, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import { OTHER_REPO, findRow, issue, keyOf, rig as hubRig, stopRigs, threadInState, tickingClock, verb, type Rig, type RigOptions, type RunState } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

type QueueOptions = Omit<RigOptions, 'issues' | 'otherIssues'> & { stories?: number[]; otherStories?: number[] }
/** A hub whose mirror holds stories 7 to 12 of `acme/app` (and `otherStories` of `acme/other`), whose agents report no thread unless a test says so, and whose clock advances 1 ms per read so two presses queued in turn carry different stamps. `maxThreads` absent leaves the config without a cap, so the hub's default applies. */
const rig = ({ stories = [7, 8, 9, 10, 11, 12], otherStories, maxThreads, ...over }: QueueOptions = {}): Promise<Rig> => hubRig({
  issues: stories.map((n) => issue(n)),
  ...(otherStories === undefined ? {} : { otherIssues: otherStories.map((n) => issue(n, {}, OTHER_REPO)) }),
  betaThreads: [], venusThreads: [], epic: false, configOver: { maxThreads }, hubOver: { now: tickingClock() },
  ...over,
})

const warn = (): void => undefined
const queueOf = async (r: Rig): Promise<string[]> => queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))
const labelOf = async (r: Rig, story: number): Promise<string | undefined> => (await findRow(r, keyOf(story)))?.presentation.label
const opsOf = async (r: Rig, story: number): Promise<string[]> => ((await findRow(r, keyOf(story)))?.presentation.actions ?? []).map((a) => a.op)
/** Polls the hub's rows in 20 ms steps until `done` holds for the value `read` returns, as the hub derives rows off the ledger poll. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read()
  for (let attempt = 0; attempt < 100 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}
/** A rig where story n of `acme/app` holds a thread in the given state on the beta agent (the default machine). */
const withThreads = (threads: Array<[number, RunState]>, over: RigOptions = {}): Promise<Rig> =>
  rig({ ...over, betaThreads: threads.map(([n, state]) => threadInState(n, 'p-beta', state)) })

describe('the thread cap counts the threads the rows show (docketship#537)', () => {
  it('queues a Start at the cap, reads Queued naming the running count, and writes no launch record', async () => {
    const r = await withThreads([[8, 'running'], [9, 'running']], { maxThreads: 2 })
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(7)])
    expect(await labelOf(r, 7)).toBe('Queued (2 running)')
    expect(r.machines.beta?.launches).toEqual([])
    expect((await readSharedLedger(r.raw, warn)).launches).toEqual([])
    // A row that is not queued does not read Queued.
    expect(await labelOf(r, 10)).not.toContain('Queued')
  })

  it('launches a Start when fewer threads than the cap run, and the row does not read Queued', async () => {
    const r = await withThreads([[8, 'running'], [9, 'running']], { maxThreads: 3 })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect(await labelOf(r, 7)).not.toContain('Queued')
  })

  it('defaults the cap to 4 when the config has no maxThreads', async () => {
    const three = await withThreads([[8, 'running'], [9, 'running'], [10, 'running']])
    expect((await verb(three, 7, 'start')).status).toBe(200)
    expect(three.machines.beta?.launches).toHaveLength(1)
    const four = await withThreads([[8, 'running'], [9, 'running'], [10, 'running'], [11, 'running']])
    expect((await verb(four, 7, 'start')).status).toBe(200)
    expect(four.machines.beta?.launches).toEqual([])
    expect(await labelOf(four, 7)).toBe('Queued (4 running)')
  })

  it('does not count a thread whose newest run finished', async () => {
    const r = await withThreads([[8, 'completed'], [9, 'running']], { maxThreads: 2 })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
  })

  it('counts a thread with no run yet, so two quick Starts cannot both slip under the cap', async () => {
    const r = await withThreads([[8, 'starting']], { maxThreads: 1 })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toEqual([])
    expect(await queueOf(r)).toEqual([keyOf(7)])
  })

  it('counts the threads of every repo the hub reads', async () => {
    const r = await rig({
      maxThreads: 2, otherStories: [7],
      betaThreads: [threadInState(8, 'p-beta', 'running'), threadInState(7, 'p-beta', 'running', OTHER_REPO)],
    })
    expect((await verb(r, 9, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toEqual([])
    expect(await labelOf(r, 9)).toBe('Queued (2 running)')
  })
})

describe('Cancel on a queued Start (docketship#572)', () => {
  it('lists Cancel first on a queued row, then Move to top and Start now, with Cancel primary', async () => {
    const r = await withThreads([[8, 'running']], { maxThreads: 1 })
    await verb(r, 7, 'start')
    const row = await findRow(r, keyOf(7))
    expect(row?.presentation.actions.map((a) => a.op)).toEqual(['cancel', 'move-to-top', 'start-now'])
    expect(row?.presentation.primary).toBe('cancel')
  })

  it('removes the press, so the row reads Start again, leaves the presses behind it in line, and a new Start queues again', async () => {
    const r = await withThreads([[8, 'running'], [9, 'running']], { maxThreads: 2 })
    await verb(r, 7, 'start')
    await verb(r, 10, 'start')
    expect((await verb(r, 7, 'cancel')).status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(10)])
    expect(await labelOf(r, 7)).not.toContain('Queued')
    expect(await opsOf(r, 7)).toContain('start')
    expect(await opsOf(r, 7)).not.toContain('cancel')
    expect(await until(() => labelOf(r, 10), (label) => label === 'Queued (2 running)')).toBe('Queued (2 running)')
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect([...(await queueOf(r))].sort()).toEqual([keyOf(10), keyOf(7)].sort())
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('refuses Cancel on a row that is not queued with 409', async () => {
    const r = await withThreads([[8, 'running']], { maxThreads: 1 })
    expect((await verb(r, 7, 'cancel')).status).toBe(409)
  })
})

describe('Start new and Retry under the cap', () => {
  it('queues Start new on a story whose own thread ended while the cap is full, and launches nothing', async () => {
    const r = await withThreads([[8, 'running'], [9, 'failed']], { maxThreads: 1 })
    const res = await verb(r, 9, 'start-new')
    expect(res.status).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(9)])
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('launches Start new when fewer threads than the cap run', async () => {
    const r = await withThreads([[8, 'completed'], [9, 'failed']], { maxThreads: 1 })
    expect((await verb(r, 9, 'start-new')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect(r.machines.beta?.launches[0]?.launch).toMatchObject({ subjectKey: keyOf(9), kind: 'start' })
  })

  it('queues Retry of a failed launch while the cap is full, and launches it once a slot is free', async () => {
    // Cap 2 with story 8 running: story 10's launch fails, story 9's launch answers and fills the second slot, so the Retry of story 10 queues.
    const r = await withThreads([[8, 'running']], { maxThreads: 2 })
    r.machines.beta!.answer = (command, n) => (n === 1 ? { error: { code: 'internal', message: 'worktree prep failed' } } : { threadId: command.threadId ?? `thr-${n}` })
    expect((await verb(r, 10, 'start')).status).toBeGreaterThanOrEqual(400)
    // The hub derives rows off the ledger poll, so row 10 reads Starting (and counts toward the cap) until the poll sees the failed launch record; Start on story 9 waits for Retry to be offered.
    await until(() => opsOf(r, 10), (ops) => ops.includes('retry'))
    expect((await verb(r, 9, 'start')).status).toBe(200)
    const retried = await verb(r, 10, 'retry')
    expect(retried.status, await retried.clone().text()).toBe(200)
    expect(await queueOf(r)).toEqual([keyOf(10)])
    expect(r.machines.beta?.launches).toHaveLength(2)

    const free = await withThreads([], { maxThreads: 2 })
    free.machines.beta!.answer = (command, n) => (n === 1 ? { error: { code: 'internal', message: 'worktree prep failed' } } : { threadId: command.threadId ?? `thr-${n}` })
    expect((await verb(free, 10, 'start')).status).toBeGreaterThanOrEqual(400)
    await until(() => opsOf(free, 10), (ops) => ops.includes('retry'))
    expect((await verb(free, 10, 'retry')).status).toBe(200)
    expect(free.machines.beta?.launches).toHaveLength(2)
    expect(await queueOf(free)).toEqual([])
  })
})

// docketship#1483: a queued row offers Move to top and Start now.
describe('Move to top and Start now on a queued row (docketship#1483)', () => {
  it('disables Move to top on the press that is already first, with the reason as its tooltip, and names maxThreads in the Start now confirmation', async () => {
    const r = await withThreads([[8, 'running'], [9, 'running']], { maxThreads: 2 })
    await verb(r, 7, 'start')
    await verb(r, 10, 'start')
    const first = (await findRow(r, keyOf(7)))?.presentation.actions.find((a) => a.op === 'move-to-top')
    const second = (await findRow(r, keyOf(10)))?.presentation.actions.find((a) => a.op === 'move-to-top')
    expect(first?.disabled).toBe('this press is already first in line')
    expect(second?.disabled).toBeUndefined()
    expect((await findRow(r, keyOf(10)))?.presentation.actions.find((a) => a.op === 'start-now')?.confirm).toContain('maxThreads')
  })

  it('offers Start now right after Start on a row that is not queued, with a confirmation naming the cap', async () => {
    const r = await withThreads([[8, 'running']], { maxThreads: 1 })
    const ops = await opsOf(r, 7)
    expect(ops.indexOf('start')).toBeGreaterThanOrEqual(0)
    expect(ops.indexOf('start-now')).toBe(ops.indexOf('start') + 1)
    expect((await findRow(r, keyOf(7)))?.presentation.actions.find((a) => a.op === 'start-now')?.confirm).toContain('maxThreads')
  })

  it('launches a queued press at once with Start now, leaving the presses behind it in line, and counts it as running', async () => {
    const r = await withThreads([[8, 'running'], [9, 'running']], { maxThreads: 2 })
    await verb(r, 7, 'start')
    await verb(r, 10, 'start')
    expect((await verb(r, 10, 'start-now')).status).toBe(200)
    expect(r.machines.beta?.launches.map((l) => l.launch?.subjectKey)).toEqual([keyOf(10)])
    expect(await queueOf(r)).toEqual([keyOf(7)])
    expect(await until(() => labelOf(r, 10), (label) => !(label ?? '').includes('Queued'))).not.toContain('Queued')
    // Story 8's thread ends: one thread runs on the rows, and the Start now launch of story 10 still counts, so a later press queues against the cap of 2.
    r.machines.beta?.push([threadInState(8, 'p-beta', 'completed'), threadInState(9, 'p-beta', 'running')])
    await until(() => labelOf(r, 8), (label) => label !== 'Working')
    expect((await verb(r, 11, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect([...(await queueOf(r))].sort()).toEqual([keyOf(7), keyOf(11)].sort())
  })

  it('puts a queued press back at the front when its Start now launch fails', async () => {
    const r = await withThreads([[8, 'running'], [9, 'running']], { maxThreads: 2 })
    await verb(r, 7, 'start')
    await verb(r, 10, 'start')
    r.machines.beta!.answer = () => ({ error: { code: 'internal', message: 'T3 refused the launch' } })
    expect((await verb(r, 10, 'start-now')).status).toBeGreaterThanOrEqual(400)
    expect(await queueOf(r)).toContain(keyOf(10))
    expect(await until(() => labelOf(r, 10), (label) => label === 'Queued (2 running)')).toBe('Queued (2 running)')
  })

  it('launches a ready row that has no queued press with Start now, past the cap, once (the bridge answered it by running the Start)', async () => {
    const r = await withThreads([[8, 'running']], { maxThreads: 1 })
    expect((await opsOf(r, 7)).includes('start-now')).toBe(true)
    expect((await verb(r, 7, 'start-now')).status).toBe(200)
    expect(r.machines.beta?.launches.map((l) => l.launch)).toEqual([{ subjectKey: keyOf(7), kind: 'start' }])
    expect(await queueOf(r)).toEqual([])
  })

  it('refuses Start now on a row that holds a running thread with 409, and launches nothing', async () => {
    const r = await withThreads([[8, 'running']], { maxThreads: 1 })
    expect((await verb(r, 8, 'start-now')).status).toBe(409)
    expect(r.machines.beta?.launches).toEqual([])
  })
})
