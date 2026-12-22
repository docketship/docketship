// docketship#3834 (reqts/answer-pass.md, "Tier 0"): a story thread's question outside the owner-only list never reaches the owner. The hub applies the option the thread marked (Recommended)
// and writes one `brief-defect` automation record; a question with no marked option stays on the Needs page as a broken brief, with the same record.
// A real hub over fake agents on the real link. No model and no `gh` are configured, so the rule runs alone.
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, keyOf, auth, type Rig, type AgentThread } from '../../helpers/hub-rig.js'
import { threadIdFor } from '../../../src/launch/ids.ts'
import { HUB_ANSWER_MARKS } from '@docketship/contracts'

afterEach(stopRigs)

const STORY = 8
const ID = threadIdFor(keyOf(STORY), '00000000-0000-4000-8000-000000000008')
const ASKED_AT = '2026-11-06T11:59:40.000Z'
const quiet = (): AgentThread => threadOf(STORY, 'p-beta', { threadId: ID })
const opt = (label: string) => ({ label, description: `${label} description` })
const asking = (text: string, labels: string[]): AgentThread => ({ ...quiet(), openUserInput: { text, askedAt: ASKED_AT, questions: [{ question: text, header: 'Q', multiSelect: false, options: labels.map(opt) }] } })

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(20) }
const start = (): Promise<Rig> => rig({ commandKinds: ['answer'], betaThreads: [quiet()] })
const sent = (r: Rig, kind: string) => r.machines.beta?.inbox.filter((m) => m.kind === kind) ?? []
const defects = async (r: Rig): Promise<Array<{ threadId: string; value: string | null }>> => Object.values(await r.ledger.getAllRecords('automation') as Record<string, { rule: string; threadId: string; value: string | null }>).filter((x) => x.rule === 'brief-defect')
const cards = async (r: Rig): Promise<Array<{ threadId: string; untyped?: boolean; ask: { why: string; question: string } }>> => (await (await fetch(`${r.hub.url}/api/asks`, { headers: auth })).json()) as never

describe('a question outside the owner-only list (docketship#3834)', () => {
  it('applies the recommended option, writes one brief-defect naming the question, and shows no card', async () => {
    const r = await start()
    const question = 'Post this comment on PR #12?'
    r.machines.beta!.push([asking(question, ['Post it (Recommended)', 'Hold it'])])
    await until(() => sent(r, 'answer').length === 1)
    expect(sent(r, 'answer')).toMatchObject([{ threadId: ID, text: expect.stringMatching(/^Post it\n/) }])
    expect(sent(r, 'answer')[0]).toMatchObject({ text: expect.not.stringContaining('(Recommended)\n') })
    // docketship#315: the agent tells this answer from the owner's by the note it carries.
    expect(HUB_ANSWER_MARKS.some((mark) => String((sent(r, 'answer')[0] as { text?: string }).text).includes(mark))).toBe(true)
    await until(async () => (await defects(r)).length === 1)
    const written = await defects(r)
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ threadId: ID, value: expect.stringContaining(question) })
    expect(await cards(r)).toEqual([])
    // The same question reported again changes nothing.
    r.machines.beta!.push([asking(question, ['Post it (Recommended)', 'Hold it'])])
    await sleep(150)
    expect(sent(r, 'answer')).toHaveLength(1)
    expect(await defects(r)).toHaveLength(1)
  })

  it('keeps an `Owner-only: secret` question as a card, with no record and no answer', async () => {
    const r = await start()
    r.machines.beta!.push([asking('Owner-only: secret\nWhich value should the token use?', ['Value A (Recommended)', 'Value B'])])
    await until(async () => (await cards(r)).length === 1)
    const [card] = await cards(r)
    expect(card).toMatchObject({ threadId: ID, untyped: true, ask: { why: '' } })
    expect(sent(r, 'answer')).toEqual([])
    expect(await defects(r)).toEqual([])
  })

  it('shows a card that says the thread broke the brief when no option is marked, and writes one brief-defect', async () => {
    const r = await start()
    const question = 'Should Claude push the branch and open the PR?'
    r.machines.beta!.push([asking(question, ['Yes, push', 'No, hold'])])
    await until(async () => (await cards(r)).length === 1)
    const [card] = await cards(r)
    expect(card?.ask.why).toContain('The thread broke the brief')
    expect(card?.ask.question).toBe(question)
    expect(sent(r, 'answer')).toEqual([])
    await until(async () => (await defects(r)).length === 1)
    expect(await defects(r)).toMatchObject([{ threadId: ID, value: expect.stringContaining(question) }])
  })

  it('backfills an open card: POST /api/asks:backfill answers the question whose options now mark a recommendation and reports the count', async () => {
    const r = await start()
    const question = 'Post this comment on PR #12?'
    // An agent that predates the options sends the question alone; the card stays.
    r.machines.beta!.push([{ ...quiet(), openUserInput: { text: question, askedAt: ASKED_AT } }])
    await until(async () => (await cards(r)).length === 1)
    // The agent reports the same question again, now with its options.
    r.machines.beta!.push([asking(question, ['Post it (Recommended)', 'Hold it'])])
    await sleep(100)
    const res = await fetch(`${r.hub.url}/api/asks:backfill`, { method: 'POST', headers: auth, body: '{}' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ answered: 1, remaining: 0 })
    expect(sent(r, 'answer')).toMatchObject([{ threadId: ID, text: expect.stringMatching(/^Post it\n/) }])
    expect(await defects(r)).toHaveLength(1)
  })
})
