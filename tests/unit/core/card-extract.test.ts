// docketship#225: Claude Haiku reads an unstructured thread ask once and returns a typed card (a task or a choice with 2 to 4 options). The request builder, the reply reader and
// the contract-gated overlay are pure. A hostile or malformed reply never degrades a valid card: the gate returns the row as it was.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cardContractProblems } from '../../../src/core/card-contract.js'
import { cardLintProblems } from '../../../src/core/card-lint.js'
import { REASON_MODEL } from '../../../src/core/card-reason.js'
import { extractKey, extractRequest, extractTargetOf, readCardExtract, withCardExtract, type CardExtract } from '../../../src/core/card-extract.js'
import { DONE_LABEL } from '../../../src/core/decision.js'
import { OWNER_WAIT, type Action, type ActionOp } from '../../../src/core/model.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { setOwner, type Owner } from '../../../src/core/owner.js'
import { buildRow } from '../../fixtures/cards/shapes.js'

const OWNER: Owner = { login: 'arivera', name: 'Alex Rivera' }
let previousOwner: Owner
beforeAll(() => {
  previousOwner = setOwner(OWNER)
})
afterAll(() => {
  setOwner(previousOwner)
})

const FORK = "We can either pin the Docker base image to 3.19 or upgrade cryptography to 43; pinning is safer before Friday's demo"
const TASK = 'The staging S3 bucket still needs provisioning and versioning enabled in AWS, since this sandbox has no AWS credentials'
const thread = { threadId: 'dk.abc.1' }

/** A needs-you card whose thread ended waiting on the owner with `text`; `extra` actions join the row's own. */
function rowOf(text: string, extra: ActionOp[] = [], context?: string): PageRow {
  const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread, draining: false, ending: { kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT }, ...(context === undefined ? {} : { context }) } } } as never
  const row = buildRow({ slug: 'prose', state } as never, 3)
  const actions: Action[] = [...row.presentation.actions, ...extra.map((op) => ({ op }))]
  return { ...row, presentation: { ...row.presentation, actions } } as unknown as PageRow
}

const forkExtract = (over: Partial<CardExtract> = {}): CardExtract => ({
  kind: 'choice',
  question: 'Should the build pin the Docker base image or upgrade cryptography?',
  why: 'The demo is Friday and the pinned image is already tested.',
  choices: [
    { label: 'Pin the Docker base image to 3.19', description: 'the build keeps its tested base image', op: '' },
    { label: 'Upgrade cryptography to 43', description: 'the build moves to the new release before the demo', op: '' },
  ],
  recommendedChoice: 0,
  reason: 'Pinning is safer before the demo. The pinned image already passes the checks.',
  after: 'The thread pins the image and reruns the build.',
  ...over,
})
const taskExtract = (over: Partial<CardExtract> = {}): CardExtract => ({
  kind: 'task',
  question: 'Do: provision the staging S3 bucket and enable versioning',
  why: 'The sandbox has no AWS credentials, so only you can create the bucket.',
  choices: [],
  recommendedChoice: -1,
  reason: '',
  after: 'The thread carries on once the bucket exists.',
  ...over,
})
const message = (body: unknown, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }] })
const decisionOf = (row: PageRow) => row.presentation.decision!
const problems = (row: PageRow): string[] => [...cardContractProblems(decisionOf(row), row.presentation.actions), ...cardLintProblems(decisionOf(row), { ownerNames: [OWNER.name], hasThread: true })]

