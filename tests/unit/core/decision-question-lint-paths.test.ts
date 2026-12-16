// docketship#110: the final question of every Needs You card passes the question lint (#57), whichever path built it:
// the hub's TypeSafe rewrite, an owner-step ask of three words or fewer, and a merge-ready PR card with no thread ask.
import { describe, expect, it } from 'vitest'
import { withAskRewrite, type AskRewrite } from '../../../src/core/ask-rewrite.js'
import { decisionFor } from '../../../src/core/decision.js'
import type { Decision, PresentAnnotations, Presentation, RowState, SubjectKind } from '../../../src/core/model.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { present } from '../../../src/core/present.js'
import { questionProblems } from '../../../src/core/question-lint.js'
import { busyCases, idleCases } from '../../fixtures/row-states.js'

const pres = (label = 'x', ops: string[] = ['answer', 'close']): Presentation => ({ section: 'needs-you', need: 'answer', label, actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const ended = (ending: object): RowState => ({ kind: 'busy', work: { kind: 'ended', thread: { threadId: 't' }, draining: false, ending }, facts: { kind: 'needs-owner', need: 'answer', detail: 'x' } }) as unknown as RowState
const rewrite = (question: string | null, threadWords = 'the thread words'): AskRewrite => ({ question, escalation: 'none', pending: 0.9, threadWords })
const card = (question: string, threadAsk?: string): Decision => ({ question, why: 'w', options: [], ...(threadAsk === undefined ? {} : { threadAsk }) }) as unknown as Decision

describe('the TypeSafe rewrite is linted (docketship#110)', () => {
  it('a rewrite that fails the lint leaves the thread question that passes', () => {
    const ask = 'Merge PR #<N>, then close the story?'
    const d = withAskRewrite(card(ask, ask), rewrite('PR #<N>?'))
    expect(d.question).toBe(ask)
    expect(questionProblems(d.question)).toEqual([])
  })

  it('a rewrite that passes the lint still replaces the question', () => {
    const d = withAskRewrite(card('Merge PR #4, then close the story?', 'Merge PR #4, then close the story?'), rewrite('Merge PR #4?'.replace('?', ' now?')))
    expect(d.question).toBe('Merge PR #4 now?')
  })

  it('a rewrite that fails the lint, over a thread question that also fails, shows a drafted question', () => {
    const d = withAskRewrite(card('Secret?', 'Secret?'), rewrite('PR #<N>?'))
    expect(questionProblems(d.question)).toEqual([])
    expect(d.question).not.toBe('PR #<N>?')
  })
})

describe('an owner-step ask of three words or fewer (docketship#110)', () => {
  const waiting = (text: string): RowState => ended({ kind: 'waiting-on', pr: null, text, wait: { kind: 'person', login: 'reviewer' } })

  it('names the step and the PR', () => {
    const d = decisionFor(waiting('Press "Mark reviewed"'), pres('Press "Mark reviewed"'), { title: 'Fix the card', pr: { number: 12, headSha: null, checks: 'none', files: [], filesTruncated: false, holdPaths: [], createdAt: 't', closes: [] } as never })
    expect(d.question).toBe('Press "Mark reviewed" for PR #12?')
    expect(questionProblems(d.question)).toEqual([])
    expect(d.threadQuestion).toBe('Press "Mark reviewed"')
  })

  it('names the step and the story when no PR is in play', () => {
    const d = decisionFor(waiting('Run the migration'), pres('Run the migration'), { title: 'Move the table' })
    expect(d.question).toBe('Run the migration for "Move the table"?')
  })

  it('an owner step of four words or more is left as written', () => {
    // docketship#279: a parked note that differs from the question shows as the thread's words, so this card's note says the same words as its ask.
    const state = { ...waiting('Press Mark reviewed on the PR'), facts: { kind: 'needs-owner', need: 'answer', detail: 'Press Mark reviewed on the PR' } } as unknown as RowState
    const d = decisionFor(state, pres('Press Mark reviewed on the PR'), { title: 'Fix the card' })
    expect(d.question).toBe('Press Mark reviewed on the PR')
    expect(d.threadQuestion).toBeUndefined()
  })
})

describe('a merge-ready PR card with no thread ask (docketship#110)', () => {
  const mergeable = { kind: 'idle', facts: { kind: 'mergeable' }, t3: 'ok' } as unknown as RowState
  const open = (number: number) => ({ number, headSha: null, checks: 'none', files: [], filesTruncated: false, holdPaths: [], createdAt: 't', closes: [] }) as never

  it('asks to merge it by number and title', () => {
    const d = decisionFor(mergeable, pres('Ready to merge', ['merge']), { title: 'feat(needs): lint the rewrite', pr: open(88) })
    expect(d.question).toBe('Merge PR #88: feat(needs): lint the rewrite?')
  })

  it('asks by number when the title is missing', () => {
    const d = decisionFor(mergeable, pres('Ready to merge', ['merge']), { pr: open(88) })
    expect(d.question).toBe('Merge PR #88 now?')
  })

  it('asks plainly when neither number nor title is known', () => {
    const d = decisionFor(mergeable, pres('Ready to merge', ['merge']), {})
    expect(d.question).toBe('Merge this PR now?')
  })
})

describe('no needs-you card of the row-state fixtures fails the lint (docketship#110)', () => {
  const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
  const subjects: SubjectKind[] = ['story', 'epic', 'pr', 'env']
  const states: Array<[string, RowState, SubjectKind]> = [
    ...idleCases().map(({ name, facts, subject }): [string, RowState, SubjectKind] => [name, { kind: 'idle', facts, t3: 'ok' } as unknown as RowState, subject]),
    ...busyCases().flatMap(({ name, work }) => subjects.map((s): [string, RowState, SubjectKind] => [`${name} on a ${s}`, { kind: 'busy', work, facts: { kind: s === 'pr' ? 'mergeable' : 'ready' } } as unknown as RowState, s])),
  ]
  it.each(states)('%s', (_name, state, subject) => {
    const p = present(state, none, DEFAULT_REPO_POLICY, { kind: subject, decision: { title: 'Fix the card' } })
    if (p.section !== 'needs-you' || p.decision === undefined) return
    expect({ question: p.decision.question, problems: questionProblems(p.decision.question) }).toEqual({ question: p.decision.question, problems: [] })
  })
})
