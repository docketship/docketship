// @vitest-environment jsdom
// usePickerPage (story #315): rows in from the stream, one generic action out, the response row back into state.
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActResponse, PageApi, RowsEvent } from '../../src/page/page-state.js'
import type { ProvidersPayload } from '../../src/page/provider-pref.js'
import { usePickerPage } from '../../src/page/use-picker-page.js'
import type { PageRow, PageRowsPayload } from '../../src/core/page-rows-types.js'
import { makeHealth, makeRow } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'

const working = { kind: 'busy' as const, work: { kind: 'working' as const, thread: { threadId: 't' }, lastActivityAt: 't' }, facts: { kind: 'ready' as const } }

const providersPayload: ProvidersPayload = {
  providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'sonnet-5', label: 'sonnet-5' }] }],
  runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
  defaults: { modelSelection: { instanceId: 'claudeAgent', model: 'sonnet-5' }, runtimeMode: 'approval-required' },
}

const ok = (status: 200 | 202 = 200, result: unknown = null): ActResponse => ({ ok: true, status, result })

interface Fake extends PageApi {
  emit(event: RowsEvent): void
}

function fakeApi(over: Partial<PageApi> = {}): Fake {
  let handler: (event: RowsEvent) => void = () => undefined
  const api: PageApi = {
    loadRows: vi.fn(async () => ({ rows: [makeRow({ n: 1 })], health: makeHealth() })),
    connectRows: vi.fn((onEvent) => {
      handler = onEvent
      return vi.fn()
    }),
    act: vi.fn(async () => ok()),
    refresh: vi.fn(async () => undefined),
    fixError: vi.fn(async () => ({ threadId: 't-fix' })),
    loadProviders: vi.fn(async () => providersPayload),
    loadPrefs: vi.fn(async () => ({})),
    savePref: vi.fn(async () => undefined),
    syncTheme: vi.fn(async () => ({ threadId: 't-theme' })),
    themeReportedAt: vi.fn(async () => null),
    ...over,
  }
  return Object.assign(api, { emit: (event: RowsEvent) => handler(event) })
}

function mount(rows: PageRow[], api: PageApi) {
  const initial: PageRowsPayload = { rows, health: makeHealth() }
  const storage = memoryStorage()
  return renderHook(() => usePickerPage(initial, api, { now: () => '2026-10-09T12:00:00.000Z', storage, selectionStorage: storage }))
}

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))))

const key = (event: string) => act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: event })))

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
})

describe('rows in', () => {
  it('derives the initial view from the rows and opens the stream on mount', () => {
    const api = fakeApi()
    const hook = mount([makeRow({ n: 1 }), makeRow({ n: 2 })], api)
    cleanup = hook.unmount
    expect(hook.result.current.view.mode).toBe('single')
    expect(hook.result.current.view.selectedKey).toBe('story:o/r#1')
    expect(api.connectRows).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), expect.any(Function))
  })

  it('closes the stream on unmount', () => {
    const unsubscribe = vi.fn()
    const api = fakeApi({ connectRows: vi.fn(() => unsubscribe) })
    const hook = mount([makeRow()], api)
    hook.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('a snapshot replaces every row, then a diff upserts and removes', () => {
    const api = fakeApi()
    const hook = mount([makeRow({ n: 1 })], api)
    cleanup = hook.unmount
    act(() => api.emit({ type: 'snapshot', payload: { rows: [makeRow({ n: 7 }), makeRow({ n: 8 })], health: makeHealth() } }))
    expect(hook.result.current.view.rows.map((r) => r.key)).toEqual(['story:o/r#7', 'story:o/r#8'])
    act(() => api.emit({ type: 'diff', diff: { upsert: [makeRow({ n: 9 }), makeRow({ n: 8, state: working })], remove: ['story:o/r#7'], health: makeHealth({ asOf: 'later' }) } }))
    expect(hook.result.current.view.rows.map((r) => r.key)).toEqual(['story:o/r#9', 'story:o/r#8'])
    expect(hook.result.current.view.rows.find((r) => r.key === 'story:o/r#8')?.presentation.section).toBe('running')
    expect(hook.result.current.view.health.asOf).toBe('later')
  })

  it('summarises the projects from the rows', () => {
    const hook = mount([makeRow({ n: 1, over: { project: '/a' } }), makeRow({ n: 2, over: { project: '/b' } })], fakeApi())
    cleanup = hook.unmount
    expect(hook.result.current.view.projects.map((p) => [p.project, p.ready])).toEqual([['/a', 1], ['/b', 1]])
  })

  it('refresh asks the bridge to rescan, then loads the rows as a snapshot', async () => {
    const api = fakeApi({ loadRows: vi.fn(async () => ({ rows: [makeRow({ n: 3 })], health: makeHealth() })) })
    const hook = mount([makeRow({ n: 1 })], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.refresh())
    expect(api.refresh).toHaveBeenCalledTimes(1)
    expect(hook.result.current.view.rows.map((r) => r.key)).toEqual(['story:o/r#3'])
  })
})