describe('extractTargetOf', () => {
  it('targets a needs-you card built from unstructured thread prose and lists the bindable row ops', () => {
    const target = extractTargetOf(rowOf(FORK, ['mark-reviewed', 'merge']))
    expect(target).toBeDefined()
    expect(target!.rawAsk).toContain('pin the Docker base image')
    expect(target!.title).toBe('Retry failed webhooks with backoff')
    expect(target!.allowedOps).toEqual(expect.arrayContaining(['settle', 'mark-reviewed', 'merge']))
    for (const op of ['reply', 'answer', 'answer-with-text', 'thread-on-this', 'bind', 'accept-item', 'file-follow-up', 'open', 'open-pr', 'open-issue', 'discuss']) expect(target!.allowedOps).not.toContain(op)
  })

  it('leaves out an action that shows disabled', () => {
    const row = rowOf(FORK)
    const disabled = { ...row, presentation: { ...row.presentation, actions: [...row.presentation.actions, { op: 'merge' as const, disabled: 'CI is red' }] } } as PageRow
    expect(extractTargetOf(disabled)!.allowedOps).not.toContain('merge')
  })

  it('adds the ending context to the target', () => {
    const target = extractTargetOf(rowOf(FORK, [], 'The lockfile pins cryptography 41.'))
    expect(target!.context).toBe('The lockfile pins cryptography 41.')
    expect(extractTargetOf(rowOf(FORK))!.context).toBe('')
  })

  it('targets nothing for a card that is not needs-you, already has structured questions, a task, or a brief, run, lesson or approved card', () => {
    const row = rowOf(FORK)
    const d = decisionOf(row)
    const withDecision = (decision: object): PageRow => ({ ...row, presentation: { ...row.presentation, decision: { ...d, ...decision } } }) as PageRow
    expect(extractTargetOf({ ...row, presentation: { ...row.presentation, section: 'waiting' } } as PageRow)).toBeUndefined()
    expect(extractTargetOf(withDecision({ questions: [] }))).toBeDefined()
    expect(extractTargetOf(withDecision({ questions: [{ question: 'Pin it?', header: 'Pin', multiSelect: false, options: [{ label: 'a', description: 'b' }, { label: 'c', description: 'd' }] }] }))).toBeUndefined()
    expect(extractTargetOf(withDecision({ task: { step: 'Run the migration' } }))).toBeUndefined()
    expect(extractTargetOf(withDecision({ brief: { what: 'w', why: 'y', evidence: 'e', recommendation: 'r', options: 'o' } }))).toBeUndefined()
    expect(extractTargetOf(withDecision({ deployWait: { repo: 'acme/widgets', pr: 1, mergeSha: 'abc' } }))).toBeUndefined()
    expect(extractTargetOf(withDecision({ threadAsk: undefined, threadQuestion: undefined }))).toBeUndefined()
  })

  it('keys the cache on the ask, context, title and ops', () => {
    const a = extractTargetOf(rowOf(FORK))!
    expect(extractKey(a)).toBe(extractKey(extractTargetOf(rowOf(FORK))!))
    expect(extractKey(a)).not.toBe(extractKey(extractTargetOf(rowOf(TASK))!))
    expect(extractKey(a)).not.toBe(extractKey(extractTargetOf(rowOf(FORK, ['merge']))!))
  })
})

describe('extractRequest', () => {
  it('asks claude-haiku-5-5 for a strict JSON schema reply at low effort with only primitive types', () => {
    const req = extractRequest(extractTargetOf(rowOf(FORK, ['merge']))!)
    expect(req.model).toBe(REASON_MODEL)
    expect(req.max_tokens).toBe(1024)
    expect(req.output_config.effort).toBe('low')
    const schema = (req.output_config.format as { schema: { type: string; properties: Record<string, unknown>; required: readonly string[]; additionalProperties: boolean } }).schema
    expect(schema.type).toBe('object')
    expect(schema.additionalProperties).toBe(false)
    expect(Object.keys(schema.properties).sort()).toEqual(['after', 'choices', 'kind', 'question', 'reason', 'recommendedChoice', 'why'])
    expect([...schema.required].sort()).toEqual(['after', 'choices', 'kind', 'question', 'reason', 'recommendedChoice', 'why'])
    expect(schema.properties.kind).toEqual({ type: 'string', enum: ['choice', 'task'] })
    expect(schema.properties.recommendedChoice).toEqual({ type: 'integer' })
    expect(JSON.stringify(schema)).not.toMatch(/anyOf|oneOf|null/)
    for (const forbidden of ['temperature', 'top_p', 'thinking', 'budget_tokens']) expect(req).not.toHaveProperty(forbidden)
  })

  it('carries the ask, context, title and the offered ops in the user message, and no em-dash anywhere in the request', () => {
    const req = extractRequest(extractTargetOf(rowOf(FORK, ['merge'], 'The lockfile pins cryptography 41.'))!)
    const text = req.messages[0]!.content
    for (const part of ['pin the Docker base image', 'The lockfile pins cryptography 41.', 'Retry failed webhooks with backoff', 'merge', 'settle']) expect(text).toContain(part)
    expect(JSON.stringify(req)).not.toMatch(/[\u2014\u2013]/)
    expect(req.system).toMatch(/"you"/)
    expect(req.system).toMatch(/never output a bare/i)
  })

  it('writes the owner as you in what it sends', () => {
    const req = extractRequest(extractTargetOf(rowOf('Alex Rivera decides whether to pin or upgrade; Alex Rivera has the demo on Friday'))!, OWNER)
    expect(req.messages[0]!.content).not.toContain('Alex Rivera')
    expect(req.messages[0]!.content).toMatch(/You decide|you decide/)
  })
})

