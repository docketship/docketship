// docketship#4403 (reqts/self-healing.md, phase H3) invariant `question-on-closed-pr`: a PR thread asked a question, the PR merged or closed, and nothing cleared the question, so the thread was never settled.
// A real hub over fake agents on the real link; `gh` and the relay source are injected, so no test reaches GitHub or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, auth, REPO, type Rig, type AgentThread, type RigOptions } from '../../helpers/hub-rig.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/launch/ids.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import type { AnswerContext, AnswerDecision } from '../../../src/core/answer-pass.ts'

afterEach(stopRigs)

const PR = 40
const idOf = (n: number): string => threadIdFor(`pr:${REPO}#${PR}`, `00000000-0000-4000-8000-0000000000${n}`)
const ID = idOf(40)
const STORY_ID = threadIdFor(`story:${REPO}#8`, '00000000-0000-4000-8000-000000000008')
const KINDS = ['dismiss-question', 'message', 'settle', 'answer']
const QUESTION = 'Which backoff should the retry use?'

const quiet = (threadId = ID, extra: Partial<AgentThread> = {}): AgentThread => threadOf(PR, 'p-beta', { threadId, ...extra })
const asking = (threadId = ID, extra: Partial<AgentThread> = {}): AgentThread => quiet(threadId, { openUserInput: { text: QUESTION, askedAt: '2026-11-06T11:59:40.000Z' }, ...extra })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !check(); i += 1) await sleep(20) }

type PrState = 'OPEN' | 'MERGED' | 'CLOSED'

async function start(initial: PrState, threads: AgentThread[], extra: Partial<RigOptions> = {}, hubOver: Record<string, unknown> = {}) {
  const live = { state: initial }
  const ghCalls: string[][] = []
  const gh = {
    run: async (args: readonly string[]) => {
      ghCalls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: live.state, mergedAt: live.state === 'MERGED' ? '2026-11-06T11:59:50Z' : null, closedAt: live.state === 'OPEN' ? null : '2026-11-06T11:59:50Z' }), stderr: '' }
      if (args[0] === 'issue' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN' }), stderr: '' }
      if (args[0] === 'pr') return { stdout: '[]', stderr: '' }
      return { stdout: JSON.stringify({ number: PR, state: live.state === 'OPEN' ? 'open' : 'closed', body: '', labels: [] }), stderr: '' }
    },
  }
  let sink: DeliverySink | undefined
  const source: DeliverySource = { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }
  const r = await rig({ commandKinds: KINDS, gh, betaThreads: threads, ...extra, hubOver: { source, automationOwner: { holds: async () => true }, automationTickMs: 3_600_000, ...hubOver } })
  /** The `pull_request closed` delivery GitHub sends for a merge and for a close without one; `gh pr view` reads the same state from here on. */
  const closePr = (merged: boolean): void => {
    live.state = merged ? 'MERGED' : 'CLOSED'
    sink?.delivery({
      id: `d-closed-${merged}`, repo: REPO, event: 'pull_request', pr: PR, updatedAt: '2026-11-06T11:59:50Z',
      state: { action: 'closed', pull_request: { number: PR, title: `PR ${PR}`, state: 'closed', draft: false, merged, head: { sha: 'abc1234', ref: 'thread/40-x' }, base: { ref: 'develop' }, updated_at: '2026-11-06T11:59:50Z', labels: [], body: '' } },
    } as Parameters<DeliverySink['delivery']>[0])
  }
  return { r, ghCalls, closePr }
}

const sent = (r: Rig, kind: string, threadId?: string): Array<{ threadId?: string; text?: string }> => (r.machines.beta?.inbox.filter((m) => m.kind === kind && (threadId === undefined || m.threadId === threadId)) ?? [])
/** The close message: the hub still holds the question when it sends it, so a link that serves `answer` names the verb `answer`. */
const messages = (r: Rig, threadId?: string): Array<{ text?: string }> => [...sent(r, 'message', threadId), ...sent(r, 'answer', threadId)]
const prViews = (calls: string[][]): string[][] => calls.filter((c) => c[0] === 'pr' && c[1] === 'view')

