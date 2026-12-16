// @vitest-environment jsdom
// docketship#25: a Needs You card drops every region that carries no fact, prints one sentence once, and reads in four blocks: Ask, Why it's yours, Do this, Story (docketship#183 moved Why it's yours above Do this).
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)
beforeEach(() => { forgetReads(); history.replaceState(null, '', '/needs') })

const KEY = 'story:acme/app#25'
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
const cardText = async (): Promise<string> => (await screen.findByTestId('v2-needs-card')).textContent ?? ''
const count = (text: string, part: string): number => text.split(part).length - 1

describe('a Needs You card drops regions with no fact (docketship#25)', () => {
  it('a card whose threadAsk equals its question prints the sentence once and no THREAD’S OWN WORDS region', async () => {
    // The hub keeps the thread's words as the question when TypeSafe's pick is under its thresholds; `threadWords` is the first paragraph as written, so it differs from the question in case and trailing punctuation only.
    show(storyRow({ threadAsk: ASK, askRewrite: { pending: true, threadWords: 'which repo should the invite go to' } }))
    const text = await cardText()
    expect(count(text, ASK)).toBe(1)
    expect(text).not.toContain('THREAD’S OWN WORDS')
    expect(document.querySelector('[data-thread-words]')).toBeNull()
  })

  it('a card with no recommendation prints no "No recommendation" line', async () => {
    show(storyRow())
    expect(await cardText()).toContain('Settle thread')
    expect(screen.queryByText(/No recommendation/)).toBeNull()
    expect(document.querySelector('[data-no-pick]')).toBeNull()
  })

  // docketship#55: a hub-drafted recommendation carries the label "drafted from the thread and PR"; the thread's own recommendation carries none.
  it('a card whose recommendation the hub drafted prints it under the label "drafted from the thread and PR"', async () => {
    show(storyRow({ recommendation: 'Settle thread. The story L2L channels sits under the epic Cut the first prototype.', recommendationDrafted: 'drafted from the thread and PR' }))
    const text = await cardText()
    expect(text).toContain('The story L2L channels sits under the epic Cut the first prototype.')
    expect(text.toLowerCase()).toContain('drafted from the thread and pr')
    expect(document.querySelector('[data-drafted-rec]')).not.toBeNull()
  })

  it('a card whose thread wrote the recommendation prints its text and no drafted label', async () => {
    show(storyRow({ recommendation: 'Settle thread. The merge was already approved.' }))
    const text = await cardText()
    expect(text).toContain('The merge was already approved.')
    expect(text.toLowerCase()).not.toContain('drafted from')
    expect(document.querySelector('[data-drafted-rec]')).toBeNull()
  })

  it('each option prints its label once', async () => {
    show(storyRow())
    // docketship#272: a lone action keeps one direct button labelled with its own name, so the label prints once.
    expect(count(await cardText(), 'Settle thread')).toBe(1)
  })

  it('a card reads its regions in the order Ask, Why it’s yours, Do this, Story', async () => {
    show(storyRow({
      brief: { what: 'Story 25 sends the invite.', why: 'Only the owner knows which repo is meant.', evidence: 'The thread named two repos.', recommendation: '', options: '' },
      story: { outcome: 'The invite reaches the right repo.', doneWhen: [{ tag: 'test:', text: 'the invite is sent', kind: 'build' }] },
    }))
    const text = await cardText()
    const regions = [...document.querySelectorAll<HTMLElement>('[data-region]')]
    expect(regions.map((r) => r.getAttribute('data-region'))).toEqual(['ask', 'why', 'do', 'story'])
    expect(regions.map((r) => r.querySelector('.v2-cap')?.textContent)).toEqual(['ASK', 'WHY IT’S YOURS', 'DO THIS', 'STORY'])
    expect(text).toContain('The invite reaches the right repo.')
  })

  it('a card with nothing under Why it’s yours or Story renders neither region', async () => {
    show({ ...storyRow({ why: '' }), title: undefined })
    await cardText()
    expect([...document.querySelectorAll('[data-region]')].map((r) => r.getAttribute('data-region'))).toEqual(['ask', 'do'])
  })
})