describe('readCardExtract', () => {
  it('reads the typed card and writes the owner as you', () => {
    const got = readCardExtract(message({ ...forkExtract(), why: 'Alex Rivera has the demo on Friday.' }), OWNER)
    expect(got.kind).toBe('choice')
    expect(got.choices).toHaveLength(2)
    expect(got.why).toBe('You have the demo on Friday.')
  })

  it('replaces em-dashes and en-dashes and trims', () => {
    const got = readCardExtract(message({ ...forkExtract(), question: '  Should the build pin the image \u2014 or upgrade it?  ', why: 'Pinning is tested \u2013 upgrading is not.' }))
    expect(got.question).toBe('Should the build pin the image, or upgrade it?')
    expect(got.why).not.toMatch(/[\u2014\u2013]/)
  })

  it.each([
    ['a refusal', message(forkExtract(), 'refusal'), /refus/i],
    ['a cut-off reply', message(forkExtract(), 'max_tokens'), /cut/i],
    ['no text block', { stop_reason: 'end_turn', content: [] }, /no text/i],
    ['text that is not JSON', message('not json'), undefined],
    ['an empty question', message({ ...forkExtract(), question: '   ' }), /question/i],
    ['an unknown kind', message({ ...forkExtract(), kind: 'poem' }), /kind/i],
  ])('throws on %s', (_name, reply, pattern) => {
    if (pattern === undefined) expect(() => readCardExtract(reply)).toThrow()
    else expect(() => readCardExtract(reply)).toThrow(pattern)
  })
})

