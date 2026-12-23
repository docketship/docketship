// @vitest-environment jsdom
// docketship#184: a Needs You card draws What it changes, Risk and After this, each in its own labeled block in that order; a field the hub left unset draws nothing.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const KEY = 'pr:acme/app#1927'
const card = (insight: Record<string, unknown>): AttentionRow => ({
  key: KEY, kind: 'pr', repo: 'acme/app', title: 'Open the release PR with the token', url: 'https://github.com/acme/app/pull/1927', updatedAt: '2026-12-13T08:00:00Z', checkedAt: '2026-12-13T11:59:00Z', threadUrl: null,
  presentation: {
    need: 'review', label: 'Review PR 1927', primary: 'merge', actions: [{ op: 'merge' }, { op: 'close-pr' }],
    decision: {
      question: 'Merge #1927?', why: 'The PR touches the release workflow.',
      options: [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }, { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' }],
      ...insight,
    },
  },
} as unknown as AttentionRow)
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const show = (row: AttentionRow) => {
  render(<NeedsV2 loadAttention={async () => [row]} loadCleared={async () => []} priority={priority} act={vi.fn(async () => ({ ok: true, status: 200, result: {} }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
}
const cardShown = () => screen.findByText('DO THIS', {}, { timeout: 4_000 })
const block = (name: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-insight="${name}"]`)

describe('a card draws its insight (docketship#184)', () => {
  it('draws What it changes, Risk and After this in that order, each with its label and text', async () => {
    show(card({
      changes: 'The promote job opens the release PR with the token. 3 files, +80 −2.',
      risk: { level: 'low', reversible: true, reason: '3 files, none on a hold path.' },
      after: 'Linked card: story 1924.',
    }))
    await cardShown()
    const blocks = [...document.querySelectorAll<HTMLElement>('[data-insight]')]
    expect(blocks.map((b) => b.getAttribute('data-insight'))).toEqual(['changes', 'risk', 'after'])
    expect(block('changes')?.textContent).toContain('What it changes')
    expect(block('changes')?.textContent).toContain('3 files, +80 −2.')
    expect(block('risk')?.textContent).toContain('Risk')
    expect(block('risk')?.textContent).toContain('low · reversible')
    expect(block('risk')?.textContent).toContain('3 files, none on a hold path.')
    expect(block('after')?.textContent).toContain('After this')
    expect(block('after')?.textContent).toContain('Linked card: story 1924.')
  })
  it('draws no block for a field the hub left unset', async () => {
    show(card({ changes: '3 files, +80 −2' }))
    await cardShown()
    expect([...document.querySelectorAll('[data-insight]')].map((b) => b.getAttribute('data-insight'))).toEqual(['changes'])
  })
  it('draws no After this when it restates an option the card shows', async () => {
    show(card({ after: 'After Merge: merge the PR now.' }))
    await cardShown()
    expect(block('after')).toBeNull()
  })
  it('draws no After this when it restates the recommendation', async () => {
    show(card({ after: 'After Merge: the release workflow change lands on develop tonight.', recommendation: 'Merge. The release workflow change lands on develop tonight.' }))
    await cardShown()
    expect(block('after')).toBeNull()
  })
  it('draws no story title when What it changes restates it', async () => {
    const row = card({ changes: 'The promote job now opens the release PR with the bot token.' })
    show({ ...row, title: 'feat(ci): the promote job opens the release PR with the token' } as AttentionRow)
    await cardShown()
    expect(block('changes')).not.toBeNull()
    expect(document.querySelector('[data-story]')).toBeNull()
  })
  it('labels a risk that is not reversible', async () => {
    show(card({ risk: { level: 'high', reversible: false, reason: 'It rewrites the release workflow.' } }))
    await cardShown()
    expect(block('risk')?.textContent).toContain('high · not reversible')
  })
})
