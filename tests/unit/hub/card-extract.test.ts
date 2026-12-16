// docketship#225: the hub asks Claude Haiku once per distinct unstructured ask (two calls at a time), keeps the typed card, calls onChange, retries a failed ask after ten minutes,
// and never asks about a card that already has structured choices or a task.
import { describe, expect, it } from 'vitest'
import { createCardExtract } from '../../../packages/hub/src/card-extract.ts'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.ts'
import type { CardExtract } from '../../../src/core/card-extract.ts'
import { extractTargetOf } from '../../../src/core/card-extract.ts'
import { OWNER_WAIT, type Row } from '../../../src/core/model.ts'
import { buildRow } from '../../fixtures/cards/shapes.ts'

const thread = { threadId: 'dk.abc.1' }
const ask = (text: string): Row => {
  const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread, draining: false, ending: { kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT } } } } as never
  return buildRow({ slug: 'prose', state } as never, 3) as unknown as Row
}
const FORK = 'We can either pin the base image or upgrade the client; pinning is safer before the demo'
const OTHER = 'The staging S3 bucket still needs provisioning in AWS because this sandbox has no AWS credentials'
const extract: CardExtract = {
  kind: 'choice', question: 'Should the build pin the base image or upgrade the client?', why: 'The demo is Friday.',
  choices: [{ label: 'Pin the base image', description: 'keeps the tested image', op: '' }, { label: 'Upgrade the client', description: 'moves to the new release', op: '' }],
  recommendedChoice: 0, reason: 'Pinning is safer.', after: 'The thread pins the image.', where: '', steps: [], commands: [], pasteBack: '',
}
const reply = (body: unknown = extract, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'text', text: JSON.stringify(body) }] })

function harness(answer: (() => unknown) | Error = () => reply()) {
  const calls: Array<{ model: string; text: string }> = []
  const warns: string[] = []
  const changes: number[] = []
  const clock = { now: 0 }
  let active = 0
  let peak = 0
  const service = createCardExtract({
    call: async (body) => {
      calls.push({ model: body.model, text: body.messages[0]!.content })
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      if (answer instanceof Error) throw answer
      return answer()
    },
    now: () => clock.now,
    onChange: () => changes.push(clock.now),
    warn: (m) => warns.push(m),
  })
  return { service, calls, warns, changes, clock, peak: () => peak }
}

