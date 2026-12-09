// docketship#3446: a thread whose pending question has waited past `limits.total.parkAfterMinutes` is parked. The hub keeps the question on the needs-you card, interrupts the run so the
// thread's Claude process exits, and counts the thread as `waiting` instead of `busy`. The owner's answer goes out as a message, which resumes the session.
// The hub runs over a fake agent on the real WebSocket link, with a fixed clock (2026-11-06T12:00:00Z); no test calls T3, a model or GitHub.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, keyOf, auth, type Rig, type AgentThread } from '../../helpers/hub-rig.js'
import { threadIdFor } from '../../../src/launch/ids.ts'

const dirs: string[] = []
afterEach(async () => {
  await stopRigs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NOW = '2026-11-06T12:00:00.000Z'
const OLD = threadIdFor(keyOf(8), '00000000-0000-4000-8000-000000000008')
const YOUNG = threadIdFor(keyOf(9), '00000000-0000-4000-8000-000000000009')
const minutesAgo = (n: number): string => new Date(Date.parse(NOW) - n * 60_000).toISOString()

const ask = {
  class: 'architecture',
  question: 'Which store holds the order?',
  why: 'Stories 3 and 4 both write it.',
  blocks: ['acme/app#3'],
  options: [
    { label: 'SQLite', pros: 'one file', cons: 'one writer', evidence: [] },
    { label: 'Redis', pros: 'shared', cons: 'a second service', evidence: [] },
  ],
  pick: 'SQLite',
}
/** The thread as the agent reports it while T3 holds the pending request, which began `age` minutes before the clock. */
const waiting = (threadId: string, story: number, age: number): AgentThread =>
  ({ ...threadOf(story, 'p-beta', { threadId }), openUserInput: { text: ask.question, askedAt: minutesAgo(age) }, openAsk: ask }) as AgentThread
/** The thread as the agent reports it after the interrupt: the run ended, T3 holds no pending request, and the typed block is gone from the window. */
const interrupted = (threadId: string, story: number): AgentThread =>
  ({ ...threadOf(story, 'p-beta', { threadId, runs: [{ status: 'interrupted', ordinal: 1, requestedAt: minutesAgo(40), runId: `run-${story}` }] }), openUserInput: null }) as AgentThread

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(20) }
const sentTo = (r: Rig, kind: string) => r.machines.beta?.inbox.filter((m) => m.kind === kind) ?? []
const fakeGh = { async run(): Promise<{ stdout: string; stderr: string }> { return { stdout: JSON.stringify({ number: 8, state: 'open', body: '## Done when\n- test: x\n', labels: [] }), stderr: '' } } }

const start = async (): Promise<Rig> => {
  const journalDir = mkdtempSync(join(tmpdir(), 'park-journal-'))
  dirs.push(journalDir)
  const r = await rig({ commandKinds: ['answer', 'interrupt'], gh: fakeGh, betaThreads: [], hubOver: { journalDir, parkCheckMs: 20 } })
  // A fresh load report, so `GET /api/env` lists the machine.
  r.machines.beta!.send({ kind: 'samples', resources: { sampledAt: Date.parse(NOW), cpuUtilization: 0.06, cpuCount: 8, availableMemoryBytes: 16 * 1024 ** 3, totalMemoryBytes: 32 * 1024 ** 3, loadOne: 0.5 } })
  return r
}
interface Card { threadId: string; parked?: boolean; ask: { question: string; options: Array<{ label: string }> } }
const cards = async (r: Rig): Promise<Card[]> => (await fetch(`${r.hub.url}/api/asks`, { headers: auth })).json() as never
const slots = async (r: Rig): Promise<unknown> => {
  const view = (await (await fetch(`${r.hub.url}/api/env`, { headers: auth })).json()) as { machines: Array<{ machine: string; slots: unknown }> }
  return view.machines.find((m) => m.machine === 'beta')?.slots
}
/** Saves `total.parkAfterMinutes` and waits until the hub reads it back, since the stored limits reach the pass through the ledger's poll. */
const saveParkAfter = async (r: Rig, minutes: number): Promise<void> => {
  const saved = await fetch(`${r.hub.url}/api/limits:save`, { method: 'POST', headers: auth, body: JSON.stringify({ total: { parkAfterMinutes: minutes } }) })
  expect(saved.status).toBe(200)
  await until(async () => ((await (await fetch(`${r.hub.url}/api/limits`, { headers: auth })).json()) as { limits?: { total?: { parkAfterMinutes?: number } } }).limits?.total?.parkAfterMinutes === minutes)
  await sleep(100)
}
interface StoryRow { key: string; presentation?: { decision?: { questions?: Array<{ question: string; options: Array<{ label: string }> }> } } }
const storyRow = async (r: Rig, story: number): Promise<StoryRow | undefined> =>
  ((await (await fetch(`${r.hub.url}/api/rows?$limit=1000`, { headers: auth })).json()) as { data: StoryRow[] }).data.find((x) => x.key === `story:acme/app#${story}`)
const parkedJournal = async (r: Rig): Promise<Array<{ threadId: string; kind: string }>> =>
  ((await (await fetch(`${r.hub.url}/api/journal?rule=park-waiting`, { headers: auth })).json()) as { events?: Array<{ threadId: string; kind: string }> }).events ?? []

describe('parking a thread that waits on the owner', () => {
  it('interrupts a thread whose question is 31 minutes old, once, and leaves one that is 29 minutes old', async () => {
    const r = await start()
    r.machines.beta!.push([waiting(OLD, 8, 31), waiting(YOUNG, 9, 29)])
    await until(() => sentTo(r, 'interrupt').length === 1)
    await sleep(150)
    expect(sentTo(r, 'interrupt')).toMatchObject([{ threadId: OLD }])
    // The same report again sends no second interrupt.
    r.machines.beta!.push([waiting(OLD, 8, 31)])
    await sleep(150)
    expect(sentTo(r, 'interrupt')).toHaveLength(1)
  })

  it('journals rule.park-waiting for each parked thread and for no other', async () => {
    const r = await start()
    r.machines.beta!.push([waiting(OLD, 8, 31), waiting(YOUNG, 9, 29)])
    await until(async () => (await parkedJournal(r)).length === 1)
    expect((await parkedJournal(r)).map((e) => [e.threadId, e.kind])).toEqual([[OLD, 'rule.park-waiting']])
  })

  it('keeps the question and its options on the card after the run ends, and a press sends the option label as a message', async () => {
    const r = await start()
    r.machines.beta!.push([waiting(OLD, 8, 31)])
    await until(() => sentTo(r, 'interrupt').length === 1)
    r.machines.beta!.push([interrupted(OLD, 8)])
    await until(async () => (await cards(r)).some((c) => c.parked === true))
    const card = (await cards(r)).find((c) => c.threadId === OLD)
    expect(card).toMatchObject({ parked: true, ask: { question: ask.question, options: [{ label: 'SQLite' }, { label: 'Redis' }] } })
    const res = await fetch(`${r.hub.url}/api/asks/${encodeURIComponent(OLD)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify({ label: 'Redis' }) })
    expect(res.status).toBe(200)
    await until(() => sentTo(r, 'answer').length === 1)
    expect(sentTo(r, 'answer')).toMatchObject([{ threadId: OLD, text: 'Redis' }])
  })

  it('keeps the options of a thread\'s AskUserQuestion on the card after the run ends, when the agent no longer reports the request (docketship#3629)', async () => {
    const r = await start()
    const questions = [{ question: 'Which store holds the order?', header: 'Store', multiSelect: false, options: [{ label: 'SQLite', description: 'one file' }, { label: 'Redis', description: 'shared' }] }]
    r.machines.beta!.push([{ ...waiting(OLD, 8, 31), openAsk: null, openUserInput: { text: ask.question, askedAt: minutesAgo(31), questions } } as AgentThread])
    await until(() => sentTo(r, 'interrupt').length === 1)
    r.machines.beta!.push([interrupted(OLD, 8)])
    await until(async () => (await storyRow(r, 8))?.presentation?.decision !== undefined)
    const row = await storyRow(r, 8)
    expect(row?.presentation?.decision?.questions).toMatchObject([{ question: ask.question, options: [{ label: 'SQLite' }, { label: 'Redis' }] }])
  })

  it('drops the parked card when a new run starts', async () => {
    const r = await start()
    r.machines.beta!.push([waiting(OLD, 8, 31)])
    await until(() => sentTo(r, 'interrupt').length === 1)
    r.machines.beta!.push([interrupted(OLD, 8)])
    await until(async () => (await cards(r)).length === 1)
    r.machines.beta!.push([threadOf(8, 'p-beta', { threadId: OLD, runs: [{ status: 'running', ordinal: 2, requestedAt: minutesAgo(0), runId: 'run-8b' }, { status: 'interrupted', ordinal: 1, requestedAt: minutesAgo(40), runId: 'run-8' }] })])
    await until(async () => (await cards(r)).length === 0)
    expect(await cards(r)).toEqual([])
  })

  it('counts a parked thread as waiting, not busy, even before the agent reports the run ended', async () => {
    const r = await start()
    const working = threadOf(10, 'p-beta', { threadId: threadIdFor(keyOf(10), '00000000-0000-4000-8000-000000000010') })
    r.machines.beta!.push([waiting(OLD, 8, 31), working])
    await until(() => sentTo(r, 'interrupt').length === 1)
    await until(async () => (await slots(r) as { waiting?: number } | null)?.waiting === 1)
    expect(await slots(r)).toEqual({ total: 4, busy: 1, reserved: 2, waiting: 1 })
  })

  it('parks nothing when parkAfterMinutes is 0', async () => {
    const r = await start()
    await saveParkAfter(r, 0)
    r.machines.beta!.push([waiting(OLD, 8, 600)])
    await sleep(300)
    expect(sentTo(r, 'interrupt')).toEqual([])
    expect(await slots(r)).toMatchObject({ busy: 1, waiting: 0 })
  })

  it('parks at a stored parkAfterMinutes: 10 a question that is 11 minutes old', async () => {
    const r = await start()
    await saveParkAfter(r, 10)
    r.machines.beta!.push([waiting(OLD, 8, 11)])
    await until(() => sentTo(r, 'interrupt').length === 1)
    expect(sentTo(r, 'interrupt')).toMatchObject([{ threadId: OLD }])
  })
})
