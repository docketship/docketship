// docketship#4067: a thread's own ask gets its card question from TypeSafe. Code builds the candidate rewrites; a Choice picks one; a second Choice names the escalation risk; a Noul says whether the
// ask is still pending. Every question, option and threshold lives in src/core/ask-rewrite.ts. A pick below the thresholds, or a failed call, keeps the thread's words.
import { describe, expect, it } from 'vitest'
import { ASK_ESCALATIONS, askCandidates, readAskRewrite, rewriteRequest, withAskRewrite } from '../../../src/core/ask-rewrite.js'
import type { Decision } from '../../../src/core/model.js'

const SWAP = 'run `scripts/swap-worktree-venvs.sh --apply` on a real machine, confirm `df -k` free space rose, and decide whether the swap becomes the default for new worktrees.'
// docketship#235: live asks whose first clause is a status line, not the question.
const REBASED = 'PR #3762 is rebased onto develop (head 6abe530422f7a1b2c3d4e5f60718293a4b5c6d7e). CI is green on the new head. Should Claude push 6abe530422f7 now to refresh the PR?'
const STATUS = 'The picker sent no answer text for this question, and applying to prod is yours alone (the deploy has no undo).'
const RESTART = "May Claude restart the live hub and agent on this Mac onto the latest code with the new memory settings?\n\nWhy: the hub's memory flags only load on a restart."

describe('askCandidates', () => {
  it('builds the first step, the thread\'s whole words, and the decision it ends on, each as a question, never inventing words', () => {
    const c = askCandidates(SWAP)
    expect(c.map((x) => x.id)).toEqual(['a', 'b', 'c'])
    expect(c[0]!.text).toBe('Run scripts/swap-worktree-venvs.sh --apply on a real machine?')
    expect(c[1]!.text).toBe('Run scripts/swap-worktree-venvs.sh --apply on a real machine, confirm df -k free space rose, and decide whether the swap becomes the default for new worktrees?')
    expect(c[2]!.text).toBe('Decide whether the swap becomes the default for new worktrees?')
  })
  it('keeps an ask that is already a question, and leaves the paragraphs after it out', () => {
    const c = askCandidates(RESTART)
    expect(c[0]!.text).toBe('May Claude restart the live hub and agent on this Mac onto the latest code with the new memory settings?')
    expect(c.every((x) => !/Why:/.test(x.text))).toBe(true)
  })
  it('gives each candidate a different text, and at most three', () => {
    for (const ask of [SWAP, RESTART, 'Answer needed on "refactor(hub): the hub serves ten groups": a major architecture change']) {
      const texts = askCandidates(ask).map((c) => c.text)
      expect(new Set(texts).size).toBe(texts.length)
      expect(texts.length).toBeLessThanOrEqual(3)
      expect(texts.length).toBeGreaterThanOrEqual(1)
    }
  })
  it('puts no candidate through the flaws a card question never has', () => {
    for (const c of askCandidates('May Claude run Command failed: gh pr merge 1?\\n\\nWhy: WAITING ON james ..')) expect(c.text).not.toMatch(/Command failed|WAITING ON|\.\.|\\n/)
  })
})

describe('askCandidates: a real question outranks the clause before it (docketship#235)', () => {
  it('offers the sentence that ends in a question mark, never the first clause of a status sentence', () => {
    const texts = askCandidates(REBASED).map((c) => c.text)
    expect(texts[0]).toMatch(/^Should Claude push 6abe530422f7 now to refresh the PR\?$/)
    for (const t of texts) expect(t).not.toMatch(/rebased onto develop\?$/)
  })
  it('offers one candidate for a status lead with no ask, so the Choice still has an option', () => {
    expect(askCandidates(STATUS)).toHaveLength(1)
  })
  it('keeps a clause that opens as an ask', () => {
    expect(askCandidates('run the migration on staging, then check the row counts.').map((c) => c.text)[0]).toBe('Run the migration on staging?')
  })
})

describe('rewriteRequest', () => {
  it('sends the ask as state and three typed questions: a Choice over the candidates, a Choice over the escalation risks, a Noul for pending', () => {
    const body = rewriteRequest(SWAP, { askedAt: '2026-11-19', storyState: 'open' })
    expect(body.model).toBe('jev-latest')
    expect(body.state).toContain(SWAP)
    expect(body.state).toContain('Story state: open')
    expect(Object.keys(body.questions)).toEqual(['question', 'escalation', 'pending'])
    expect(Object.keys(body.questions.question.criteria)).toEqual(['a', 'b', 'c'])
    expect(Object.keys(body.questions.escalation.criteria)).toEqual([...ASK_ESCALATIONS])
    expect(ASK_ESCALATIONS).toEqual(['architecture', 'new tool', 'cost increase', 'data deletion', 'irreversible', 'large build', 'none'])
    expect(body.questions.pending.type).toBe('noul')
  })
})

