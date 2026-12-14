// @vitest-environment jsdom
// docketship#53: a Needs You card names its repo, epic, story and PR, and states the epic's goal and the story's reason in one sentence each.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)
beforeEach(() => { forgetReads(); history.replaceState(null, '', '/needs') })

const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const EPIC = { key: 'epic:acme/app#20', title: 'Owner inbox', url: 'https://github.com/acme/app/issues/20' }
const GOAL = 'Every decision an owner makes reaches them in one inbox, with the step to take named on the card.'
const epicRow = { key: EPIC.key, kind: 'epic', repo: 'acme/app', title: EPIC.title, url: EPIC.url, about: 'The inbox replaces three email digests. Owners read it each morning.', goal: GOAL, epic: null }
const storyBase = { key: 'story:acme/app#25', kind: 'story', repo: 'acme/app', title: 'Send the invite', url: 'https://github.com/acme/app/issues/25', about: 'The invite never reaches the second repo. Owners miss the first week of work.', epic: EPIC }
const decision = { question: 'Which repo should the invite go to?', why: 'The thread asked.', options: [{ op: 'settle', label: 'Settle thread', outcome: 'mark settled' }] }
const card = (over: Record<string, unknown>): AttentionRow => ({
  updatedAt: '2026-12-09T08:00:00Z', checkedAt: '2026-12-10T11:59:00Z', threadUrl: null,
  presentation: { need: 'answer', label: 'Waiting on owner', primary: 'settle', actions: [{ op: 'settle' }, { op: 'discuss' }], decision },
  ...over,
} as unknown as AttentionRow)
const rowsByKey: Record<string, unknown> = {}
beforeEach(() => { rowsByKey[EPIC.key] = epicRow; rowsByKey['story:acme/app#25'] = storyBase })
const show = (row: AttentionRow) => render(<NeedsV2 loadAttention={async () => [row]} loadCleared={async () => []} loadRow={vi.fn(async (key: string) => (rowsByKey[key] ?? null) as never)} priority={priority} act={vi.fn(async () => ({ ok: true, status: 200, result: {} }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
const crumb = async (): Promise<HTMLElement> => { const el = await screen.findByTestId('v2-needs-crumb'); return el }

describe('a Needs You card names where it belongs (docketship#53)', () => {
  it('a story card renders a breadcrumb of repo, epic title (linked) and story number (linked)', async () => {
    show(card(storyBase))
    const el = await crumb()
    expect(el.textContent).toContain('acme/app')
    const epicLink = el.querySelector<HTMLAnchorElement>('a[data-crumb="epic"]')
    expect(epicLink?.textContent).toBe('Owner inbox')
    expect(epicLink?.getAttribute('href')).toBe(EPIC.url)
    const storyLink = el.querySelector<HTMLAnchorElement>('a[data-crumb="story"]')
    expect(storyLink?.textContent).toBe('#25')
    expect(storyLink?.getAttribute('href')).toBe('https://github.com/acme/app/issues/25')
  })

  it('a story card renders its epic row’s goal and the first sentence of its own about', async () => {
    show(card(storyBase))
    await crumb()
    await waitFor(() => expect(document.querySelector('[data-epic-goal]')?.textContent).toContain(GOAL))
    expect(document.querySelector('[data-epic-goal]')?.textContent).not.toContain('replaces three email digests')
    expect(document.querySelector('[data-story-reason]')?.textContent).toContain('The invite never reaches the second repo.')
    expect(document.querySelector('[data-story-reason]')?.textContent).not.toContain('Owners miss the first week')
  })

  it('a story card whose epic row has no goal renders the epic title without its EPIC: prefix, never the epic’s about', async () => {
    rowsByKey[EPIC.key] = { ...epicRow, title: 'EPIC: production observability — know whether the running system works', goal: null }
    show(card(storyBase))
    await crumb()
    await waitFor(() => expect(document.querySelector('[data-epic-goal]')?.textContent).toContain('production observability — know whether the running system works'))
    expect(document.querySelector('[data-epic-goal]')?.textContent).not.toContain('EPIC:')
    expect(document.querySelector('[data-epic-goal]')?.textContent).not.toContain('replaces three email digests')
  })

  it('an epic card renders its own goal', async () => {
    show(card(epicRow))
    await waitFor(() => expect(document.querySelector('[data-epic-goal]')?.textContent).toContain(GOAL))
  })

  it('a PR card whose closes is empty and whose body says "refs #N" renders story N’s breadcrumb, epic goal and reason', async () => {
    show(card({ key: 'pr:acme/app#31', kind: 'pr', repo: 'acme/app', title: 'fix: send the invite', url: 'https://github.com/acme/app/pull/31', about: null, epic: null, closes: [], refs: ['acme/app#25'] }))
    const el = await crumb()
    await waitFor(() => expect(el.querySelector('a[data-crumb="epic"]')?.textContent).toBe('Owner inbox'))
    expect(el.querySelector('a[data-crumb="story"]')?.textContent).toBe('#25')
    expect(el.querySelector('a[data-crumb="pr"]')?.textContent).toBe('#31')
    expect(el.querySelector('a[data-crumb="pr"]')?.getAttribute('href')).toBe('https://github.com/acme/app/pull/31')
    await waitFor(() => expect(document.querySelector('[data-epic-goal]')?.textContent).toContain(GOAL))
    expect(document.querySelector('[data-story-reason]')?.textContent).toContain('The invite never reaches the second repo.')
  })

  it('a PR card with closes names the closed story the same way', async () => {
    show(card({ key: 'pr:acme/app#31', kind: 'pr', repo: 'acme/app', title: 'fix: send the invite', url: 'https://github.com/acme/app/pull/31', about: null, epic: null, closes: ['acme/app#25'] }))
    const el = await crumb()
    await waitFor(() => expect(el.querySelector('a[data-crumb="epic"]')?.textContent).toBe('Owner inbox'))
    expect(el.querySelector('a[data-crumb="story"]')?.textContent).toBe('#25')
  })

  it('a card with no epic renders the words "No epic linked" in the breadcrumb', async () => {
    show(card({ ...storyBase, epic: null }))
    const el = await crumb()
    expect(el.textContent).toContain('No epic linked')
    expect(el.querySelector('a[data-crumb="epic"]')).toBeNull()
    expect(document.querySelector('[data-epic-goal]')).toBeNull()
  })
  // docketship#183: the mockup's crumb is one line of links joined by " · "; no arrow glyphs, no line per level.
  it('a PR card’s breadcrumb reads repo · epic · story · PR on one line', async () => {
    show(card({ key: 'pr:acme/app#31', kind: 'pr', repo: 'acme/app', title: 'fix: send the invite', url: 'https://github.com/acme/app/pull/31', about: null, epic: null, closes: ['acme/app#25'] }))
    const el = await crumb()
    await waitFor(() => expect(el.querySelector('a[data-crumb="epic"]')?.textContent).toBe('Owner inbox'))
    expect(el.textContent).toBe('acme/app · Owner inbox · #25 · #31')
    expect(el.textContent).not.toContain('›')
    expect(el.querySelectorAll('a')).toHaveLength(3)
  })

  it('a card with no epic reads repo · No epic linked · story', async () => {
    show(card({ ...storyBase, epic: null }))
    const el = await crumb()
    expect(el.textContent).toBe('acme/app · No epic linked · #25')
  })
})
