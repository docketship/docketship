// reqts/automation-liveness.md: GET /api/system/health lists each automation and flags an answer pass that is off while a question waits for it.
// The hub runs over a fake agent on the real WebSocket link; the model and `gh` are injected.
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.js'
import { afterEach, describe, expect, it } from 'vitest'
import { stopRigs, rig, threadOf, keyOf, auth, type Rig, type AgentThread } from '../../helpers/hub-rig.js'
import { threadIdFor } from '../../../src/launch/ids.ts'
import { OWNER_ONLY_DEFAULT, ownerOnlyVersion, type AnswerContext, type AnswerDecision } from '../../../src/core/answer-pass.ts'
import { renderTemplate } from '../../../src/templates/templates.ts'

afterEach(stopRigs)

const STORY = 8
const ID = threadIdFor(keyOf(STORY), '00000000-0000-4000-8000-000000000008')
const asking = (text: string): AgentThread => threadOf(STORY, 'p-beta', { threadId: ID, openUserInput: { text, askedAt: '2026-11-04T09:00:00.000Z' } })
const quiet = (): AgentThread => threadOf(STORY, 'p-beta', { threadId: ID })
const QUESTION = 'Which backoff should the retry use, 1 s or 2 s?'

const gh = {
  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    if (args[0] === 'pr') return { stdout: '[]', stderr: '' }
    if (args.includes('PATCH')) return { stdout: '{}', stderr: '' }
    return { stdout: JSON.stringify({ number: STORY, state: 'open', body: '## Done when\n- test: it works\n', labels: [], updated_at: issueUpdatedAt('## Done when\n- test: it works\n', 'open') }), stderr: '' }
  },
}
const answerer = (decide: AnswerDecision) => async (_ctx: AnswerContext): Promise<AnswerDecision> => decide

interface Automation { name: string; enabled: boolean; started: number; answered: number; lastStartedAt: string | null; reason: string | null; ruleVersion?: string }
interface Health { automations: Automation[]; down: Array<{ id: string; reason: string; since: string }> }
const health = async (r: Rig): Promise<Health> => (await (await fetch(`${r.hub.url}/api/system/health`, { headers: auth })).json()) as Health
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => Promise<boolean>): Promise<void> => { for (let i = 0; i < 200 && !(await check()); i += 1) await sleep(25) }

describe('GET /api/system/health automations', () => {
  // docketship#3834: the recommended-option rule runs whenever the hub has command verbs, so a hub with no model command still counts the question as started and raises no fault.
  it('lists the answer pass as on with no model command, counts the waiting question as started, and raises no fault', async () => {
    const r = await rig({ commandKinds: ['answer'], gh, betaThreads: [asking(QUESTION)] })
    await until(async () => ((await health(r)).automations[0]?.started ?? 0) === 1)
    const body = await health(r)
    expect(body.automations).toMatchObject([{ name: 'answer-pass', enabled: true, started: 1, answered: 0, reason: null }])
    expect(body.down).toEqual([])
  })

  it('lists the answer pass as on with no fault while no question is open', async () => {
    const r = await rig({ commandKinds: ['answer'], gh, betaThreads: [quiet()] })
    const body = await health(r)
    expect(body.automations).toMatchObject([{ name: 'answer-pass', enabled: true, started: 0, reason: null }])
    expect(body.down).toEqual([])
  })

  it('counts the passes of an enabled answer pass and raises no fault', async () => {
    const r = await rig({ commandKinds: ['answer'], gh, betaThreads: [asking(QUESTION)], hubOver: { answerPass: { answerer: answerer({ kind: 'answer', text: 'Use 2 s.', rejected: '1 s' }) } } })
    await until(async () => ((await health(r)).automations[0]?.answered ?? 0) === 1)
    const body = await health(r)
    expect(body.automations).toEqual([{ name: 'answer-pass', enabled: true, started: 1, answered: 1, lastStartedAt: '2026-11-06T12:00:00.000Z', reason: null, ruleVersion: ownerOnlyVersion(OWNER_ONLY_DEFAULT, renderTemplate('_owner-only', {}).trimEnd()) }])
    expect(body.down).toEqual([])
  })

  it('counts a declined pass as started and not answered', async () => {
    const r = await rig({ commandKinds: ['answer'], gh, betaThreads: [asking(QUESTION)], hubOver: { answerPass: { answerer: answerer({ kind: 'decline', reason: 'unsure' }) } } })
    await until(async () => ((await health(r)).automations[0]?.started ?? 0) === 1)
    expect((await health(r)).automations[0]).toMatchObject({ enabled: true, started: 1, answered: 0 })
  })
})