describe('one generic action out', () => {
  it('posts the row key, the op and the args', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi()
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'snooze', { until: '2026-10-12T09:00:00-04:00' }))
    expect(api.act).toHaveBeenCalledWith('story:o/r#1', 'snooze', { until: '2026-10-12T09:00:00-04:00' })
  })

  // #363: Merge and Merge now send the head the row showed, so `gh pr merge` cannot merge a head the page never displayed.
  // #3194: and the state its card showed, so the hub can refuse a press from a card rendered before the PR gained a hold.
  it.each(['merge', 'merge-now'] as const)('%s on a PR row sends the head sha and the state the row showed', async (op) => {
    const row = makeRow({ n: 8, kind: 'pr', over: { headSha: 'sha8' } })
    const api = fakeApi()
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, op))
    expect(api.act).toHaveBeenCalledWith('pr:o/r#8', op, { headSha: 'sha8', shownState: row.state.facts.kind })
  })

  it('sends no head sha for Merge on a row that carries none, or for any other op', async () => {
    const bare = makeRow({ n: 8, kind: 'pr' })
    const shown = makeRow({ n: 9, kind: 'pr', over: { headSha: 'sha9' } })
    const api = fakeApi()
    const hook = mount([bare, shown], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(bare, 'merge'))
    await act(() => hook.result.current.act(shown, 'mark-reviewed'))
    expect(api.act).toHaveBeenNthCalledWith(1, 'pr:o/r#8', 'merge', { shownState: bare.state.facts.kind })
    expect(api.act).toHaveBeenNthCalledWith(2, 'pr:o/r#9', 'mark-reviewed', undefined)
  })

  it('names the thread of a 202 in a notice and leaves the row to the stream', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi({ act: vi.fn(async () => ok(202, { threadId: 't-1' })) })
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    expect(hook.result.current.view.rows[0]?.presentation.section).toBe('ready')
    expect(hook.result.current.view.error).toBeNull()
    expect(hook.result.current.notice).toBe('Started "Row 1"')
  })

  it('names the queue and the running count in the notice of a queued Start (docketship#537)', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi({ act: vi.fn(async () => ok(202, { queued: true, running: 4 })) })
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    expect(hook.result.current.notice).toBe('Queued "Row 1" (4 running)')
  })

  it('says the branch is updating, not merged, after a Merge press on a PR behind its base (docketship#5139)', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi({ act: vi.fn(async () => ok(200, { updating: true })) })
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'merge'))
    expect(hook.result.current.notice).toBe('Updating the branch of "Row 1"; it merges when its checks pass')
  })

  it('shows the reason of a 409 and leaves the row to the stream', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi({ act: vi.fn(async () => ({ ok: false as const, status: 409, message: 'a thread is already working on this' })) })
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    expect(hook.result.current.view.rows[0]?.presentation.section).toBe('ready')
    expect(hook.result.current.view.error).toBe('a thread is already working on this')
  })

  it('shows the error text of a 502 and leaves the row to the stream', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi({ act: vi.fn(async () => ({ ok: false as const, status: 502, message: 'T3 rejected the start' })) })
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    expect(hook.result.current.view.error).toBe('T3 rejected the start')
    expect(hook.result.current.view.rows[0]?.presentation.section).toBe('ready')
  })

  it('a refusal keeps the old row and shows the message', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi({ act: vi.fn(async () => ({ ok: false as const, status: 400, message: 'text: required' })) })
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'answer-with-text', { text: '' }))
    expect(hook.result.current.view.error).toBe('text: required')
    expect(hook.result.current.view.rows[0]?.presentation.section).toBe('ready')
  })

  it('a network failure shows its message and clears the in-flight mark', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi({ act: vi.fn(async () => Promise.reject(new Error('offline'))) })
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    expect(hook.result.current.view.error).toBe('offline')
    expect(hook.result.current.inFlight.size).toBe(0)
  })

  it('resolves true once the bridge accepted the action, false after showing a refusal', async () => {
    const row = makeRow({ n: 1 })
    const accepted = fakeApi()
    const hook = mount([row], accepted)
    cleanup = hook.unmount
    let sent: boolean | undefined
    await act(async () => void (sent = await hook.result.current.act(row, 'accept-item', { itemText: 'x' })))
    expect(sent).toBe(true)
    const refused = fakeApi({ act: vi.fn(async () => ({ ok: false as const, status: 409, message: 'no', row: null })) })
    const second = mount([row], refused)
    await act(async () => void (sent = await second.result.current.act(row, 'accept-item', { itemText: 'x' })))
    expect(sent).toBe(false)
    second.unmount()
  })
})

