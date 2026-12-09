// docketship#2292: the model rule of a launch on the hub's verbs as the bridge's route has it (launch-model.test.ts, auto-model-select.test.ts, launch-factories-starter-deps.test.ts):
// request model > repo policy > config default; an autostart or Auto press asks the selector; the brief renders for the provider the launch resolved; an Answer or Review brief carries the Policy line.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SONNET, REPO, issue, keyOf, post, rig, stopRigs, verb, type Rig, type RigOptions, type Selection } from '../../helpers/hub-rig.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const OPUS = { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }
const FABLE = { instanceId: 'claudeAgent', model: 'claude-fable-5-1' }
const providers = [
  { instanceId: 'claudeAgent', label: 'Claude', models: ['claude-sonnet-5-5', 'claude-fable-5-1', 'claude-opus-5-5'].map((model) => ({ model, label: model })) },
  { instanceId: 'opencode', label: 'OpenCode', models: [{ model: 'openrouter/~z-ai/glm-flash-latest', label: 'GLM Flash Latest' }] },
]
const GLM = { instanceId: 'opencode', model: 'openrouter/~z-ai/glm-flash-latest' }
const pick = (model: { instanceId: string; model: string }): (() => Promise<Selection>) => async () => ({ modelSelection: model, tier: 'daily', kind: 'coding', tierSource: 'rule', lane: 'claude', percents: [10], notes: [] })
const OPENCODE_ONLY = ['AskUserQuestion', 'watch_pull_request', 't3_background_wait', '/goal', 'Stop-hook']
const PARKED = '## Done when\n- [ ] it works\n\n## Parked\n\n- Which retry cap does Login retry use?\n'

describe('the repo policy model (launch-model.test.ts)', () => {
  it('launches the repo-policy model when the body is empty', async () => {
    const r = await rig({ providers, modelPolicy: async () => ({ modelSelection: FABLE, policyModel: 'fable' }) })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(FABLE)
  })

  it('prefers the request body model over the repo policy', async () => {
    const r = await rig({ providers, modelPolicy: async () => ({ modelSelection: OPUS, policyModel: 'opus' }) })
    expect((await verb(r, 7, 'start', { modelSelection: FABLE })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(FABLE)
  })

  it('launches the config default and logs the action, row, model and reason when the policy has no model', async () => {
    const r = await rig({ providers, modelPolicy: async () => ({ reason: 'no registry entry' }) })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: SONNET.instanceId, model: SONNET.model })
    expect(r.logs).toContain(`start ${REPO}#7: model=${SONNET.model} instance=${SONNET.instanceId} source=config policy=no registry entry`)
  })

  it('logs no policy line when the policy resolves a model', async () => {
    const r = await rig({ providers, modelPolicy: async () => ({ modelSelection: FABLE, policyModel: 'fable' }) })
    await verb(r, 7, 'start')
    expect(r.logs.filter((l) => l.includes('policy='))).toEqual([])
  })
})

