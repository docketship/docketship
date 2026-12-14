// docketship#182: the hub asks TypeSafe for a pick on a Needs You card with no written recommendation, and the card then shows the pick. A real hub over fake agents; the TypeSafe call is injected.
// Before this test, `recommendationPick.sync` read the rows after `buildPageRows` had dropped each card's `recommendationRead`, so no card was ever sent and every live card showed no recommendation.
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, auth, REPO, type AgentThread } from '../../helpers/hub-rig.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/launch/ids.ts'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import type { RecommendationPickRequest } from '../../../src/core/recommendation-pick.ts'

afterEach(stopRigs)

const PR = 40
const KEY = `pr:${REPO}#${PR}`
const ID = threadIdFor(KEY, '00000000-0000-4000-8000-000000000040')
const redPr: MirrorPr = { number: PR, title: 'test: the guard reads a cast', state: 'open', draft: false, baseRef: 'develop', headRef: 'thread/40-x', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure', ext: { url: `https://github.com/${REPO}/pull/${PR}`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false, author: 'example-owner', authorIsBot: false } }
const HIGH = { ...DEFAULT_REPO_POLICY, risk: 'high', autoMerge: true }
const asking: AgentThread = { ...threadOf(PR, 'p-beta', { threadId: ID, branch: redPr.headRef }), openUserInput: { text: 'Post the reply on PR #40?', askedAt: '2026-11-06T11:59:40.000Z', questions: [{ question: 'Post the reply on PR #40?', header: 'PR reply', multiSelect: false, options: [{ label: 'Yes, post this reply', description: 'posts it' }, { label: 'No, do not post', description: 'keeps it' }] }] } }

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(20) }
interface Decision { recommendation?: string; recommendationDrafted?: string; options: Array<{ op: string; label: string }>; questions?: Array<{ options: Array<{ label: string }> }> }
const decision = async (url: string): Promise<Decision | undefined> =>
  ((await (await fetch(`${url}/api/rows/${encodeURIComponent(KEY)}`, { headers: auth })).json()) as { presentation: { decision?: Decision } }).presentation.decision

describe('a Needs You card with no written recommendation gets TypeSafe pick (docketship#182)', () => {
  it('sends the card to TypeSafe and shows the picked option as the recommendation', async () => {
    const calls: RecommendationPickRequest[] = []
    let pickOp = ''
    const recommendationPick = async (body: RecommendationPickRequest): Promise<unknown> => {
      calls.push(body)
      pickOp = Object.keys((body.questions.option as { criteria: Record<string, string> }).criteria)[0]!
      return { answers: { option: { choice: pickOp, confidence: 0.9, probabilities: { [pickOp]: 0.9 } }, fits: { noul: 0.9 } } }
    }
    const r = await rig({ prs: [redPr], betaThreads: [asking], policy: { [REPO]: HIGH }, rows: { recommendationPick } })
    await until(async () => (await decision(r.hub.url))?.recommendation !== undefined)
    expect(calls.length).toBeGreaterThan(0)
    const d = await decision(r.hub.url)
    expect(d?.recommendationDrafted).toBeDefined()
    // docketship#209: the card's one question replaces its buttons, so the pick ranges over the question's choices (`choice:<n>`), not Reply and Settle.
    const label = d!.options.find((o) => o.op === pickOp)?.label ?? d!.questions![0]!.options[Number(pickOp.replace('choice:', ''))]!.label
    expect(d?.recommendation).toMatch(new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\. `))
  })
})

// docketship#200: once TypeSafe kept a pick, Claude Haiku writes the card's reason and After this sentence. The Haiku call is injected.
describe('a card with a TypeSafe pick gets its reason from Claude Haiku (docketship#200)', () => {
  const pickAnswer = async (body: RecommendationPickRequest): Promise<unknown> => {
    const op = Object.keys((body.questions.option as { criteria: Record<string, string> }).criteria)[0]!
    return { answers: { option: { choice: op, confidence: 0.9, probabilities: { [op]: 0.9 } }, fits: { noul: 0.9 } } }
  }
  const haikuReply = { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"reason":"The reply names PR #40 and the thread asked for it.","after":"The reply posts on PR #40."}' }] }
  interface Shown extends Decision { after?: string }

  it('shows the picked option, Haiku reason and Haiku After this sentence, and calls Haiku once', async () => {
    const haiku: Array<{ model: string; text: string }> = []
    const cardReason = async (body: { model: string; messages: Array<{ content: string }> }): Promise<unknown> => { haiku.push({ model: body.model, text: body.messages[0]!.content }); return haikuReply }
    const r = await rig({ prs: [redPr], betaThreads: [asking], policy: { [REPO]: HIGH }, rows: { recommendationPick: pickAnswer, cardReason } })
    await until(async () => ((await decision(r.hub.url)) as Shown | undefined)?.after === 'The reply posts on PR #40.')
    const d = (await decision(r.hub.url)) as Shown
    expect(d.recommendation).toMatch(/\. The reply names PR #40 and the thread asked for it\.$/)
    expect(d.recommendationDrafted).toBeDefined()
    expect(d.after).toBe('The reply posts on PR #40.')
    expect(haiku.length).toBe(1)
    expect(haiku[0]!.model).toBe('claude-haiku-5-5')
    await sleep(150)
    expect(haiku.length).toBe(1)
  })

  it('keeps no recommendation and sends no Haiku call when TypeSafe kept no pick', async () => {
    const haiku: unknown[] = []
    const noPick = async (): Promise<unknown> => { throw new Error('TypeSafe answered 500') }
    const r = await rig({ prs: [redPr], betaThreads: [asking], policy: { [REPO]: HIGH }, rows: { recommendationPick: noPick, cardReason: async (b: unknown) => { haiku.push(b); return haikuReply } } })
    await sleep(300)
    const d = await decision(r.hub.url)
    expect(d?.recommendation).toBeUndefined()
    expect(haiku).toEqual([])
  })

  it('keeps TypeSafe wording when the Haiku call fails', async () => {
    const r = await rig({ prs: [redPr], betaThreads: [asking], policy: { [REPO]: HIGH }, rows: { recommendationPick: pickAnswer, cardReason: async () => { throw new Error('ANTHROPIC_API_KEY is unset') } } })
    await until(async () => (await decision(r.hub.url))?.recommendation !== undefined)
    await sleep(200)
    const d = await decision(r.hub.url)
    expect(d?.recommendation).toMatch(/TypeSafe picked this from/)
  })
})
