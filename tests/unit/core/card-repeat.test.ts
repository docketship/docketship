// A card prints each fact once: After this is left out when it restates an option or the recommendation, and the title when What it changes restates it.
// The card audit's V3 check (src/core/card-visual.ts) and both card renderers use the same word test, `repeatsWords`.
import { describe, expect, it } from 'vitest'
import { afterRepeats, repeatsWords } from '../../../src/core/card-headline.js'
import { renderNeedsCardText, type CardTextRow } from '../../../src/core/card-plain-text.js'

describe('repeatsWords', () => {
  it.each([
    ['fix(api): a solved CDU adds its computed strainer and control-valve drops to the pump operating point', 'A solved CDU now adds its strainer and control valve computed pressure drops to the pump operating point.'],
    ['After Re-run checks: the hub re-runs the failing checks at the PR head', 'the hub re-runs the failing checks at the PR head'],
  ])('finds %j and %j share most of their words', (a, b) => {
    expect(repeatsWords(a, b)).toBe(true)
  })
  it.each([
    ['Merge the PR now', 'merge the PR now'],
    ['The promote job opens the release PR with the token.', 'The nightly drift check compares prod against the stack.'],
  ])('does not count %j and %j as a repeat', (a, b) => {
    expect(repeatsWords(a, b)).toBe(false)
  })
})

describe('afterRepeats', () => {
  const options = [{ label: 'Retry', outcome: 'try the start again' }, { label: 'Close PR', outcome: 'the PR closes unmerged' }]
  it('finds After this that names an option and its outcome, however short the outcome', () => {
    expect(afterRepeats('After Retry: try the start again.', options, '')).toBe(true)
  })
  it('finds After this that restates the recommendation', () => {
    expect(afterRepeats('After Keep it held: the PR stays open until the physics fix lands on develop.', [], 'Keep it held. The PR stays open until the physics fix lands on develop.')).toBe(true)
  })
  it('keeps After this that adds a fact the card does not show', () => {
    expect(afterRepeats('The PR merges and closes #306, #308.', options, 'Merge it. CI is green.')).toBe(false)
  })
})

const row = (decision: Record<string, unknown>, title = 'Open the release PR with the token'): CardTextRow => ({
  key: 'pr:acme/app#1927', kind: 'pr', repo: 'acme/app', number: 1927, title, url: 'https://github.com/acme/app/pull/1927', threadUrl: null, state: { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' },
  presentation: {
    need: 'review', label: 'Review PR 1927', primary: 'merge', actions: [{ op: 'merge' }, { op: 'close-pr' }],
    decision: {
      question: 'Merge #1927?', why: 'The PR touches the release workflow.',
      options: [{ op: 'merge', label: 'Merge', outcome: 'the PR merges into develop and the release job runs' }, { op: 'close-pr', label: 'Close PR', outcome: 'the PR closes unmerged' }],
      ...decision,
    },
  },
} as unknown as CardTextRow)

describe('the plain-text card prints each fact once', () => {
  it('leaves out After this when it restates an option', () => {
    expect(renderNeedsCardText(row({ after: 'After Merge: the PR merges into develop and the release job runs.' }))).not.toContain('AFTER THIS')
  })
  it('keeps After this when it adds a fact', () => {
    expect(renderNeedsCardText(row({ after: 'The PR merges and closes #1924.' }))).toContain('AFTER THIS')
  })
  it('leaves out the title when What it changes restates it', () => {
    const text = renderNeedsCardText(row({ changes: 'The promote job now opens the release PR with the bot token.' }, 'feat(ci): the promote job opens the release PR with the token'))
    expect(text).toContain('WHAT IT CHANGES')
    expect(text).not.toContain('TITLE')
  })
  it('keeps the title on a card with a Run block, where it names the thread the output goes to', () => {
    const text = renderNeedsCardText(row({ changes: 'The promote job now opens the release PR with the bot token.', ownerRun: { commands: ['gh auth status'], where: null, when: null, changes: null, pasteBack: null } }, 'feat(ci): the promote job opens the release PR with the token'))
    expect(text).toContain('TITLE')
  })
})
