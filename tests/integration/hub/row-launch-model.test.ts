// docketship#2273: the model rule of every launch verb on `POST /api/rows/{id}:<verb>`, ported from the bridge route's tests (launch-model.test.ts, auto-model-select.test.ts).
// Request override > config default; `modelMode: 'auto'` runs the hub's selector and launches only a pick the catalog lists, level included; a refused instance retries on the default.
// The hub has no repo-policy model, so the policy rungs of the bridge's rule are not tested here (see the HUB GAP list in the batch report).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OPUS, SONNET, REPO, issue, keyOf, rig, stopRigs, verb, post, type Rig, type RigOptions, type Selection } from '../../helpers/hub-rig.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'

// A rig starts a hub and two agent sockets; a busy machine can take several seconds for that.
vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const FABLE = { instanceId: 'claudeAgent', model: 'claude-fable-5-1' }
const label = (name: string) => ({ name, color: 'd93f0b' })
const PARKED = '## Done when\n- [ ] it works\n\n## Parked\n\n- Which retry cap does Login retry use?\n'
const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }

const ACTIONS = ['answer', 'review', 'unblock', 'thread-on-this', 'fix'] as const
type Action = (typeof ACTIONS)[number]
/** The row each action runs on: a parked question (answer), a needs-review story (review), an on-hold story (unblock), a ready story (thread), a red PR (fix). */
const ROW: Record<Action, string> = { answer: keyOf(1001), review: keyOf(1002), unblock: keyOf(1003), 'thread-on-this': keyOf(1004), fix: `pr:${REPO}#91` }
const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }

const rowsRig = (options: RigOptions = {}): Promise<Rig> =>
  rig({
    issues: [issue(1001, { title: 'Answer row', body: PARKED }), issue(1002, { title: 'Review row', labels: [{ name: 'story' }, { name: 'approved' }, label('needs-review')] }), issue(1003, { title: 'Blocked row', labels: [{ name: 'story' }, { name: 'approved' }, label('on-hold')] }), issue(1004, { title: 'Thread row' }), issue(7), issue(8)],
    prs: [redPr],
    gh: ghFake,
    betaThreads: [], venusThreads: [],
    ...options,
  })
const press = (r: Rig, action: Action, body: unknown = {}): Promise<Response> => post(r, ROW[action], action, body)
const pick = (model: { instanceId: string; model: string; options?: Array<{ id: string; value: string | boolean }> }): (() => Promise<Selection>) => async () => ({ modelSelection: model, tier: 'daily', tierSource: 'rule', lane: 'claude', percents: [10], notes: [] })

