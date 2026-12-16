// @vitest-environment jsdom
// docketship#3694: a needs-review card showed Mark reviewed twice (an option bound to the verb, and the "Or act now" button), so the owner scanned two places for one decision.
// The decision panel is the card's right column (`.v2-nd-right`): the options sit there, and a verb an option already presses is not a second button.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const KEY = 'pr:acme/app#1944'
const card = (questions: unknown, briefOptions: string): AttentionRow => ({
  key: KEY, kind: 'pr', repo: 'acme/app', title: 'Raise the bot task size', url: 'https://github.com/acme/app/pull/1944', updatedAt: '2026-11-13T08:00:00Z', checkedAt: '2026-12-02T11:59:00Z', threadUrl: null,
  presentation: {
    need: 'review', label: 'Review PR 1944', primary: 'mark-reviewed',
    actions: [{ op: 'reply' }, { op: 'mark-reviewed' }, { op: 'close-pr' }, { op: 'discuss' }],
    decision: {
      question: 'Is PR 1944 ready to merge?', why: 'The PR touches infra.',
      options: [
        { op: 'mark-reviewed', label: 'Mark reviewed', outcome: 'record the review' },
        { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' },
      ],
      questions,
      brief: { what: 'PR 1944 raises the bot task.', why: 'It touches infra.', evidence: 'CI green.', recommendation: 'Ready. CI is green.', options: briefOptions },
    },
  },
} as unknown as AttentionRow)
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const show = (row: AttentionRow, loadMs = 0) => {
  const act = vi.fn(async () => ({ ok: true, status: 200, result: {} }))
  render(<NeedsV2 loadAttention={async () => { if (loadMs > 0) await new Promise((resolve) => setTimeout(resolve, loadMs)); return [row] }} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
  return { act }
}
const structured = [{ question: 'Is PR 1944 ready?', header: 'Decision', multiSelect: false, options: [{ label: 'Ready (Recommended)', description: 'records the review', op: 'mark-reviewed' }, { label: 'Needs a fix', description: 'Claude names the fix' }] }]

/**
 * The card draws once the hub read resolves; a loaded machine needs longer than findByText's 1000 ms default.
 * docketship#5530: the wait stays under vitest's 5000 ms test timeout, so a missing card fails with the page's DOM, not a bare timeout.
 */
const cardShown = () => screen.findByText('DO THIS', {}, { timeout: 4_000 })

/** Every control that presses mark-reviewed: an option bound to it, or a button labelled "Mark reviewed". */
const markReviewed = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('button')].filter((b) => b.getAttribute('data-binds') === 'mark-reviewed' || /^mark reviewed$/i.test(b.textContent?.trim() ?? ''))

describe('the needs card has one decision panel (docketship#3694)', () => {
  it('renders exactly one Mark reviewed control when an option is bound to it', async () => {
    show(card(structured, ''))
    await cardShown()
    expect(markReviewed()).toHaveLength(1)
  })

  it('the one control is the option, and it still presses mark-reviewed', async () => {
    const { act } = show(card(structured, ''))
    await cardShown()
    // docketship#272: Ready is the selected radio, and the group's one confirm button presses the verb it binds.
    const group = document.querySelector('[data-brief-options]') as HTMLElement
    expect(within(group).getByRole('radio', { checked: true }).textContent).toContain('Ready')
    fireEvent.click(group.querySelector('button[data-binds="mark-reviewed"]') as HTMLElement)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'mark-reviewed', undefined), { timeout: 10_000 })
  })

  it('keeps a Mark reviewed button when no option presses it', async () => {
    const noMark = [{ question: 'Is PR 1944 ready?', header: 'Decision', multiSelect: false, options: [{ label: 'Needs a fix (Recommended)', description: 'Claude names the fix' }, { label: 'Hold', description: 'wait' }] }]
    show(card(noMark, ''))
    await cardShown()
    expect(markReviewed()).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Close PR' })).toBeTruthy()
  })

  // docketship#5524: `timeoutMs` is the Discuss poll limit, not a load limit. Under machine load the hub read outlasts findByText's 1000 ms default.
  it('shows the card when the hub read takes 1500 ms', async () => {
    show(card(structured, ''), 1500)
    await cardShown()
    expect(markReviewed()).toHaveLength(1)
  })

  it('stacks the decision column under the facts at 640px wide', () => {
    const css = readFileSync(join(process.cwd(), 'src/page/v2/needs-v2.css'), 'utf8')
    // Every `@media (max-width: N)` block that sets one grid column, with N the width where it starts.
    const stacked = [...css.matchAll(/@media \(max-width: (\d+)px\) \{([\s\S]*?)\n\}/g)].filter((m) => /\.v2-nd-grid \{ grid-template-columns: minmax\(0, 1fr\)/.test(m[2] ?? ''))
    expect(stacked.length).toBeGreaterThan(0)
    expect(Math.min(...stacked.map((m) => Number(m[1])))).toBeGreaterThanOrEqual(640)
  })
})