describe('Any Claude subscription (docketship#2474)', () => {
  const ANY = { instanceId: 'any-account', model: 'claude-sonnet-5-5' }
  const accounts = [
    { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] },
    { instanceId: 'claudeAgent_example-org', label: 'Claude (example-org)', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] },
  ]

  it('a Start on any-account launches on the account instance with the most 7-day room', async () => {
    const r = await rig({ providers: accounts, anyAccount: { instances: () => ['claudeAgent', 'claudeAgent_example-org'], pick: async () => 'claudeAgent_example-org' } })
    expect((await verb(r, 7, 'start', { modelSelection: ANY })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' })
  })

  it('a Start on any-account with no claude-swap account that maps to a T3 instance answers 400 and sends no launch', async () => {
    const r = await rig({ providers: accounts, anyAccount: { instances: () => [], pick: async () => undefined } })
    const res = await verb(r, 7, 'start', { modelSelection: ANY })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('Any Claude subscription found no claude-swap account that maps to a T3 instance')
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('a Start on any-account on a hub with no anyAccount source answers 400 and sends no launch', async () => {
    const r = await rig({ providers: accounts })
    expect((await verb(r, 7, 'start', { modelSelection: ANY })).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })
})

describe('the autostart selector (auto-model-select.test.ts)', () => {
  it('an autostart press launches the selector pick', async () => {
    const modelSelect = vi.fn(pick(GLM))
    const r = await rig({ providers, modelSelect })
    expect((await verb(r, 7, 'start', { autostart: true })).status).toBe(200)
    expect(modelSelect).toHaveBeenCalledTimes(1)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(GLM)
  })

  it('an autostart whose pick is absent from the catalog launches the policy model, else the config default', async () => {
    const absent = pick({ instanceId: 'opencode', model: 'openrouter/~deepseek/deepseek-v4-flash-latest' })
    const withPolicy = await rig({ providers, modelSelect: absent, modelPolicy: async () => ({ modelSelection: OPUS, policyModel: 'opus' }) })
    expect((await verb(withPolicy, 7, 'start', { autostart: true })).status).toBe(200)
    expect(withPolicy.machines.beta?.launches[0]?.modelSelection).toMatchObject(OPUS)
    const none = await rig({ providers, modelSelect: absent })
    await verb(none, 7, 'start', { autostart: true })
    expect(none.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: SONNET.instanceId, model: SONNET.model })
  })

  it('an Auto pick absent from the catalog falls back to the repo-policy model', async () => {
    const r = await rig({ providers, modelSelect: pick({ instanceId: 'opencode', model: 'nope' }), modelPolicy: async () => ({ modelSelection: OPUS, policyModel: 'opus' }) })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(OPUS)
  })
})

describe('the autostart selector logs one pick line', () => {
  // docketship#2273: replaces auto-model-select.test.ts 'with Jev unavailable, a Triage: Complex body ...' (its log assertion); the selector itself is covered by tests/unit/model-select.test.ts.
  it('an autostart press with the selector logs exactly one model-select line naming the story, tier, source, lane and percents', async () => {
    const r = await rig({ providers, modelSelect: pick(GLM) })
    expect((await verb(r, 7, 'start', { autostart: true })).status).toBe(200)
    const lines = r.logs.filter((l) => l.startsWith('model-select '))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(new RegExp(`^model-select ${REPO}#7: tier=daily kind=coding source=rule lane=claude percents=10 `))
  })
})

describe('the start log line names where the model came from', () => {
  // docketship#2273: replaces start-worktree.test.ts '#96' tests 'launches roles.parent.model fable ... and logs source=policy' and 'launches an explicit override and logs source=override'.
  it('logs source=policy when the repo policy picked the model', async () => {
    const r = await rig({ providers, modelPolicy: async () => ({ modelSelection: FABLE, policyModel: 'fable' }) })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.logs).toContain(`start ${REPO}#7: model=${FABLE.model} instance=${FABLE.instanceId} source=policy`)
  })

  it('logs source=override when the request body named the model', async () => {
    const r = await rig({ providers, modelPolicy: async () => ({ modelSelection: OPUS, policyModel: 'opus' }) })
    expect((await verb(r, 7, 'start', { modelSelection: FABLE })).status).toBe(200)
    expect(r.logs).toContain(`start ${REPO}#7: model=${FABLE.model} instance=${FABLE.instanceId} source=override`)
  })
})

describe('the brief follows the provider the launch resolved (docketship#1076)', () => {
  it('a Start that Auto routes to opencode sends a brief with no ask tool, MCP tool, /goal or Stop hook, and a ## Parked ending', async () => {
    const r = await rig({ providers, modelSelect: pick(GLM) })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    const sent = r.machines.beta?.launches[0]
    expect(sent?.modelSelection?.instanceId).toBe('opencode')
    for (const phrase of OPENCODE_ONLY) expect(sent?.brief ?? '', phrase).not.toContain(phrase)
    expect(sent?.brief).toContain('`## Parked`')
  })

  it('a launch that falls from opencode to Claude sends the Claude brief, not the one rendered for opencode', async () => {
    const r = await rig({ providers, modelSelect: pick(GLM) })
    r.machines.beta!.answer = (_command, n) => (n === 1 ? { error: { code: 'invalid', message: 'Provider instance "opencode" is disabled for project p-beta.' } } : { threadId: `thr-new-${n}` })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    const sent = r.machines.beta?.launches ?? []
    expect(sent).toHaveLength(2)
    expect(sent[0]?.brief).not.toContain('AskUserQuestion')
    expect(sent[1]?.modelSelection?.instanceId).toBe('claudeAgent')
    expect(sent[1]?.brief).toContain('AskUserQuestion')
    expect(sent[1]?.brief).toContain('t3_background_wait')
  })
})

describe('the Policy line of an Answer or Review brief (launch-factories-starter-deps.test.ts)', () => {
  const repoPolicy = () => ({ merge: true, risk: 'low', decide: 'guess' as const })
  const needsReview = [{ name: 'story' }, { name: 'approved' }, { name: 'needs-review' }]

  it('an Answer on a row whose repo has a policy launches a brief with that repo\'s Policy line', async () => {
    const r = await rig({ providers, repoPolicy, issues: [issue(1001, { body: PARKED })], betaThreads: [], venusThreads: [] })
    expect((await verb(r, 1001, 'answer')).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.brief).toContain('\nPolicy: merge=true risk=low decide=guess\n')
  })

  it('a Review sent to a configured environment carries the Policy line', async () => {
    const r = await rig({ providers, repoPolicy, issues: [issue(1002, { labels: needsReview })], betaThreads: [], venusThreads: [] })
    expect((await verb(r, 1002, 'review', { environmentId: 'env-venus' })).status).toBe(200)
    expect(r.machines.beta?.launches).toEqual([])
    expect(r.machines.venus?.launches[0]?.brief).toContain('\nPolicy: merge=true risk=low decide=guess\n')
  })
})

// The five conversation launches share the Start rule (#145): launch-model.test.ts ran it for each of them.
const label = (name: string) => ({ name, color: 'd93f0b' })
const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }
const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }
const ACTIONS = ['answer', 'answer-with-text', 'review', 'unblock', 'thread-on-this', 'fix'] as const
type Action = (typeof ACTIONS)[number]
const ROW: Record<Action, string> = { answer: keyOf(1001), 'answer-with-text': keyOf(1001), review: keyOf(1002), unblock: keyOf(1003), 'thread-on-this': keyOf(1004), fix: `pr:${REPO}#91` }
// docketship#2273: answer-with-text on a row with no live thread launches an Answer thread (replaces launch-model.test.ts 'startServer wires the model policy into answer-text (#145)'); its body carries the text beside any model field.
const ANSWER_TEXT = { text: 'Use jittered backoff.' }
const rowsRig = (options: RigOptions = {}): Promise<Rig> =>
  rig({
    issues: [issue(1001, { title: 'Answer row', body: PARKED }), issue(1002, { title: 'Review row', labels: [{ name: 'story' }, { name: 'approved' }, label('needs-review')] }), issue(1003, { title: 'Blocked row', labels: [{ name: 'story' }, { name: 'approved' }, label('on-hold')] }), issue(1004, { title: 'Thread row' }), issue(7), issue(8)],
    prs: [redPr], gh: ghFake, betaThreads: [], venusThreads: [], providers, ...options,
  })