describe('createCardExtract', () => {
  it('asks Haiku once per distinct ask, keeps the typed card, and tells onChange', async () => {
    const h = harness()
    h.service.sync([ask(FORK), ask(FORK)])
    await h.service.settled()
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.model).toBe('claude-haiku-5-5')
    expect(h.calls[0]!.text).toContain('pin the base image')
    expect(h.service.get(extractTargetOf(ask(FORK))!)).toEqual(extract)
    expect(h.changes).toHaveLength(1)
    h.service.sync([ask(FORK)])
    await h.service.settled()
    expect(h.calls).toHaveLength(1)
  })

  it('asks nothing about a card with no unstructured ask, or one that already has structured choices', async () => {
    const h = harness()
    const done = ask(FORK)
    const withQuestions = { ...done, presentation: { ...done.presentation, decision: { ...done.presentation.decision!, questions: [{ question: 'Pin it?', header: 'Pin', multiSelect: false, options: [{ label: 'a', description: 'b' }, { label: 'c', description: 'd' }] }] } } } as Row
    const waiting = { ...done, presentation: { ...done.presentation, section: 'waiting' } } as Row
    h.service.sync([withQuestions, waiting])
    await h.service.settled()
    expect(h.calls).toHaveLength(0)
  })

  // docketship#279: a task card the hub already built is read too, with the issue's parked note as context, so Haiku can write the how-to of its step.
  it('asks Haiku about a task card and sends the parked questions the row carries', async () => {
    const h = harness()
    const base = ask(FORK)
    const { threadAsk: _ask, ...decision } = base.presentation.decision!
    const task = { ...base, questions: ['Which login does the dry run use?'], presentation: { ...base.presentation, decision: { ...decision, task: { step: 'Provide a read-only login to the private database' } } } } as Row
    h.service.sync([task])
    await h.service.settled()
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.text).toContain('Which login does the dry run use?')
  })

  it('runs two calls at a time', async () => {
    const h = harness()
    h.service.sync([ask(FORK), ask(OTHER), ask('Which of the two retry policies should the client use for webhooks'), ask('Which database should the report job read from, the replica or the primary')])
    await h.service.settled()
    expect(h.calls).toHaveLength(4)
    expect(h.peak()).toBe(2)
  })

  it('keeps the card as it was on a failed call, warns once, and retries after ten minutes', async () => {
    const h = harness(new Error('Claude answered 529 (APIError)'))
    h.service.sync([ask(FORK)])
    await h.service.settled()
    expect(h.warns).toHaveLength(1)
    expect(h.warns[0]).toContain('card-extract')
    expect(h.warns[0]).toContain('529')
    expect(h.service.get(extractTargetOf(ask(FORK))!)).toBeUndefined()
    expect(h.changes).toHaveLength(0)
    h.clock.now = 9 * 60_000
    h.service.sync([ask(FORK)])
    await h.service.settled()
    expect(h.calls).toHaveLength(1)
    h.clock.now = 10 * 60_000 + 1
    h.service.sync([ask(FORK)])
    await h.service.settled()
    expect(h.calls).toHaveLength(2)
  })

  it('treats a refusal, a cut-off reply and a reply with no question as a failure', async () => {
    for (const bad of [reply(extract, 'refusal'), reply(extract, 'max_tokens'), reply({ ...extract, question: '' })]) {
      const h = harness(() => bad)
      h.service.sync([ask(FORK)])
      await h.service.settled()
      expect(h.warns).toHaveLength(1)
      expect(h.service.get(extractTargetOf(ask(FORK))!)).toBeUndefined()
    }
  })

  it('times a slow call out and keeps the card as it was', async () => {
    const warns: string[] = []
    const service = createCardExtract({ call: () => new Promise(() => {}), now: () => 0, warn: (m) => warns.push(m), timeoutMs: 10 })
    service.sync([ask(FORK)])
    await service.settled()
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('timed out')
  })
})

describe('buildPageRows with a kept card extract', () => {
  const build = (extractOf?: (target: ReturnType<typeof extractTargetOf> & object) => CardExtract | undefined, pickOf?: () => string | undefined) => {
    const reads: unknown[] = []
    const rows = buildPageRows({
      rows: [ask(FORK)], github: { issues: [], prs: [], envs: [], problem: null } as never, project: () => '', threadUrlFor: () => 'https://t3.example-host/threads/dk.abc.1', laggingRepos: new Set(), now: new Date('2026-12-15T00:00:00Z'),
      ...(extractOf === undefined ? {} : { cardExtractOf: extractOf }),
      ...(pickOf === undefined ? {} : { recommendationPickOf: pickOf, onRecommendationReads: (cards: unknown[]) => reads.push(...cards) }),
    })
    return { decision: rows[0]!.presentation.decision!, reads }
  }

  it('lays the kept choices over the card and keeps TypeSafe from picking an option beside them', () => {
    const asked: string[] = []
    const { decision, reads } = build((target) => { asked.push(target.rawAsk); return extract }, () => 'settle')
    expect(asked).toEqual([FORK])
    expect(decision.questions?.[0]?.options.map((o) => o.label)).toEqual(['Pin the base image (Recommended)', 'Upgrade the client'])
    expect(decision.recommendation).toBe('Pin the base image. Pinning is safer.')
    expect(decision.recommendationDrafted).toBe('drafted from the thread and PR')
    expect(decision.recommendationRead).toBeUndefined()
    expect(reads).toHaveLength(0)
  })

  it('leaves the card as it was while Haiku has not answered', () => {
    const { decision } = build(() => undefined)
    expect(decision.questions).toBeUndefined()
    expect(decision.threadAsk).toBe(FORK)
  })

  it('serves the card as before when the hub has no extract service', () => {
    expect(build().decision.questions).toBeUndefined()
  })
})
