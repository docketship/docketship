// @vitest-environment jsdom
// The /v2 Rows expand panel (mockups reqts/mockups/v2-subpages/rows-expand*.html, 2026-12-02): a row click opens its panel in place, and each op's box sends through the page hook.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRow } from '../../src/core/page-rows-types.js'
import type { Action, ActionOp, Presentation, RowState } from '../../src/core/model.js'
import type { PageApi, RowsEvent } from '../../src/page/page-state.js'
import { RowsV2 } from '../../src/page/v2/rows-v2.js'
import { makeHealth, makeRow, needs } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import './../helpers/test-owner.js'

vi.mock('../../src/page/api.js', () => ({
  fetchRowLog: vi.fn(async () => 'log line one\nlog line two'),
  fetchRowFiles: vi.fn(async () => ['src/a.ts', 'src/b.ts']),
}))

// The components project runs with isolate: false (#2495, #5257): drop the module cache so the next file in the worker imports its own api.js, not this mock.
afterAll(() => {
  vi.resetModules()
})

// The Path read goes in through RowsV2's loadStoryPath prop: a module mock does not hold once another file in the shared worker has loaded
// story-lifecycle-api for real.
const pathLoad = vi.fn(async (_key: string): Promise<never> => { throw new Error('404') })

const NOW = '2026-12-01T12:00:00.000Z'
const ago = (days: number): string => new Date(Date.parse(NOW) - days * 86_400_000).toISOString()
const withActions = (row: PageRow, ops: ActionOp[], over: Partial<Presentation> = {}): PageRow => ({ ...row, presentation: { ...row.presentation, actions: ops.map((op) => ({ op })), ...over } })
const dated = { filedAt: ago(3), updatedAt: ago(3), threadUrl: 'https://t3.example.test/1' }

const answerRow = withActions(makeRow({ n: 11, state: needs('answer'), over: { title: 'answer card', questions: ['Which six groups move?', 'Does a route change?'], why: 'The spec repeats ten patterns', labels: ['hub'], ...dated } }), ['answer-with-text', 'open', 'thread-on-this', 'snooze'])
const prRow = withActions(makeRow({ n: 12, kind: 'pr', state: needs('review'), over: { title: 'pr card', reviewScreenshotUrl: 'https://shots.example.test/12.png', ...dated } }), ['reply', 'open-pr', 'thread-on-this'])
const bindRow = withActions(makeRow({ n: 13, state: needs('answer'), over: { title: 'bind card', ...dated, threadUrl: null } }), ['bind', 'thread-on-this', 'snooze'])
const closed: RowState = { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [{ text: 'Trial reads one team', referencePath: null }, { text: 'Limits live in the README', referencePath: null }] }, t3: 'ok' }
const acceptRow = withActions(makeRow({ n: 14, state: closed, over: { title: 'accept card', ...dated } }), ['accept-item', 'file-follow-up', 'thread-on-this'], { section: 'needs-you', need: 'accept', label: 'Review' })
const verifyState: RowState = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'd', verify: { why: 'failed', cmd: 'pnpm vitest run a.test.ts', headSha: '58b1950abcdef', tail: 'AssertionError: expected 2 to equal 1', sentAt: '2026-12-01T07:44:00.000Z' } }, t3: 'ok' }
const verifyRow = withActions(makeRow({ n: 15, state: verifyState, over: { title: 'verify card', ...dated } }), ['answer-with-text', 'open'])
const ROWS = [answerRow, prRow, bindRow, acceptRow, verifyRow]

type ActFn = PageApi['act']

// The rows stream's handler of the page under test: a test pushes a snapshot through it, as the hub would.
let emit: ((event: RowsEvent) => void) | null = null

