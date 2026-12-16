// @vitest-environment jsdom
// docketship#278: one border on the decision card, a confirm pill the size of its sibling pills, constant radio-card geometry, no twin Send answer labels, and no empty After sentence.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const KEY = 'pr:acme/app#278'
const row = (decision: Record<string, unknown>, actions: Array<{ op: string }>): AttentionRow => ({
  key: KEY, kind: 'pr', repo: 'acme/app', title: 'Size the pills', url: 'https://github.com/acme/app/pull/278', updatedAt: '2026-12-13T08:00:00Z', checkedAt: '2026-12-13T11:59:00Z', threadUrl: 'https://t3.example/thread/1',
  presentation: { need: 'answer', label: 'Answer', primary: 'reply', actions, decision: { why: 'The owner decides.', ...decision } },
} as unknown as AttentionRow)
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const show = (r: AttentionRow) => {
  render(<NeedsV2 loadAttention={async () => [r]} loadCleared={async () => []} priority={priority} act={vi.fn(async () => ({ ok: true, status: 200, result: {} }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
}
const cardShown = () => screen.findByText('DO THIS', {}, { timeout: 4_000 })
const region = (name: string): HTMLElement => document.querySelector(`[data-region="${name}"]`) as HTMLElement
const css = readFileSync(resolve(process.cwd(), 'src/page/v2/needs-v2.css'), 'utf8')
const asked = [{ question: 'Which fix should the thread take?', header: 'Fix', multiSelect: false, options: [{ label: 'Patch the parser (Recommended)', description: 'It passes.' }, { label: 'Rewrite the parser', description: 'It takes a week.' }, { label: 'Leave it', description: '' }] }]
const MERGE_ACTIONS = [{ op: 'merge' }, { op: 'close-pr' }, { op: 'discuss' }]
const twoOptions = [{ op: 'merge', label: 'Merge', outcome: '' }, { op: 'close-pr', label: 'Close PR', outcome: '' }]

describe('the decision card draws one border (docketship#278)', () => {
  it('leaves the card focus target with no inline outline offset', async () => {
    show(row({ question: 'Which fix should the thread take?', options: [], questions: asked }, [{ op: 'answer-with-text' }, { op: 'discuss' }]))
    await cardShown()
    const card = document.querySelector('[data-testid="v2-needs-card"]') as HTMLElement
    expect(card.getAttribute('tabindex')).toBe('-1')
    expect(card.getAttribute('style') ?? '').not.toContain('outline')
  })

  it('removes the focus outline from the card and rounds the focused radio cards', () => {
    expect(css).toContain('[data-testid="v2-needs-card"]:focus-visible')
    const rule = css.split('\n').find((l) => l.includes('[data-testid="v2-needs-card"]:focus-visible')) ?? ''
    expect(rule).toContain('outline: none')
    const radioRules = css.split('\n').filter((l) => l.includes('[role="radio"]:focus-visible'))
    expect(radioRules.join('\n')).toContain('.v2-nd-opt[role="radio"]:focus-visible')
    expect(radioRules.join('\n')).toContain('.v2-nd-toggle[role="radio"]:focus-visible')
    for (const l of radioRules) expect(l).toContain('border-radius: 12px')
  })
})

describe('the confirm pill is as tall as its sibling pills (docketship#278)', () => {
  it('no longer sets a 44px min-height on the confirm button, and gives it the 44px hit target instead', async () => {
    expect(css).not.toContain('.v2-nd-confirm > button { min-height: 44px; }')
    show(row({ question: 'Merge PR 278?', options: twoOptions }, MERGE_ACTIONS))
    await cardShown()
    const confirm = document.querySelector('.v2-nd-confirm') as HTMLElement
    const button = within(confirm).getByRole('button')
    expect(button.className).toContain('v2-pill')
    expect(button.className).toContain('v2-hit')
  })

  it('gives the disabled fallback confirm, Send answers and the free-text submit the hit target too', async () => {
    show(row({ question: 'Which fix should the thread take?', options: [], questions: asked }, [{ op: 'answer-with-text' }, { op: 'discuss' }]))
    await cardShown()
    const textSend = within(region('do')).getAllByRole('button').filter((b) => b.className.includes('v2-pill'))
    expect(textSend.length).toBeGreaterThan(0)
    for (const b of textSend) expect(b.className).toContain('v2-hit')
  })
})

describe('a radio card keeps one geometry and centers a single line (docketship#278)', () => {
  it('draws the same border width and padding on a selected and an unselected radio card', async () => {
    show(row({ question: 'Merge PR 278?', options: twoOptions }, MERGE_ACTIONS))
    await cardShown()
    const radios = within(region('do')).getAllByRole('radio')
    expect(radios).toHaveLength(2)
    fireEvent.click(radios[1]!)
    const styles = radios.map((r) => r.getAttribute('style') ?? '')
    expect(styles.filter((s) => s.includes('1.5px'))).toEqual([])
    expect(styles.filter((s) => s.includes('padding: 12px'))).toEqual([])
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'true'])
    expect(styles.map((s) => s.includes('box-shadow'))).toEqual([false, true])
  })

  it('renders no body span in a radio card with no outcome and no extra', async () => {
    show(row({ question: 'Merge PR 278?', options: twoOptions }, MERGE_ACTIONS))
    await cardShown()
    for (const r of within(region('do')).getAllByRole('radio')) expect(r.querySelector('.v2-nd-opt-body')).toBeNull()
  })

  it('renders the body span when the card has an outcome', async () => {
    show(row({ question: 'Merge PR 278?', options: [{ op: 'merge', label: 'Merge', outcome: 'the PR merges' }, { op: 'close-pr', label: 'Close PR', outcome: '' }] }, MERGE_ACTIONS))
    await cardShown()
    const bodies = within(region('do')).getAllByRole('radio').map((r) => r.querySelector('.v2-nd-opt-body') !== null)
    expect(bodies).toEqual([true, false])
  })

  it('uses one-row grid areas without body and two-row grid areas with body, aligning the 16px dot to the 20px first line', () => {
    const lines = css.split('\n')
    expect(lines.some((l) => l.includes('.v2-nd-opt-label') && l.includes('line-height: 20px'))).toBe(true)
    expect(lines.some((l) => l.includes('.v2-nd-opt[role="radio"] {') && l.includes('grid-template-areas: "dot label"') && l.includes('align-items: start'))).toBe(true)
    const twoLine = lines.filter((l) => l.includes('.v2-nd-opt[role="radio"]:has(> .v2-nd-opt-body)') && l.includes('grid-template-areas: "dot label" ". body"'))
    expect(twoLine.length).toBe(2)
    expect(lines.some((l) => l.includes('.v2-nd-opt[role="radio"] > .v2-nd-radio-dot') && l.includes('margin-top: 2px'))).toBe(true)
    expect(css).toContain('box-shadow: inset 0 0 0 0.5px var(--v2-text)')
  })
})

describe('the free-text submit does not repeat the radio confirm label (docketship#278)', () => {
  it('labels the written-answer button Send written answer under a radio group on an answer-with-text card', async () => {
    show(row({ question: 'Which fix should the thread take?', options: [], questions: asked }, [{ op: 'answer-with-text' }, { op: 'discuss' }]))
    await cardShown()
    const names = within(region('do')).getAllByRole('button').map((b) => b.textContent)
    expect(names.filter((n) => n === 'Send answer')).toHaveLength(1)
    expect(names).toContain('Send written answer')
  })

  it('keeps Send answer on a text-only answer-with-text card', async () => {
    show(row({ question: 'What should the thread do next?', options: [] }, [{ op: 'answer-with-text' }, { op: 'discuss' }]))
    await cardShown()
    const names = within(region('do')).getAllByRole('button').map((b) => b.textContent)
    expect(names).toContain('Send answer')
    expect(names).not.toContain('Send written answer')
  })
})
