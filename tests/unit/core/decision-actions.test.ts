// docketship#208: every button a needs-you card offers has a label and a plain-English outcome, and every pick the card names is a button it offers.
import { describe, expect, it } from 'vitest'
import { decisionFor, DONE_LABEL, SEND_VIA_T3_LABEL } from '../../../src/core/decision.js'
import { present } from '../../../src/core/present.js'
import { DEFAULT_REPO_POLICY, OWNER_WAIT, type ActionOp, type BusyWork, type Ending, type Facts, type PresentAnnotations, type Presentation, type RowState, type SubjectKind } from '../../../src/core/model.js'
import { busyCases, idleCases } from '../../fixtures/row-states.js'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const thread = { threadId: 'dk.abc.1' }
const ended = (ending: Ending): BusyWork => ({ kind: 'ended', thread, ending, draining: false })
const busy = (work: BusyWork, facts: Facts = { kind: 'ready' }): RowState => ({ kind: 'busy', work, facts })
const idle = (facts: Facts): RowState => ({ kind: 'idle', facts, t3: 'ok' })
const run = (state: RowState, kind: SubjectKind = 'story'): Presentation => present(state, none, DEFAULT_REPO_POLICY, { kind })

/** Links, running-thread housekeeping, parameterized panel inputs (`bind`, `file-follow-up`, `thread-on-this` text box) and alternates of another button: not one-press zero-arg options. */
const NOT_A_CHOICE: ReadonlySet<ActionOp> = new Set<ActionOp>([
  'open', 'open-pr', 'open-blocker', 'open-issue', 'open-epic', 'open-lesson', 'open-evidence', 'stop', 'discuss', 'comment-line', 'answer-with-text',
  'snooze', 'unsnooze', 'keep-attempt', 'start-attempts', 'start-now', 'cancel', 'move-to-top', 'answer-input', 'flag', 'turn-on', 'promote', 'retire-lesson', 'merge-now', 'release', 'undefer', 'unblock', 'define', 'repro', 'fix', 'rerun-checks',
  'bind', 'file-follow-up', 'thread-on-this',
])

