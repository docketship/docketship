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
interface Decision { recommendation?: string; recommendationDrafted?: string; options: Array<{ op: string; label: string }> }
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
    expect(d?.recommendation).toMatch(new RegExp(`^${d!.options.find((o) => o.op === pickOp)!.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\. `))
  })
})