function mount(rows: PageRow[] = ROWS, act?: ActFn, ackStorage?: ReturnType<typeof memoryStorage>) {
  const health = makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString() })
  const api = {
    loadRows: vi.fn(async () => ({ rows, health })),
    connectRows: vi.fn((onEvent: (event: RowsEvent) => void) => {
      emit = onEvent
      return () => undefined
    }),
    act: vi.fn(act ?? (async () => ({ ok: true as const, status: 200, result: null }))),
    refresh: vi.fn(async () => undefined),
    loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: ['auto'], defaults: { modelSelection: null, runtimeMode: 'auto' } })),
    loadPrefs: vi.fn(async () => ({})),
    savePref: vi.fn(async () => undefined),
  } as unknown as PageApi
  const acks = Object.fromEntries(rows.map((r) => [`${r.project}:${r.key}`, r.presentation.need === undefined ? r.presentation.section : `needs-you:${r.presentation.need}`]))
  const view = render(
    <RowsV2
      initial={{ rows, health }}
      api={api}
      askWhy={vi.fn(async () => ({ threadId: 't' }))}
      now={() => NOW}
      storage={ackStorage ?? memoryStorage({ 'picker:acks': JSON.stringify(acks), 'picker:ack-projects': JSON.stringify(['/p']) })}
      selectionStorage={memoryStorage()}
      themeStorage={memoryStorage()}
      autostart={{ load: vi.fn(async () => ({ paused: false, startsThisHour: 0, perHour: 5, running: 0, ready: 0 })), setPaused: vi.fn(async () => undefined) }}
      loadStoryPath={pathLoad}
    />,
  )
  return { api, ...view }
}

const rowOf = (title: string): HTMLElement => screen.getAllByTestId('v2-row').find((r) => r.textContent?.includes(title)) as HTMLElement
const open = (title: string): HTMLElement => {
  fireEvent.click(within(rowOf(title)).getByTestId('v2-row-title'))
  return rowOf(title).nextElementSibling as HTMLElement
}
const actCalls = (api: PageApi): unknown[][] => vi.mocked(api.act).mock.calls

beforeEach(() => {
  history.replaceState(null, '', '/v2/rows')
})
afterEach(cleanup)

describe('RowsV2 expand toggle', () => {
  it('opens the panel in place on a row click, and closes it on the next click', () => {
    const { api } = mount()
    expect(screen.queryByTestId('v2-expand')).toBeNull()
    fireEvent.click(within(rowOf('answer card')).getByTestId('v2-row-title'))
    expect(within(rowOf('answer card')).getByTestId('v2-row-toggle').getAttribute('aria-expanded')).toBe('true')
    expect(rowOf('answer card').nextElementSibling).toBe(screen.getByTestId('v2-expand'))
    fireEvent.click(within(rowOf('answer card')).getByTestId('v2-row-title'))
    expect(screen.queryByTestId('v2-expand')).toBeNull()
    expect(actCalls(api)).toHaveLength(0)
  })

  it('closes every open panel on Escape', () => {
    mount()
    open('answer card')
    open('pr card')
    expect(screen.getAllByTestId('v2-expand')).toHaveLength(2)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('v2-expand')).toBeNull()
  })

  it('does not toggle on a button inside the row', async () => {
    const { api } = mount()
    fireEvent.click(within(rowOf('answer card')).getByRole('button', { name: 'Discuss' }))
    expect(screen.queryByTestId('v2-expand')).toBeNull()
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[1]).toBe('thread-on-this')
  })

  it('does not toggle on a click inside the panel', () => {
    mount()
    const panel = open('answer card')
    fireEvent.click(within(panel).getByText('Which six groups move?'))
    expect(screen.getByTestId('v2-expand')).toBeTruthy()
  })
})