describe('in flight', () => {
  function deferred() {
    let resolve: (value: ActResponse) => void = () => undefined
    const promise = new Promise<ActResponse>((r) => (resolve = r))
    return { promise, resolve }
  }

  it('marks the row only while its own request is open', async () => {
    const row = makeRow({ n: 1 })
    const other = makeRow({ n: 2 })
    const d = deferred()
    const api = fakeApi({ act: vi.fn(() => d.promise) })
    const hook = mount([row, other], api)
    cleanup = hook.unmount
    let done: Promise<boolean> | undefined
    act(() => void (done = hook.result.current.act(row, 'start')))
    expect([...hook.result.current.inFlight]).toEqual(['story:o/r#1'])
    await act(async () => {
      d.resolve(ok(202, { threadId: 't' }))
      await done
    })
    expect(hook.result.current.inFlight.size).toBe(0)
  })

  it('sends one request for two clicks on the same row in one tick, and one per row for different rows', async () => {
    const row = makeRow({ n: 1 })
    const other = makeRow({ n: 2 })
    const d = deferred()
    const api = fakeApi({ act: vi.fn(() => d.promise) })
    const hook = mount([row, other], api)
    cleanup = hook.unmount
    let pending: Promise<boolean>[] = []
    act(() => {
      pending = [hook.result.current.act(row, 'start'), hook.result.current.act(row, 'start'), hook.result.current.act(other, 'start')]
    })
    expect(api.act).toHaveBeenCalledTimes(2)
    await act(async () => {
      d.resolve(ok())
      await Promise.all(pending)
    })
  })
})

describe('a second launch press before the stream shows the first (error c174acd7)', () => {
  const accepted = () => fakeApi({ act: vi.fn(async () => ok(202, { threadId: 't-1' })) })

  it('sends no second Start while the row still reads Ready, and shows no error', async () => {
    const row = makeRow({ n: 1 })
    const api = accepted()
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    expect(await act(() => hook.result.current.act(row, 'start'))).toBe(false)
    expect(api.act).toHaveBeenCalledTimes(1)
    expect(hook.result.current.view.error).toBeNull()
  })

  it('sends a Start again once the stream has moved the row out of its section and it returns', async () => {
    const row = makeRow({ n: 1 })
    const api = accepted()
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    act(() => api.emit({ type: 'diff', diff: { upsert: [makeRow({ n: 1, state: working })], remove: [], health: makeHealth() } }))
    expect(hook.result.current.view.acts[row.key]).toBeUndefined()
    await act(() => hook.result.current.act(row, 'start'))
    expect(api.act).toHaveBeenCalledTimes(2)
  })

  it('sends a Start again after 10 s when the row never left its section', async () => {
    const row = makeRow({ n: 1 })
    const api = accepted()
    let now = '2026-10-09T12:00:00.000Z'
    const storage = memoryStorage()
    const hook = renderHook(() => usePickerPage({ rows: [row], health: makeHealth() }, api, { now: () => now, storage, selectionStorage: storage }))
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    now = '2026-10-09T12:00:11.000Z'
    await act(() => hook.result.current.act(row, 'start'))
    expect(api.act).toHaveBeenCalledTimes(2)
  })

  it('holds only the pressed op: a Snooze on the same row still posts', async () => {
    const row = makeRow({ n: 1 })
    const api = accepted()
    const hook = mount([row], api)
    cleanup = hook.unmount
    await act(() => hook.result.current.act(row, 'start'))
    await act(() => hook.result.current.act(row, 'snooze'))
    expect(api.act).toHaveBeenCalledTimes(2)
  })
})

