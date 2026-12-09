// docketship#2273: the launch verbs answer, review, unblock and approve, and the checks a Start press runs before it reaches the agent (model catalog, runtime mode, reasoning level),
// each at the `POST /api/rows/{id}:<verb>` boundary.
// Chosen model and runtime mode reaching the agent, and the configured default, are asserted in row-launch-model.test.ts. The rig is the one of row-launch-verbs.test.ts (tests/helpers/hub-rig.ts): a hub, and fake agents on the real WebSocket agent link.
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { SONNET, issue, keyOf, rig, stopRigs, verb, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const REPO = 'acme/app'
const withLabels = (n: number, labels: string[], over: Partial<MirrorIssue> = {}): MirrorIssue => ({ ...issue(n), labels: [{ name: 'story', color: '0e8a16' }, ...labels.map((name) => ({ name, color: '0e8a16' }))], ...over })
const PARKED = '## Done when\n- [ ] it works\n\n## Parked\n- is X done?\n'
const errorOf = async (res: Response): Promise<string> => ((await res.json()) as { message: string }).message
const sentTo = (r: Rig) => r.machines.beta?.launches ?? []

// Story 7 lists Start. 20 has an open question (Answer), 21 carries needs-review (Review), 22 carries on-hold (Unblock), 23 has no `approved` label under a policy that proposes by default (Approve).
const opsRig = (): Promise<Rig> =>
  rig({
    issues: [issue(7), issue(8), withLabels(20, ['approved'], { body: PARKED }), withLabels(21, ['approved', 'needs-review']), withLabels(22, ['approved', 'on-hold']), withLabels(23, [])],
    policy: { [REPO]: { ...DEFAULT_REPO_POLICY, storyDefault: 'proposed' } },
    maxThreads: 30,
  })

describe('answer, review, unblock and approve on rows/{id}', () => {
  it.each([
    ['answer', 20, 'is X done?'],
    ['review', 21, 'It has no pull request yet.'],
    ['unblock', 22, 'on hold'],
    ['approve', 23, 'Story 23'],
  ])('%s on a row that lists it sends one launch of that kind, with a brief built from the row, and returns the row', async (op, story, briefText) => {
    const r = await opsRig()
    const res = await verb(r, story, op)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(story) })
    expect(sentTo(r)).toHaveLength(1)
    expect(sentTo(r)[0]).toMatchObject({ kind: 'launch', launch: { subjectKey: keyOf(story), kind: op } })
    expect(sentTo(r)[0]?.brief).toContain(briefText)
  })

  // The owner, 2026-11-26: T3 held many threads and the owner could not tell which ones wait on an answer. An Answer or Review thread's T3 title says so.
  it.each([
    ['answer', 20, 'Answer needed: Story 20'],
    ['review', 21, 'Review needed: Story 21'],
    ['unblock', 22, 'Story 22'],
    ['approve', 23, 'Story 23'],
  ])('%s on story %i sends a launch titled "%s"', async (op, story, title) => {
    const r = await opsRig()
    expect((await verb(r, story, op)).status).toBe(200)
    expect(sentTo(r)[0]).toMatchObject({ kind: 'launch', title })
  })

  it.each(['answer', 'review', 'unblock', 'approve'])('%s on a ready story that does not list it is a 409 naming the verb, and sends nothing', async (op) => {
    const r = await opsRig()
    const res = await verb(r, 7, op)
    expect(res.status).toBe(409)
    expect(await errorOf(res)).toBe(`${op} is not available on this row`)
    expect(sentTo(r)).toEqual([])
  })

  it.each(['answer', 'review', 'unblock', 'approve'])('%s on a story no row exists for is a 404 and sends nothing', async (op) => {
    const r = await opsRig()
    expect((await verb(r, 99, op)).status).toBe(404)
    expect(sentTo(r)).toEqual([])
  })

  it('start on a row that lists answer but not start is a 409 whose body carries a message and no row', async () => {
    const r = await opsRig()
    const res = await verb(r, 20, 'start')
    expect(res.status).toBe(409)
    const body = (await res.json()) as { message: string; key?: string }
    expect(body.message).toBe('start is not available on this row')
    expect(body).not.toHaveProperty('key')
    expect(sentTo(r)).toEqual([])
  })

  it('a verb the row type does not list is a 409: unblock on a story that is not held', async () => {
    const r = await opsRig()
    expect((await verb(r, 21, 'unblock')).status).toBe(409)
    expect((await verb(r, 22, 'review')).status).toBe(409)
    expect(sentTo(r)).toEqual([])
  })
})