describe('a card whose thread question failed the lint (docketship#57)', () => {
  const DRAFT = 'Answer what "Send the invite" asks about a credential or secret?'

  it('shows the hub-drafted question as the headline and keeps the thread’s words in a Story fold', async () => {
    show(storyRow({ question: DRAFT, threadQuestion: 'Secret?' }))
    const text = await cardText()
    expect(text).toContain(DRAFT)
    const story = document.querySelector('[data-region="story"]')!
    expect(story).not.toBeNull()
    expect(story.textContent).not.toContain('Secret?')
    fireEvent.click(story.querySelector('[data-fold="thread-words"] button')!)
    expect(story.querySelector('[data-fold="thread-words"]')!.textContent).toContain('Secret?')
  })

  it('a card whose question passed the lint draws no thread-words fold', async () => {
    show(storyRow())
    await cardText()
    expect(document.querySelector('[data-fold="thread-words"]')).toBeNull()
  })
})

// docketship#186: a card that asks for a step outside docketship offers Done, then Settle.
describe('an owner-step card offers Done before Settle (docketship#186)', () => {
  const stepCard = (extra: Record<string, unknown> = {}): AttentionRow => {
    const row = storyRow({
      question: 'Issue the dev probe invite and send its token',
      options: [
        { op: 'reply', label: 'Send it through T3', outcome: 'tell the thread which value you will send; it asks for it in T3\'s private card', text: 'Send it through T3: ask me for Issue the dev probe invite and send its token with request_secret' },
        { op: 'reply', label: 'Done, continue the thread', outcome: 'tell the thread you did the step; it carries on', text: 'Done: Issue the dev probe invite and send its token' },
        { op: 'settle', label: 'Settle thread', outcome: 'mark the thread settled; the story and any PR stay as they are' },
      ],
      ...extra,
    })
    row.presentation.actions = [{ op: 'reply' }, { op: 'settle' }] as never
    return row
  }

  it('a card with a secret step lists Done first and sends the step as a reply', async () => {
    const act = vi.fn(async () => ({ ok: true, status: 200, result: {} }))
    render(<NeedsV2 loadAttention={async () => [stepCard()]} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
    const text = await cardText()
    expect(text.indexOf('Done, continue the thread')).toBeGreaterThan(-1)
    expect(text.indexOf('Done, continue the thread')).toBeLessThan(text.indexOf('Settle thread'))
    // docketship#272: the options are one radio group; Done is selected, then the confirm button sends it.
    fireEvent.click(screen.getByRole('radio', { name: /Done, continue the thread/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Done, continue the thread' }))
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Done: Issue the dev probe invite and send its token' }))
  })

  it('a card with a secret step lists "Send it through T3" first, replies with the request_secret text, and has no value field', async () => {
    const act = vi.fn(async () => ({ ok: true, status: 200, result: {} }))
    render(<NeedsV2 loadAttention={async () => [stepCard()]} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
    const text = await cardText()
    expect(text.indexOf('Send it through T3')).toBeGreaterThan(-1)
    expect(text.indexOf('Send it through T3')).toBeLessThan(text.indexOf('Done, continue the thread'))
    expect(document.querySelector('input[type="password"]')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: /Send it through T3/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send it through T3' }))
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: expect.stringContaining('request_secret') }))
  })

  it('a task card names its first button Done and keeps Settle after it', async () => {
    const act = vi.fn(async () => ({ ok: true, status: 200, result: {} }))
    const row = stepCard({ task: { step: 'Issue the dev probe invite' } })
    render(<NeedsV2 loadAttention={async () => [row]} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
    await cardText()
    const buttons = [...document.querySelectorAll('[data-task-done], .v2-nd-act-buttons button')].map((b) => b.textContent)
    expect(buttons.indexOf('Done, continue the thread')).toBe(0)
    expect(buttons).toContain('Settle thread')
  })
})