describe('launch ops carry the saved model and runtime', () => {
  async function withProviders(row: PageRow, api: Fake) {
    const hook = mount([row], api)
    cleanup = hook.unmount
    await flush()
    return hook
  }

  it('adds the saved overrides to a launch op and to nothing else', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi()
    const hook = await withProviders(row, api)
    act(() => hook.result.current.setModelSelection({ instanceId: 'claudeAgent', model: 'sonnet-5' }))
    await act(() => hook.result.current.act(row, 'start'))
    expect(api.act).toHaveBeenLastCalledWith('story:o/r#1', 'start', {
      modelSelection: { instanceId: 'claudeAgent', model: 'sonnet-5' },
      runtimeMode: 'approval-required',
    })
    await act(() => hook.result.current.act(row, 'answer-with-text', { text: 'hi' }))
    expect(api.act).toHaveBeenLastCalledWith('story:o/r#1', 'answer-with-text', {
      text: 'hi',
      modelSelection: { instanceId: 'claudeAgent', model: 'sonnet-5' },
      runtimeMode: 'approval-required',
    })
    await act(() => hook.result.current.act(row, 'open'))
    expect(api.act).toHaveBeenLastCalledWith('story:o/r#1', 'open', undefined)
  })

  it('fetches the providers of the first project in view', async () => {
    const api = fakeApi()
    await withProviders(makeRow({ over: { project: '/work/alpha' } }), api)
    expect(api.loadProviders).toHaveBeenCalledWith('/work/alpha')
  })
})

describe('keyboard follows the row actions', () => {
  it('Enter acts on the start action of the selected row', async () => {
    const api = fakeApi()
    const hook = mount([makeRow({ n: 1 }), makeRow({ n: 2 })], api)
    cleanup = hook.unmount
    key('ArrowDown')
    expect(hook.result.current.view.selectedKey).toBe('story:o/r#2')
    key('Enter')
    expect(api.act).toHaveBeenCalledWith('story:o/r#2', 'start', undefined)
  })

  it('Enter does nothing on a row without a start action', () => {
    const api = fakeApi()
    const hook = mount([makeRow({ n: 1, state: working })], api)
    cleanup = hook.unmount
    key('Enter')
    expect(api.act).not.toHaveBeenCalled()
  })

  it('S opens the snooze menu on a row that offers snooze, and unsnoozes a snoozed row at once', () => {
    const api = fakeApi()
    const hook = mount([makeRow({ n: 1 }), makeRow({ n: 2, annotations: { snoozed: { until: null } } })], api)
    cleanup = hook.unmount
    key('s')
    expect(hook.result.current.snoozeMenu).toEqual({ key: 'story:o/r#1', picking: false })
    act(() => hook.result.current.closeSnoozeMenu())
    key('ArrowDown')
    key('s')
    expect(api.act).toHaveBeenCalledWith('story:o/r#2', 'unsnooze', undefined)
  })

  it('a snooze menu choice posts an until time and closes the menu', async () => {
    const row = makeRow({ n: 1 })
    const api = fakeApi()
    const hook = mount([row], api)
    cleanup = hook.unmount
    act(() => hook.result.current.openSnoozeMenu(row.key))
    await act(() => hook.result.current.snoozeChoice(row, 1))
    expect(api.act).toHaveBeenCalledWith('story:o/r#1', 'snooze', { until: expect.any(String) })
    expect(hook.result.current.snoozeMenu).toBeNull()
  })

  it('R refreshes', async () => {
    const api = fakeApi()
    const hook = mount([makeRow()], api)
    cleanup = hook.unmount
    key('r')
    await flush()
    expect(api.refresh).toHaveBeenCalledTimes(1)
  })
})