describe('every button of a needs-you card has a label and an outcome', () => {
  const zeroArgOps: Array<[ActionOp, string, string]> = [
    ['start', 'Start', 'start a new agent run on this story'],
    ['retire', 'Retire thread', 'drop the lost thread record so a fresh run can start'],
    ['reopen', 'Reopen', 'reopen the issue on GitHub'],
    ['resolve-conflict', 'Resolve conflict', 'start an agent run to rebase the branch and resolve merge conflicts'],
  ]
  it.each(zeroArgOps)('%s reads %s', (op, label, outcome) => {
    const state = idle({ kind: 'needs-owner', need: 'answer', detail: 'Which region should the bucket live in?' })
    const p: Presentation = { section: 'needs-you', need: 'answer', label: 'x', actions: [{ op }] } as unknown as Presentation
    const o = decisionFor(state, p).options.find((opt) => opt.op === op)
    expect(o).toMatchObject({ label, outcome })
  })

  it('keeps parameterized ops (bind, file-follow-up) and unprompted thread-on-this out of zero-arg one-press options', () => {
    const state = idle({ kind: 'needs-owner', need: 'answer', detail: 'Which region should the bucket live in?' })
    const p: Presentation = { section: 'needs-you', need: 'answer', label: 'x', actions: [{ op: 'bind' }, { op: 'file-follow-up' }, { op: 'thread-on-this' }, { op: 'close' }] } as unknown as Presentation
    expect(decisionFor(state, p).options.map((o) => o.op)).toEqual(['close'])
  })

  it('a closed story with items to accept offers one Accept per item, each carrying its text', () => {
    const items = [{ text: 'first item', referencePath: null }, { text: 'second item', referencePath: null }]
    const p = run(idle({ kind: 'closed', how: 'done', reviewItems: items }))
    const accepts = p.decision!.options.filter((o) => o.op === 'accept-item')
    expect(accepts).toEqual([
      { op: 'accept-item', label: 'Accept item 1', outcome: 'record your sign-off on the issue so it can close', text: 'first item' },
      { op: 'accept-item', label: 'Accept item 2', outcome: 'record your sign-off on the issue so it can close', text: 'second item' },
    ])
    expect(run(idle({ kind: 'closed', how: 'done', reviewItems: [items[0]!] })).decision!.options.find((o) => o.op === 'accept-item')).toMatchObject({ label: 'Accept', text: 'first item' })
  })

  it('a stopped story offers Start with its outcome, not Close alone', () => {
    const p = run(idle({ kind: 'needs-owner', need: 'stopped', detail: 'marked active, no thread' }))
    expect(p.decision?.options.map((o) => o.op)).toContain('start')
    expect(p.decision?.options.find((o) => o.op === 'start')).toMatchObject({ label: 'Start' })
  })

  it('a closed story with items to accept offers Accept and Reopen as one-press options', () => {
    const p = run(idle({ kind: 'closed', how: 'done', reviewItems: [{ text: 'a', referencePath: null }] }))
    expect(p.section).toBe('needs-you')
    expect(p.decision?.options.map((o) => o.op)).toEqual(expect.arrayContaining(['accept-item', 'reopen']))
    expect(p.decision?.options.map((o) => o.op)).not.toContain('file-follow-up')
  })

  it('a conflicting PR whose thread stopped offers Resolve conflict', () => {
    const state = busy(ended({ kind: 'errored', status: 'failed' }), { kind: 'red', why: ['conflict'], base: 'develop' })
    const p = run(state, 'pr')
    expect(p.actions.some((a) => a.op === 'resolve-conflict' && a.disabled === undefined)).toBe(true)
    expect(p.decision?.options.find((o) => o.op === 'resolve-conflict')).toMatchObject({ label: 'Resolve conflict' })
  })

  // Walks every needs-you row the fixtures can build: each enabled choice op appears as an option with words.
  const rows: Array<[string, RowState, SubjectKind]> = [
    ...idleCases().map((c): [string, RowState, SubjectKind] => [`idle ${c.name}`, idle(c.facts), c.subject]),
    ...busyCases().flatMap((c): Array<[string, RowState, SubjectKind]> => [[`busy ${c.name}`, busy(c.work), 'story'], [`busy pr ${c.name}`, busy(c.work, { kind: 'mergeable' }), 'pr']]),
  ]
  const needsYou = rows.map(([name, state, kind]) => ({ name, p: run(state, kind), state })).filter((r) => r.p.section === 'needs-you' && r.p.decision !== undefined)

  it('walks at least one needs-you row of each kind', () => {
    expect(needsYou.length).toBeGreaterThan(15)
  })

  // The red PR, merge-hold PR and red env cards build their own button lists (redDecision, mergeHoldOptions, envRedOptions).
  const ownOptions = (facts: Facts): boolean => facts.kind === 'red' || facts.kind === 'needs-review' || facts.kind === 'env-red'
  it.each(needsYou.filter((r) => !ownOptions(r.state.facts)).map((r) => [r.name, r] as const))('%s: every enabled choice op is an option with a label and an outcome', (_name, r) => {
    const options = r.p.decision!.options
    for (const a of r.p.actions) {
      if (a.disabled !== undefined || NOT_A_CHOICE.has(a.op)) continue
      const o = options.find((opt) => opt.op === a.op)
      expect(o, `${r.name}: ${a.op} has no option`).toBeDefined()
      expect(o!.label.trim()).not.toBe('')
      expect(o!.outcome.trim()).not.toBe('')
    }
  })

  it.each(needsYou.map((r) => [r.name, r] as const))('%s: the pick is an enabled option', (_name, r) => {
    const d = r.p.decision!
    if (d.pick === undefined) return
    expect(d.options.map((o) => o.op)).toContain(d.pick)
    expect(r.p.actions.find((a) => a.op === d.pick)?.disabled).toBeUndefined()
  })
})

