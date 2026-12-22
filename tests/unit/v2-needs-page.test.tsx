// @vitest-environment jsdom
// docketship#5082: /v2/needs keeps every action of /needs: the decision card's choices, verbs, reply box, owner inputs, Run steps, Flag, Prev and Skip, and its collapsibles.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { decisionFor } from '../../src/core/decision.js'
import type { Presentation, RowState, ThreadFacts } from '../../src/core/model.js'
import { classifyEnding } from '../../src/core/work.js'
import { navHref } from '../../src/page/v2/frame.js'
import { NeedsV2, type NeedsV2Props } from '../../src/page/v2/needs-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)

const KEY = 'pr:acme/app#2594'
const THREAD = 't3code://threads/env-beta/dk.abc.0001'
const prRow = (extra: Partial<AttentionRow> = {}): AttentionRow => ({
  key: KEY, kind: 'pr', repo: 'acme/app', title: 'Show why a requirement set could not be sized', url: 'https://github.com/acme/app/pull/2594', updatedAt: '2026-11-26T08:00:00Z', checkedAt: '2026-12-02T11:59:00Z', threadUrl: null,
  presentation: {
    need: 'review', label: 'Merge held PR', primary: 'merge',
    actions: [{ op: 'merge' }, { op: 'review' }, { op: 'close-pr' }, { op: 'discuss' }, { op: 'reply' }],
    decision: {
      question: 'Merge PR #2594?', why: 'A merge hold on the needs-review label stops it from merging itself.',
      options: [{ op: 'merge', label: 'Merge', outcome: 'the PR merges' }, { op: 'review', label: 'Start review', outcome: 'a thread reviews it' }, { op: 'close-pr', label: 'Close PR', outcome: 'the PR closes' }],
      brief: {
        what: 'PR 2594 shows why a set could not be sized. After a chat turn the rail is out of date.', why: 'The PR carries `needs-review`. A review of head 62914d7 ranked one Must.', evidence: 'All checks are green. Not verified: the rail after a chat turn.', recommendation: 'Needs a fix. The rail is the purpose.',
        options: '- Needs a fix: fix M1 then re-review. - Mark reviewed: merge as is. - Blocked: name the blocker.',
      },
      facts: { ci: { state: 'success', sha: '62914d7abc' }, size: { files: 7, added: 242, removed: 7, truncated: false }, createdAt: '2026-11-26T08:00:00Z', closes: ['acme/app#2502'], heldFiles: [{ path: '.github/workflows/ci.yml', added: 3, removed: 1 }] },
      history: ['Merge refused once: checks pending.'],
    },
  },
  ...extra,
} as AttentionRow)
const HEAD = 'PR 2594 shows why a set could not be sized.'
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
type Act = (...args: unknown[]) => Promise<unknown>
const ok = async (): Promise<unknown> => ({ ok: true, status: 200, result: {} })
const show = (rows: AttentionRow[], over: Partial<NeedsV2Props> = {}, act = vi.fn<Act>(ok)) => {
  const askWhy = vi.fn(async () => ({ threadId: 'thread-1' }))
  const view = render(<NeedsV2 loadAttention={async () => rows} loadCleared={async () => []} priority={priority} act={act} askWhy={askWhy} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} {...over} />)
  return { act, askWhy, unmount: view.unmount }
}