describe('withCardExtract', () => {
  it('turns a prose fork into two clickable choices with a (Recommended) mark and a drafted recommendation', () => {
    const row = rowOf(FORK)
    const out = withCardExtract(row, forkExtract())
    const d = decisionOf(out)
    expect(d.questions).toHaveLength(1)
    expect(d.questions![0]!.options.map((o) => o.label)).toEqual(['Pin the Docker base image to 3.19 (Recommended)', 'Upgrade cryptography to 43'])
    expect(d.questions![0]!.options.every((o) => o.op === undefined)).toBe(true)
    expect(d.recommendation).toBe('Pin the Docker base image to 3.19. Pinning is safer before the demo. The pinned image already passes the checks.')
    expect(d.recommendationDrafted).toBe('drafted from the thread and PR')
    expect(d.recommendationRead).toBeUndefined()
    expect(d.why).toBe('The demo is Friday and the pinned image is already tested.')
    expect(d.after).toBe('The thread pins the image and reruns the build.')
    expect(d.question).toBe('Should the build pin the Docker base image or upgrade cryptography?')
    expect(problems(out)).toEqual([])
  })

  it('turns an outside step into a task card with a Done button and no recommendation box', () => {
    const out = withCardExtract(rowOf(TASK), taskExtract())
    const d = decisionOf(out)
    expect(d.task).toEqual({ step: 'Provision the staging S3 bucket and enable versioning' })
    expect(d.question).toBe('Provision the staging S3 bucket and enable versioning?')
    expect(d.options[0]).toMatchObject({ op: 'reply', label: DONE_LABEL, text: 'Done: Provision the staging S3 bucket and enable versioning' })
    expect(d.pick).toBeUndefined()
    expect(d.recommendation).toBeUndefined()
    expect(d.recommendationDrafted).toBeUndefined()
    expect(d.recommendationRead).toBeUndefined()
    expect(d.after).toBe('The thread carries on once the bucket exists.')
    expect(problems(out)).toEqual([])
  })

  it('keeps a task card as it was when the row offers no reply to carry Done', () => {
    const row = rowOf(TASK)
    const noReply = { ...row, presentation: { ...row.presentation, actions: row.presentation.actions.filter((a) => a.op !== 'reply') } } as PageRow
    expect(withCardExtract(noReply, taskExtract())).toBe(noReply)
  })

  it('binds a choice to a verb only when the row offers it, else sends the label to the thread', () => {
    const verbs = forkExtract({ choices: [{ label: 'Mark it reviewed', description: 'the PR is ready to merge', op: 'mark-reviewed' }, { label: 'Hold the PR', description: 'the PR waits for the demo', op: '' }] })
    const offered = decisionOf(withCardExtract(rowOf(FORK, ['mark-reviewed']), verbs)).questions![0]!.options
    expect(offered[0]!.op).toBe('mark-reviewed')
    expect(offered[1]!.op).toBeUndefined()
    const stripped = decisionOf(withCardExtract(rowOf(FORK), verbs)).questions![0]!.options
    expect(stripped.every((o) => o.op === undefined)).toBe(true)
  })

  it('strips an invented op and an op the row does not offer', () => {
    const invented = forkExtract({ choices: [{ label: 'Delete the repo', description: 'the repo goes away', op: 'delete-repo' }, { label: 'Merge the PR', description: 'the PR merges', op: 'merge' }] })
    const out = withCardExtract(rowOf(FORK), invented)
    expect(decisionOf(out).questions![0]!.options.every((o) => o.op === undefined)).toBe(true)
    expect(problems(out)).toEqual([])
  })

  it('drops a bare Reply, Answer, Open thread or Send choice; with fewer than two real choices the base options stay', () => {
    const row = rowOf(FORK)
    const out = withCardExtract(row, forkExtract({ choices: [{ label: 'Reply', description: 'send an answer', op: '' }, { label: 'Pin the image', description: 'pins it', op: '' }, { label: 'Send', description: 'sends', op: '' }], recommendedChoice: 1 }))
    expect(decisionOf(out).questions).toBeUndefined()
    expect(decisionOf(out).options).toEqual(decisionOf(row).options)
    expect(decisionOf(out).question).toBe('Should the build pin the Docker base image or upgrade cryptography?')
    expect(problems(out)).toEqual([])
  })

  it('leaves the Done button off the options when the card gets 2 to 4 choices (docketship#235)', () => {
    const row = rowOf(FORK)
    const d = decisionOf(row)
    const done = { op: 'reply', label: DONE_LABEL, outcome: 'tell the thread you did the step; it carries on', text: 'Done: step' }
    const withDone = { ...row, presentation: { ...row.presentation, decision: { ...d, options: [done, ...d.options] } } } as PageRow
    const out = decisionOf(withCardExtract(withDone, forkExtract()))
    expect(out.questions).toHaveLength(1)
    expect(out.options.map((o) => o.label)).not.toContain(DONE_LABEL)
  })

  it('maps the recommended index to the surviving choice when an earlier choice is dropped', () => {
    const out = withCardExtract(rowOf(FORK), forkExtract({
      choices: [{ label: 'Open thread', description: 'opens it', op: '' }, { label: 'Pin the image', description: 'pins the base image', op: '' }, { label: 'Upgrade the client', description: 'moves to the new release', op: '' }],
      recommendedChoice: 2,
    }))
    const labels = decisionOf(out).questions![0]!.options.map((o) => o.label)
    expect(labels).toEqual(['Pin the image', 'Upgrade the client (Recommended)'])
    expect(decisionOf(out).recommendation?.startsWith('Upgrade the client. ')).toBe(true)
  })

  it('marks nothing and drafts no recommendation when no fact backs a pick', () => {
    const out = withCardExtract(rowOf(FORK), forkExtract({ recommendedChoice: -1 }))
    expect(decisionOf(out).questions![0]!.options.some((o) => /Recommended/.test(o.label))).toBe(false)
    expect(decisionOf(out).recommendation).toBeUndefined()
    expect(problems(out)).toEqual([])
  })

  it('keeps an authored recommendation and marks the option it names, not the model pick', () => {
    const row = rowOf(FORK)
    const authored = { ...row, presentation: { ...row.presentation, decision: { ...decisionOf(row), recommendation: 'Pin the Docker base image to 3.19. The thread tested it.' } } } as PageRow
    const out = withCardExtract(authored, forkExtract())
    expect(decisionOf(out).recommendation).toBe('Pin the Docker base image to 3.19. The thread tested it.')
    expect(decisionOf(out).recommendationDrafted).toBeUndefined()
    expect(problems(out)).toEqual([])
  })

  it('upgrades the question and why but keeps the base options when the model gave one choice', () => {
    const row = rowOf(FORK)
    const out = withCardExtract(row, forkExtract({ choices: [{ label: 'Pin the image', description: 'pins it', op: '' }] }))
    expect(decisionOf(out).questions).toBeUndefined()
    expect(decisionOf(out).options).toEqual(decisionOf(row).options)
    expect(decisionOf(out).question).toBe('Should the build pin the Docker base image or upgrade cryptography?')
    expect(problems(out)).toEqual([])
  })

  it('returns the very same row when the model output breaks the card contract or lint', () => {
    const row = rowOf(FORK)
    const sha = 'a'.repeat(40)
    for (const bad of [
      forkExtract({ why: 'The ## Parked section holds the answer.' }),
      forkExtract({ reason: 'merge_hold flags it.' }),
      forkExtract({ after: `The thread resumes at ${sha}.` }),
      forkExtract({ why: "Per owner's call, the build waits." }),
      forkExtract({ choices: [{ label: 'owner: pin it', description: 'pins it', op: '' }, { label: 'Upgrade it', description: 'moves up', op: '' }] }),
      forkExtract({ choices: [{ label: 'Pin it', description: `pins ${sha}`, op: '' }, { label: 'Upgrade it', description: 'moves up', op: '' }] }),
    ]) expect(withCardExtract(row, bad)).toBe(row)
  })

  it('writes the owner as you in every kept line', () => {
    const out = withCardExtract(rowOf(FORK), forkExtract({ why: 'Alex Rivera has the demo on Friday.', reason: 'Alex Rivera wants the safe path.' }))
    expect(JSON.stringify(decisionOf(out))).not.toContain('Alex Rivera')
    expect(problems(out)).toEqual([])
  })

  it('leaves a row with no extractable decision alone', () => {
    const row = rowOf(FORK)
    const none = { ...row, presentation: { ...row.presentation, section: 'waiting' } } as PageRow
    expect(withCardExtract(none, forkExtract())).toBe(none)
  })
})

