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
  where: '',
  steps: [],
  commands: [],
  pasteBack: '',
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
  where: '',
  steps: [],
  commands: [],
  pasteBack: '',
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
    expect(extractTargetOf(withDecision({ ownerRun: { commands: ['make deploy'], where: null, when: null, changes: null, pasteBack: null } }))).toBeUndefined()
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
    const fields = ['after', 'choices', 'commands', 'kind', 'pasteBack', 'question', 'reason', 'recommendedChoice', 'steps', 'where', 'why']
    expect(Object.keys(schema.properties).sort()).toEqual(fields)
    expect([...schema.required].sort()).toEqual(fields)
    expect(schema.properties.where).toEqual({ type: 'string' })
    expect(schema.properties.pasteBack).toEqual({ type: 'string' })
    expect(schema.properties.steps).toEqual({ type: 'array', items: { type: 'string' } })
    expect(schema.properties.commands).toEqual({ type: 'array', items: { type: 'string' } })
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

  // docketship#292: the model closes a step with a period or an exclamation mark; the card appends `?`, so the trailing mark must go first.
  it.each([
    ['a period', 'Do: run the command from a Needs You card, then accept epic #20.'],
    ['a period and a question mark', 'Do: run the command from a Needs You card, then accept epic #20.?'],
    ['an exclamation mark', 'Do: run the command from a Needs You card, then accept epic #20!'],
    ['a colon and a space', 'Do: run the command from a Needs You card, then accept epic #20: '],
  ])('ends a task card question in a single ? when the step ends with %s', (_name, question) => {
    const d = decisionOf(withCardExtract(rowOf(TASK), taskExtract({ question })))
    expect(d.question).toBe('Run the command from a Needs You card, then accept epic #20?')
    expect(d.task).toEqual({ step: 'Run the command from a Needs You card, then accept epic #20' })
    expect(d.options[0]).toMatchObject({ text: 'Done: Run the command from a Needs You card, then accept epic #20' })
  })

  it('normalizes a choice question that ends in ".?" to a single ?', () => {
    const d = decisionOf(withCardExtract(rowOf(FORK), forkExtract({ question: 'Should the build pin the Docker base image or upgrade cryptography.?' })))
    expect(d.question).toBe('Should the build pin the Docker base image or upgrade cryptography?')
  })

  it('keeps a trailing dot inside a file name on a choice question', () => {
    const d = decisionOf(withCardExtract(rowOf(FORK), forkExtract({ question: 'Should the build keep predictor.py or drop it?' })))
    expect(d.question).toBe('Should the build keep predictor.py or drop it?')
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
    recommendedChoice: -1, reason: '', after: 'The epic closes or the gap is filed.', where: '', steps: [], commands: [], pasteBack: '', ...over,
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
    where: pick(rand, LINES),
    steps: Array.from({ length: Math.floor(rand() * 4) }, () => pick(rand, LINES)),
    commands: Array.from({ length: Math.floor(rand() * 3) }, () => pick(rand, LINES)),
    pasteBack: pick(rand, LINES),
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

// docketship#279: a hands-on card tells the reader HOW to do the step: Haiku fills where, steps, commands and pasteBack, and the card lays them over as an owner run.
describe('hands-on how-to (docketship#279)', () => {
  const STEP = 'Provide a network path and a read-only login to the private database'
  const DETAIL = 'Run the dry run from inside the VPC: the endpoint is docs-prod.cluster-abc.us-east-1.rds.amazonaws.com in account 123456789012.'
  /** A needs-you card whose decision came from the hub's own task reader, with no thread ask. */
  function taskRowOf(over: { detail?: string; questions?: string[]; ending?: object; decision?: object } = {}): PageRow {
    const base = rowOf(TASK)
    const d = decisionOf(base)
    const { threadAsk: _ask, ...rest } = d
    const state = over.detail === undefined ? base.state : ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: over.detail }, t3: 'ok' } as never)
    const decision = { ...rest, task: { step: STEP }, ...over.decision }
    return { ...base, state, questions: over.questions ?? [], presentation: { ...base.presentation, decision } } as unknown as PageRow
  }
  const howTo = (over: Partial<CardExtract> = {}): CardExtract => taskExtract({
    question: `Do: ${STEP}`,
    where: 'a terminal inside the VPC, AWS account 123456789012, region us-east-1',
    steps: ['Open a shell on a host inside the VPC.', 'Point DATABASE_URL at docs-prod.cluster-abc.us-east-1.rds.amazonaws.com.'],
    commands: ['cd services/api && python scripts/data_parity.py --dry-run'],
    pasteBack: 'the last 20 lines of the dry run output',
    ...over,
  })

  describe('extractTargetOf', () => {
    it('targets a task card and reads its step as the ask when the thread wrote no other words', () => {
      const target = extractTargetOf(taskRowOf({ detail: DETAIL }))
      expect(target).toBeDefined()
      expect(target!.rawAsk).toBe(STEP)
    })

    it('still targets nothing for a card that holds a run, an owner run, a brief, a lesson, a deploy wait or an approved form', () => {
      for (const decision of [
        { ownerRun: { commands: ['make deploy'], where: null, when: null, changes: null, pasteBack: null } },
        { brief: { what: 'w', why: 'y', evidence: 'e', recommendation: 'r', options: 'o' } },
        { deployWait: { repo: 'acme/widgets', pr: 1, mergeSha: 'abc' } },
      ]) expect(extractTargetOf(taskRowOf({ decision })), JSON.stringify(decision)).toBeUndefined()
    })

    it('targets nothing for a task card whose step is blank and that has no other ask', () => {
      expect(extractTargetOf(taskRowOf({ detail: DETAIL, decision: { task: { step: '   ' } } }))).toBeUndefined()
    })

    it('puts the parked issue note, the parked questions and the story checks in the context', () => {
      const row = taskRowOf({
        detail: DETAIL,
        questions: ['Which login does the dry run use?', 'run the dry run'],
        decision: { progress: { doneWhen: [{ tag: 'cmd', text: 'python scripts/data_parity.py exits 0', kind: 'build', met: false }], prs: [] } },
      })
      const context = extractTargetOf(row)!.context
      expect(context).toContain('Parked issue note (use when it describes the same step or ask as the message):')
      expect(context).toContain(DETAIL)
      expect(context).toContain('Which login does the dry run use?')
      expect(context).toContain('Story checks:\ncmd: python scripts/data_parity.py exits 0')
    })

    it('leaves a parked question out of the note when the detail already holds it, and prints the note once', () => {
      const context = extractTargetOf(taskRowOf({ detail: DETAIL, questions: ['the endpoint is docs-prod'] }))!.context
      expect(context.split('Parked issue note').length - 1).toBe(1)
      expect(context.split('the endpoint is docs-prod').length - 1).toBe(1)
    })

    it('keeps the ending context first and adds no empty block', () => {
      const context = extractTargetOf(rowOf(FORK, [], 'The lockfile pins cryptography 41.'))!.context
      expect(context).toBe('The lockfile pins cryptography 41.')
    })
  })

  describe('readCardExtract', () => {
    it('reads the four how-to fields and writes the owner as you', () => {
      const got = readCardExtract(message({ ...howTo(), where: 'the laptop of Alex Rivera', commands: ['  ls  '] }), OWNER)
      expect(got.where).toBe('the laptop of you')
      expect(got.steps).toHaveLength(2)
      expect(got.commands).toEqual(['  ls  '])
      expect(got.pasteBack).toBe('the last 20 lines of the dry run output')
    })

    it('defaults the four fields for a reply that omits them', () => {
      const { where: _w, steps: _s, commands: _c, pasteBack: _p, ...old } = forkExtract()
      const got = readCardExtract(message(old))
      expect([got.where, got.steps, got.commands, got.pasteBack]).toEqual(['', [], [], ''])
    })
  })

  describe('extractRequest', () => {
    it('tells Haiku every task card needs steps or commands, and a choice card needs them only when the pick is a hands-on step', () => {
      const system = extractRequest(extractTargetOf(taskRowOf({ detail: DETAIL }))!).system
      for (const word of ['steps', 'commands', 'where', 'pasteBack']) expect(system).toContain(word)
      expect(system).toMatch(/every .*task.* card must/i)
      expect(system).toMatch(/never invent/i)
      expect(system).not.toMatch(/[\u2014\u2013]/)
    })
  })

  describe('withCardExtract on a task card', () => {
    it('lays the steps, commands, where and paste-back over the card as an owner run with no second Done button', () => {
      const out = withCardExtract(taskRowOf({ detail: DETAIL }), howTo())
      const d = decisionOf(out)
      expect(d.task).toEqual({ step: STEP })
      expect(d.ownerRun).toEqual({
        commands: ['cd services/api && python scripts/data_parity.py --dry-run'],
        steps: ['Open a shell on a host inside the VPC.', 'Point DATABASE_URL at docs-prod.cluster-abc.us-east-1.rds.amazonaws.com.'],
        where: 'a terminal inside the VPC, AWS account 123456789012, region us-east-1',
        when: null,
        changes: null,
        pasteBack: 'the last 20 lines of the dry run output',
      })
      expect(d.options.some((o) => o.label === DONE_LABEL)).toBe(false)
      expect(problems(out)).toEqual([])
    })

    it('gives an owner run of commands alone no steps key, and null where and pasteBack for blank text', () => {
      const d = decisionOf(withCardExtract(taskRowOf({ detail: DETAIL }), howTo({ steps: [], where: '  ', pasteBack: '' })))
      expect(d.ownerRun).toEqual({ commands: ['cd services/api && python scripts/data_parity.py --dry-run'], where: null, when: null, changes: null, pasteBack: null })
    })

    it('trims commands and drops blank commands and blank steps', () => {
      const d = decisionOf(withCardExtract(taskRowOf({ detail: DETAIL }), howTo({ commands: ['  aws sts get-caller-identity  ', '   '], steps: ['  ', 'Open the console.'] })))
      expect(d.ownerRun?.commands).toEqual(['aws sts get-caller-identity'])
      expect(d.ownerRun?.steps).toEqual(['Open the console.'])
    })

    it('keeps an existing task card as it was when the extract adds no steps and no commands', () => {
      const row = taskRowOf({ detail: DETAIL })
      expect(withCardExtract(row, howTo({ steps: [], commands: [] }))).toBe(row)
    })

    it('keeps the thread-authored recommendation of the card', () => {
      const row = taskRowOf({ detail: DETAIL, decision: { recommendation: 'Run it from the bastion host. It already has the VPC route.' } })
      const d = decisionOf(withCardExtract(row, howTo({ reason: 'The VPC is the only path.' })))
      expect(d.recommendation).toBe('Run it from the bastion host. It already has the VPC route.')
      expect(d.recommendationDrafted).toBeUndefined()
    })

    it('drafts a recommendation from the reason when the card had none', () => {
      const d = decisionOf(withCardExtract(taskRowOf({ detail: DETAIL }), howTo({ reason: 'The database accepts connections only from inside the VPC. A laptop cannot reach it.' })))
      expect(d.recommendation).toBe('The database accepts connections only from inside the VPC. A laptop cannot reach it.')
      expect(d.recommendationDrafted).toBe('drafted from the thread and PR')
    })

    it('writes the owner as you in the steps, where and paste-back', () => {
      const out = withCardExtract(taskRowOf({ detail: DETAIL }), howTo({ steps: ['Alex Rivera opens a shell inside the VPC.'], where: 'the laptop of Alex Rivera', pasteBack: 'what Alex Rivera sees' }))
      expect(JSON.stringify(decisionOf(out).ownerRun)).not.toContain('Alex Rivera')
      expect(decisionOf(out).ownerRun).toBeDefined()
    })

    it('keeps the card as it was when a step holds a raw 40-character hash', () => {
      const row = taskRowOf({ detail: DETAIL })
      expect(withCardExtract(row, howTo({ steps: [`Check out ${'a'.repeat(40)} on the host.`] }))).toBe(row)
      expect(withCardExtract(row, howTo({ where: `the checkout at ${'c'.repeat(40)}` }))).toBe(row)
      expect(withCardExtract(row, howTo({ pasteBack: `the output for ${'d'.repeat(40)}` }))).toBe(row)
    })

    it('does not lint the shell commands as prose', () => {
      const d = decisionOf(withCardExtract(taskRowOf({ detail: DETAIL }), howTo({ commands: [`git checkout ${'b'.repeat(40)}`] })))
      expect(d.ownerRun?.commands).toEqual([`git checkout ${'b'.repeat(40)}`])
    })
  })

  describe('withCardExtract on a prose task with no card task yet', () => {
    it('adds the owner run and removes the Done button from a card the extract turns into a task', () => {
      const d = decisionOf(withCardExtract(rowOf(TASK), taskExtract({ commands: ['aws s3api create-bucket --bucket staging-docs'], pasteBack: 'the bucket ARN' })))
      expect(d.task).toBeDefined()
      expect(d.ownerRun).toMatchObject({ commands: ['aws s3api create-bucket --bucket staging-docs'], pasteBack: 'the bucket ARN' })
      expect(d.options.some((o) => o.label === DONE_LABEL)).toBe(false)
    })

    it('keeps the Done button when the extract has no how-to', () => {
      const d = decisionOf(withCardExtract(rowOf(TASK), taskExtract()))
      expect(d.ownerRun).toBeUndefined()
      expect(d.options[0]).toMatchObject({ label: DONE_LABEL })
    })
  })

  describe('withCardExtract on a choice card', () => {
    const choice = (over: Partial<CardExtract> = {}): CardExtract => forkExtract({
      where: 'the repo root on the build machine',
      steps: ['Create the secret named DOCKER_PIN in the repo settings.'],
      commands: ['gh secret set DOCKER_PIN --body 3.19'],
      pasteBack: 'the secret name',
      ...over,
    })

    it('carries the recommended choice how-to beside the choices', () => {
      const out = withCardExtract(rowOf(FORK), choice())
      const d = decisionOf(out)
      expect(d.questions).toHaveLength(1)
      expect(d.ownerRun).toEqual({ commands: ['gh secret set DOCKER_PIN --body 3.19'], steps: ['Create the secret named DOCKER_PIN in the repo settings.'], where: 'the repo root on the build machine', when: null, changes: null, pasteBack: 'the secret name' })
      expect(problems(out)).toEqual([])
    })

    // docketship#284: when recommendedChoice is -1 the first hands-on choice's how-to still rides the card.
    it('keeps the owner run when no choice is marked recommended', () => {
      const d = decisionOf(withCardExtract(rowOf(FORK), choice({ recommendedChoice: -1 })))
      expect(d.questions).toHaveLength(1)
      expect(d.ownerRun?.commands).toEqual(['gh secret set DOCKER_PIN --body 3.19'])
    })

    it('never carries a task or an approved form on a card of choices', () => {
      const base = rowOf(FORK)
      const d0 = decisionOf(base)
      const withTask = { ...base, presentation: { ...base.presentation, decision: { ...d0, task: { step: 'Pin the image' } } } } as PageRow
      for (const extract of [choice(), choice({ recommendedChoice: -1 })]) {
        const d = decisionOf(withCardExtract(withTask, extract))
        expect(d.questions).toHaveLength(1)
        expect(d.task).toBeUndefined()
        expect(d.approved).toBeUndefined()
      }
    })

    it('carries no owner run when the extract has no how-to', () => {
      expect(decisionOf(withCardExtract(rowOf(FORK), forkExtract())).ownerRun).toBeUndefined()
    })
  })
})