describe('NeedsV2 (docketship#5082)', () => {
  it('draws the status line, the bucket tabs, the headline and the options of the mockup card', async () => {
    show([prRow()])
    await screen.findByText(HEAD)
    expect(screen.getByRole('status').textContent).toMatch(/1.NEEDS YOU/)
    expect(within(screen.getByRole('group', { name: 'Buckets' })).getAllByRole('button')).toHaveLength(5)
    expect(screen.getByText('DO THIS')).toBeTruthy()
    expect(screen.getAllByText("CLAUDE'S PICK")).toHaveLength(1)
    expect(screen.getByText('CI GREEN', { exact: false })).toBeTruthy()
    expect(screen.getByText('#2502')).toBeTruthy()
    expect(navHref('needs')).toBe('/needs')
  })

  it('posts each verb of the act-now row: Merge, Start review, Discuss in T3 and the Open PR link', async () => {
    const open = vi.fn()
    const { act } = show([prRow({ threadUrl: THREAD })], { open })
    fireEvent.click(await screen.findByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'merge', undefined))
    cleanup()
    const second = show([prRow()])
    fireEvent.click(await screen.findByRole('button', { name: 'Start review' }))
    await waitFor(() => expect(second.act).toHaveBeenCalledWith(KEY, 'review', undefined))
    cleanup()
    show([prRow({ threadUrl: THREAD })], { open })
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss in T3' }))
    expect(open).toHaveBeenCalledWith(THREAD)
    expect(screen.getByRole('link', { name: /Open PR/ }).getAttribute('href')).toBe('https://github.com/acme/app/pull/2594')
  })

  it('sends discuss on a card with no thread, polls the row and opens its thread', async () => {
    const open = vi.fn()
    const loadRow = vi.fn<(key: string) => Promise<{ threadUrl: string | null }>>(async () => ({ threadUrl: THREAD }))
    const { act } = show([prRow()], { open, loadRow })
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss in T3' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith(THREAD))
    expect(act).toHaveBeenCalledWith(KEY, 'discuss')
  })

  it('Close PR waits for an Undo; Undo sends nothing and a second press sends close-pr', async () => {
    const { act } = show([prRow()], { undoMs: 400 })
    fireEvent.click(await screen.findByRole('button', { name: 'Close PR' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    expect(act).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close PR' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'close-pr', undefined))
  })

  it('a choice sends its label to the thread through the row\'s reply', async () => {
    const row = prRow()
    row.presentation.decision!.questions = [{ question: 'What now?', header: 'Next', multiSelect: false, options: [{ label: 'Needs a fix (Recommended)', description: 'fix M1' }, { label: 'Mark reviewed', description: 'merge as is' }] }]
    const { act } = show([row])
    await screen.findByText('DO THIS')
    // docketship#272: the choices are one radio group; Claude's pick is selected and one Send answer button sends it.
    const group = within(document.querySelector('[data-brief-options]') as HTMLElement).getByRole('radiogroup')
    expect(within(group).getByRole('radio', { checked: true }).textContent).toContain('Needs a fix')
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Needs a fix' }))
  })

  // An epic whose verify thread passed lists one Accept option per unaccepted owner: item; each press posts that item's text as `itemText`.
  it('an Accept option of an epic card sends its item text as itemText', async () => {
    const EPIC = 'epic:acme/app#165'
    const first = 'the supplier downloads the large object'
    const second = 'the last two releases are uploaded'
    const row = {
      key: EPIC, kind: 'epic', repo: 'acme/app', title: 'Supplier transfer', url: 'https://github.com/acme/app/issues/165', updatedAt: '2026-12-13T08:00:00Z', checkedAt: '2026-12-14T11:59:00Z', threadUrl: null,
      presentation: {
        need: 'answer', label: 'epic verification passed', primary: 'reply', actions: [{ op: 'accept-item' }, { op: 'reply' }, { op: 'settle' }],
        decision: {
          question: `Accept these 2 items so docketship can close the epic? 1. "${first}" 2. "${second}"`, why: 'Only you can confirm these items.',
          options: [
            { op: 'accept-item', label: 'Accept item 1', outcome: 'post your acceptance on the epic', text: first },
            { op: 'accept-item', label: 'Accept item 2', outcome: 'post your acceptance on the epic', text: second },
            { op: 'reply', label: 'Reply', outcome: 'send the thread your answer' },
          ],
        },
      },
    } as unknown as AttentionRow
    const { act } = show([row])
    fireEvent.click(await screen.findByRole('button', { name: 'Accept item 2' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(EPIC, 'accept-item', { itemText: second }))
  })

  it('the reply box sends its text', async () => {
    const { act } = show([prRow()])
    const box = await screen.findByPlaceholderText('Reply to the thread')
    const send = within(box.parentElement!).getByRole('button', { name: 'Send reply' })
    expect((send as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'ship it' } })
    fireEvent.click(send)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'ship it' }))
  })

  it('several questions toggle their choices and Send answers posts every pick in one reply', async () => {
    const row = prRow()
    row.presentation.decision!.questions = [
      { question: 'Which cap?', header: 'Cap', multiSelect: false, options: [{ label: 'Five', description: 'five retries' }, { label: 'Ten', description: 'ten retries' }] },
      { question: 'Which areas?', header: 'Areas', multiSelect: true, options: [{ label: 'API', description: 'the api' }, { label: 'UI', description: 'the ui' }] },
    ]
    const { act } = show([row])
    const send = await screen.findByRole('button', { name: 'Send answers' })
    expect((send as HTMLButtonElement).disabled).toBe(true)
    // docketship#274: a single-select question is a radio group.
    fireEvent.click(screen.getByRole('radio', { name: /^Five/ }))
    fireEvent.click(screen.getByRole('button', { name: /^API/ }))
    fireEvent.click(screen.getByRole('button', { name: /^UI/ }))
    expect(screen.getByRole('button', { name: /^API/ }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(send)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Cap: Five\nAreas: API, UI' }))
  })

  it('an owner input sends answer-input, and a command input pastes its output back', async () => {
    const row = prRow()
    row.presentation = { need: 'approve', label: 'Waiting on owner input', primary: 'approve', actions: [{ op: 'approve' }, { op: 'thread-on-this' }], decision: { question: 'Launch billing needs 2 inputs.', why: 'The story starts after each input has an answer.', options: [{ op: 'approve', label: 'Approve', outcome: 'a thread builds it' }], inputs: [{ text: 'Name: the product name' }, { text: 'Apply the DNS change:', command: 'pulumi up --stack prod' }] } }
    const { act } = show([row])
    fireEvent.change(await screen.findByLabelText('Answer to Name'), { target: { value: 'Acme Billing' } })
    fireEvent.click(document.querySelector('[data-owner-input-send="Name"]') as HTMLElement)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'answer-input', { input: 'Name', text: 'Acme Billing' }))
    expect(screen.getByText('pulumi up --stack prod')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Output of the commands'), { target: { value: 'done' } })
    fireEvent.click(document.querySelector('[data-owner-run-send]') as HTMLElement)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'answer-input', { input: 'Apply the DNS change', text: expect.stringContaining('Output:') }))
  })

  it('a Run step shows its block with Copy and sends the pasted output', async () => {
    const row = prRow()
    row.presentation.decision!.ownerRun = { commands: ['make deploy'], where: 'build-box', when: 'now', changes: 'the stack', pasteBack: null }
    const { act } = show([row])
    expect(await screen.findByText('make deploy')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Output of the commands'), { target: { value: 'ok' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send output' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: expect.stringContaining('make deploy') }))
  })

  it('a Run step whose gate is closed shows the gate line and disables Copy', async () => {
    const row = prRow()
    row.presentation.decision!.ownerRun = { commands: ['select 1'], where: 'the production database', when: 'after #77 merges', changes: 'read-only', pasteBack: null, gate: { open: false, text: '#77 closed without merging; this step cannot run' } }
    show([row])
    expect(await screen.findByText('#77 closed without merging; this step cannot run')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Copy' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a Run step whose gate is open shows the merged line and keeps Copy on', async () => {
    const row = prRow()
    row.presentation.decision!.ownerRun = { commands: ['select 1'], where: 'the production database', when: 'after #77 merges', changes: 'read-only', pasteBack: null, gate: { open: true, text: 'After #77 merged: open' } }
    show([row])
    expect(await screen.findByText('After #77 merged: open')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Copy' }) as HTMLButtonElement).disabled).toBe(false)
  })

  // docketship#5555: a browser step has no block to copy.
  it('a Run step with numbered steps lists them, and a secret paste-back goes through the secret card', async () => {
    const row = prRow()
    row.presentation.decision!.ownerRun = { commands: [], steps: ['Open the Users page.', 'Copy the invite link.'], where: 'a browser at https://app.example.com/users, signed in as the admin', when: 'now', changes: 'one user', pasteBack: 'the invite link (it holds the one-time token)' }
    row.presentation.decision!.brief!.why = 'Owner-only: secret. The invite needs the admin session.'
    const { act } = show([row])
    await screen.findByText('Open the Users page.')
    expect([...document.querySelectorAll('[data-run-steps] li')].map((li) => li.textContent)).toEqual(['Open the Users page.', 'Copy the invite link.'])
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
    expect(screen.queryByLabelText('Output of the commands')).toBeNull()
    expect(document.querySelector('[data-run-secret]')?.textContent).toContain('secret card')
    expect(screen.getByRole('link', { name: 'https://app.example.com/users' }).getAttribute('href')).toBe('https://app.example.com/users')
    expect(screen.getByText('The invite needs the admin session.')).toBeTruthy()
    expect(screen.queryByText(/Owner-only/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'I did this' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Done:\n1. Open the Users page.\n2. Copy the invite link.\n\nAsk for this through a secret card: the invite link (it holds the one-time token)' }))
  })

  it('numbered steps with a plain paste-back take it in a box', async () => {
    const row = prRow()
    row.presentation.decision!.ownerRun = { commands: [], steps: ['Open the billing page.'], where: null, when: null, changes: null, pasteBack: 'the plan name' }
    const { act } = show([row])
    fireEvent.change(await screen.findByLabelText('Result of the steps'), { target: { value: 'Team' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send result' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Done:\n1. Open the billing page.\n\nResult:\n\nTeam' }))
  })

  it("says a model picked the question only when the card's question is not the thread's own words", async () => {
    const row = prRow()
    const d = row.presentation.decision!
    d.question = 'issue the invite and send its token'
    d.askRewrite = { pending: true, threadWords: 'Issue the invite and send its token' }
    show([row])
    await screen.findByText('DO THIS')
    expect(screen.queryByText(/Question picked/)).toBeNull()
    expect(document.querySelector('[data-thread-words]')).toBeNull()
    cleanup()
    d.question = 'Issue the invite?'
    show([row])
    expect(await screen.findByText(/Question picked from the versions/)).toBeTruthy()
    expect(screen.queryByText(/TypeSafe/)).toBeNull()
  })

  it('Flag opens a note box; Send posts the note and shows the filed issue, Cancel closes it', async () => {
    const act = vi.fn<Act>(async () => ({ ok: true, result: { flaggedIssue: { number: 77, url: 'https://github.com/acme/app/issues/77' } } }))
    show([prRow()], {}, act)
    fireEvent.click(await screen.findByRole('button', { name: /FLAG/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText("What's wrong? (optional)")).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /FLAG/ }))
    fireEvent.change(screen.getByLabelText("What's wrong? (optional)"), { target: { value: 'wrong CI' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send flag' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'flag', expect.objectContaining({ note: 'wrong CI' })))
    expect((await screen.findByRole('link', { name: '#77' })).getAttribute('href')).toBe('https://github.com/acme/app/issues/77')
  })

  it('Prev and Skip move through the queue', async () => {
    const base = prRow().presentation.decision!
    const second = prRow({ key: 'pr:acme/app#2600', title: 'Second', presentation: { ...prRow().presentation, decision: { ...base, question: 'Merge PR #2600?', brief: { ...base.brief!, what: 'PR 2600 is the second card.' } } } })
    show([prRow(), second])
    await screen.findByText(HEAD)
    const prev = screen.getByRole('button', { name: 'Previous card' }) as HTMLButtonElement
    expect(prev.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Next card' }))
    expect(await screen.findByText('PR 2600 is the second card.')).toBeTruthy()
    await waitFor(() => expect(prev.disabled).toBe(false))
    fireEvent.click(prev)
    expect(await screen.findByText(HEAD)).toBeTruthy()
  })

  it('Evidence, Held paths and History open and close on a press', async () => {
    show([prRow()])
    await screen.findByText(HEAD)
    for (const [name, text] of [[/EVIDENCE/, 'Not verified: the rail after a chat turn.'], [/HELD PATHS/, 'ci.yml'], [/HISTORY/, 'Merge refused once: checks pending.']] as const) {
      expect(screen.queryByText(text)).toBeNull()
      const toggle = screen.getByRole('button', { name })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(screen.getByText(text)).toBeTruthy()
      fireEvent.click(toggle)
      expect(screen.queryByText(text)).toBeNull()
    }
  })

  // docketship#5171: the three parts of the card that only the retired `NeedsPage` tests covered (tests/unit/page/needs-*.test.tsx).
  it('a Run card shows OR, INSTEAD after its steps, lists the other options and drops the Run option as a button', async () => {
    const row = prRow()
    const d = row.presentation.decision!
    d.ownerRun = { commands: ['pulumi up'], where: 'build-box', when: 'now', changes: 'the stack', pasteBack: null }
    d.brief = { ...d.brief!, recommendation: 'Write the key now. The preview is read.', options: '- Write the key now (Recommended): Ada runs the step. - Not now: nothing changes.' }
    show([row])
    expect(await screen.findByText('pulumi up')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Write the key now/ })).toBeNull()
    const instead = document.querySelector('[data-after-run]') as HTMLElement
    expect(instead.textContent).toContain('OR, INSTEAD')
    expect(instead.textContent).toContain('Not now')
    const output = screen.getByLabelText('Output of the commands')
    expect(output.compareDocumentPosition(instead) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  })

  it('the Done when list of a story card is a collapsible that marks the owner lines', async () => {
    const story = { outcome: 'The walk of the Needs page is recorded on the issue.', doneWhen: [{ tag: 'Sam', text: 'the walk is recorded', kind: 'owner' }, { tag: 'test', text: 'the card renders', kind: 'build' }] }
    const row = {
      key: 'story:acme/app#1924', kind: 'story', repo: 'acme/app', title: 'Record the Needs-page walk', url: 'https://github.com/acme/app/issues/1924', updatedAt: '2026-11-18T08:00:00Z', threadUrl: null,
      presentation: { need: 'approve', label: 'Approve?', primary: 'approve', actions: [{ op: 'approve' }, { op: 'open-issue' }] },
      state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'approve', detail: 'approve?', story } },
    } as unknown as AttentionRow
    show([row])
    const toggle = await screen.findByRole('button', { name: /DONE WHEN · 2 ITEMS/ })
    expect(screen.getByText('The walk of the Needs page is recorded on the issue.')).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(/the walk is recorded/)).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const lines = Array.from(document.querySelectorAll('[data-fold="done-when"] li'))
    expect(lines).toHaveLength(2)
    expect(lines[0]!.textContent).toContain('the walk is recorded')
    expect(lines[0]!.hasAttribute('data-owner')).toBe(true)
    expect(lines[1]!.hasAttribute('data-owner')).toBe(false)
    fireEvent.click(toggle)
    expect(screen.queryByText(/the walk is recorded/)).toBeNull()
  })

  it('a card with no brief shows the thread\'s question in its own words under THE THREAD’S QUESTION, and no second copy of a one-sentence question', async () => {
    const LONG = [
      'PR 2594 conflicts with develop in one file.',
      'Option "Release the hold": the Fix rebases onto develop.',
      'Option "Keep holding": the PR stays conflicting.',
      'Claude recommends releasing the hold: the pick is already answered.',
    ].join('\n')
    const asked = (question: string): AttentionRow => {
      const row = prRow()
      const d = row.presentation.decision!
      delete d.brief
      d.question = question
      return row
    }
    show([asked(LONG)])
    const box = await screen.findByText('THE THREAD’S QUESTION')
    const text = (box.closest('[data-thread-question]') as HTMLElement).textContent
    expect(text).toContain('Keep holding')
    expect(text).toContain('Claude recommends releasing the hold')
    cleanup()
    forgetReads() // the page keeps its last read of the queue; the next render would show the long question again
    show([asked('Is PR 2594 ready to merge?')])
    await screen.findByText('DO THIS')
    expect(document.querySelector('[data-thread-question]')).toBeNull()
  })

  it('Cleared since your last visit and Bugs past budget are collapsibles', async () => {
    const cleared = prRow({ key: 'pr:acme/app#1', presentation: { actions: [], cleared: { kind: 'merged', ref: '#1', text: 'merged without you' } } })
    const bugs = { load: vi.fn(async () => ({ bugs: [], budget: 5 })) } as unknown as NonNullable<NeedsV2Props['bugs']>
    show([prRow()], { loadCleared: async () => [cleared], bugs })
    await screen.findByText(HEAD)
    const toggle = await screen.findByRole('button', { name: /CLEARED SINCE YOUR LAST VISIT/ })
    expect(screen.queryByText(/merged without you/)).toBeNull()
    fireEvent.click(toggle)
    expect(screen.getByText(/merged without you/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /BUGS PAST BUDGET/ }).getAttribute('aria-expanded')).toBe('false')
  })

  it('starts a thread about the decision card panel', async () => {
    const { askWhy } = show([prRow()])
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss the decision card panel in a new thread' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
  })

  it('shows a Promote to rule card\'s rule text under "The rule" (docketship#5317)', async () => {
    const text = 'after inserting lines into a file under `src/core/`, run the grep and shift each cite.'
    const row = {
      key: 'lesson:L-8', kind: 'lesson', repo: 'acme/app', title: 'the #3456 thread inserted 14 lines', url: '/api/lessons/L-8', updatedAt: null, checkedAt: '2026-12-03T00:00:00Z',
      presentation: {
        need: 'promote', label: 'Promote to rule: x', primary: 'promote', actions: [{ op: 'promote' }, { op: 'retire-lesson' }],
        decision: {
          question: 'L-8: the #3456 thread inserted 14 lines', why: 'w', options: [{ op: 'promote', label: 'Promote', outcome: 'o' }],
          lesson: { id: 'L-8', repo: 'acme/app', paths: [], helped: 34, harmed: 0, stories: 34, text, rulePath: '.claude/rules/x.md', firstSeen: { on: '2026-11-27', from: 'MISTAKES.md' } },
        },
      },
    } as unknown as AttentionRow
    show([row])
    await screen.findByText('L-8: the #3456 thread inserted 14 lines')
    expect(document.querySelector('[data-lesson-rule]')?.textContent).toBe(`The rule: ${text}`)
  })

  it('explains what a lesson is and what Promote and Retire do on the v2 Promote to rule card, before its callout (docketship#5428)', async () => {
    const row = {
      key: 'lesson:L-8', kind: 'lesson', repo: 'acme/app', title: 'the #3456 thread inserted 14 lines', url: '/api/lessons/L-8', updatedAt: null, checkedAt: '2026-12-03T00:00:00Z',
      presentation: {
        need: 'promote', label: 'Promote to rule: x', primary: 'promote', actions: [{ op: 'promote' }, { op: 'retire-lesson' }],
        decision: {
          question: 'L-8: the #3456 thread inserted 14 lines', why: 'w', options: [{ op: 'promote', label: 'Promote', outcome: 'o' }],
          lesson: { id: 'L-8', repo: 'acme/app', paths: [], helped: 34, harmed: 0, stories: 34, text: 'run the grep.', rulePath: '.claude/rules/x.md', firstSeen: { on: '2026-11-27', from: 'MISTAKES.md' } },
        },
      },
    } as unknown as AttentionRow
    show([row])
    await screen.findByText('L-8: the #3456 thread inserted 14 lines')
    const explain = document.querySelector('[data-lesson-explain]')
    expect(explain?.textContent).toBe('L-8 is a lesson earlier threads wrote down; today each new brief in acme/app carries it. Promote opens a PR that adds the rule file named below, so Claude reads the rule in every thread in acme/app and no brief needs to carry L-8. Retire stops any brief carrying L-8 and writes no rule file.')
    expect(explain?.compareDocumentPosition(document.querySelector('[data-lesson-callout]')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('says so when nothing waits on the owner', async () => {
    show([])
    expect((await screen.findByRole('status')).textContent).toContain('Nothing waits on you')
  })
})

// A press on one card must not lock, or show its spinner on, any other card; Discuss in T3 starts the thread without holding its button.
describe('NeedsV2 per-card press state', () => {
  const SECOND_KEY = 'pr:acme/app#2600'
  const secondRow = (): AttentionRow => {
    const base = prRow().presentation.decision!
    return prRow({ key: SECOND_KEY, title: 'Second', presentation: { ...prRow().presentation, decision: { ...base, question: 'Merge PR #2600?', brief: { ...base.brief!, what: 'PR 2600 is the second card.' } } } })
  }
  const discussOf = (): HTMLButtonElement => screen.getByRole('button', { name: /Discuss in T3|Opening/ }) as HTMLButtonElement

  it('a Discuss press the hub is still answering leaves the next card with live buttons', async () => {
    const act = vi.fn<Act>((key, op) => (key === KEY && op === 'discuss' ? new Promise(() => undefined) : ok()))
    show([prRow(), secondRow()], {}, act)
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss in T3' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next card' }))
    await screen.findByText('PR 2600 is the second card.')
    expect(discussOf().disabled).toBe(false)
    expect(discussOf().getAttribute('aria-busy')).toBeNull()
    expect(discussOf().textContent).toBe('Discuss in T3')
    expect((screen.getByRole('button', { name: 'Next card' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Previous card' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(discussOf())
    await waitFor(() => expect(act).toHaveBeenCalledWith(SECOND_KEY, 'discuss'))
  })

  it('Discuss in T3 frees its button while the hub starts the thread, then opens the thread once the row carries it', async () => {
    let release: (answer: unknown) => void = () => undefined
    const act = vi.fn<Act>(() => new Promise((resolve) => { release = resolve }))
    const open = vi.fn()
    show([prRow()], { open, loadRow: async () => ({ threadUrl: THREAD }) }, act)
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss in T3' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'discuss'))
    expect(discussOf().disabled).toBe(false)
    expect(discussOf().getAttribute('aria-busy')).toBeNull()
    expect(open).not.toHaveBeenCalled()
    release({ ok: true, status: 200, result: {} })
    await waitFor(() => expect(open).toHaveBeenCalledWith(THREAD))
  })

  it('a refused Discuss shows its error against the card it was pressed on, not the next card', async () => {
    const act = vi.fn<Act>(async (key) => (key === KEY ? { ok: false, message: 'no machine is free' } : ok()))
    show([prRow(), secondRow()], {}, act)
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss in T3' }))
    await screen.findByText(/no machine is free/)
    fireEvent.click(screen.getByRole('button', { name: 'Next card' }))
    await screen.findByText('PR 2600 is the second card.')
    expect(screen.queryByText(/no machine is free/)).toBeNull()
  })

  it('a Close on a second card is sent while the first card\'s Close is still in flight', async () => {
    const act = vi.fn<Act>((key) => (key === KEY ? new Promise(() => undefined) : ok()))
    show([prRow(), secondRow()], { undoMs: 5_000 }, act)
    fireEvent.click(await screen.findByRole('button', { name: 'Close PR' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next card' })) // leaving the card sends its held Close
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'close-pr', undefined))
    await screen.findByText('PR 2600 is the second card.')
    fireEvent.click(screen.getByRole('button', { name: 'Close PR' }))
    fireEvent.click(screen.getByRole('button', { name: 'Previous card' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(SECOND_KEY, 'close-pr', undefined))
  })

  it('a Close the hub refuses shows its error on its own card, not on the card shown next', async () => {
    const act = vi.fn<Act>(async (key) => (key === KEY ? { ok: false, message: 'the merge queue is busy' } : ok()))
    show([prRow(), secondRow()], { undoMs: 5_000 }, act)
    fireEvent.click(await screen.findByRole('button', { name: 'Close PR' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next card' }))
    await screen.findByText('PR 2600 is the second card.')
    await waitFor(() => expect(act).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.queryByText(/the merge queue is busy/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Previous card' }))
    expect(await screen.findByText(/the merge queue is busy/)).toBeTruthy()
  })

  it('a refresh that puts a new card above the shown one keeps the shown card\'s open sections', async () => {
    const base = prRow().presentation.decision!
    const above = prRow({ key: 'pr:acme/app#2500', title: 'Above', presentation: { ...prRow().presentation, decision: { ...base, question: 'Merge PR #2500?', brief: { ...base.brief!, what: 'PR 2500 is above.' } } } })
    let rows = [prRow(), secondRow()]
    const loadAttention = vi.fn(async () => rows)
    show([], { loadAttention, refreshMs: 20 })
    await screen.findByText(HEAD)
    fireEvent.click(screen.getByRole('button', { name: /EVIDENCE/ }))
    expect(screen.getByText('Not verified: the rail after a chat turn.')).toBeTruthy()
    rows = [above, prRow(), secondRow()]
    await waitFor(() => expect(loadAttention.mock.calls.length).toBeGreaterThan(2))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(screen.getByText(HEAD)).toBeTruthy()
    expect(screen.getByText('Not verified: the rail after a chat turn.')).toBeTruthy()
  })

  it('the next card after a finished press shows idle buttons, not the previous card\'s Done', async () => {
    show([prRow(), secondRow()])
    fireEvent.click(await screen.findByRole('button', { name: 'Merge' }))
    await screen.findByText('PR 2600 is the second card.')
    const merge = screen.getByRole('button', { name: 'Merge' }) as HTMLButtonElement
    expect(merge.disabled).toBe(false)
    expect(merge.textContent).not.toMatch(/Done/)
  })
})


// docketship#5469: counts, drafts, keys, Undo, re-opened cards, verb-only questions and Discuss on the v2 Needs page.
describe('NeedsV2 reconciliation and isolation (docketship#5469)', () => {
  const SECOND_KEY = 'pr:acme/app#2600'
  const secondRow = (): AttentionRow => {
    const base = prRow().presentation.decision!
    return prRow({ key: SECOND_KEY, title: 'Second', presentation: { ...prRow().presentation, decision: { ...base, question: 'Merge PR #2600?', brief: { ...base.brief!, what: 'PR 2600 is the second card.' } } } })
  }
  const SECOND = 'PR 2600 is the second card.'
  const statusText = (): string => screen.getByTestId('v2-status').textContent ?? ''
  const press = (init: KeyboardEventInit): void => { fireEvent.keyDown(window, init) }
  beforeEach(() => { forgetReads(); history.replaceState(null, '', '/needs'); try { localStorage.clear() } catch { /* no storage */ } })

  it('answering a card that folded a twin leaves the total and the queue at zero together', async () => {
    const twin = prRow({ key: 'pr:acme/app#2595', updatedAt: '2026-11-27T08:00:00Z' })
    show([prRow(), twin])
    await screen.findByText(HEAD)
    expect(statusText()).toMatch(/1.NEEDS YOU/)
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(statusText()).toContain('Nothing waits on you'))
    expect(statusText()).not.toMatch(/\d.NEEDS YOU/)
    expect(statusText()).toMatch(/NOTHING NEEDS YOU/)
  })

  it('a card whose thread asks again, with a newer updatedAt, reappears after it was answered', async () => {
    let rows = [prRow()]
    const loadAttention = vi.fn(async () => rows)
    show([], { loadAttention, refreshMs: 20 })
    fireEvent.click(await screen.findByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(statusText()).toContain('Nothing waits on you'))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(screen.queryByText(HEAD)).toBeNull()
    rows = [prRow({ updatedAt: '2026-12-02T09:00:00Z' })]
    expect(await screen.findByText(HEAD)).toBeTruthy()
  })

  it('a read that answers late never overwrites the newer rows an earlier-started read applied', async () => {
    let calls = 0
    let releaseStale: (rows: AttentionRow[]) => void = () => undefined
    const loadAttention = vi.fn((): Promise<AttentionRow[]> => {
      calls += 1
      if (calls === 1) return new Promise((resolve) => { releaseStale = resolve })
      if (calls === 2) return Promise.resolve([prRow(), secondRow()])
      return new Promise(() => undefined)
    })
    show([], { loadAttention, refreshMs: 20 })
    await screen.findByText(/^of 2 in /)
    releaseStale([prRow()])
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(screen.getByText(/^of 2 in /)).toBeTruthy()
  })

  it('finishing card A\'s request while card B is open leaves B\'s draft and flag box alone', async () => {
    let finishA: (answer: unknown) => void = () => undefined
    const act = vi.fn<Act>((key) => (key === KEY ? new Promise((resolve) => { finishA = resolve }) : ok()))
    show([prRow(), secondRow()], {}, act)
    const box = await screen.findByLabelText('Reply to the thread')
    fireEvent.change(box, { target: { value: 'A text' } })
    fireEvent.click(within(box.parentElement!).getByRole('button', { name: 'Send reply' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'A text' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next card' }))
    await screen.findByText(SECOND)
    fireEvent.change(screen.getByLabelText('Reply to the thread'), { target: { value: 'B draft' } })
    fireEvent.click(screen.getByRole('button', { name: /FLAG/ }))
    fireEvent.change(screen.getByLabelText("What's wrong? (optional)"), { target: { value: 'B note' } })
    finishA({ ok: true, status: 200, result: {} })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect((screen.getByLabelText('Reply to the thread') as HTMLTextAreaElement).value).toBe('B draft')
    expect((screen.getByLabelText("What's wrong? (optional)") as HTMLInputElement).value).toBe('B note')
  })

  it('Cmd+Left, Ctrl+k and Alt+Left never move the card', async () => {
    show([prRow(), secondRow()])
    await screen.findByText(HEAD)
    fireEvent.click(screen.getByRole('button', { name: 'Next card' }))
    await screen.findByText(SECOND)
    press({ key: 'ArrowLeft', metaKey: true })
    press({ key: 'k', ctrlKey: true })
    press({ key: 'ArrowLeft', altKey: true })
    expect(screen.getByText(SECOND)).toBeTruthy()
    expect(screen.queryByText(HEAD)).toBeNull()
    press({ key: 'ArrowLeft' })
    expect(await screen.findByText(HEAD)).toBeTruthy()
  })

  it('an arrow press at the end of the queue keeps the draft and the held Close', async () => {
    show([prRow(), secondRow()], { undoMs: 5_000 })
    await screen.findByText(HEAD)
    fireEvent.click(screen.getByRole('button', { name: 'Next card' }))
    await screen.findByText(SECOND)
    fireEvent.change(screen.getByLabelText('Reply to the thread'), { target: { value: 'keep me' } })
    press({ key: 'ArrowRight' })
    press({ key: 'j' })
    expect((screen.getByLabelText('Reply to the thread') as HTMLTextAreaElement).value).toBe('keep me')
    fireEvent.click(screen.getByRole('button', { name: 'Close PR' }))
    press({ key: 'ArrowRight' })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Previous card' }))
    press({ key: 'ArrowLeft' })
    press({ key: 'k' })
  })

  it('an arrow press at the start of the queue keeps the draft', async () => {
    show([prRow(), secondRow()])
    fireEvent.change(await screen.findByLabelText('Reply to the thread'), { target: { value: 'first draft' } })
    press({ key: 'ArrowLeft' })
    expect((screen.getByLabelText('Reply to the thread') as HTMLTextAreaElement).value).toBe('first draft')
  })

  it('the Undo bar stays up, and Undo still cancels the Close, after the hub drops the card', async () => {
    let rows = [prRow()]
    const { act } = show([], { loadAttention: async () => rows, refreshMs: 20, undoMs: 5_000 })
    fireEvent.click(await screen.findByRole('button', { name: 'Close PR' }))
    rows = []
    await waitFor(() => expect(statusText()).toContain('Nothing waits on you'))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(act).not.toHaveBeenCalled()
    expect(screen.getByText('Close cancelled')).toBeTruthy()
  })

  it('a held Close on one card does not disable the buttons of the card shown after the queue changes', async () => {
    let rows = [prRow(), secondRow()]
    show([], { loadAttention: async () => rows, refreshMs: 20, undoMs: 5_000 })
    fireEvent.click(await screen.findByRole('button', { name: 'Close PR' }))
    rows = [secondRow()]
    await waitFor(() => expect(screen.queryByText(HEAD)).toBeNull())
    expect(screen.getByText(SECOND)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Merge' }) as HTMLButtonElement).disabled).toBe(false)
  })

  describe('verb-only questions', () => {
    const verbOnly = (): AttentionRow => {
      const row = prRow()
      row.presentation.decision!.questions = [
        { question: 'Which cap?', header: 'Cap', multiSelect: false, options: [{ label: 'Five', description: 'five retries' }, { label: 'Ten', description: 'ten retries' }] },
        { question: 'What to do with the PR?', header: 'Act', multiSelect: false, options: [{ label: 'Merge', description: 'merge it', op: 'merge' }, { label: 'Close PR', description: 'close it', op: 'close-pr' }] },
      ]
      return row
    }

    it('Send answers enables once every pickable question has a pick, and the answer leaves the verb-only question out', async () => {
      const { act } = show([verbOnly()])
      const send = await screen.findByRole('button', { name: 'Send answers' }) as HTMLButtonElement
      expect(send.disabled).toBe(true)
      // docketship#274: a single-select question is a radio group.
    fireEvent.click(screen.getByRole('radio', { name: /^Five/ }))
      expect(send.disabled).toBe(false)
      expect(screen.queryByText(/PICK \d MORE TO SEND/)).toBeNull()
      fireEvent.click(send)
      await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: 'Cap: Five' }))
    })

    it('draws no Send answers when every question is verb-only', async () => {
      const row = verbOnly()
      row.presentation.decision!.questions = [row.presentation.decision!.questions![1]!, { ...row.presentation.decision!.questions![1]!, question: 'Again?', header: 'Again' }]
      show([row])
      await screen.findByText('DO THIS')
      expect(screen.queryByRole('button', { name: 'Send answers' })).toBeNull()
    })
  })

  it('a Discuss poll stops when the page unmounts', async () => {
    const loadRow = vi.fn<(key: string) => Promise<{ threadUrl: string | null }>>(async () => ({ threadUrl: null }))
    const { unmount } = show([prRow()], { loadRow, pollMs: 10, timeoutMs: 5_000 })
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss in T3' }))
    await waitFor(() => expect(loadRow.mock.calls.length).toBeGreaterThan(1))
    unmount()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const seen = loadRow.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(loadRow.mock.calls.length).toBe(seen)
  })

  it('Discuss shows a busy note while the thread starts, then a direct link to the thread', async () => {
    const open = vi.fn()
    let url: string | null = null
    show([prRow()], { open, loadRow: async () => ({ threadUrl: url }), pollMs: 10, timeoutMs: 5_000 })
    fireEvent.click(await screen.findByRole('button', { name: 'Discuss in T3' }))
    const note = await screen.findByTestId('v2-discuss-note')
    expect(note.getAttribute('aria-busy')).toBe('true')
    url = THREAD
    const link = await screen.findByRole('link', { name: /Open the thread/ })
    expect(link.getAttribute('href')).toBe(THREAD)
    expect(screen.getByTestId('v2-discuss-note').getAttribute('aria-busy')).toBeNull()
  })

  it('an empty queue under a repo filter names the filter and offers Show all repos', async () => {
    history.replaceState(null, '', '/needs?repos=other/repo')
    show([prRow()])
    await waitFor(() => expect(statusText()).toContain('Nothing waits on you in other/repo'))
    fireEvent.click(screen.getByRole('button', { name: 'Show all repos' }))
    expect(await screen.findByText(HEAD)).toBeTruthy()
  })

  it('a repo filter that hides the open card does not claim the card left the needs page', async () => {
    show([prRow(), { ...secondRow(), repo: 'other/repo', key: 'pr:other/repo#9' }])
    await screen.findByText(HEAD)
    fireEvent.click(screen.getAllByRole('button', { name: /^Repos:/ })[0]!)
    fireEvent.click(screen.getAllByRole('button', { name: 'None' })[0]!)
    await waitFor(() => expect(statusText()).toContain('Nothing waits on you'))
    expect(screen.queryByText(/left the needs page/)).toBeNull()
  })

  it('a key with no # names the whole key when the card leaves, not its last character', async () => {
    const keyless = prRow({ key: 'story:acme/app' })
    let rows = [keyless]
    show([], { loadAttention: async () => rows, refreshMs: 20 })
    await screen.findByText(HEAD)
    rows = []
    const note = await screen.findByText(/left the needs page/)
    expect(note.textContent).toContain('story:acme/app')
  })

  it('a Flag the hub files with no issue says so on the page', async () => {
    const act = vi.fn<Act>(async () => ({ ok: true, result: {} }))
    show([prRow()], {}, act)
    fireEvent.click(await screen.findByRole('button', { name: /FLAG/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send flag' }))
    expect(await screen.findByText(/Flagged, but the hub named no issue/)).toBeTruthy()
  })

  it('Copied goes back to Copy after a moment', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => undefined) }, configurable: true })
    const row = prRow()
    row.presentation.decision!.ownerRun = { commands: ['make deploy'], where: 'build-box', when: 'now', changes: 'the stack', pasteBack: null }
    show([row])
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy(), { timeout: 3_500 })
  })

  it('an owner input clears its box once the answer is saved', async () => {
    const row = prRow()
    row.presentation = { need: 'approve', label: 'Waiting on owner input', primary: 'approve', actions: [{ op: 'approve' }, { op: 'thread-on-this' }], decision: { question: 'Launch billing needs 1 input.', why: 'x', options: [{ op: 'approve', label: 'Approve', outcome: 'go' }], inputs: [{ text: 'Name: the billing name' }] } } as never
    show([row])
    const box = await screen.findByLabelText('Answer to Name') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'Acme Billing' } })
    fireEvent.click(document.querySelector('[data-owner-input-send="Name"]') as HTMLElement)
    await waitFor(() => expect((screen.getByLabelText('Answer to Name') as HTMLTextAreaElement).value).toBe(''))
  })

  it('Bugs past budget counts the bugs, not the repos', async () => {
    const bug = (n: number, used: number) => ({ key: `issue:acme/app#${n}`, number: n, title: `Bug ${n}`, url: `https://github.com/acme/app/issues/${n}`, tier: 'broken', tierSet: true, createdAt: '2026-11-01T00:00:00Z', failedFixes: 0, fixState: 'no fix yet', view: { show: true, used, bar: used >= 1 ? 'over' : 'ok' } })
    const bugs = { load: vi.fn(async () => ({ listed: [bug(1, 2), bug(2, 1.5), bug(3, 0.4)], hidden: 0, found: 0, fixed: 0 })), retier: vi.fn() } as unknown as NonNullable<NeedsV2Props['bugs']>
    show([prRow()], { bugs, priority: { ...priority, repos: async () => ['acme/app'], load: async () => { throw new Error('none') } } })
    await screen.findByText(HEAD)
    expect(await screen.findByRole('button', { name: /BUGS PAST BUDGET · 2 BUGS/ })).toBeTruthy()
  })
})

describe('NeedsV2 action grid at 390 px (docketship#5471)', () => {
  it('draws a refused press\'s error as a direct child of the action grid, where the phone stylesheet spans it across both columns', async () => {
    const act = vi.fn<Act>(async (_key, op) => (op === 'review' ? { ok: false, message: 'no machine is free' } : ok()))
    show([prRow()], {}, act)
    await screen.findByText(HEAD)
    const grid = document.querySelector('.v2-nd-act-buttons') as HTMLElement
    fireEvent.click(within(grid).getByRole('button', { name: 'Start review' }))
    const error = await within(grid).findByText(/no machine is free/)
    expect(error.classList.contains('v2-err')).toBe(true)
    expect(error.parentElement).toBe(grid)
  })
})

// docketship#5472 (interface rule 4): first paint is the decision card and the Next list at final size, not a status line over a blank page.
describe('NeedsV2 skeletons (docketship#5472)', () => {
  it('draws the decision card and the next list as skeleton blocks while the rows read hangs', () => {
    forgetReads()
    show([], { loadAttention: () => new Promise<never>(() => undefined) })
    for (const name of ['Decision card (reading)', 'Next (reading)']) {
      const panel = screen.getByRole('region', { name })
      expect(within(panel).getByTestId('v2-skeleton'), name).toBeTruthy()
      expect(panel.getAttribute('aria-busy'), name).toBe('true')
    }
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('replaces the skeleton with the card when the rows answer', async () => {
    forgetReads()
    show([prRow()])
    await screen.findByText(new RegExp(HEAD))
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
  })

  it('draws no skeleton once the rows read has failed, and says so', async () => {
    forgetReads()
    show([], { loadAttention: async () => { throw new Error('hub down') } })
    await screen.findByText(/Couldn't load what needs you: hub down/)
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
  })
})

// docketship#5473 (interface rules 7 and 8): a fold remembers the viewer's choice, the Evidence tags name sources the card has, an empty action bar has no label, and the pager says what it counts.
describe('NeedsV2 folds, evidence tags, action bar and pager (#5473)', () => {
  const fold = (name: RegExp): HTMLElement => screen.getByRole('button', { name })

  it('remembers an open fold for the viewer across a reload', async () => {
    const storage = memoryStorage()
    show([prRow()], { storage })
    await screen.findByText(HEAD)
    fireEvent.click(fold(/EVIDENCE/))
    fireEvent.click(fold(/HISTORY/))
    cleanup()
    forgetReads()
    show([prRow()], { storage })
    await screen.findByText(HEAD)
    expect(fold(/EVIDENCE/).getAttribute('aria-expanded')).toBe('true')
    expect(fold(/HISTORY/).getAttribute('aria-expanded')).toBe('true')
    expect(fold(/HELD PATHS/).getAttribute('aria-expanded')).toBe('false')
  })

  it('tags Evidence with the sources the card holds: review, checks and diff here, thread only with a thread', async () => {
    show([prRow()])
    await screen.findByText(HEAD)
    expect(fold(/EVIDENCE/).textContent).toContain('REVIEW · CHECKS · DIFF')
    expect(fold(/EVIDENCE/).textContent).not.toContain('THREAD')
    cleanup()
    forgetReads()
    show([prRow({ threadUrl: THREAD })])
    await screen.findByText(HEAD)
    expect(fold(/EVIDENCE/).textContent).toContain('REVIEW · CHECKS · DIFF · THREAD')
  })

  it('leaves the source tags off when the card holds no checks, diff, review or thread', async () => {
    const row = prRow()
    const d = row.presentation.decision!
    delete d.facts
    row.presentation.actions = (row.presentation.actions ?? []).filter((a) => a.op !== 'review')
    d.options = d.options.filter((o) => o.op !== 'review')
    d.brief = { ...d.brief!, evidence: 'The branch is rebased.' }
    show([row])
    await screen.findByText(HEAD)
    expect(fold(/EVIDENCE/).textContent).not.toMatch(/CHECKS|DIFF|REVIEW ·/)
  })

  it('prints OR ACT NOW only above buttons', async () => {
    show([prRow()])
    await screen.findByText(HEAD)
    expect(screen.getByText('OR ACT NOW')).toBeTruthy()
    cleanup()
    forgetReads()
    const bare = prRow({ url: '' })
    bare.presentation = { need: 'review', label: 'Held', actions: [] } as never
    show([bare])
    await screen.findByText('Show why a requirement set could not be sized')
    expect(screen.queryByText('OR ACT NOW')).toBeNull()
  })

  it('names the pager buttons Previous card and Next card and says its count is inside the tab', async () => {
    show([prRow()])
    await screen.findByText(HEAD)
    expect(screen.getByRole('button', { name: 'Previous card' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next card' })).toBeTruthy()
    expect(screen.getByTitle('Position in the active tab').textContent).toMatch(/1 of 1 in /)
  })

  it('names the send button for what it sends', async () => {
    show([prRow()])
    await screen.findByText(HEAD)
    expect(screen.getByRole('button', { name: 'Send reply' })).toBeTruthy()
  })
})

describe('NeedsV2 focus management (docketship#5474)', () => {
  const second = (): AttentionRow => {
    const base = prRow().presentation.decision!
    return prRow({ key: 'pr:acme/app#2600', title: 'Second', presentation: { ...prRow().presentation, decision: { ...base, question: 'Merge PR #2600?', brief: { ...base.brief!, what: 'PR 2600 is the second card.' } } } })
  }

  it('draws the decision card as a programmatic focus target', async () => {
    show([prRow()])
    await screen.findByText(HEAD)
    const card = screen.getByTestId('v2-needs-card')
    expect(card.getAttribute('tabindex')).toBe('-1')
  })

  it('moves focus to the card container when a "Next in" row opens the next card', async () => {
    show([prRow(), second()])
    await screen.findByText(HEAD)
    const next = screen.getAllByTestId('v2-nd-next')[0] as HTMLElement
    next.focus()
    fireEvent.click(next)
    expect(await screen.findByText('PR 2600 is the second card.')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('v2-needs-card')))
  })

  it('moves focus to the next card\'s container when the answered card leaves the queue', async () => {
    const { act } = show([prRow(), second()])
    await screen.findByText(HEAD)
    const merge = screen.getByRole('button', { name: 'Merge' })
    merge.focus()
    fireEvent.click(merge)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'merge', undefined))
    expect(await screen.findByText('PR 2600 is the second card.')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('v2-needs-card')))
  })

  it('leaves focus alone when the owner has moved it to another control before the press finishes', async () => {
    let finish: (v: unknown) => void = () => undefined
    const act = vi.fn((..._a: unknown[]) => new Promise<unknown>((resolve) => { finish = resolve }))
    show([prRow(), second()], {}, act)
    await screen.findByText(HEAD)
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }))
    const filter = screen.getByRole('button', { name: /^MORE/ })
    filter.focus()
    finish({ ok: true, status: 200, result: {} })
    expect(await screen.findByText('PR 2600 is the second card.')).toBeTruthy()
    expect(document.activeElement).toBe(filter)
  })
})

// docketship#24: a thread that ended WAITING ON OWNER with a message body and no brief. The card is built from the message through classifyEnding and decisionFor, then rendered.
describe('NeedsV2 last-message steps (docketship#24)', () => {
  const FENCE = '```'
  const BODY = `Two commands finish the setup:\n\n${FENCE}bash\ngh label create needs-decision --repo acme/app\n${FENCE}\n\n${FENCE}bash\ngh issue edit 24 --repo acme/app --add-label needs-decision\n${FENCE}\n\nThe notes are in /srv/app/docs/notes.md and the story is https://github.com/acme/app/issues/24.\n\nWAITING ON OWNER: run the two commands (Claude has no label access)`
  const thread = { threadId: 't1', createdAt: '', updatedAt: '', settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: '', branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], openUserInput: null, subagents: [], messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-12-10T10:00:00Z', text: BODY, streaming: false, createdBy: null }] } as unknown as ThreadFacts
  const storyRow = (brief: boolean): AttentionRow => {
    const ending = classifyEnding(thread, null, { nudgeCapReached: false })
    const state = { kind: 'busy', work: { kind: 'ended', thread: { threadId: 't1' }, ending, draining: false }, facts: { kind: 'ready' } } as unknown as RowState
    const p = { section: 'needs-you', need: 'answer', label: 'Waiting on you: run the two commands', actions: [{ op: 'reply' }, { op: 'settle' }] } as unknown as Presentation
    const decision = decisionFor(state, p, brief ? { brief: { head: null, parts: { what: 'The labels need creating.', why: 'Claude has no label access.', evidence: 'None.', recommendation: 'Run the commands.', options: 'Run them; or reply.' } } } : {})
    return { key: 'story:acme/app#24', kind: 'story', repo: 'acme/app', title: 'Label the story', url: 'https://github.com/acme/app/issues/24', updatedAt: '2026-12-10T10:00:00Z', checkedAt: '2026-12-10T10:01:00Z', threadUrl: null, presentation: { need: 'answer', label: p.label, primary: 'reply', actions: p.actions, decision } } as unknown as AttentionRow
  }

  it('shows each command of the message in its own copyable block, with Copy', async () => {
    show([storyRow(false)])
    const blocks = await waitFor(() => { const found = [...document.querySelectorAll('[data-last-message] [data-run-block]')]; expect(found).toHaveLength(2); return found })
    expect(blocks.map((b) => b.textContent)).toEqual(['gh label create needs-decision --repo acme/app', 'gh issue edit 24 --repo acme/app --add-label needs-decision'])
    expect(within(document.querySelector('[data-last-message]') as HTMLElement).getAllByRole('button', { name: 'Copy' })).toHaveLength(2)
  })

  it('shows the absolute path and the link of the message', async () => {
    show([storyRow(false)])
    await screen.findByText('/srv/app/docs/notes.md')
    const link = screen.getByRole('link', { name: 'https://github.com/acme/app/issues/24' })
    expect(link.getAttribute('href')).toBe('https://github.com/acme/app/issues/24')
  })

  it('shows none of the message body on a card whose brief is current', async () => {
    show([storyRow(true)])
    await screen.findByText('The labels need creating.')
    expect(document.querySelector('[data-last-message]')).toBeNull()
    expect(screen.queryByText('/srv/app/docs/notes.md')).toBeNull()
    expect(screen.queryByText('gh label create needs-decision --repo acme/app')).toBeNull()
  })
})

// docketship#233: a repo-relative file a thread's closing message names is a link on the card, not plain text.
describe('NeedsV2 last-message repo links (docketship#233)', () => {
  const BODY = 'Items 1 to 5 hold. Walking `docs/tutorial.md` once settles item 6, and `packages/hub/src/app.ts:42` shows the route. The machine file is /srv/app/notes.md.\n\nWAITING ON OWNER: does the tutorial take a new user to one finished sample story?'
  const thread = { threadId: 't1', createdAt: '', updatedAt: '', settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: '', branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], openUserInput: null, subagents: [], messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-12-10T10:00:00Z', text: BODY, streaming: false, createdBy: null }] } as unknown as ThreadFacts
  const rowOf = (repo: string): AttentionRow => {
    const ending = classifyEnding(thread, null, { nudgeCapReached: false })
    const state = { kind: 'busy', work: { kind: 'ended', thread: { threadId: 't1' }, ending, draining: false }, facts: { kind: 'ready' } } as unknown as RowState
    const p = { section: 'needs-you', need: 'answer', label: 'Waiting on you: tutorial', actions: [{ op: 'reply' }, { op: 'settle' }] } as unknown as Presentation
    const decision = decisionFor(state, p, {})
    return { key: `story:${repo}#24`, kind: 'story', repo, title: 'Tutorial', url: `https://github.com/${repo}/issues/24`, updatedAt: '2026-12-10T10:00:00Z', checkedAt: '2026-12-10T10:01:00Z', threadUrl: null, presentation: { need: 'answer', label: p.label, primary: 'reply', actions: p.actions, decision } } as unknown as AttentionRow
  }

  it('links a repo-relative file to GitHub for another repo and leaves a machine path as text', async () => {
    show([rowOf('acme/app')])
    const link = await screen.findByRole('link', { name: 'docs/tutorial.md' })
    expect(link.getAttribute('href')).toBe('https://github.com/acme/app/blob/HEAD/docs/tutorial.md')
    expect(screen.getByRole('link', { name: 'packages/hub/src/app.ts' }).getAttribute('href')).toBe('https://github.com/acme/app/blob/HEAD/packages/hub/src/app.ts')
    expect(screen.getByText('/srv/app/notes.md').closest('a')).toBeNull()
  })

  it('links a bundled doc of the docketship repo to the hub docs page', async () => {
    show([rowOf('docketship/docketship')])
    const link = await screen.findByRole('link', { name: 'docs/tutorial.md' })
    expect(link.getAttribute('href')).toBe('/docs/tutorial')
  })
})

// docketship#183: the card lays out in the order of the approved mockup (2026-12-13, needs-you-review.html): the question, a green "Claude recommends" box, Why it's yours, then the buttons with the recommended action first.
describe('a Needs You card follows the approved mockup order (docketship#183)', () => {
  const before = (a: Element, b: Element): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
  const picking = (lead: string): AttentionRow => {
    const row = prRow()
    row.presentation.decision!.brief!.recommendation = `${lead}. Nothing else is open on the PR.`
    return row
  }

  it('the recommendation sits in a data-rec-box after the question and before the options, with the lead in bold', async () => {
    show([picking('Needs a fix')])
    await screen.findByText('DO THIS')
    const box = document.querySelector('[data-rec-box]') as HTMLElement
    expect(box).not.toBeNull()
    expect(document.querySelectorAll('[data-rec-box]')).toHaveLength(1)
    expect(box.textContent).toMatch(/^Claude recommends/)
    // docketship#207: the lead ends with a period so the bold text and the rest read as two sentences.
    expect(box.querySelector('strong')?.textContent).toBe('Needs a fix.')
    expect(box.textContent).toContain('Nothing else is open on the PR.')
    expect(before(document.querySelector('.v2-nd-headline')!, box)).toBe(true)
    expect(before(box, document.querySelector('[data-brief-options]')!)).toBe(true)
    expect(box.closest('[data-region="ask"]')).not.toBeNull()
  })

  it('the recommendation text appears once: the picked option repeats no reason under it', async () => {
    show([picking('Needs a fix')])
    await screen.findByText('DO THIS')
    expect(document.querySelector('[data-pick-reason]')).toBeNull()
    expect((document.body.textContent ?? '').split('Nothing else is open on the PR.')).toHaveLength(2)
  })

  it('a card with no recommendation draws no box', async () => {
    const row = prRow()
    row.presentation.decision!.brief!.recommendation = ''
    show([row])
    await screen.findByText('DO THIS')
    expect(document.querySelector('[data-rec-box]')).toBeNull()
  })

  it('the option the recommendation names is the primary button and comes first in the list', async () => {
    show([picking('Mark reviewed')])
    await screen.findByText('DO THIS')
    const choices = [...document.querySelectorAll('[data-brief-options] [data-v2-choice]')]
    expect(choices.map((c) => c.querySelector('[data-pick]') !== null)).toEqual([true, false, false])
    expect(choices[0]!.textContent).toContain('Mark reviewed')
    // docketship#272: this pick (Mark reviewed) is held ("Already reviewed at this head"), so it cannot start selected; the group's one confirm button waits for a pick that can be sent.
    expect(choices.map((c) => c.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false'])
    expect(choices[0]!.getAttribute('aria-disabled')).toBe('true')
    const group = document.querySelector('[data-brief-options]') as HTMLElement
    expect((within(group).getByRole('button', { name: 'Send answer' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(choices[1]!)
    expect(within(group).getByRole('button', { name: 'Send answer' }).className).toContain('v2-pill')
    expect(within(group).queryAllByRole('button', { name: /^Send$/ })).toHaveLength(0)
  })

  it('"The thread\'s question" is absent when its text equals the card title after sameSentence normalization', async () => {
    const LONG = 'Should PR 2594 merge now, or should the hold stay until the review of head 62914d7 finishes and the rail is checked after a chat turn in the shared workspace? '
    const asked = (title: string): AttentionRow => {
      const row = prRow({ title })
      row.presentation.decision!.question = LONG
      return row
    }
    show([asked('should `PR 2594` merge now, or should the hold stay until the review of head 62914d7 finishes and the rail is checked after a chat turn in the shared workspace')])
    await screen.findByText('DO THIS')
    expect(document.querySelector('[data-thread-question]')).toBeNull()
    cleanup()
    forgetReads()
    show([asked('Show why a requirement set could not be sized')])
    await screen.findByText('THE THREAD’S QUESTION')
    expect(document.querySelector('[data-thread-question]')).not.toBeNull()
  })

  // docketship#207: card lint, second-person normalization and needs-v2 render hygiene.
  describe('docketship#207 card render hygiene', () => {
    const withDecision = (over: Record<string, unknown>, extra: Partial<AttentionRow> = {}): AttentionRow => {
      const row = prRow(extra)
      Object.assign(row.presentation.decision!, over)
      return row
    }

    it('the recommendation box ends its lead with a period before the rest of the text', async () => {
      show([prRow()])
      await screen.findByText('DO THIS')
      const box = document.querySelector('[data-rec-box]') as HTMLElement
      expect(box.querySelector('strong')!.textContent).toBe('Needs a fix.')
      expect(box.textContent).toContain('Needs a fix. The rail is the purpose.')
    })

    it('the recommendation box adds no second mark after a lead that ends in one, and none when there is no rest', async () => {
      const brief = { ...prRow().presentation.decision!.brief!, recommendation: 'Needs a fix?' }
      show([withDecision({ brief })])
      await screen.findByText('DO THIS')
      expect((document.querySelector('[data-rec-box] strong') as HTMLElement).textContent).toBe('Needs a fix?')
      cleanup()
      forgetReads()
      const lone = { ...prRow().presentation.decision!.brief!, recommendation: 'Needs a fix.' }
      show([withDecision({ brief: lone })])
      await screen.findByText('DO THIS')
      expect((document.querySelector('[data-rec-box] strong') as HTMLElement).textContent).toBe('Needs a fix')
    })

    it('a lowercase question whose headline has the same words is not printed again under THE THREAD’S QUESTION', async () => {
      const row = withDecision({ question: 'is pr 2594 ready to merge?' })
      delete row.presentation.decision!.brief
      show([row])
      await screen.findByText('DO THIS')
      expect(document.querySelector('[data-thread-question]')).toBeNull()
    })

    it('a card whose row has no thread prints no THE THREAD’S QUESTION, and one with a threadAsk still does', async () => {
      const LONG = ['PR 2594 conflicts with develop in one file.', 'Option "Release the hold": the Fix rebases onto develop.', 'Option "Keep holding": the PR stays conflicting.'].join('\n')
      const idle = { kind: 'idle', facts: {}, t3: 'ok' } as unknown as RowState
      const asked = (extra: Record<string, unknown> = {}): AttentionRow => {
        const row = withDecision({ question: LONG, ...extra }, { state: idle })
        delete row.presentation.decision!.brief
        return row
      }
      show([asked()])
      await screen.findByText('DO THIS')
      expect(document.querySelector('[data-thread-question]')).toBeNull()
      cleanup()
      forgetReads()
      show([asked({ threadAsk: LONG })])
      await screen.findByText('THE THREAD’S QUESTION')
    })

    it('a failed start prints no THE THREAD’S QUESTION, though its row links a thread (docketship#235)', async () => {
      const failed = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'failed', why: 'not-listed' } } as unknown as RowState
      const LONG = ['The start failed (T3 did not list the new thread in time). Try again?', 'Automation could not launch the thread, so the story sits still until someone retries or clears it.'].join('\n')
      const row = withDecision({ question: LONG, threadAsk: LONG }, { state: failed })
      delete row.presentation.decision!.brief
      show([row])
      await screen.findByText('DO THIS')
      expect(document.querySelector('[data-thread-question]')).toBeNull()
    })

    it('a drafted recommendation whose lead names an option marks that option as Claude’s pick and keeps the drafted label', async () => {
      const brief = { ...prRow().presentation.decision!.brief!, recommendation: '' }
      show([withDecision({ brief, recommendation: 'Needs a fix. The rail is out of date after a chat turn.', recommendationDrafted: 'drafted from the thread and PR' })])
      await screen.findByText('DO THIS')
      expect(screen.getAllByText("CLAUDE'S PICK")).toHaveLength(1)
      const box = document.querySelector('[data-drafted-rec]') as HTMLElement
      expect(box.textContent).toContain('drafted from the thread and PR')
      expect(box.hasAttribute('data-no-pick')).toBe(false)
      const marked = document.querySelector('[data-pick]')!.closest('[data-v2-choice]') as HTMLElement
      expect(marked.textContent).toContain('Needs a fix')
      // docketship#272: the pick is the pre-selected radio, where docketship#207 marked a button.
      expect(marked.getAttribute('aria-checked')).toBe('true')
    })

    it('a card names the reader as "you" in its why, recommendation and option labels', async () => {
      const row = withDecision({
        why: "It is the owner's call.",
        brief: { ...prRow().presentation.decision!.brief!, what: 'The owner must pick a branch for PR 2594.', recommendation: 'Needs a fix. The owner asked for it.' },
      })
      show([row])
      await screen.findByText('You must pick a branch for PR 2594.')
      const text = (await screen.findByTestId('v2-needs-card')).textContent ?? ''
      expect(text).toContain('It is your call.')
      expect(text).toContain('You asked for it.')
      expect(text).not.toMatch(/the owner/i)
    })
  })

  it('Why it\'s yours renders above Do this', async () => {
    show([prRow()])
    await screen.findByText('DO THIS')
    const why = document.querySelector('[data-region="why"]')!
    const doThis = document.querySelector('[data-region="do"]')!
    expect(why).not.toBeNull()
    expect(before(why, doThis)).toBe(true)
  })
})