describe('readAskRewrite', () => {
  const candidates = askCandidates(SWAP)
  const answers = (over: { choice?: string; confidence?: number; p?: number; escalation?: string; noul?: number } = {}) => ({
    answers: {
      question: { choice: over.choice ?? 'a', confidence: over.confidence ?? 0.9, probabilities: { a: over.p ?? 0.9, b: 0.05, c: 0.05 } },
      escalation: { choice: over.escalation ?? 'data deletion', confidence: 0.63, probabilities: { 'data deletion': 0.68 } },
      pending: { noul: over.noul ?? 0.97 },
    },
  })
  it('takes the picked candidate, the escalation and the pending probability', () => {
    expect(readAskRewrite(answers(), candidates, SWAP)).toEqual({ question: candidates[0]!.text, escalation: 'data deletion', pending: 0.97, threadWords: SWAP })
  })
  it('keeps the thread\'s words when the pick\'s probability or confidence is below its threshold', () => {
    expect(readAskRewrite(answers({ p: 0.4 }), candidates, SWAP).question).toBeNull()
    expect(readAskRewrite(answers({ confidence: 0.3 }), candidates, SWAP).question).toBeNull()
  })
  it('throws on an answer outside the options, so a bad answer is never taken for a pick', () => {
    expect(() => readAskRewrite(answers({ choice: 'z' }), candidates, SWAP)).toThrow(/TypeSafe answered choice "z"/)
    expect(() => readAskRewrite(answers({ escalation: 'sideways' }), candidates, SWAP)).toThrow(/escalation/)
    expect(() => readAskRewrite({ answers: {} }, candidates, SWAP)).toThrow()
  })
})

describe('withAskRewrite', () => {
  const base = { question: SWAP, why: 'w', options: [] } as unknown as Decision
  const rewrite = { question: 'Run the venv swap on a real machine?', escalation: 'data deletion' as const, pending: 0.97, threadWords: SWAP }
  it('swaps the question, keeps the thread\'s own words and names the escalation', () => {
    const d = withAskRewrite(base, rewrite)
    expect(d.question).toBe('Run the venv swap on a real machine?')
    expect(d.askRewrite).toEqual({ escalation: 'data deletion', pending: true, threadWords: SWAP })
  })
  it('keeps the question when the rewrite picked none, and says nothing about an escalation of none', () => {
    const d = withAskRewrite(base, { ...rewrite, question: null, escalation: 'none' })
    expect(d.question).toBe(SWAP)
    expect(d.askRewrite?.escalation).toBeUndefined()
  })
  it('reads a pending probability under one half as not pending', () => {
    expect(withAskRewrite(base, { ...rewrite, pending: 0.2 }).askRewrite?.pending).toBe(false)
  })
})

describe('withAskRewrite: a declarative statement never becomes the question (docketship#235)', () => {
  const cardOf = (over: Partial<Decision>): Decision => ({ question: REBASED, threadAsk: REBASED, why: 'w', options: [], ...over }) as unknown as Decision
  const rewrite = (question: string | null) => ({ question, escalation: 'none' as const, pending: 0.9, threadWords: REBASED })
  it('rejects a picked status clause and keeps the multi-sentence question that holds the real ask', () => {
    const d = withAskRewrite(cardOf({}), rewrite('PR #3762 is rebased onto develop?'))
    expect(d.question).toBe(REBASED)
  })
  it('takes a picked candidate that opens as an ask', () => {
    expect(withAskRewrite(cardOf({}), rewrite('Should Claude push 6abe530422f7 now to refresh the PR?')).question).toBe('Should Claude push 6abe530422f7 now to refresh the PR?')
  })
  it('takes a picked candidate the source asked with a question mark, though it opens as a statement', () => {
    const ask = 'The release PR is ready to merge now?'
    expect(withAskRewrite(cardOf({ question: ask, threadAsk: ask }), rewrite('The release PR is ready to merge now?')).question).toBe(ask)
  })
  it('drafts a real question when the card has only a status statement', () => {
    const d = withAskRewrite(cardOf({ question: STATUS, threadAsk: STATUS }), rewrite('The picker sent no answer text for this question?'))
    expect(d.question).not.toBe(STATUS)
    expect(d.question).toMatch(/^Answer what this card asks/)
    expect(d.question.endsWith('?')).toBe(true)
  })
  it('asks to run the step when the card carries a run and only a status statement', () => {
    const run = { command: 'pnpm sync' } as unknown as Decision['run']
    expect(withAskRewrite(cardOf({ question: STATUS, threadAsk: STATUS, run }), rewrite(null)).question).toBe('Run this step now?')
  })
})
