// @vitest-environment jsdom
// docketship#58: Needs You offers one "Restart N threads" action for the stale cards of one fault, and pressing it sends each thread a reply.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'

afterEach(cleanup)

const stale = (n: number): AttentionRow => ({
  key: `story:acme/app#${n}`, kind: 'story', repo: 'acme/app', title: `Story ${n}`, url: null, updatedAt: '2026-12-12T20:00:00Z', checkedAt: '2026-12-13T12:00:00Z', threadUrl: null,
  presentation: {
    section: 'needs-you', need: 'fix', label: 'Stopped by a hub fault fixed on 2026-12-12', primary: 'reply',
    staleFault: { id: 'hub-403', fixedAt: '2026-12-12T23:31:31Z' },
    actions: [{ op: 'open' }, { op: 'reply' }],
  },
} as unknown as AttentionRow)
const live = { ...stale(9), key: 'story:acme/app#9', presentation: { section: 'needs-you', need: 'answer', label: 'Create the webhook', primary: 'reply', actions: [{ op: 'reply' }] } } as unknown as AttentionRow
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }

const show = (rows: AttentionRow[]) => {
  const act = vi.fn(async (_key: string, _op: string, _args?: { text?: string }) => ({ ok: true, status: 200, result: {} }))
  render(<NeedsV2 loadAttention={async () => rows} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }) as never)} />)
  return { act }
}

describe('Restart N threads (docketship#58)', () => {
  it('shows one button naming the count of stale cards, and each press sends each thread a reply', async () => {
    const { act } = show([stale(1), stale(2), stale(3), live])
    const button = await screen.findByRole('button', { name: 'Restart 3 threads' }, { timeout: 4_000 })
    expect(screen.getAllByRole('button', { name: /^Restart \d+ threads?$/ })).toHaveLength(1)
    fireEvent.click(button)
    await waitFor(() => expect(act).toHaveBeenCalledTimes(3), { timeout: 10_000 })
    expect(act.mock.calls.map((c) => [c[0], c[1]])).toEqual([['story:acme/app#1', 'reply'], ['story:acme/app#2', 'reply'], ['story:acme/app#3', 'reply']])
    expect(act.mock.calls[0]?.[2]).toMatchObject({ text: expect.stringMatching(/fixed/i) })
  })

  it('shows no Restart button when no card is stale', async () => {
    show([live])
    await screen.findByText('Create the webhook', {}, { timeout: 4_000 })
    expect(screen.queryByRole('button', { name: /^Restart \d+ threads?$/ })).toBeNull()
  })
})
