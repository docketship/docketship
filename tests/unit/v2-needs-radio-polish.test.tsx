// @vitest-environment jsdom
// docketship#274: the DO THIS caption tells the truth about the controls under it, a radio card draws its circle on the left with no Send of its own, a one-choice block prints its label once on its button,
// a multi-question card draws its single-select questions as radio groups, and an approved card's recommendation outranks an older brief's.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import * as headline from '../../src/core/card-headline.js'
import { cardRecommendation } from '../../src/core/card-contract.js'
import { withCardExtract } from '../../src/core/card-extract.js'
import { renderNeedsCardText } from '../../src/core/card-plain-text.js'
import type { Decision } from '../../src/core/model.js'
import type { PageRow } from '../../src/core/page-rows-types.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const KEY = 'pr:acme/app#274'
const row = (decision: Record<string, unknown>, actions: Array<{ op: string }>): AttentionRow => ({
  key: KEY, kind: 'pr', repo: 'acme/app', title: 'Raise the bot task size', url: 'https://github.com/acme/app/pull/274', updatedAt: '2026-12-13T08:00:00Z', checkedAt: '2026-12-13T11:59:00Z', threadUrl: 'https://t3.example/thread/1',
  presentation: { need: 'answer', label: 'Answer', primary: 'reply', actions, decision: { why: 'The owner decides.', ...decision } },
} as unknown as AttentionRow)
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const show = (r: AttentionRow) => {
  const act = vi.fn(async () => ({ ok: true, status: 200, result: {} }))
  render(<NeedsV2 loadAttention={async () => [r]} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
  return { act }
}
const cardShown = () => screen.findByText('DO THIS', {}, { timeout: 4_000 })
const region = (name: string): HTMLElement => document.querySelector(`[data-region="${name}"]`) as HTMLElement
const REPLY_ACTIONS = [{ op: 'reply' }, { op: 'discuss' }]
const REASON = 'The thread has already run the new test and it passes.'
const asked = [{ question: 'Which fix should the thread take?', header: 'Fix', multiSelect: false, options: [{ label: 'Patch the parser (Recommended)', description: REASON }, { label: 'Rewrite the parser', description: 'It takes a week.' }, { label: 'Leave it', description: 'The bug stays.' }] }]
const twoQuestions = [
  { question: 'Which cap?', header: 'Cap', multiSelect: false, options: [{ label: 'Five (Recommended)', description: 'five retries' }, { label: 'Ten', description: 'ten retries' }] },
  { question: 'Which areas?', header: 'Areas', multiSelect: true, options: [{ label: 'API', description: 'the api' }, { label: 'UI', description: 'the ui' }] },
]

describe('the DO THIS caption names what the card holds (docketship#274)', () => {
  it('reads SELECT ONE, THEN CONFIRM over a radio group and never the old sentence', async () => {
    show(row({ question: 'Which fix should the thread take?', options: [], questions: asked }, REPLY_ACTIONS))
    await cardShown()
    expect(region('do').textContent).toContain('SELECT ONE, THEN CONFIRM')
    expect(document.body.textContent).not.toContain('PICKING ONE SENDS IT TO THE THREAD')
  })

  it('reads PICK YOUR ANSWERS, THEN SEND over a card of several questions with no radio group', async () => {
    const multiOnly = [{ question: 'Which areas?', header: 'Areas', multiSelect: true, options: [{ label: 'API', description: 'the api' }, { label: 'UI', description: 'the ui' }] }]
    show(row({ question: 'Which areas?', options: [], questions: multiOnly }, REPLY_ACTIONS))
    await cardShown()
    expect(region('do').textContent).toContain('PICK YOUR ANSWERS, THEN SEND')
    expect(region('do').textContent).not.toContain('SELECT ONE, THEN CONFIRM')
  })

  it('reads THIS CARD TAKES NO TEXT when the row offers no text op', async () => {
    show(row({ question: 'Merge PR 274?', options: [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }] }, [{ op: 'merge' }, { op: 'discuss' }]))
    await cardShown()
    expect(region('do').textContent).toContain('THIS CARD TAKES NO TEXT')
  })

  it('reads ACT OR REPLY BELOW over a card with a reply box and no group', async () => {
    show(row({ question: 'What should the thread do next?', options: [] }, REPLY_ACTIONS))
    await cardShown()
    expect(region('do').textContent).toContain('ACT OR REPLY BELOW')
  })

  it('prints the same caption in the plain-text card', () => {
    const text = renderNeedsCardText({ key: KEY, kind: 'pr', repo: 'acme/app', number: 274, title: 'Raise the bot task size', url: '', threadUrl: 'https://t3.example/thread/1', state: { kind: 'idle' }, presentation: { need: 'answer', label: 'Answer', primary: 'reply', actions: REPLY_ACTIONS, decision: { why: 'The owner decides.', question: 'Which fix should the thread take?', options: [], questions: asked } } } as never)
    expect(text).toContain('DO THIS · SELECT ONE, THEN CONFIRM')
    expect(text).not.toContain('PICKING ONE SENDS IT TO THE THREAD')
  })

  const d = { question: 'Q?', why: '', options: [] } as unknown as Decision
  const q = (multi: boolean, n: number) => ({ header: null, question: 'Q', multi, choices: Array.from({ length: n }, (_, i) => ({ label: `C${i}`, outcome: '' })) })
  const input = (over: Record<string, unknown>) => ({ d, questions: [], instead: [], hasRun: false, hasChoices: false, rest: [], textOp: 'reply', ...over }) as unknown as Parameters<typeof headline.doThisCaption>[0]
  it('doThisCaption: one single-select question with two choices and a text op is a radio group', () => {
    expect(headline.doThisCaption(input({ questions: [q(false, 2)], hasChoices: true }))).toBe('SELECT ONE, THEN CONFIRM')
  })
  it('doThisCaption: a one-choice question draws no radio group', () => {
    expect(headline.doThisCaption(input({ questions: [q(false, 1)], hasChoices: true }))).toBe('ACT OR REPLY BELOW')
  })
  it('doThisCaption: two questions read PICK YOUR ANSWERS, THEN SEND', () => {
    expect(headline.doThisCaption(input({ questions: [q(false, 2), q(false, 2)], hasChoices: true }))).toBe('PICK YOUR ANSWERS, THEN SEND')
  })
  it('doThisCaption: an approved card with two options is a radio group, with one option it is not', () => {
    const two = { ...d, approved: { options: [{ label: 'A' }, { label: 'B' }] } } as unknown as Decision
    const one = { ...d, approved: { options: [{ label: 'A' }] } } as unknown as Decision
    expect(headline.doThisCaption(input({ d: two, textOp: null }))).toBe('SELECT ONE, THEN CONFIRM')
    expect(headline.doThisCaption(input({ d: one, textOp: null }))).toBe('THIS CARD TAKES NO TEXT')
  })
  it('doThisCaption: two row buttons are a radio group, a lone accept-item is not', () => {
    const two = [{ op: 'merge', label: 'Merge' }, { op: 'close-pr', label: 'Close PR' }]
    expect(headline.doThisCaption(input({ rest: two, textOp: null }))).toBe('SELECT ONE, THEN CONFIRM')
    expect(headline.doThisCaption(input({ rest: [{ op: 'accept-item', label: 'Accept' }, { op: 'accept-item', label: 'Accept 2' }], textOp: null }))).toBe('THIS CARD TAKES NO TEXT')
  })
  it('doThisCaption: a task card draws no radio group', () => {
    const task = { ...d, task: { step: 'Do it.' } } as unknown as Decision
    expect(headline.doThisCaption(input({ d: task, rest: [{ op: 'merge', label: 'Merge' }, { op: 'close-pr', label: 'Close PR' }] }))).toBe('ACT OR REPLY BELOW')
  })
})