describe('what a Start press may carry', () => {
  const OPENAI = [{ instanceId: 'openaiAgent', label: 'OpenAI', models: [{ model: 'gpt-5', label: 'GPT-5' }] }]
  const CLAUDE = [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] }]

  it('rejects an unknown model with a 400 naming it, and sends nothing', async () => {
    const r = await rig({ providers: CLAUDE })
    const res = await verb(r, 7, 'start', { modelSelection: { instanceId: 'claudeAgent', model: 'gpt-9000' } })
    expect(res.status).toBe(400)
    expect(await errorOf(res)).toContain('gpt-9000')
    expect(sentTo(r)).toEqual([])
  })

  it('rejects an unknown runtime mode with a 400 naming runtimeMode, and sends nothing', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'start', { runtimeMode: 'yolo' })
    expect(res.status).toBe(400)
    expect(await errorOf(res)).toContain('runtimeMode')
    expect(sentTo(r)).toEqual([])
  })

  it('rejects an unknown provider instance with a 400 naming it, and sends nothing', async () => {
    const r = await rig({ providers: CLAUDE })
    const res = await verb(r, 7, 'start', { modelSelection: { instanceId: 'nope', model: 'claude-sonnet-5-5' } })
    expect(res.status).toBe(400)
    expect(await errorOf(res)).toContain('nope')
    expect(sentTo(r)).toEqual([])
  })

  it('accepts the configured default model even when the catalog does not list it', async () => {
    // The rig's config default is claudeAgent / claude-sonnet-5-5; the catalog here lists only OpenAI.
    const r = await rig({ providers: OPENAI })
    const res = await verb(r, 7, 'start', { modelSelection: { instanceId: SONNET.instanceId, model: SONNET.model } })
    expect(res.status).toBe(200)
    expect(sentTo(r)[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
  })

  it('still rejects an unrelated unknown model when the configured default is absent from the catalog', async () => {
    const r = await rig({ providers: OPENAI })
    const res = await verb(r, 7, 'start', { modelSelection: { instanceId: 'openaiAgent', model: 'not-a-real-model' } })
    expect(res.status).toBe(400)
    expect(await errorOf(res)).toContain('not-a-real-model')
    expect(sentTo(r)).toEqual([])
  })

  it('answers 400 naming a reasoning level the model does not list, and accepts a listed one (#804)', async () => {
    const reasoning = { optionId: 'effort', levels: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }
    const r = await rig({ providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet', reasoning }, { model: 'other', label: 'Other', reasoning }] }] })
    const pick = (value: string, model: string) => verb(r, 7, 'start', { modelSelection: { instanceId: 'claudeAgent', model, options: [{ id: 'effort', value }] } })
    const bad = await pick('max', 'other')
    expect(bad.status).toBe(400)
    expect(await errorOf(bad)).toContain('unknown reasoning level "max"')
    expect(sentTo(r)).toEqual([])
    // The configured default model skips the catalog check, but a level on it is still checked.
    expect((await pick('max', 'claude-sonnet-5-5')).status).toBe(400)
    expect((await pick('high', 'other')).status).toBe(200)
    expect(sentTo(r)).toHaveLength(1)
  })
})

describe('when the agent answers a launch or a settle with an error', () => {
  it('a git failure while the agent prepares the worktree is a 400 whose message names the git command', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => ({ error: { code: 'invalid', message: 'git worktree add -b story/7-story-7 /x nonexistent-base: fatal: invalid reference: nonexistent-base' } })
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(400)
    expect(await errorOf(res)).toContain('worktree add -b story/7-story-7')
  })

  it('an unclassified agent error is a 500 carrying its message', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => ({ error: { code: 'internal', message: 'disk is full' } })
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(500)
    expect(await errorOf(res)).toBe('disk is full')
  })

  it('a failed settle is answered with the agent\'s message and a 4xx or 5xx status', async () => {
    const r = await rig()
    r.machines.beta!.failCommand = (command) => (command.kind === 'settle' ? { code: 'internal', message: 'no T3 thread found for the row' } : undefined)
    const res = await verb(r, 8, 'settle')
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(await errorOf(res)).toContain('no T3 thread found')
  })
})