describe('a pick the card names is a button it offers', () => {
  const cases: Array<[string, RowState, ActionOp]> = [
    ['thread stopped without an ending', busy(ended({ kind: 'missing' })), 'start-new'],
    ['thread ended on a failed run', busy(ended({ kind: 'errored', status: 'failed' })), 'start-new'],
    ['story marked active with no thread', idle({ kind: 'needs-owner', need: 'stopped', detail: 'marked active, no thread' }), 'start'],
  ]
  it.each(cases)('%s', (_name, state, op) => {
    const p = run(state)
    expect(p.section).toBe('needs-you')
    expect(p.actions.some((a) => a.op === op && a.disabled === undefined)).toBe(true)
    expect(p.decision?.pick).toBe(op)
    expect(p.decision?.options.map((o) => o.op)).toContain(op)
    expect(p.decision?.recommendation).toBeTruthy()
  })
})

// docketship#220: a quoted ending that already ends in terminal punctuation takes no second full stop (`Merge this PR?.`).
describe('a waiting-on ending quoted in the why of a red PR', () => {
  const red = (text: string): RowState => busy(ended({ kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT } }), { kind: 'red', why: ['checks'], base: 'develop', failing: [{ name: 'test', line: null }] })
  const runSpent = (state: RowState): Presentation => present(state, { ...none, nudgeCapSpent: 2 }, DEFAULT_REPO_POLICY, { kind: 'pr' })
  it('adds no full stop after a question mark', () => {
    const why = runSpent(red('Merge this PR?')).decision!.why
    expect(why).toContain('It ended with: Merge this PR? The PR')
    expect(why).not.toMatch(/[?!.]\./)
  })
  it('adds the full stop after text that has none', () => {
    expect(runSpent(red('Merge this PR')).decision!.why).toContain('It ended with: Merge this PR. The PR')
  })
})

describe('a secret ask that ends in a question mark', () => {
  const ask = 'Can you paste a Fly access token into this thread?'
  const waiting = (text: string): RowState => busy(ended({ kind: 'waiting-on', pr: null, text, wait: { kind: OWNER_WAIT } }))
  it('offers Send it through T3 and Done', () => {
    const d = run(waiting(ask)).decision!
    expect(d.options.map((o) => o.label)).toEqual(expect.arrayContaining([SEND_VIA_T3_LABEL, DONE_LABEL]))
  })
  it('leaves an ordinary yes/no question with neither', () => {
    const d = run(waiting('Should the bucket live in us-east-1?')).decision!
    expect(d.options.map((o) => o.label)).not.toContain(SEND_VIA_T3_LABEL)
    expect(d.options.map((o) => o.label)).not.toContain(DONE_LABEL)
  })
})

describe('a busy owner wait to grant a launch budget', () => {
  const grant = 'grant acme/widgets#96 a new launch budget (Claude cannot grant spend)'
  const state = busy(ended({ kind: 'waiting-on', pr: null, text: grant, wait: { kind: OWNER_WAIT } }))
  it('offers the Grant a new budget button before Settle', () => {
    const p = run(state)
    expect(p.actions.some((a) => a.op === 'answer' && a.disabled === undefined)).toBe(true)
    const ops = p.decision!.options.map((o) => o.op)
    expect(ops.indexOf('answer')).toBeGreaterThanOrEqual(0)
    expect(ops.indexOf('answer')).toBeLessThan(ops.indexOf('settle'))
    expect(p.decision!.options.find((o) => o.op === 'answer')).toMatchObject({ label: 'Grant a new budget and start a thread' })
  })
  it('does not add it to an ordinary owner wait', () => {
    const p = run(busy(ended({ kind: 'waiting-on', pr: null, text: 'create the bucket in the console', wait: { kind: OWNER_WAIT } })))
    expect(p.decision!.options.map((o) => o.op)).not.toContain('answer')
  })
})