describe('a radio card draws its circle on the left and has no Send of its own (docketship#274)', () => {
  it('puts the dot first in every radio card and no .v2-nd-opt-send in it', async () => {
    show(row({ question: 'Which fix should the thread take?', options: [], questions: asked }, REPLY_ACTIONS))
    await cardShown()
    const radios = within(region('do')).getAllByRole('radio')
    expect(radios).toHaveLength(3)
    for (const r of radios) {
      expect((r.firstElementChild as HTMLElement).className).toContain('v2-nd-radio-dot')
      expect(r.querySelector('.v2-nd-opt-send')).toBeNull()
    }
  })

  it('lays the dot in its own left column at desktop and phone widths', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/page/v2/needs-v2.css'), 'utf8')
    const rules = css.split('\n').filter((l) => l.includes('.v2-nd-opt[role="radio"]') && l.includes('grid-template-areas'))
    expect(rules.length).toBeGreaterThanOrEqual(1)
    for (const l of rules) expect(l).toContain('"dot label"')
    expect(css).toContain('grid-area: dot')
    expect(css.slice(css.indexOf('@media (max-width: 719px)'))).toContain('.v2-nd-opt[role="radio"]')
  })
})

describe('a one-choice block prints its label once, on its button (docketship#274)', () => {
  const ownerRun = { commands: ['pulumi up'], where: 'build-box', when: 'now', changes: 'the stack', pasteBack: null }
  const brief = { what: 'Write the key.', why: 'Only the owner can.', evidence: '', recommendation: 'Write the key now. The preview is read.', options: '- Write the key now (Recommended): Ada runs the step. - Not now: nothing changes.' }
  it('labels the single OR, INSTEAD button with the choice and sends that label', async () => {
    const { act } = show(row({ question: 'Write the key?', options: [], ownerRun, brief }, REPLY_ACTIONS))
    await cardShown()
    const instead = document.querySelector('[data-after-run]') as HTMLElement
    expect(within(instead).queryByRole('button', { name: 'Send answer' })).toBeNull()
    const button = within(instead).getByRole('button', { name: 'Not now' })
    expect(instead.textContent?.match(/Not now/g)).toHaveLength(1)
    fireEvent.click(button)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Not now' }), { timeout: 4_000 })
  })
})

