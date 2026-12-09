// docketship#2714 (reqts/self-healing.md, phase H3): a thread that reports a question while its story is closed has the question dismissed on that report, with no story-close event.
// The hub runs over a fake agent on the real WebSocket link; `gh` and the answer pass's model are injected, so no test reaches GitHub or a model.
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, keyOf, type Rig, type AgentThread } from '../../helpers/hub-rig.js'
import { threadIdFor } from '../../../src/launch/ids.ts'
import type { AnswerContext, AnswerDecision } from '../../../src/core/answer-pass.ts'

afterEach(stopRigs)

const STORY = 8
const ID = threadIdFor(keyOf(STORY), '00000000-0000-4000-8000-000000000008')
const KINDS = ['dismiss-question', 'message', 'settle', 'answer']
const quiet = (): AgentThread => threadOf(STORY, 'p-beta', { threadId: ID })
const asking = (): AgentThread => ({ ...quiet(), openUserInput: { text: 'Which backoff should the retry use?', askedAt: '2026-11-06T11:59:40.000Z' } })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !check(); i += 1) await sleep(20) }

const start = async (state: 'open' | 'closed', threads: AgentThread[]): Promise<{ r: Rig; ghCalls: string[][]; models: AnswerContext[] }> => {
  const ghCalls: string[][] = []
  const models: AnswerContext[] = []
  const gh = {
    run: async (args: readonly string[]) => {
      ghCalls.push([...args])
      return { stdout: JSON.stringify({ state: args[0] === 'issue' ? state.toUpperCase() : state, stateReason: 'COMPLETED', closedAt: '2026-11-06T11:00:00Z', number: STORY, body: '', labels: [] }), stderr: '' }
    },
  }
  const answerer = async (ctx: AnswerContext): Promise<AnswerDecision> => { models.push(ctx); return { kind: 'escalate', reason: 'no basis' } as unknown as AnswerDecision }
  const r = await rig({ commandKinds: KINDS, gh, betaThreads: threads, hubOver: { automationOwner: { holds: async () => true }, automationTickMs: 3_600_000, answerPass: { answerer } } })
  return { r, ghCalls, models }
}
const sent = (r: Rig, kind: string): unknown[] => r.machines.beta?.inbox.filter((m) => m.kind === kind) ?? []
const storyReads = (calls: string[][]): string[][] => calls.filter((c) => c[0] === 'issue' && c[1] === 'view')

describe('a thread reports a question while its story is closed', () => {
  it('dismisses the question, sends one message and settles the thread, without a story-close event, and starts no answer pass', async () => {
    const { r, ghCalls, models } = await start('closed', [quiet()])
    r.machines.beta!.push([asking()])
    await until(() => sent(r, 'settle').length === 1)
    expect(sent(r, 'dismiss-question')).toMatchObject([{ threadId: ID }])
    // The hub still holds the question when it sends the message, so a link that serves `answer` names the verb `answer`; the agent reads T3 fresh and sends a plain message once the dismissal landed.
    expect([...sent(r, 'message'), ...sent(r, 'answer')]).toHaveLength(1)
    expect(sent(r, 'settle')).toHaveLength(1)
    expect(storyReads(ghCalls)).toHaveLength(1)
    expect(models).toEqual([])
  })

  it('leaves the question for the answer pass while the story is open', async () => {
    const { r, models } = await start('open', [quiet()])
    r.machines.beta!.push([asking()])
    await until(() => models.length === 1)
    expect(models).toHaveLength(1)
    expect(sent(r, 'dismiss-question')).toEqual([])
    expect(sent(r, 'settle')).toEqual([])
  })

  it('heals a question the thread already held when its machine reports a snapshot', async () => {
    const { r } = await start('closed', [asking()])
    await until(() => sent(r, 'settle').length === 1)
    expect(sent(r, 'dismiss-question')).toMatchObject([{ threadId: ID }])
  })

  it('reads no story for a thread change that carries no question', async () => {
    const { r, ghCalls } = await start('closed', [quiet()])
    r.machines.beta!.push([{ ...quiet(), updatedAt: '2026-11-06T11:59:50.000Z' }])
    await sleep(200)
    expect(storyReads(ghCalls)).toEqual([])
    expect(sent(r, 'dismiss-question')).toEqual([])
  })
})
