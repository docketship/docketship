// docketship#222: four card defects found on live cards.
// 1. A bare free-text transport button (Reply, Answer in T3, Answer, Open thread) is the card's blank text box, never a choice for the model read.
// 2. A `WAITING ON OWNER: post ...` step frames as a task card.
// 3. A thread that moved the hub's 403 into its ending context, or asked about it, still lands in the hub-fix lane.
// 4. A context-free pronoun sentence ("This fixes them.") is not a "What it changes" candidate.
import { describe, expect, it } from 'vitest'
import { cardLintProblems } from '../../../src/core/card-lint.js'
import { insightReadOf } from '../../../src/core/card-insight.js'
import { DONE_LABEL, decisionFor } from '../../../src/core/decision.js'
import { DEFAULT_REPO_POLICY, OWNER_WAIT, type Decision, type PresentAnnotations, type Presentation, type RowState } from '../../../src/core/model.js'
import { present } from '../../../src/core/present.js'

const pres = (label: string, ops: string[], need = 'answer'): Presentation => ({ section: 'needs-you', need, label, actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const thread = { threadId: 't' }
const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const ended = (ending: unknown, endedAt?: string): RowState => ({ kind: 'busy', work: { kind: 'ended', thread, ending, draining: false, ...(endedAt === undefined ? {} : { endedAt }) }, facts: { kind: 'ready' } }) as unknown as RowState
const waitingOn = (text: string, context?: string, endedAt?: string): RowState => ended({ kind: 'waiting-on', wait: { kind: OWNER_WAIT }, text, ...(context === undefined ? {} : { context }) }, endedAt)
const asking = (question: string): RowState => ({ kind: 'busy', work: { kind: 'asking', thread, question }, facts: { kind: 'ready' } }) as unknown as RowState

describe('a bare free-text button is not a model choice (docketship#222)', () => {
  it('leaves Reply out of the read of a question card, and offers no pick over it', () => {
    const d = decisionFor(asking('Which retry budget should the sync job use?'), pres('Asking: Which retry budget should the sync job use?', ['reply', 'open']))
    expect(d.options.map((o) => o.op)).toContain('reply')
    expect((d.recommendationRead?.options ?? []).map((o) => o.op)).not.toContain('reply')
  })

  it('leaves Reply out of the read of a thread ending with a plain question', () => {
    const d = decisionFor(ended({ kind: 'question', text: 'Which retry budget should the sync job use?' }), pres('Question: Which retry budget should the sync job use?', ['reply', 'open']))
    expect((d.recommendationRead?.options ?? []).map((o) => o.op)).not.toContain('reply')
  })

  it('fails the lint when the recommendation leads with a bare reply box', () => {
    const base = decisionFor(asking('Which retry budget should the sync job use?'), pres('Asking: x', ['reply', 'open']))
    const bad: Decision = { ...base, recommendation: 'Reply. The thread needs your number.' }
    expect(cardLintProblems(bad)).toContain('recommendation names a bare reply box without saying what to send')
    const withQuestions = { ...base, recommendation: 'Answer in T3. The thread asked.', questions: [{ question: 'q?', header: 'q', multiSelect: false, options: [{ label: 'a', description: 'a.' }] }] } as Decision
    expect(cardLintProblems(withQuestions)).toContain('recommendation names a bare reply box without saying what to send')
    expect(cardLintProblems({ ...base, recommendation: 'Answer in T3. The thread asked.' })).not.toContain('recommendation names a bare reply box without saying what to send')
    expect(cardLintProblems({ ...base, recommendation: 'Use three retries. The job backs off between them.' })).not.toContain('recommendation names a bare reply box without saying what to send')
  })
})

describe('a WAITING ON OWNER step that starts with an outside-action verb is a task (docketship#222)', () => {
  it.each(['post the review comment on PR 412 as the App', 'publish the release notes to the docs site', 'delete the stale staging branch'])('%s', (step) => {
    const d = decisionFor(waitingOn(`WAITING ON OWNER: ${step}`), pres(`WAITING ON OWNER: ${step}`, ['reply', 'open']))
    expect(d.task).toBeDefined()
    expect(d.options.map((o) => o.label)).toContain(DONE_LABEL)
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })
})

describe('the hub 403 reaches the fix lane through every ending shape (docketship#222)', () => {
  const CTX = 'A api-write credential does not reach repos/:owner/:name:token'
  it('detects it in the ending context after the headline was shortened', () => {
    const p = present(waitingOn("WAITING ON OWNER: (Claude's token gets a 403)", CTX), none, DEFAULT_REPO_POLICY, { kind: 'story' })
    expect(p).toMatchObject({ section: 'needs-you', need: 'fix' })
  })

  it('detects it in a question ending that quotes the gh-token 403', () => {
    const p = present(ended({ kind: 'question', text: 'The gh-token call returned a 403 on the PR comment. What now?' }), none, DEFAULT_REPO_POLICY, { kind: 'story' })
    expect(p).toMatchObject({ section: 'needs-you', need: 'fix' })
  })

  it('detects it in a live ask that quotes the App token 403', () => {
    const p = present(asking('The application installation token returned a 403 when posting. Should Claude retry?'), none, DEFAULT_REPO_POLICY, { kind: 'story' })
    expect(p).toMatchObject({ section: 'needs-you', need: 'fix' })
  })

  it('marks a context-only 403 stale when the thread ended before the fix', () => {
    const p = present(waitingOn("WAITING ON OWNER: (Claude's token gets a 403)", CTX, '2026-12-10T00:00:00Z'), none, DEFAULT_REPO_POLICY, { kind: 'story' })
    expect(p.staleFault).toMatchObject({ id: 'hub-403' })
  })

  it('keeps an unrelated question out of the fix lane', () => {
    const p = present(asking('Which retry budget should the sync job use?'), none, DEFAULT_REPO_POLICY, { kind: 'story' })
    expect(p.need).not.toBe('fix')
  })
})

describe('What it changes drops a context-free pronoun sentence (docketship#222)', () => {
  const base = { options: [], diff: { files: 8, added: 54, removed: 11 } }
  it('keeps the specific sentence and drops "This fixes them."', () => {
    const read = insightReadOf({ ...base, prBody: 'The retry loop now backs off between attempts. This fixes them.' })
    expect(read?.changes).toEqual(['The retry loop now backs off between attempts.'])
  })

  it.each(['It fixes that.', 'This closes both.', 'That removes these.'])('drops %s', (s) => {
    const read = insightReadOf({ ...base, prBody: `The sync job logs each retry with its attempt number. ${s}` })
    expect(read?.changes).toEqual(['The sync job logs each retry with its attempt number.'])
  })
})