describe('a card of several questions draws its single-select questions as radio groups (docketship#274)', () => {
  it('selects the recommended choice on mount, keeps multi-select as toggle buttons, and sends both answers', async () => {
    const { act } = show(row({ question: 'Which settings?', options: [], questions: twoQuestions }, REPLY_ACTIONS))
    await cardShown()
    const group = within(region('do')).getByRole('radiogroup', { name: 'Which cap?' })
    const radios = within(group).getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
    expect(radios[1]!.getAttribute('aria-checked')).toBe('false')
    for (const r of radios) {
      expect((r.firstElementChild as HTMLElement).className).toContain('v2-nd-radio-dot')
      expect(r.style.minHeight).toBe('44px')
    }
    const api = screen.getByRole('button', { name: /^API/ })
    expect(api.getAttribute('aria-pressed')).toBe('false')
    expect((screen.getByRole('button', { name: 'Send answers' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(api)
    expect(api.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(radios[1]!)
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true')
    expect(radios[0]!.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Cap: Ten\nAreas: API' }), { timeout: 4_000 })
  })

  it('labels a verb choice’s button with the choice, not Send', async () => {
    const questions = [
      { question: 'Which cap?', header: 'Cap', multiSelect: false, options: [{ label: 'Five', description: 'five retries' }, { label: 'Close PR', description: 'close it', op: 'close-pr' }] },
      twoQuestions[1],
    ]
    show(row({ question: 'Which settings?', options: [{ op: 'close-pr', label: 'Close PR', outcome: 'close it' }], questions }, [...REPLY_ACTIONS, { op: 'close-pr' }]))
    await cardShown()
    const group = within(region('do')).getByRole('radiogroup', { name: 'Which cap?' })
    expect(within(group).getByRole('button', { name: 'Close PR' })).toBeTruthy()
    expect(within(group).queryByRole('button', { name: 'Send' })).toBeNull()
  })
})

describe('an approved card’s recommendation outranks the brief and never reads "names no option" (docketship#274)', () => {
  const approved = { head: 'MERGE · PR #274', meta: 'asked 12-13', tone: 'ask', chips: [], steps: [], recommendation: 'Claude recommends: merge it. CI is green on the head commit.', options: [{ label: 'Merge', op: 'merge' }, { label: 'Close PR', op: 'close-pr' }] }
  const options = [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }, { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' }]
  const APPROVED_ACTIONS = [{ op: 'merge' }, { op: 'close-pr' }, { op: 'discuss' }]

  it('reads the approved recommendation ahead of an older brief’s', () => {
    const d = { question: 'Merge PR 274?', why: '', options, approved, brief: { what: 'Merge.', why: '', evidence: '', recommendation: 'Claude recommends: close it. The branch is stale.', options: '' } } as unknown as Decision
    expect(cardRecommendation(d)).toEqual({ lead: 'Merge it', rest: 'CI is green on the head commit.' })
  })

  it('prints the approved recommendation, and “Claude recommends:”, when the row also carries questions', async () => {
    const held = { ...approved, recommendation: 'Claude recommends: hold it for a day. The owner is away.' }
    show(row({ question: 'Merge PR 274?', options, approved: held, questions: [{ question: 'What next?', header: 'Next', multiSelect: false, options: [{ label: 'Wait', description: 'hold' }, { label: 'Ask', description: 'ask' }] }] }, [...APPROVED_ACTIONS, { op: 'reply' }]))
    await cardShown()
    const box = region('ask').querySelector('[data-rec-box]') as HTMLElement
    expect(box.textContent).toContain('Claude recommends: Hold it for a day')
    expect(box.textContent).not.toContain('names no option')
    expect(box.hasAttribute('data-no-pick')).toBe(false)
  })

  it('draws no WHY IT’S YOURS region for an approved card with no why, chips or steps', async () => {
    show(row({ question: 'Merge PR 274?', why: '', options, approved }, APPROVED_ACTIONS))
    await cardShown()
    expect(region('why')).toBeNull()
  })
})

describe('a recommendation the brief and the choices carry still reaches the RecBox (docketship#274)', () => {
  it('recovers a trailing Claude recommends clause of brief.options', () => {
    const d = { question: 'Patch?', why: '', options: [], brief: { what: 'Patch.', why: '', evidence: '', recommendation: '', options: '- Patch it: fixes the bug. - Leave it: nothing changes. Claude recommends: patch it. It is the smaller change.' } } as unknown as Decision
    expect(cardRecommendation(d)).toEqual({ lead: 'Patch it', rest: 'It is the smaller change.' })
  })

  it('marks a recommendation hoisted from a (Recommended) choice with fromChoice', () => {
    const d = { question: 'Fix?', why: '', options: [], questions: asked } as unknown as Decision
    expect(cardRecommendation(d)).toEqual({ lead: 'Patch the parser', rest: REASON, fromChoice: true })
  })

  it('joins the (Recommended) choices of several questions into one recommendation', () => {
    const questions = [
      { question: 'Which cap?', header: 'Cap', multiSelect: false, options: [{ label: 'Five (Recommended)', description: '' }, { label: 'Ten', description: '' }] },
      { question: 'Which scope?', header: 'Scope', multiSelect: false, options: [{ label: 'One repo', description: '' }, { label: 'Every repo (Recommended)', description: '' }] },
    ]
    const d = { question: 'Settings?', why: '', options: [], questions } as unknown as Decision
    expect(cardRecommendation(d)).toEqual({ lead: 'Cap: Five; Scope: Every repo', rest: '', fromChoice: true })
  })

  it('hoists the one (Recommended) choice of a single non-multi question that sits beside a multi-select one', () => {
    const d = { question: 'Settings?', why: '', options: [], questions: twoQuestions } as unknown as Decision
    expect(cardRecommendation(d)).toEqual({ lead: 'Five', rest: 'five retries', fromChoice: true })
  })

  it('prints a hoisted multi-question recommendation in the RecBox', async () => {
    const questions = [
      { question: 'Which cap?', header: 'Cap', multiSelect: false, options: [{ label: 'Five (Recommended)', description: '' }, { label: 'Ten', description: '' }] },
      { question: 'Which scope?', header: 'Scope', multiSelect: false, options: [{ label: 'One repo', description: '' }, { label: 'Every repo (Recommended)', description: '' }] },
    ]
    show(row({ question: 'Settings?', options: [], questions }, REPLY_ACTIONS))
    await cardShown()
    const box = region('ask').querySelector('[data-rec-box]') as HTMLElement
    expect(box.textContent).toContain('Cap: Five; Scope: Every repo')
  })

  it('withCardExtract ignores a fromChoice recommendation on the base card so Haiku’s recommendedChoice wins', () => {
    const baseRow = {
      key: 'story:acme/app#274', kind: 'story', repo: 'acme/app', number: 274, title: 'Retry cap', url: 'https://github.com/acme/app/issues/274', threadUrl: 'https://t3.example/thread/1',
      state: { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'asking', question: 'Which retry cap should the client use?' } },
      presentation: {
        section: 'needs-you', need: 'answer', label: 'Waiting on your answer', actions: [{ op: 'reply' }, { op: 'discuss' }],
        decision: {
          question: 'Which retry cap should the client use?',
          why: 'The thread asked this and waits until you answer it.',
          options: [{ op: 'reply', label: 'Reply', outcome: 'send the thread your answer; it carries on' }],
          questions: [{ question: 'Which retry cap should the client use?', header: 'Cap', multiSelect: false, options: [{ label: 'Keep three retries (Recommended)', description: 'Matches the old client.' }, { label: 'Raise to five retries', description: 'Covers a 30-second outage.' }] }],
        },
      },
    } as unknown as PageRow
    const extracted = withCardExtract(baseRow, {
      kind: 'choice',
      question: 'Which retry cap should the client use?',
      why: 'The retry cap sets the longest outage a client rides out without failing.',
      choices: [
        { label: 'Keep three retries', description: 'The client fails after ten seconds.', op: '' },
        { label: 'Raise to five retries', description: 'The client rides out a thirty-second restart.', op: '' },
      ],
      recommendedChoice: 1,
      reason: 'Five retries cover a thirty-second service restart.',
      after: 'The client updates its retry cap and runs the suite.',
      where: '',
      steps: [],
      commands: [],
      pasteBack: '',
    })
    const out = extracted.presentation.decision!
    expect(out.questions?.[0]?.options.map((o) => o.label)).toEqual(['Keep three retries', 'Raise to five retries (Recommended)'])
    expect(out.recommendation).toContain('Raise to five retries.')
    expect(out.recommendationDrafted).toBe('drafted from the thread and PR')
  })
})