// docketship#233: a live epic verify thread ended with a trailing rationale and a recommendation that names a step outside the extracted choices.
describe('the epic verify card with an outside-step recommendation (docketship#233)', () => {
  const ASK = 'Does the tutorial take a new user to one finished sample story? (Claude cannot act as a new user)'
  const REC = 'Confirm item 6 by walking the tutorial once, because no test can settle it.'
  function liveRow(): PageRow {
    const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread, draining: false, ending: { kind: 'waiting-on', pr: null, text: ASK, wait: { kind: OWNER_WAIT }, recommendation: REC, claudeLine: false, context: 'Items 1 to 5 hold on develop.\n\nItem 6 is the owner check.' } } } as never
    const row = buildRow({ slug: 'live', state } as never, 3)
    return { ...row, presentation: { ...row.presentation, actions: [...row.presentation.actions, { op: 'reply' as const }] } } as unknown as PageRow
  }
  const yesNo = (over: Partial<CardExtract> = {}): CardExtract => ({
    kind: 'choice', question: 'Does the tutorial take a new user to one finished sample story?', why: 'Items 1 to 5 pass. Item 6 needs a person to walk the tutorial.',
    choices: [{ label: 'Yes, the tutorial works', description: 'the epic can close', op: '' }, { label: 'No, the tutorial falls short', description: 'the thread files the gap', op: '' }],
    recommendedChoice: -1, reason: '', after: 'The epic closes or the gap is filed.', ...over,
  })

  it('sends Haiku the whole waiting text, with the rationale the card line dropped', () => {
    const target = extractTargetOf(liveRow())!
    expect(target.rawAsk).toContain('Claude cannot act as a new user')
    expect(target.context).toContain('Item 6 is the owner check.')
  })

  it('tells Haiku that "holds" means a check passed', () => {
    const system = extractRequest(extractTargetOf(liveRow())!).system
    expect(system).toContain('"item X holds" or "Done-when holds" means that check passed and is satisfied')
    expect(system).toContain('never read "holds" as "is on hold" or paused')
  })

  it('drops the recommendation and the echo button that name no choice, and marks nothing without a fact', () => {
    const base = decisionOf(liveRow())
    expect(base.options.some((o) => o.op === 'reply' && o.outcome === 'send this decision to the thread so it carries on')).toBe(true)
    const out = withCardExtract(liveRow(), yesNo())
    const d = decisionOf(out)
    expect(d.recommendation).toBeUndefined()
    expect(d.pick).toBeUndefined()
    expect(d.questions![0]!.options.some((o) => /Recommended/.test(o.label))).toBe(false)
    expect(d.options.some((o) => o.outcome === 'send this decision to the thread so it carries on')).toBe(false)
    expect(JSON.stringify(d.options)).not.toContain('walking the tutorial')
    expect(problems(out)).toEqual([])
  })

  it("marks the model's pick and drafts the recommendation from its reason when a fact backs one", () => {
    const out = withCardExtract(liveRow(), yesNo({ recommendedChoice: 1, reason: 'The thread found the sample story step missing. No test covers the walk.' }))
    const d = decisionOf(out)
    expect(d.questions![0]!.options.map((o) => o.label)).toEqual(['Yes, the tutorial works', 'No, the tutorial falls short (Recommended)'])
    expect(d.recommendation).toBe('No, the tutorial falls short. The thread found the sample story step missing. No test covers the walk.')
    expect(d.recommendationDrafted).toBe('drafted from the thread and PR')
    expect(d.pick).toBeUndefined()
    expect(d.options.some((o) => o.outcome === 'send this decision to the thread so it carries on')).toBe(false)
    expect(problems(out)).toEqual([])
  })

  it('keeps the thread recommendation and marks the choice it leads with, and still drops the echo button', () => {
    const row = liveRow()
    const rec = 'Yes, the tutorial works. The sample story finished in the walk.'
    const authored = { ...row, presentation: { ...row.presentation, decision: { ...decisionOf(row), recommendation: rec } } } as PageRow
    const d = decisionOf(withCardExtract(authored, yesNo()))
    expect(d.recommendation).toBe(rec)
    expect(d.questions![0]!.options[0]!.label).toBe('Yes, the tutorial works (Recommended)')
    expect(d.options.some((o) => o.outcome === 'send this decision to the thread so it carries on')).toBe(false)
  })

  it('drops the echo button from a task card too', () => {
    const out = withCardExtract(liveRow(), taskExtract({ question: 'Do: walk the tutorial once on a clean machine' }))
    const d = decisionOf(out)
    expect(d.task).toBeDefined()
    expect(d.options.filter((o) => o.outcome === 'send this decision to the thread so it carries on')).toEqual([])
    expect(d.recommendation).toBeUndefined()
  })
})