describe.each(ACTIONS)('rows/{id}:%s model rule (docketship#145 ported)', (action) => {
  const providers = [{ instanceId: 'claudeAgent', label: 'Claude', models: ['claude-sonnet-5-5', 'claude-fable-5-1', 'claude-opus-5-5'].map((model) => ({ model, label: model })) }]

  it('launches the modelSelection and runtimeMode in the request body', async () => {
    const r = await rowsRig({ providers })
    const res = await press(r, action, { modelSelection: FABLE, runtimeMode: 'approval-required' })
    expect(res.status, await res.clone().text()).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent?.modelSelection).toMatchObject(FABLE)
    expect(sent?.runtimeMode).toBe('approval-required')
  })

  it('launches the configured model and runtimeMode when the body is empty', async () => {
    const r = await rowsRig({ providers })
    expect((await press(r, action)).status).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent?.modelSelection).toMatchObject({ instanceId: SONNET.instanceId, model: SONNET.model })
    expect(sent?.runtimeMode).toBe('full-access')
  })

  it('launches the selector pick for modelMode auto and skips the selector for a manual pick', async () => {
    const modelSelect = vi.fn(pick({ instanceId: 'claudeAgent', model: 'claude-opus-5-5' }))
    const auto = await rowsRig({ providers, modelSelect })
    expect((await press(auto, action, { modelMode: 'auto' })).status).toBe(200)
    expect(auto.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-opus-5-5' })
    expect(modelSelect).toHaveBeenCalledTimes(1)
    const manual = await rowsRig({ providers, modelSelect })
    await press(manual, action, { modelMode: 'auto', modelSelection: FABLE })
    expect(manual.machines.beta?.launches[0]?.modelSelection).toMatchObject(FABLE)
    expect(modelSelect).toHaveBeenCalledTimes(1)
  })

  it('answers 400 and launches nothing for a model the provider catalog lacks', async () => {
    const r = await rowsRig({ providers })
    expect((await press(r, action, { modelSelection: { instanceId: 'claudeAgent', model: 'claude-nope-1' } })).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 400 for an unknown runtimeMode', async () => {
    const r = await rowsRig({ providers })
    expect((await press(r, action, { runtimeMode: 'yolo' })).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('answers 400 for a body that is not JSON', async () => {
    const r = await rowsRig({ providers })
    expect((await press(r, action, '{nope')).status).toBe(400)
    expect(r.machines.beta?.launches).toEqual([])
  })
})

// docketship#2273: replaces fix-button.test.ts 'an autostarted Fix for a PR runs the model selector at the daily tier and launches its pick'.
describe('the selector pick of a Fix press on a PR row', () => {
  const providers = [{ instanceId: 'claudeAgent', label: 'Claude', models: ['claude-sonnet-5-5', 'claude-opus-5-5'].map((model) => ({ model, label: model })) }]
  it.each([{ modelMode: 'auto' }, { autostart: true }])('runs the selector at the daily tier for the PR number and launches its pick (%j)', async (body) => {
    const modelSelect = vi.fn(pick({ instanceId: 'claudeAgent', model: 'claude-opus-5-5' }))
    const r = await rowsRig({ providers, modelSelect })
    const res = await press(r, 'fix', body)
    expect(res.status, await res.clone().text()).toBe(200)
    expect(modelSelect).toHaveBeenCalledWith(expect.objectContaining({ repo: REPO, number: 91, tier: 'daily' }))
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-opus-5-5' })
  })
})

describe('Auto from the page (#804 ported)', () => {
  const catalog = [
    { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }, { model: 'claude-opus-5-5', label: 'Opus', reasoning: { optionId: 'effort', levels: ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id, label: id })) } }] },
    { instanceId: 'opencode', label: 'OpenCode', models: [{ model: 'openrouter/~z-ai/glm-flash-latest', label: 'GLM Flash Latest', reasoning: { optionId: 'variant', levels: [{ id: 'high', label: 'High' }] } }] },
  ]
  const GLM = { instanceId: 'opencode', model: 'openrouter/~z-ai/glm-flash-latest', options: [{ id: 'variant', value: 'high' }] }

  it('a Start with modelMode auto launches the selector pick with its options', async () => {
    const r = await rig({ providers: catalog, modelSelect: pick(GLM) })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toEqual({ instanceId: 'opencode', model: 'openrouter/~z-ai/glm-flash-latest', options: { variant: 'high' } })
  })

  it('a Start with no modelMode keeps the configured model, sends no options of its own, and never runs the selector', async () => {
    const modelSelect = vi.fn(pick(GLM))
    const r = await rig({ providers: catalog, modelSelect, configured: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' } })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const sent = r.machines.beta?.launches[0]
    expect(sent?.modelSelection).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    expect(Object.keys(sent?.modelSelection ?? {})).not.toContain('options')
    expect(modelSelect).not.toHaveBeenCalled()
  })

  it('an explicit modelSelection wins over modelMode auto', async () => {
    const modelSelect = vi.fn(pick(GLM))
    const r = await rig({ providers: catalog, modelSelect })
    const chosen = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }] }
    expect((await verb(r, 7, 'start', { modelMode: 'auto', modelSelection: chosen })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toEqual({ instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } })
    expect(modelSelect).not.toHaveBeenCalled()
  })

  it('a pick absent from the catalog launches the configured model', async () => {
    const r = await rig({ providers: catalog, modelSelect: pick({ instanceId: 'opencode', model: 'openrouter/~deepseek/deepseek-v4-flash-latest' }) })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
  })

  it('a pick whose level the catalog model does not list launches the configured model', async () => {
    const trimmed = catalog.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m, ...(m.reasoning === undefined ? {} : { reasoning: { optionId: 'effort', levels: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] } }) })) }))
    const r = await rig({ providers: trimmed, modelSelect: pick({ instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'xhigh' }] }) })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
  })

  it('launches the configured model when the selector throws', async () => {
    const r = await rig({ providers: catalog, modelSelect: async () => { throw new Error('claude-swap exploded') } })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
  })

  it('an Auto pick on an instance T3 disables for the project launches again on the configured model', async () => {
    const r = await rig({ providers: catalog, modelSelect: pick(GLM) })
    r.machines.beta!.answer = (_command, n) => (n === 1 ? { error: { code: 'invalid', message: 'Provider instance "opencode" is disabled for project p-beta.' } } : { threadId: `thr-new-${n}` })
    expect((await verb(r, 7, 'start', { modelMode: 'auto' })).status).toBe(200)
    const sent = r.machines.beta?.launches ?? []
    expect(sent).toHaveLength(2)
    expect(sent[0]?.modelSelection?.instanceId).toBe('opencode')
    expect(sent[1]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
  })

  it('a Start on the configured Claude model sends the Claude brief', async () => {
    const r = await rig({ providers: catalog })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const brief = r.machines.beta?.launches[0]?.brief ?? ''
    expect(brief).toContain('AskUserQuestion')
    expect(brief).toContain('t3_background_wait')
  })
})

void OPUS
