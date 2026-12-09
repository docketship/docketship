// docketship#2998: the sandbox hub lists one typed ask from a fixture thread, so `drive` can read and click the ask card. The sandbox's own agent reads the fixture T3 database;
// the thread's assistant message carries a `docketship_ask` block and its runtime request is pending, which is what T3 holds for a thread that called AskUserQuestion.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkAsk } from '../../src/core/ask.js'
import { OWNER_ONLY_DEFAULT } from '../../src/core/answer-pass.js'
import { startHubSandbox, type HubSandbox } from '../../packages/hub/src/sandbox.ts'
import { realTmpDir } from '../helpers/tmp.js'

const TOKEN = 'sandbox-ask-token'
let sandbox: HubSandbox

beforeAll(async () => {
  sandbox = await startHubSandbox({ tmpRoot: realTmpDir('sandbox-ask-'), token: TOKEN, now: () => new Date(), newId: randomUUID, log: () => undefined })
}, 30_000)

afterAll(async () => {
  await sandbox?.stop()
})

const call = async (path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; json: unknown }> => {
  const response = await fetch(`${sandbox.url}${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  return { status: response.status, json: await response.json() }
}

interface AskCardJson {
  threadId: string
  ask: Parameters<typeof checkAsk>[0]
  frees: number
}

describe('the sandbox hub lists a fixture ask (#2998)', () => {
  it('GET /api/asks answers one card whose ask passes the hub check', async () => {
    const { status, json } = await call('/api/asks')
    expect(status).toBe(200)
    const cards = json as AskCardJson[]
    expect(cards).toHaveLength(1)
    const [card] = cards
    expect(card?.threadId).toBe('sandbox-thread-ask')
    expect(card?.ask.options.length).toBeGreaterThanOrEqual(2)
    expect(checkAsk(card!.ask, OWNER_ONLY_DEFAULT)).toEqual({ ok: true })
  })

  it('the agent reports the fixture thread with its typed ask and a pending request', async () => {
    const { json } = await call('/api/threads/sandbox-thread-ask')
    const thread = json as { openAsk?: { question: string }; openUserInput?: { text: string } | null }
    expect(thread.openAsk?.question).not.toBe('')
    expect(thread.openUserInput?.text).toBeTruthy()
  })

  it('POST /api/asks/{id}:answer with an option label sends the label to the thread', async () => {
    const [card] = (await call('/api/asks')).json as AskCardJson[]
    const label = card?.ask.options[0]?.label ?? ''
    const { status, json } = await call('/api/asks/sandbox-thread-ask:answer', { method: 'POST', body: { label } })
    expect(status).toBe(200)
    expect(json).toEqual({ threadId: 'sandbox-thread-ask', text: label })
  })
})