describe('old needs-you cards (docketship#284)', () => {
  const STEP = 'Provide a network path and a read-only login to the private database'
  const byHand = (over: { head?: string; task?: boolean } = {}): PageRow => {
    const base = rowOf(TASK)
    const d = decisionOf(base)
    const { threadAsk: _ask, ...rest } = d
    const approved = { head: over.head ?? 'BY HAND \u00b7 #209', meta: 'widgets', tone: 'ask', chips: [], steps: ['Open the tunnel.'], options: [{ label: 'Done' }] }
    const decision = { ...rest, question: STEP, approved, ...(over.task === true ? { task: { step: STEP } } : {}) }
    // The by-hand row's thread has no wait of its own to read, so the card's question is the only text.
    const state = { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer' } } as never
    return { ...base, state, presentation: { ...base.presentation, decision } } as unknown as PageRow
  }

  describe('extractKey', () => {
    it('writes a version 2 key, so a reply cached for the older prompt is not reused', () => {
      const key = JSON.parse(extractKey(extractTargetOf(rowOf(FORK))!)) as { v?: number }
      expect(key.v).toBe(2)
    })
  })

  describe('the system prompt', () => {
    const system = extractRequest(extractTargetOf(rowOf(FORK))!).system
    it('asks for a how-to when the recommended choice (or the first hands-on choice) acts outside the card', () => {
      expect(system).toMatch(/recommendedChoice is -1, the first hands-on choice/)
      for (const word of ['bastion', 'SSM host', 'security-group', 'database login', 'secret card', 'restart a service', 'browser or device']) expect(system).toContain(word)
      expect(system).toContain('clicking the choice button alone does not perform that work')
      expect(system).toContain('never write "do not paste secret values" inside pasteBack')
      expect(system).not.toMatch(/[\u2014\u2013]/)
    })
  })

  describe('a by-hand card from the 2026-11-24 sheet', () => {
    it('is a target, with the card question as the ask', () => {
      const target = extractTargetOf(byHand())
      expect(target).toBeDefined()
      expect(target!.rawAsk).toBe(STEP)
    })
    it('prefers the thread ask when the row has one', () => {
      const base = byHand()
      const decision = { ...decisionOf(base), threadAsk: 'Open the tunnel to widgets-db and read the row count' }
      expect(extractTargetOf({ ...base, presentation: { ...base.presentation, decision } } as PageRow)!.rawAsk).toBe('Open the tunnel to widgets-db and read the row count')
    })
    it('is no target when the approved card is not a by-hand card', () => {
      expect(extractTargetOf(byHand({ head: 'DECIDE \u00b7 #209' }))).toBeUndefined()
    })
    it('is no target when the row holds a run, an owner run, a brief or a lesson beside the by-hand card', () => {
      const base = byHand()
      const withDecision = (decision: object): PageRow => ({ ...base, presentation: { ...base.presentation, decision: { ...decisionOf(base), ...decision } } }) as PageRow
      expect(extractTargetOf(withDecision({ ownerRun: { commands: ['make deploy'], where: null, when: null, changes: null, pasteBack: null } }))).toBeUndefined()
      expect(extractTargetOf(withDecision({ lesson: { text: 'x' } }))).toBeUndefined()
    })
    it('is no target when it has no words to read', () => {
      const base = byHand()
      const decision = { ...decisionOf(base), question: '' }
      expect(extractTargetOf({ ...base, presentation: { ...base.presentation, decision } } as PageRow)).toBeUndefined()
    })
    it('is replaced by a task card with the how-to, and keeps no approved form', () => {
      const out = withCardExtract(byHand(), taskExtract({ question: `Do: ${STEP}`, steps: ['Open a shell on a host inside the VPC.'], commands: ['psql -c "select 1"'], pasteBack: 'the output' }))
      const d = decisionOf(out)
      expect(d.approved).toBeUndefined()
      expect(d.task?.step).toBe(STEP)
      expect(d.ownerRun?.commands).toEqual(['psql -c "select 1"'])
    })
    it('is replaced by a card of choices with no approved form and no task', () => {
      const out = withCardExtract(byHand({ task: true }), forkExtract({ steps: ['Open a shell.'], commands: ['make pin'] }))
      const d = decisionOf(out)
      expect(d.approved).toBeUndefined()
      expect(d.task).toBeUndefined()
      expect(d.questions).toHaveLength(1)
      expect(d.ownerRun?.commands).toEqual(['make pin'])
    })
  })

  describe('the paste-back line of an owner run', () => {
    const run = (pasteBack: string) => decisionOf(withCardExtract(rowOf(TASK), taskExtract({ steps: ['Save the files.'], commands: ['make save'], pasteBack }))).ownerRun
    it('drops a do-not-paste-secrets sentence and keeps what the reader sends back', () => {
      expect(run('Tell the thread once the files are saved. Do not paste any secret values.')?.pasteBack).toBe('Tell the thread once the files are saved')
    })
    it('is null when the caveat was all the line said', () => {
      expect(run("Don't paste secret values.")?.pasteBack).toBeNull()
      expect(run('Never paste the secrets here!')?.pasteBack).toBeNull()
    })
    it('drops a trailing full stop', () => {
      expect(run('The last 20 lines of the output.')?.pasteBack).toBe('The last 20 lines of the output')
    })
    it('keeps a paste-back with no full stop and one with a question-free ending as it was', () => {
      expect(run('the last 20 lines of the dry run output')?.pasteBack).toBe('the last 20 lines of the dry run output')
    })
  })
})