const press = (r: Rig, action: Action, body: unknown = {}): Promise<Response> => {
  if (action !== 'answer-with-text') return post(r, ROW[action], action, body)
  return post(r, ROW[action], action, typeof body === 'string' ? JSON.stringify(ANSWER_TEXT) : { ...ANSWER_TEXT, ...(body as object) })
}

describe.each(ACTIONS)('rows/{id}:%s repo policy model (launch-model.test.ts #145)', (action) => {
  it('launches the repo-policy model when the body is empty, and the posted runtime mode when it names one', async () => {
    const r = await rowsRig({ modelPolicy: async () => ({ modelSelection: FABLE, policyModel: 'fable' }) })
    const res = await press(r, action)
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(FABLE)
    expect(r.machines.beta?.launches[0]?.runtimeMode).toBe('full-access')
  })

  it('launches the policy model when the body is an empty JSON object', async () => {
    const r = await rowsRig({ modelPolicy: async () => ({ modelSelection: FABLE, policyModel: 'fable' }) })
    expect((await press(r, action, '{}')).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(FABLE)
  })

  it('prefers the request body model over the repo policy', async () => {
    const r = await rowsRig({ modelPolicy: async () => ({ modelSelection: OPUS, policyModel: 'opus' }) })
    expect((await press(r, action, { modelSelection: FABLE })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(FABLE)
  })

  it('launches the config default, and logs the action, row, model and reason, when the policy has no model', async () => {
    const r = await rowsRig({ modelPolicy: async () => ({ reason: 'no registry entry' }) })
    expect((await press(r, action)).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: SONNET.instanceId, model: SONNET.model })
    expect(r.logs.some((line) => line.endsWith(`model=${SONNET.model} instance=${SONNET.instanceId} source=config policy=no registry entry`))).toBe(true)
  })

  it('logs no policy line when the policy resolves a model', async () => {
    const r = await rowsRig({ modelPolicy: async () => ({ modelSelection: FABLE, policyModel: 'fable' }) })
    await press(r, action)
    expect(r.logs.filter((l) => l.includes('policy='))).toEqual([])
  })
})
void verb