describe('a PR thread holds a question when its PR closes (docketship#4403)', () => {
  it.each([
    ['merged', true, 'merged'],
    ['closed without a merge', false, 'closed without a merge'],
  ])('dismisses the question, says the PR %s, and settles the thread', async (_name, merged, words) => {
    const { r, closePr } = await start('OPEN', [quiet()])
    r.machines.beta!.push([asking()])
    await sleep(200)
    expect(sent(r, 'dismiss-question')).toEqual([])
    closePr(merged)
    await until(() => sent(r, 'settle').length === 1)
    expect(sent(r, 'dismiss-question')).toMatchObject([{ threadId: ID }])
    expect(sent(r, 'settle')).toMatchObject([{ threadId: ID }])
    expect(messages(r)).toMatchObject([{ text: expect.stringContaining(`${REPO}#${PR} ${words}`) }])
  })

  it('settles a thread that asks after its PR merged, with no delivery', async () => {
    const { r } = await start('MERGED', [quiet()])
    r.machines.beta!.push([asking()])
    await until(() => sent(r, 'settle').length === 1)
    expect(sent(r, 'dismiss-question')).toMatchObject([{ threadId: ID }])
  })

  it('settles a thread whose question a machine snapshot already held while its PR is closed', async () => {
    const { r } = await start('CLOSED', [asking()])
    await until(() => sent(r, 'settle').length === 1)
    expect(sent(r, 'dismiss-question')).toMatchObject([{ threadId: ID }])
    expect(sent(r, 'settle')).toMatchObject([{ threadId: ID }])
  })

  it('settles every PR thread of the PR that holds a question', async () => {
    const other = idOf(41)
    const { r, closePr } = await start('OPEN', [asking(ID), asking(other)])
    await sleep(200)
    closePr(true)
    await until(() => sent(r, 'settle').length === 2)
    expect(sent(r, 'settle').map((m) => m.threadId).sort()).toEqual([ID, other].sort())
    expect(sent(r, 'dismiss-question').map((m) => m.threadId).sort()).toEqual([ID, other].sort())
  })

  it('keeps the question while the PR is open', async () => {
    const { r, ghCalls } = await start('OPEN', [asking()])
    await until(() => prViews(ghCalls).length >= 1)
    await sleep(200)
    expect(prViews(ghCalls).length).toBeGreaterThanOrEqual(1)
    expect(sent(r, 'dismiss-question')).toEqual([])
    expect(sent(r, 'settle')).toEqual([])
  })

  it('leaves a story thread that links the PR to its own story', async () => {
    const linked = asking(STORY_ID, { pullRequests: [{ repo: REPO, number: PR, source: 'agent' }] } as Partial<AgentThread>)
    const { r, closePr } = await start('OPEN', [linked, asking(ID)])
    await sleep(200)
    closePr(true)
    await until(() => sent(r, 'settle', ID).length === 1)
    await sleep(200)
    expect(sent(r, 'dismiss-question', STORY_ID)).toEqual([])
    expect(sent(r, 'settle', STORY_ID)).toEqual([])
  })

  it('leaves no card for the owner and sends no model answer when the answer pass reads the PR as closed', async () => {
    const seen: AnswerContext[] = []
    const answerer = async (ctx: AnswerContext): Promise<AnswerDecision> => { seen.push(ctx); return { kind: 'decline', reason: 'unused' } }
    const { r } = await start('MERGED', [quiet()], { policy: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true } } }, { answerPass: { answerer } })
    r.machines.beta!.push([asking(ID, { openUserInput: { text: QUESTION, askedAt: '2026-11-06T11:59:40.000Z', questions: [{ question: QUESTION, header: 'Backoff', multiSelect: false, options: [{ label: '1 s', description: 'one' }, { label: '2 s', description: 'two' }] }] } })])
    await until(() => sent(r, 'settle').length === 1)
    await sleep(200)
    expect(seen).toEqual([])
    expect(await (await fetch(`${r.hub.url}/api/asks`, { headers: auth })).json()).toEqual([])
  })
})
