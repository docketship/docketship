// @vitest-environment jsdom
// docketship#26: the Story fold of a Needs You card lists each Done-when item as met or unmet and each linked PR with its number and state.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)
beforeEach(() => { forgetReads(); history.replaceState(null, '', '/needs') })

const KEY = 'story:acme/app#26'
const ASK = 'Which repo should the invite go to?'
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const storyRow = (decision: Record<string, unknown> = {}): AttentionRow => ({
  key: KEY, kind: 'story', repo: 'acme/app', title: 'Send the invite', url: 'https://github.com/acme/app/issues/25', updatedAt: '2026-12-09T08:00:00Z', checkedAt: '2026-12-10T11:59:00Z', threadUrl: null,
  presentation: {
    need: 'answer', label: 'Waiting on owner', primary: 'settle',
    actions: [{ op: 'settle' }, { op: 'reply' }, { op: 'discuss' }],
    decision: {
      question: ASK, why: 'The thread asked this and waits until you answer it.',
      options: [{ op: 'settle', label: 'Settle thread', outcome: 'mark the thread settled; the story and any PR stay as they are' }],
      ...decision,
    },
  },
} as unknown as AttentionRow)
const show = (row: AttentionRow) => render(<NeedsV2 loadAttention={async () => [row]} loadCleared={async () => []} priority={priority} act={vi.fn(async () => ({ ok: true, status: 200, result: {} }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)

const progress = {
  doneWhen: [
    { tag: 'test', text: 'the fold lists each item', kind: 'build', met: true },
    { tag: 'test', text: 'the fold lists each PR', kind: 'build', met: false },
    { tag: 'owner', text: 'apply the migration in production', kind: 'owner', met: false },
  ],
  prs: [{ number: 31, state: 'merged' }, { number: 32, state: 'closed' }, { number: 33, state: 'open' }],
}

describe('a Needs You card’s Story fold shows Done-when progress and linked PR state (docketship#26)', () => {
  it('lists each Done-when item with its met or unmet state', async () => {
    show(storyRow({ progress }))
    fireEvent.click(await screen.findByRole('button', { name: /DONE WHEN · 1 OF 3 MET/ }))
    const items = [...document.querySelectorAll('[data-fold="done-when"] li')]
    expect(items.map((li) => li.getAttribute('data-met'))).toEqual(['true', 'false', 'false'])
    expect(items[0]!.textContent).toContain('the fold lists each item')
    expect(items[0]!.textContent).toContain('met')
    expect(items[1]!.textContent).toContain('unmet')
  })

  it('lists each linked PR with its number and its state: open, merged or closed', async () => {
    show(storyRow({ progress }))
    fireEvent.click(await screen.findByRole('button', { name: /LINKED PRS · 3/ }))
    const items = [...document.querySelectorAll('[data-fold="story-prs"] li')]
    expect(items.map((li) => li.getAttribute('data-pr-state'))).toEqual(['merged', 'closed', 'open'])
    expect(items.map((li) => li.textContent)).toEqual(['PR #31 merged', 'PR #32 closed', 'PR #33 open'])
    expect(items[0]!.querySelector('a')?.getAttribute('href')).toBe('https://github.com/acme/app/pull/31')
  })

  it('draws no PR fold for a story with no linked PR', async () => {
    show(storyRow({ progress: { doneWhen: progress.doneWhen, prs: [] } }))
    await screen.findByRole('button', { name: /DONE WHEN/ })
    expect(document.querySelector('[data-fold="story-prs"]')).toBeNull()
  })
})
