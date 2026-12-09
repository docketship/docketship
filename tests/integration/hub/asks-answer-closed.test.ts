// docketship#3453: an option press on a card whose question closed after the page loaded reaches the thread as a `message`; a settled thread still answers 404.
// Fake agent on the real WebSocket link, as in ask.test.ts; no model, GitHub or T3 call.
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, keyOf, auth, type Rig, type AgentThread } from '../../helpers/hub-rig.js'
import { threadIdFor } from '../../../src/launch/ids.ts'

afterEach(async () => {
  await stopRigs()
})

const STORY = 8
const ID = threadIdFor(keyOf(STORY), '00000000-0000-4000-8000-000000000008')
const ASKED_AT = '2026-11-06T11:59:40.000Z'
const RUN = { status: 'completed', ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'run-8' }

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
const asking = (extra: Partial<AgentThread> = {}): AgentThread =>
  ({ ...threadOf(STORY, 'p-beta', { threadId: ID }), openUserInput: { text: ask.question, askedAt: ASKED_AT }, openAsk: ask, ...extra }) as AgentThread

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(20) }
const sentTo = (r: Rig, kind: string) => r.machines.beta?.inbox.filter((m) => m.kind === kind) ?? []
const listed = async (r: Rig): Promise<unknown[]> => (await (await fetch(`${r.hub.url}/api/asks`, { headers: auth })).json()) as unknown[]
const press = (r: Rig, label: string): Promise<Response> =>
  fetch(`${r.hub.url}/api/asks/${encodeURIComponent(ID)}:answer`, { method: 'POST', headers: auth, body: JSON.stringify({ label }) })

/** The page loaded a card, then the thread's question closed and its run completed (the thread is not settled). */
const closedAfterLoad = async (): Promise<Rig> => {
  const r = await rig({ commandKinds: ['answer', 'message'], betaThreads: [threadOf(STORY, 'p-beta', { threadId: ID })] })
  r.machines.beta!.push([asking()])
  await until(async () => (await listed(r)).length === 1)
  r.machines.beta!.push([asking({ openUserInput: null, openAsk: ask, runs: [RUN] } as Partial<AgentThread>)])
  await until(async () => (await listed(r)).length === 0)
  return r
}

describe('POST /api/asks/{id}:answer for a question that closed after the card loaded', () => {
  it('sends the label to an unsettled thread as one `message` and returns `delivered: message`', async () => {
    const r = await closedAfterLoad()
    const res = await press(r, 'SQLite')
    const body = (await res.json()) as Record<string, unknown>
    expect({ status: res.status, body }).toEqual({ status: 200, body: { threadId: ID, text: 'SQLite', delivered: 'message' } })
    await until(() => sentTo(r, 'message').length === 1)
    expect(sentTo(r, 'message')).toMatchObject([{ threadId: ID, text: 'SQLite' }])
  })

  it('answers 404 for a settled thread', async () => {
    const r = await closedAfterLoad()
    r.machines.beta!.push([asking({ openUserInput: null, openAsk: ask, runs: [RUN], settledAt: '2026-11-06T12:30:00.000Z' } as Partial<AgentThread>)])
    await sleep(150)
    expect((await press(r, 'SQLite')).status).toBe(404)
    expect(sentTo(r, 'message')).toEqual([])
  })
})