/** mulberry32: a seeded generator, so a failing trial replays. */
function seeded(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const LABELS = ['Pin the Docker base image', 'Upgrade cryptography to 43', 'Reply', 'Send', 'Answer in T3', 'Open thread', '', '   ', 'Merge', 'Close PR', 'Mark it reviewed', 'x'.repeat(500), 'Alex Rivera approves it', 'ALEX RIVERA approves it', 'The owner approves it', 'Skip the count \u2014 run it later', 'owner: pin it', '## Parked item', `Ship ${'f'.repeat(40)}`, 'Hold the release']
const OPS = ['', 'delete-repo', 'merge', 'mark-reviewed', 'settle', 'reply', 'close-pr', 'approve', 'rm -rf', 'open']
const QUESTIONS = ['Should the build pin the base image or upgrade it?', 'The owner should pin the image', 'Alex Rivera must pick one', 'x', '', `${'a'.repeat(500)}?`, 'Do: provision the staging bucket', 'ALEX RIVERA decides the build', `Which sha ${'c'.repeat(40)} ships first?`, 'Pin the image \u2014 or upgrade it?', 'Do: ', 'Do: ab', 'merge_hold blocks this, so what next?', 'Choose between the two paths now?']
const LINES = ['', 'Pinning is tested.', 'The ## Parked section says so. It ends here.', 'merge_hold flags it.', 'owner: pick', 'The owner decides.', "The owner's call.", 'Alex Rivera has the demo.', 'ALEX RIVERA has the demo.', `Built from ${'0'.repeat(40)}.`, 'It is tested \u2014 and green \u2013 today.', 'needs-decision', 'x'.repeat(500), 'The pinned image passes. The upgrade does not. A third sentence follows.']
const pick = <T,>(rand: () => number, pool: readonly T[]): T => pool[Math.floor(rand() * pool.length)]!

function hostile(rand: () => number): CardExtract {
  const choices = Array.from({ length: Math.floor(rand() * 6) }, () => ({ label: pick(rand, LABELS), description: pick(rand, LINES), op: pick(rand, OPS) }))
  return {
    kind: rand() < 0.35 ? 'task' : 'choice',
    question: pick(rand, QUESTIONS),
    why: pick(rand, LINES),
    choices,
    recommendedChoice: pick(rand, [-99, -1, 0, 1, 2, 3, 99]),
    reason: pick(rand, LINES),
    after: pick(rand, LINES),
  }
}

describe('withCardExtract against hostile model JSON (120 seeded trials)', () => {
  const bases = [rowOf(FORK), rowOf(FORK, ['mark-reviewed', 'merge', 'close-pr']), rowOf(TASK, ['approve'])]
  const offered = (row: PageRow): Set<string> => new Set(row.presentation.actions.map((a) => a.op))

  it('starts from cards that already pass the contract and the lint', () => {
    for (const row of bases) expect(problems(row)).toEqual([])
  })

  it('never returns a card that breaks the contract or the lint, never carries an invented op or an em-dash, and still upgrades some cards', () => {
    const rand = seeded(225)
    let upgraded = 0
    for (let trial = 0; trial < 120; trial += 1) {
      const row = bases[trial % bases.length]!
      const extract = hostile(rand)
      const out = withCardExtract(row, extract)
      const context = `trial ${trial} ${JSON.stringify(extract).slice(0, 400)}`
      expect(cardContractProblems(decisionOf(out), out.presentation.actions), context).toEqual([])
      expect(cardLintProblems(decisionOf(out), { ownerNames: [OWNER.name], hasThread: true }), context).toEqual([])
      if (out === row) continue
      upgraded += 1
      expect(JSON.stringify(decisionOf(out)), context).not.toMatch(/[\u2014\u2013]/)
      for (const o of decisionOf(out).questions?.flatMap((q) => q.options) ?? []) {
        if (o.op !== undefined) expect(offered(row).has(o.op), context).toBe(true)
        expect(o.label.trim(), context).not.toBe('')
        expect(o.label, context).not.toMatch(/^(?:reply|answer(?: in t3)?|open thread|send)$/i)
      }
      const marked = decisionOf(out).questions?.flatMap((q) => q.options.filter((o) => /\(Recommended\)/.test(o.label))) ?? []
      expect(marked.length, context).toBeLessThanOrEqual(1)
    }
    expect(upgraded).toBeGreaterThan(10)
  })
})
