// @vitest-environment jsdom
// docketship#5184: Discuss on a Rows page row with a live thread, pressed through the real hub client. The hub launches nothing and answers the row.
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHubWrites } from '../../../src/page/hub-writes.js'
import type { PageApi } from '../../../src/page/page-state.js'
import { usePickerPage } from '../../../src/page/use-picker-page.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { memoryStorage } from '../../helpers/memory-storage.js'
import { makeHealth, makeRow } from '../../helpers/page-row.js'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const THREAD = 'https://t3.example/thread/dk.live-1'
const asking = makeRow({ state: { kind: 'busy', work: { kind: 'asking', thread: { threadId: 'dk.live-1' }, question: 'Which store?' }, facts: { kind: 'ready' } }, over: { threadUrl: THREAD } })

/** The Rows page's hook with the page's own hub client over a stubbed fetch: the hub answers the press with `answer`. */
function rows(row: PageRow, answer: PageRow) {
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    init?.method === 'POST' ? new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 404 })))
  const hub = createHubWrites({ url: 'https://hub.example', token: 'tok' })
  const api = {
    act: hub.act,
    loadRows: async () => ({ rows: [row], health: makeHealth() }),
    connectRows: () => () => undefined,
    loadProviders: async () => { throw new Error('none') },
    loadPrefs: async () => ({}),
    savePref: async () => undefined,
    themeReportedAt: async () => null,
  } as unknown as PageApi
  const storage = memoryStorage()
  return renderHook(() => usePickerPage({ rows: [row], health: makeHealth() }, api, { now: () => '2026-10-09T12:00:00.000Z', storage, selectionStorage: storage }))
}

describe('Discuss on a Rows page row with a live thread (docketship#5184)', () => {
  it('opens the thread, says so, and holds no launch on the row', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const hook = rows(asking, asking)
    await act(async () => void (await hook.result.current.act(asking, 'discuss')))
    expect(open).toHaveBeenCalledWith(THREAD, '_blank', 'noreferrer')
    expect(hook.result.current.notice).toBe('Opened the thread for "Row 1"')
    expect(hook.result.current.view.acts[asking.key]?.phase).not.toBe('launched')
    await act(async () => void (await hook.result.current.act(asking, 'discuss')))
    expect(open).toHaveBeenCalledTimes(2)
  })
})
