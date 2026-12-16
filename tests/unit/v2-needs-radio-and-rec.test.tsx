// @vitest-environment jsdom
// docketship#272: a recommendation marked only on an option, on an approved card or on a task card prints in the green RecBox under ASK, and every multi-option decision is one radio group
// with one confirm button instead of a Send button on each option.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const KEY = 'pr:acme/app#272'
const row = (decision: Record<string, unknown>, actions: Array<{ op: string }>, extra: Record<string, unknown> = {}): AttentionRow => ({
  key: KEY, kind: 'pr', repo: 'acme/app', title: 'Raise the bot task size', url: 'https://github.com/acme/app/pull/272', updatedAt: '2026-12-13T08:00:00Z', checkedAt: '2026-12-13T11:59:00Z', threadUrl: 'https://t3.example/thread/1',
  presentation: { need: 'answer', label: 'Answer', primary: 'reply', actions, decision: { why: 'The owner decides.', ...decision } },
  ...extra,
} as unknown as AttentionRow)
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const show = (r: AttentionRow) => {
  const act = vi.fn(async () => ({ ok: true, status: 200, result: {} }))
  render(<NeedsV2 loadAttention={async () => [r]} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
  return { act }
}
const cardShown = () => screen.findByText('DO THIS', {}, { timeout: 4_000 })
const region = (name: string): HTMLElement => document.querySelector(`[data-region="${name}"]`) as HTMLElement
/** Every button whose whole label is Send, Send →, or Send answers, the per-option buttons this story removes. */
const perOptionSends = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('button')].filter((b) => /^Send( →| answers?)?$/.test(b.textContent?.trim() ?? '') && b.closest('[data-v2-choice]') !== null)

const REASON = 'The thread has already run the new test and it passes.'
const asked = [{ question: 'Which fix should the thread take?', header: 'Fix', multiSelect: false, options: [{ label: 'Patch the parser (Recommended)', description: REASON }, { label: 'Rewrite the parser', description: 'It takes a week.' }, { label: 'Leave it', description: 'The bug stays.' }] }]
const REPLY_ACTIONS = [{ op: 'reply' }, { op: 'discuss' }]

