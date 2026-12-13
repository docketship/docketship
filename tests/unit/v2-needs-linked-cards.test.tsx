// @vitest-environment jsdom
// docketship#56: a PR card and the card of the story it closes name each other in a "Linked card" line.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)
beforeEach(() => { forgetReads() })

const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const card = (key: string, title: string, extra: Partial<AttentionRow> = {}): AttentionRow => ({
  key, kind: key.split(':')[0], repo: 'acme/app', title, url: null, updatedAt: '2026-12-09T08:00:00Z', checkedAt: '2026-12-10T11:59:00Z', threadUrl: null,
  presentation: { need: 'answer', label: 'Waiting on owner', primary: 'settle', actions: [{ op: 'settle' }, { op: 'discuss' }], decision: { question: `Ask for ${title}?`, why: 'The thread waits.', options: [{ op: 'settle', label: 'Settle thread', outcome: 'settle' }] } },
  ...extra,
} as unknown as AttentionRow)
const STORY = card('story:acme/app#25', 'Create the deploy secret')
const PR = card('pr:acme/app#44', 'Read the deploy secret in CI', { closes: ['acme/app#25'] })
const show = (rows: AttentionRow[], at: string) => {
  history.replaceState(null, '', `/needs?key=${encodeURIComponent(at)}`)
  return render(<NeedsV2 loadAttention={async () => rows} loadCleared={async () => []} priority={priority} act={vi.fn(async () => ({ ok: true, status: 200, result: {} }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
}
const line = async (): Promise<string> => {
  await screen.findByTestId('v2-needs-card')
  return document.querySelector('[data-linked-card]')?.textContent ?? ''
}

describe('a PR card and its story card name each other (docketship#56)', () => {
  it('the PR card shows a Linked card line naming the story card', async () => {
    show([PR, STORY], PR.key!)
    const text = await line()
    expect(text).toContain('Linked card')
    expect(text).toContain('Create the deploy secret')
    expect(text).toContain('#25')
  })

  it('the story card shows a Linked card line naming the PR card', async () => {
    show([PR, STORY], STORY.key!)
    const text = await line()
    expect(text).toContain('Linked card')
    expect(text).toContain('Read the deploy secret in CI')
    expect(text).toContain('#44')
  })

  it('a PR card whose story has no card shows no Linked card line', async () => {
    show([PR], PR.key!)
    await screen.findByTestId('v2-needs-card')
    expect(document.querySelector('[data-linked-card]')).toBeNull()
  })

  it('the Linked card button is found by its target name, and pressing it opens that card', async () => {
    show([PR, STORY], PR.key!)
    await screen.findByTestId('v2-needs-card')
    fireEvent.click(screen.getByRole('button', { name: 'Story #25 Create the deploy secret' }))
    await waitFor(() => expect(document.querySelector('[data-linked-card]')?.textContent).toContain('PR #44 Read the deploy secret in CI'))
    expect(screen.getByRole('button', { name: 'PR #44 Read the deploy secret in CI' })).toBeTruthy()
  })
})