// docketship#54: a held PR's card shows the PR summary, the diff size, the check counts, the hold rule with its reason, a recommendation, and a promotion PR's release list.
describe('a held PR card shows what the PR does (docketship#54)', () => {
  const held = (facts: Record<string, unknown>, recommendation: string): AttentionRow => ({
    key: KEY, kind: 'pr', repo: 'acme/app', title: 'Add the label', url: 'https://github.com/acme/app/pull/1944', updatedAt: '2026-12-13T08:00:00Z', checkedAt: '2026-12-13T11:59:00Z', threadUrl: null,
    presentation: {
      need: 'review', label: 'Review PR 1944', primary: 'merge', actions: [{ op: 'merge' }, { op: 'review' }, { op: 'close-pr' }],
      decision: {
        question: 'Merge #1944? It touches needs-review label.', why: 'A merge hold on needs-review label stops it from merging itself, so it waits for your look.',
        options: [{ op: 'merge', label: 'Merge', outcome: 'merge the PR now' }, { op: 'close-pr', label: 'Close PR', outcome: 'close the pull request' }],
        pick: 'merge', recommendation, noBrief: 'No brief for bce6faa: Start review writes one',
        facts: { ci: { state: 'success', sha: 'bce6faa01dea' }, heldFiles: [], size: { files: 3, added: 80, removed: 2, truncated: false }, createdAt: '2026-12-13T10:00:00Z', closes: [], ...facts },
      },
    },
  } as unknown as AttentionRow)

  it('prints the summary, the check counts, the hold rule with its reason and the recommendation', async () => {
    show(held({ summary: 'Adds the needs-review label to the merge card.', checks: { passing: 20, failing: 0, pending: 0, failingNames: [] }, holds: [{ rule: 'needs-review label', reason: 'The PR carries the needs-review label, which asks for a human look before it merges.' }] }, 'Merge. 20 of 20 checks pass at bce6faa and the merge hold on needs-review label is the only thing holding it.'))
    await cardShown()
    expect(document.querySelector('[data-pr-summary]')?.textContent).toBe('Adds the needs-review label to the merge card.')
    expect(document.querySelector('[data-check-counts]')?.textContent).toBe('CHECKS20 pass')
    expect(document.querySelector('[data-facts]')?.textContent).toContain('3 files+80−2')
    expect(document.querySelector('[data-hold-rules]')?.textContent).toBe('needs-review label: The PR carries the needs-review label, which asks for a human look before it merges.')
    expect(document.querySelector('[data-rec-box]')?.textContent).toContain('20 of 20 checks pass at bce6faa and the merge hold on needs-review label is the only thing holding it')
  })

  it('prints the failing count beside the passing count', async () => {
    show(held({ checks: { passing: 19, failing: 1, pending: 0, failingNames: ['lint'] } }, 'Fix the checks. lint fails at bce6faa; Merge stays off until it passes.'))
    await cardShown()
    expect(document.querySelector('[data-check-counts]')?.textContent).toBe('CHECKS19 pass1 fail')
  })

  it('lists the titles of the PRs a release publishes', async () => {
    show(held({ releases: ['feat(ui): a card drops empty regions (#47)', 'fix(ui): keep BusyLabel buttons at exact height (#45)'] }, 'Start review. CI is green.'))
    await cardShown()
    expect([...document.querySelectorAll('[data-release-prs] li')].map((li) => li.textContent)).toEqual(['feat(ui): a card drops empty regions (#47)', 'fix(ui): keep BusyLabel buttons at exact height (#45)'])
  })
})