describe('RowsV2 expand answer box', () => {
  it('shows the ask, the questions, the context and the row log', async () => {
    mount()
    const panel = open('answer card')
    expect(within(panel).getByText('Which six groups move?')).toBeTruthy()
    expect(within(panel).getByText('The spec repeats ten patterns')).toBeTruthy()
    expect(within(panel).getByText('hub')).toBeTruthy()
    expect(within(panel).getByRole('textbox', { name: 'Your answer' })).toBeTruthy()
  })

  it('sends the typed text through the hook and clears the box', async () => {
    const { api } = mount()
    const panel = open('answer card')
    const box = within(panel).getByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement
    expect((within(panel).getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(box, { target: { value: '  Move the six.  ' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[0]).toBe(answerRow.key)
    expect(actCalls(api)[0]?.[1]).toBe('answer-with-text')
    expect(actCalls(api)[0]?.[2]).toMatchObject({ text: 'Move the six.' })
    await waitFor(() => expect(box.value).toBe(''))
  })

  it('also sends on Cmd+Enter', async () => {
    const { api } = mount()
    const panel = open('answer card')
    const box = within(panel).getByRole('textbox', { name: 'Your answer' })
    fireEvent.change(box, { target: { value: 'go' } })
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[2]).toMatchObject({ text: 'go' })
  })

  it('shows a spinner while the send runs, then Done', async () => {
    let release: () => void = () => undefined
    const { api } = mount(ROWS, () => new Promise((resolve) => { release = () => resolve({ ok: true, status: 200, result: null }) }))
    const panel = open('answer card')
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Your answer' }), { target: { value: 'go' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(within(panel).getByRole('button', { name: 'Send' }).getAttribute('aria-busy')).toBe('true'))
    expect(panel.querySelector('.v2-spin')).not.toBeNull()
    release()
    await waitFor(() => expect(panel.textContent).toContain('Done'))
    expect(api.act).toHaveBeenCalledTimes(1)
  })

  it('keeps the text and shows the error in red when the hub refuses', async () => {
    mount(ROWS, async () => ({ ok: false as const, status: 400, message: 'the thread is gone' }))
    const panel = open('answer card')
    const box = within(panel).getByRole('textbox', { name: 'Your answer' }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'go' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(panel.querySelector('.v2-err')).not.toBeNull())
    expect(box.value).toBe('go')
  })
})

describe('RowsV2 expand verify failure', () => {
  it('prints the command, the head and the output tail above the answer box', () => {
    mount()
    const panel = open('verify card')
    const block = within(panel).getByTestId('verify-failure')
    expect(block.textContent).toContain('pnpm vitest run a.test.ts')
    expect(block.textContent).toContain('head 58b1950')
    expect(block.querySelector('pre')?.textContent).toBe('AssertionError: expected 2 to equal 1')
    expect(block.textContent).toContain('The thread did not settle.')
    expect(within(panel).getByRole('textbox', { name: 'Your answer' })).toBeTruthy()
  })
})

describe('RowsV2 expand PR row', () => {
  it('sends a reply', async () => {
    const { api } = mount()
    const panel = open('pr card')
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Your reply' }), { target: { value: 'looks right' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[1]).toBe('reply')
    expect(actCalls(api)[0]?.[2]).toMatchObject({ text: 'looks right' })
  })

  it('sends a comment on one line with the file, line and side', async () => {
    const { api } = mount()
    const panel = open('pr card')
    fireEvent.change(within(panel).getByRole('combobox', { name: 'File' }), { target: { value: 'src/a.ts' } })
    fireEvent.change(within(panel).getByRole('spinbutton', { name: 'Line' }), { target: { value: '42' } })
    const side = within(panel).getByRole('combobox', { name: 'Side' })
    fireEvent.change(side, { target: { value: 'LEFT' } })
    const comment = within(panel).getByRole('textbox', { name: 'Comment on a line' })
    fireEvent.change(comment, { target: { value: 'why this?' } })
    fireEvent.keyDown(comment, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[1]).toBe('comment-line')
    expect(actCalls(api)[0]?.[2]).toEqual({ path: 'src/a.ts', line: 42, side: 'LEFT', text: 'why this?' })
  })

  it('hides the line comment form on a row that is not a PR, even with a reply action', () => {
    const storyReply = withActions(makeRow({ n: 16, state: needs('answer'), over: { title: 'story reply card', ...dated } }), ['reply', 'thread-on-this'])
    mount([storyReply])
    const panel = open('story reply card')
    expect(within(panel).queryByRole('textbox', { name: 'Comment on a line' })).toBeNull()
  })

  it('hides the line comment form on a PR row with no reply action (no live thread)', () => {
    const noThread = withActions(makeRow({ n: 17, kind: 'pr', state: needs('review'), over: { title: 'pr no thread', ...dated, threadUrl: null } }), ['open-pr'])
    mount([noThread])
    const panel = open('pr no thread')
    expect(within(panel).queryByRole('textbox', { name: 'Comment on a line' })).toBeNull()
  })

  it('shows the review screenshot', () => {
    mount()
    const panel = open('pr card')
    expect(within(panel).getByAltText('review screenshot').getAttribute('src')).toBe('https://shots.example.test/12.png')
  })
})

describe('RowsV2 expand bind and accept boxes', () => {
  it('binds the typed thread id', async () => {
    const { api } = mount()
    const panel = open('bind card')
    fireEvent.change(within(panel).getByRole('textbox', { name: 'T3 thread id' }), { target: { value: ' abc-123 ' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Bind thread' }))
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[1]).toBe('bind')
    expect(actCalls(api)[0]?.[2]).toMatchObject({ threadId: 'abc-123' })
  })

  it('accepts one review item and files a follow-up for another', async () => {
    const { api } = mount()
    const panel = open('accept card')
    fireEvent.click(within(panel).getAllByRole('button', { name: 'Accept' })[0] as HTMLElement)
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[1]).toBe('accept-item')
    expect(actCalls(api)[0]?.[2]).toMatchObject({ itemText: 'Trial reads one team' })
    const second = within(panel).getAllByRole('textbox', { name: 'Follow-up' })[1] as HTMLElement
    fireEvent.change(second, { target: { value: 'name the limits in the type' } })
    fireEvent.keyDown(second, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(actCalls(api)).toHaveLength(2))
    expect(actCalls(api)[1]?.[1]).toBe('file-follow-up')
    expect(actCalls(api)[1]?.[2]).toMatchObject({ itemText: 'Limits live in the README', text: 'name the limits in the type' })
  })
})

describe('RowsV2 expand Actions column', () => {
  it('lists the row actions in the groups of the mockup, and Open lives there', () => {
    mount()
    const panel = open('answer card')
    const side = within(panel).getByRole('group', { name: 'Actions' })
    for (const caption of ['Thread', 'Manage']) expect(within(side).getByText(caption)).toBeTruthy()
    expect(within(side).getByRole('link', { name: 'Open thread' }).getAttribute('href')).toBe('https://t3.example.test/1')
    expect(within(side).getByRole('button', { name: 'Discuss' })).toBeTruthy()
    expect(within(side).queryByText('Your answer')).toBeNull()
  })

  it('posts an action pressed in the column', async () => {
    const { api } = mount()
    const panel = open('answer card')
    fireEvent.click(within(within(panel).getByRole('group', { name: 'Actions' })).getByRole('button', { name: 'Discuss' }))
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[1]).toBe('thread-on-this')
  })

  it('snoozes from the column', async () => {
    const { api } = mount()
    const panel = open('answer card')
    const side = within(panel).getByRole('group', { name: 'Actions' })
    fireEvent.click(within(side).getByRole('button', { name: 'Snooze' }))
    fireEvent.click(within(side).getByRole('button', { name: 'Until tomorrow' }))
    await waitFor(() => expect(actCalls(api)).toHaveLength(1))
    expect(actCalls(api)[0]?.[1]).toBe('snooze')
  })
})

describe('RowsV2 menu text items', () => {
  it('open the panel instead of linking to the current Rows page', () => {
    mount()
    fireEvent.click(within(rowOf('pr card')).getByRole('button', { name: 'More actions' }))
    const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: /Reply/ })
    expect(item.getAttribute('href')).toBeNull()
    expect(item.textContent).not.toContain('current Rows page')
    fireEvent.click(item)
    expect(screen.getByTestId('v2-expand')).toBeTruthy()
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('RowsV2 expand carried lessons', () => {
  const lessonRow = (): PageRow => ({
    ...answerRow,
    carriedLessons: {
      thisThread: true,
      lessons: [
        { id: 'L-12', title: 'Run the check on the head SHA', helped: 7, harmed: 0, state: 'active', fetchedAt: '2026-12-01T09:02:00.000Z' },
        { id: 'L-31', title: 'Name the exact ref in a reset', helped: 1, harmed: 1, state: 'proposed', fetchedAt: null },
      ],
    },
  })

  it('lists the lessons the brief carried with their counters and tags, in the panel main column', () => {
    mount([lessonRow()])
    const panel = open('answer card')
    const block = within(panel).getByTestId('v2-ex-lessons')
    expect(within(block).getByText(/Lessons carried by this brief \(2\)/)).toBeTruthy()
    expect(within(block).getByText('Run the check on the head SHA')).toBeTruthy()
    expect(within(block).getByText('+7')).toBeTruthy()
    expect(within(block).getByText('proposed')).toBeTruthy()
    expect(block.closest('.v2-ex-main')).not.toBeNull()
  })

  it('says which lesson the thread fetched and when', () => {
    mount([lessonRow()])
    const block = within(open('answer card')).getByTestId('v2-ex-lessons')
    expect(block.textContent).toMatch(/This thread fetched L-12/)
    expect(block.textContent).not.toMatch(/fetched L-31/)
  })

  it('draws no block for a row whose brief carried nothing', () => {
    mount()
    expect(within(open('answer card')).queryByTestId('v2-ex-lessons')).toBeNull()
  })
})

describe('RowsV2 expand story path', () => {
  const storyRow = (): PageRow => answerRow

  it('offers a Path disclosure on a story row that reads the lifecycle only when opened', async () => {
    const lifecycle = pathLoad
    lifecycle.mockClear()
    mount([storyRow()])
    const panel = open('answer card')
    const toggle = within(panel).getByRole('button', { name: 'Show lifecycle path' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(lifecycle).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await waitFor(() => expect(lifecycle).toHaveBeenCalledWith(answerRow.key))
    expect(await within(panel).findByTestId('v2-ex-path-body')).toBeTruthy()
  })

  it('offers no Show lifecycle path on a PR row', () => {
    mount()
    expect(within(open('pr card')).queryByRole('button', { name: 'Show lifecycle path' })).toBeNull()
  })
})

describe('RowsV2 expand disabled reasons', () => {
  const withReasons = (row: PageRow, reasons: Partial<Record<ActionOp, string>>): PageRow => ({ ...row, presentation: { ...row.presentation, actions: row.presentation.actions.map((a) => (reasons[a.op] === undefined ? a : { ...a, disabled: reasons[a.op] })) } })

  it('prints the reason the Reply and Line comment boxes are off as text under each box', () => {
    mount([withReasons(prRow, { reply: 'No thread is bound to this PR yet.' })])
    const panel = open('pr card')
    expect((within(panel).getByRole('textbox', { name: 'Your reply' }) as HTMLTextAreaElement).disabled).toBe(true)
    // The Line comment box takes its reason from the same Reply action, so it prints it too.
    expect(within(panel).getAllByText('No thread is bound to this PR yet.')).toHaveLength(2)
  })

  it('prints the reason the Bind box is off as text', () => {
    mount([withReasons(bindRow, { bind: 'This row already has a thread.' })])
    const panel = open('bind card')
    expect(within(panel).getByText('This row already has a thread.')).toBeTruthy()
  })
})

// docketship#5458: expanded-row bugs that corrupt review drafts, enable dead controls, promote Close to the primary button and draw a broken link.
const itemsRow = (n: number, title: string, items: Array<{ text: string; referencePath: string | null }>, ops: ActionOp[]): PageRow =>
  withActions(makeRow({ n, state: { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: items }, t3: 'ok' }, over: { title, ...dated } }), ops, { section: 'needs-you', need: 'accept', label: 'Review', primary: 'accept-item' })

describe('RowsV2 expand review items (docketship#5458)', () => {
  const first = { text: 'Trial reads one team', referencePath: null }
  const second = { text: 'Limits live in the README', referencePath: null }

  it('keeps the follow-up draft on item 1 when item 0 leaves the list', async () => {
    const both = itemsRow(30, 'drafts card', [first, second], ['accept-item', 'file-follow-up', 'thread-on-this'])
    const { api } = mount([both])
    const panel = open('drafts card')
    fireEvent.change(within(panel).getAllByRole('textbox', { name: 'Follow-up' })[1] as HTMLElement, { target: { value: 'name the limits in the type' } })
    const health = makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString() })
    const rest = itemsRow(30, 'drafts card', [second], ['accept-item', 'file-follow-up', 'thread-on-this'])
    expect(api.connectRows).toHaveBeenCalled()
    await act(async () => { emit?.({ type: 'snapshot', payload: { rows: [rest], health } }) })
    const boxes = within(rowOf('drafts card').nextElementSibling as HTMLElement).getAllByRole('textbox', { name: 'Follow-up' }) as HTMLTextAreaElement[]
    expect(boxes).toHaveLength(1)
    expect(boxes[0]?.value).toBe('name the limits in the type')
  })

  it('keeps each draft with its item when two items share one text', async () => {
    const twin = { text: 'Same words', referencePath: null }
    const both = itemsRow(31, 'twins card', [twin, twin, second], ['accept-item', 'file-follow-up'])
    const { api } = mount([both])
    const panel = open('twins card')
    fireEvent.change(within(panel).getAllByRole('textbox', { name: 'Follow-up' })[2] as HTMLElement, { target: { value: 'third item draft' } })
    const health = makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString() })
    expect(api.connectRows).toHaveBeenCalled()
    await act(async () => { emit?.({ type: 'snapshot', payload: { rows: [itemsRow(31, 'twins card', [twin, second], ['accept-item', 'file-follow-up'])], health } }) })
    const boxes = within(rowOf('twins card').nextElementSibling as HTMLElement).getAllByRole('textbox', { name: 'Follow-up' }) as HTMLTextAreaElement[]
    expect(boxes.map((b) => b.value)).toEqual(['', 'third item draft'])
  })

  it('turns the follow-up box off, with its reason in text, when the row offers no file-follow-up', () => {
    mount([itemsRow(32, 'no followup card', [first], ['accept-item', 'thread-on-this'])])
    const panel = open('no followup card')
    const box = within(panel).getByRole('textbox', { name: 'Follow-up' }) as HTMLTextAreaElement
    expect(box.disabled).toBe(true)
    expect(panel.textContent).toContain('This row does not offer a follow-up')
    expect((within(panel).getByRole('button', { name: 'Send follow-up' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('leaves the follow-up box on when the row offers file-follow-up', () => {
    mount([itemsRow(33, 'followup card', [first], ['accept-item', 'file-follow-up'])])
    const box = within(open('followup card')).getByRole('textbox', { name: 'Follow-up' }) as HTMLTextAreaElement
    expect(box.disabled).toBe(false)
  })

  it('draws a reference that is not a web URL as code, and a web URL as a link', () => {
    mount([itemsRow(34, 'refs card', [{ text: 'Path item', referencePath: 'src/page/rows.tsx:42' }, { text: 'Link item', referencePath: 'https://github.com/o/r/pull/9' }], ['accept-item', 'file-follow-up'])])
    const panel = open('refs card')
    expect(within(panel).queryByRole('link', { name: 'src/page/rows.tsx:42' })).toBeNull()
    expect(within(panel).getByText('src/page/rows.tsx:42').tagName).toBe('CODE')
    expect(within(panel).getByRole('link', { name: 'https://github.com/o/r/pull/9' }).getAttribute('href')).toBe('https://github.com/o/r/pull/9')
  })
})

describe('RowsV2 expand line comment (docketship#5458)', () => {
  const prWith = (n: number, title: string, actions: Action[]): PageRow => ({ ...makeRow({ n, kind: 'pr', state: needs('review'), over: { title, ...dated } }), presentation: { ...makeRow({ n, kind: 'pr', state: needs('review') }).presentation, actions } })

  it('turns the line comment form off with the reason comment-line carries', () => {
    mount([prWith(40, 'pr gated', [{ op: 'reply' }, { op: 'comment-line', disabled: 'The PR has no changed files yet' }])])
    const panel = open('pr gated')
    expect((within(panel).getByRole('textbox', { name: 'Comment on a line' }) as HTMLTextAreaElement).disabled).toBe(true)
    expect(panel.textContent).toContain('The PR has no changed files yet')
  })

  it('offers the form from comment-line alone, with no reply action', () => {
    mount([prWith(41, 'pr line only', [{ op: 'comment-line' }])])
    expect((within(open('pr line only')).getByRole('textbox', { name: 'Comment on a line' }) as HTMLTextAreaElement).disabled).toBe(false)
  })
})

describe('RowsV2 expand Actions column pill (docketship#5458)', () => {
  const pillOf = (panel: HTMLElement, op: string): boolean => panel.querySelector(`[data-op="${op}"]`)?.classList.contains('v2-pill') ?? false

  it('keeps Close a quiet button on a row whose primary is another op', () => {
    const waiting = withActions(makeRow({ n: 50, state: needs('answer'), over: { title: 'waiting card', ...dated } }), ['close', 'thread-on-this'], { primary: undefined })
    mount([waiting])
    const panel = open('waiting card')
    expect(panel.querySelector('[data-op="close"]')).not.toBeNull()
    expect(pillOf(panel, 'close')).toBe(false)
  })

  it('styles the row primary as the pill, wherever it sits in the column', () => {
    const row = withActions(makeRow({ n: 51, state: needs('answer'), over: { title: 'primary card', ...dated } }), ['open', 'thread-on-this', 'close'], { primary: 'thread-on-this' })
    mount([row])
    const panel = open('primary card')
    expect(pillOf(panel, 'thread-on-this')).toBe(true)
    expect(pillOf(panel, 'close')).toBe(false)
  })
})

describe('RowsV2 expand refusals (docketship#5458)', () => {
  it('shows the hub message in the box that sent, not a canned line, and the page banner stays empty', async () => {
    mount(ROWS, async () => ({ ok: false as const, status: 409, message: 'PR is already merged' }))
    const panel = open('answer card')
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Your answer' }), { target: { value: 'go' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(panel.querySelector('.v2-err')).not.toBeNull())
    expect(panel.querySelector('.v2-err')?.textContent).toBe('PR is already merged')
    expect(screen.queryByText(/The hub refused it/)).toBeNull()
    expect(screen.getAllByText(/PR is already merged/)).toHaveLength(1)
  })
})

describe('RowMenu stacking and Escape (docketship#5466)', () => {
  const more = (title: string): HTMLElement => within(rowOf(title)).getByRole('button', { name: 'More actions' })

  it('gives the ⋯ button the 44x44 px hit class', () => {
    mount()
    expect(more('answer card').classList.contains('v2-hit')).toBe(true)
  })

  it('closes the first row\'s menu when a second row\'s menu opens', () => {
    mount()
    fireEvent.click(more('answer card'))
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    fireEvent.click(more('pr card'))
    const menus = screen.getAllByRole('menu')
    expect(menus).toHaveLength(1)
    expect(rowOf('pr card').contains(menus[0] as HTMLElement)).toBe(true)
    expect(more('answer card').getAttribute('aria-expanded')).toBe('false')
  })

  it('closes the menu on Escape and leaves expanded rows open; a second Escape then collapses them', () => {
    mount()
    open('answer card')
    fireEvent.click(more('pr card'))
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getAllByTestId('v2-expand')).toHaveLength(1)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('v2-expand')).toBeNull()
  })

  it('keeps the menu open on a click inside it and closes it on a click outside', () => {
    mount()
    fireEvent.click(more('answer card'))
    fireEvent.click(screen.getByRole('menu'))
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    fireEvent.click(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('Rows filter Clear and Escape (docketship#5466)', () => {
  const filterBox = (): HTMLInputElement => screen.getByRole('textbox', { name: 'Filter by title or id' }) as HTMLInputElement

  it('shows a Clear button only while the filter holds text, and Clear empties it', () => {
    mount()
    expect(screen.queryByRole('button', { name: 'Clear the filter' })).toBeNull()
    fireEvent.change(filterBox(), { target: { value: 'answr card' } })
    expect(screen.getAllByTestId('v2-row')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Clear the filter' }))
    expect(filterBox().value).toBe('')
    expect(screen.getAllByTestId('v2-row').length).toBeGreaterThan(1)
    expect(screen.queryByRole('button', { name: 'Clear the filter' })).toBeNull()
  })

  it('clears the filter on Escape typed in the box, without collapsing an expanded row', () => {
    mount()
    open('answer card')
    fireEvent.change(filterBox(), { target: { value: 'answr' } })
    fireEvent.keyDown(filterBox(), { key: 'Escape' })
    expect(filterBox().value).toBe('')
    expect(screen.getAllByTestId('v2-expand')).toHaveLength(1)
  })
})

describe('RowsV2 keyboard disclosure (docketship#5474)', () => {
  const toggleOf = (title: string): HTMLElement => within(rowOf(title)).getByTestId('v2-row-toggle')

  it('puts aria-expanded and aria-controls on a button inside the row, and none on the row div', () => {
    mount()
    const row = rowOf('answer card')
    expect(row.hasAttribute('aria-expanded')).toBe(false)
    expect(row.hasAttribute('tabindex')).toBe(false)
    const toggle = toggleOf('answer card')
    expect(toggle.tagName).toBe('BUTTON')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBeTruthy()
    expect(toggle.textContent).toContain('answer card')
  })

  it('a press on the disclosure button expands the panel it controls and a second press collapses it', () => {
    mount()
    const toggle = toggleOf('answer card')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const panel = screen.getByTestId('v2-expand')
    expect(panel.id).toBe(toggle.getAttribute('aria-controls'))
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('v2-expand')).toBeNull()
  })

  it('selects the row when the disclosure button is pressed (page.select re-acks a changed row)', () => {
    const storage = memoryStorage({ 'picker:acks': JSON.stringify({ '/p:story:o/r#11': 'stale-section' }), 'picker:ack-projects': JSON.stringify(['/p']) })
    mount(ROWS, undefined, storage)
    const acked = (): unknown => (JSON.parse(storage.data.get('picker:acks') ?? '{}') as Record<string, unknown>)['/p:story:o/r#11']
    expect(acked()).toBe('stale-section')
    fireEvent.click(toggleOf('answer card'))
    expect(acked()).not.toBe('stale-section')
  })

  it('opens the panel once per press: the button\'s press does not also toggle through the row click', () => {
    mount()
    fireEvent.click(toggleOf('answer card'))
    expect(screen.getAllByTestId('v2-expand')).toHaveLength(1)
  })

  it('opening a text op from the row menu focuses the panel\'s input', async () => {
    mount()
    fireEvent.click(within(rowOf('pr card')).getByRole('button', { name: 'More actions' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Reply/ }))
    const box = await screen.findByLabelText('Your reply')
    await waitFor(() => expect(document.activeElement).toBe(box))
  })

  it('focuses the input again when the panel is already open and the menu item is pressed', async () => {
    mount()
    open('pr card')
    const box = await screen.findByLabelText('Your reply')
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.click(within(rowOf('pr card')).getByRole('button', { name: 'More actions' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Reply/ }))
    await waitFor(() => expect(document.activeElement).toBe(box))
  })
})