describe('a recommendation marked only on an option, an approved card or a task prints in the RecBox under ASK (docketship#272)', () => {
  it('lifts the (Recommended) option into the RecBox and does not repeat its reason under the picked radio', async () => {
    show(row({ question: 'Which fix should the thread take?', options: [], questions: asked }, REPLY_ACTIONS))
    await cardShown()
    const box = region('ask').querySelector('[data-rec-box]') as HTMLElement
    expect(box).not.toBeNull()
    expect(box.textContent).toContain('Patch the parser')
    expect(box.textContent).toContain(REASON)
    expect(box.textContent?.match(/Claude recommends/gi)).toHaveLength(1)
    const picked = within(region('do')).getByRole('radio', { checked: true })
    expect(picked.textContent).toContain('Patch the parser')
    expect(picked.textContent).not.toContain(REASON)
  })

  it('lifts an approved card’s recommendation out of WHY IT’S YOURS into the RecBox, with no repeated prefix', async () => {
    show(row({ question: 'Merge PR 272?', options: [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }, { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' }],
      approved: { head: 'MERGE · PR #272', meta: 'asked 12-13', tone: 'ask', chips: [], steps: ['CI is green.'], recommendation: 'Claude recommends: merge it. CI is green on the head commit.', options: [{ label: 'Merge', op: 'merge' }, { label: 'Close PR', op: 'close-pr' }] } },
    [{ op: 'merge' }, { op: 'close-pr' }, { op: 'discuss' }]))
    await cardShown()
    const box = region('ask').querySelector('[data-rec-box]') as HTMLElement
    expect(box).not.toBeNull()
    expect(box.textContent).toContain('Merge it')
    expect(box.textContent?.match(/Claude recommends/gi)).toHaveLength(1)
    expect(region('why')?.textContent ?? '').not.toMatch(/Claude recommends/i)
  })

  it('shows a task card’s explicit Claude recommends line in the RecBox', async () => {
    show(row({ question: 'Add the GITHUB_TOKEN secret in the repo settings.', options: [{ op: 'reply', label: 'Done, continue the thread', outcome: 'tell the thread', text: 'Done' }], task: { step: 'Add the GITHUB_TOKEN secret in the repo settings.' }, recommendation: 'Claude recommends: add it now. The release job fails without it.' }, REPLY_ACTIONS))
    await cardShown()
    const box = region('ask').querySelector('[data-rec-box]') as HTMLElement
    expect(box).not.toBeNull()
    expect(box.textContent).toContain('Add it now')
    expect(box.textContent?.match(/Claude recommends/gi)).toHaveLength(1)
  })
})

describe('a multi-option decision is one radio group with one confirm button (docketship#272)', () => {
  it('draws the AskUserQuestion choices as a radiogroup with Claude’s pick selected and one Send answer button', async () => {
    const { act } = show(row({ question: 'Which fix should the thread take?', options: [], questions: asked }, REPLY_ACTIONS))
    await cardShown()
    const group = within(region('do')).getByRole('radiogroup')
    const radios = within(group).getAllByRole('radio')
    expect(radios).toHaveLength(3)
    radios.forEach((r) => expect(r.style.minHeight).toBe('44px'))
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
    expect(radios[1]!.getAttribute('aria-checked')).toBe('false')
    expect(perOptionSends()).toHaveLength(0)
    fireEvent.click(radios[1]!)
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true')
    expect(radios[0]!.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(within(region('do')).getByRole('button', { name: 'Send answer' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Rewrite the parser' }), { timeout: 4_000 })
  })

  it('draws an approved card’s options as a radiogroup whose confirm button names the selected verb', async () => {
    const { act } = show(row({ question: 'Merge PR 272?', options: [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }, { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' }],
      approved: { head: 'MERGE · PR #272', meta: 'asked 12-13', tone: 'ask', chips: [], steps: [], options: [{ label: 'Merge', op: 'merge' }, { label: 'Close PR', op: 'close-pr' }] } },
    [{ op: 'merge' }, { op: 'close-pr' }, { op: 'discuss' }]))
    await cardShown()
    const group = within(region('do')).getByRole('radiogroup')
    const radios = within(group).getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
    expect(perOptionSends()).toHaveLength(0)
    fireEvent.click(within(region('do')).getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'merge', undefined), { timeout: 4_000 })
  })

  it('draws the verb buttons of a review card as a radiogroup with the pick selected', async () => {
    show(row({ question: 'Is PR 272 ready to merge?', options: [{ op: 'mark-reviewed', label: 'Mark reviewed', outcome: 'record the review' }, { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' }], pick: 'mark-reviewed', recommendation: 'Mark reviewed. CI is green on the head commit.' },
    [{ op: 'mark-reviewed' }, { op: 'close-pr' }, { op: 'discuss' }]))
    await cardShown()
    const group = within(region('do')).getByRole('radiogroup')
    const radios = within(group).getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(radios[0]!.textContent).toContain('Mark reviewed')
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
    expect(within(region('do')).getAllByRole('button', { name: 'Mark reviewed' })).toHaveLength(1)
    expect(perOptionSends()).toHaveLength(0)
  })

  it('keeps a direct Accept button on each item of an accept-item list', async () => {
    show(row({ question: 'Accept the owner items of epic 9?', options: [{ op: 'accept-item', label: 'Accept item 1', outcome: 'record your sign-off', text: 'Open the page' }, { op: 'accept-item', label: 'Accept item 2', outcome: 'record your sign-off', text: 'Check the mail' }] },
    [{ op: 'accept-item' }, { op: 'discuss' }]))
    await cardShown()
    expect(within(region('do')).queryByRole('radiogroup')).toBeNull()
    expect(within(region('do')).getAllByRole('button', { name: /^Accept item \d$/ })).toHaveLength(2)
    expect(perOptionSends()).toHaveLength(0)
  })
})
