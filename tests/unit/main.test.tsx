// @vitest-environment jsdom
import { act, cleanup, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeHealth, makeRow, needs } from '../helpers/page-row.js'

const { loadRows, mountedRoots } = vi.hoisted(() => ({ loadRows: vi.fn(), mountedRoots: [] as Array<{ unmount(): void }> }))

// The roots src/page/main.tsx creates are not reachable from a test, and RTL's cleanup() only unmounts roots it made itself. A root left mounted
// flushes its passive effects through the scheduler after this file ends; when that lands after jsdom is torn down, react-dom throws
// `window is not defined` and vitest fails the run on the unhandled error (CI run 42510768828). This records each root so afterEach unmounts it.
vi.mock('react-dom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom/client')>()
  return {
    ...actual,
    createRoot: (...args: Parameters<typeof actual.createRoot>) => {
      const root = actual.createRoot(...args)
      mountedRoots.push(root)
      return root
    },
  }
})

/** Never resolves, so a test can prove a render did not wait on it. */
function pending<T>(): Promise<T> {
  return new Promise<T>(() => {})
}

vi.mock('../../src/page/api.js', () => ({
  api: {
    loadRows,
    connectRows: vi.fn(() => () => undefined),
    act: vi.fn(),
    refresh: vi.fn(async () => undefined),
    loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: [], defaults: { modelSelection: null, runtimeMode: null } })),
    // PICKER-54: `use-picker-page.ts`'s mount-time reconcile effect calls
    // this unconditionally; pending (not resolved/rejected) keeps it out of
    // the way of these tests' own assertions about the cached/blocking paint
    // paths, which this file is not testing.
    loadPrefs: vi.fn(() => pending()),
    savePref: vi.fn(),
  },
  // docketship#2362: main.tsx sends presence to the hub it reads; null keeps these tests on the bridge path.
  pageHubConfig: () => null,
}))


beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<div id="app"></div>'
  localStorage.clear()
  loadRows.mockReset()
  // docketship#2957: `/` is the section-card home; the row table these tests bootstrap lives at `/rows`.
  window.history.pushState({}, '', '/rows')
})

afterEach(async () => {
  cleanup()
  act(() => {
    for (const root of mountedRoots.splice(0)) root.unmount()
  })
  // One macrotask lets the scheduler run anything the unmount left queued while this file's window still exists.
  await new Promise<void>((resolve) => setImmediate(resolve))
})

// #2495: the components project runs with isolate: false, so a worker keeps its module cache across files. The modules this file imported
// (src/page/components/row.tsx among them) are bound to the partial api.js mock above, which has no `fetchRowLog`; the next file in that
// worker (page-row-log.test.tsx) then got the cached row.tsx and failed 9 of 12 tests. Dropping the cache here makes the next file import its own copy.
afterAll(() => {
  vi.resetModules()
})

describe('main.tsx bootstrap (PICKER-29)', () => {
  it('mounts the v2 home at / and reads no rows', async () => {
    window.history.pushState({}, '', '/')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
    try {
      await import('../../src/page/main.js')

      await waitFor(() => expect(document.querySelector('a[href="/rows"]')).not.toBeNull())
      expect(loadRows).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // docketship#3075: `/rows` reads `need` and `repo` from its URL, so each count on the home is a deep link into the table.
  describe('/rows filtered from its URL (#3075)', () => {
    const rows = [
      makeRow({ n: 1, state: needs('answer') }),
      makeRow({ n: 2, state: needs('review') }),
      makeRow({ n: 3, state: needs('approve') }),
      makeRow({ n: 4, state: needs('verify') }),
      makeRow({ n: 5, state: needs('answer'), over: { repo: 'Example-Org/example-app' } }),
      makeRow({ n: 6 }),
    ]
    const shown = async (search: string): Promise<string[]> => {
      window.history.pushState({}, '', `/rows${search}`)
      loadRows.mockResolvedValue({ rows, health: makeHealth() })
      await import('../../src/page/main.js')
      await waitFor(() => expect(loadRows).toHaveBeenCalled())
      // The page paints once the payload resolves; one macrotask lets React flush it.
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
      return [1, 2, 3, 4, 5, 6].filter((n) => screen.queryAllByText(`Row ${n}`).length > 0).map((n) => `Row ${n}`)
    }

    it('?need=answer shows only the answer rows', async () => {
      expect(await shown('?need=answer')).toEqual(['Row 1', 'Row 5'])
    })

    it.each([
      ['review', ['Row 2']],
      ['approve', ['Row 3']],
      ['check', ['Row 4']],
    ])('?need=%s shows only that kind', async (need, expected) => {
      expect(await shown(`?need=${need}`)).toEqual(expected)
    })

    it('?repo=Example-Org/example-app&need=answer narrows to that repo too', async () => {
      expect(await shown('?repo=Example-Org/example-app&need=answer')).toEqual(['Row 5'])
    })

    it('shows every row with no query', async () => {
      expect(await shown('')).toEqual(['Row 1', 'Row 2', 'Row 3', 'Row 4', 'Row 5', 'Row 6'])
    })
  })

  // docketship#5169: `/v2/rows` is the older address of the same page, so one query lists the same rows at both addresses.
  describe('/v2/rows lists the rows /rows lists for one query (#5169)', () => {
    const rows = [
      makeRow({ n: 1, state: needs('answer') }),
      makeRow({ n: 2, state: needs('review') }),
      makeRow({ n: 3, state: needs('approve') }),
      makeRow({ n: 4, state: needs('verify') }),
      makeRow({ n: 5, state: needs('answer'), over: { repo: 'Example-Org/example-app' } }),
      makeRow({ n: 6 }),
    ]
    const shownAt = async (path: string, search: string): Promise<string[]> => {
      vi.resetModules()
      cleanup()
      act(() => {
        for (const root of mountedRoots.splice(0)) root.unmount()
      })
      document.body.innerHTML = '<div id="app"></div>'
      loadRows.mockReset()
      window.history.pushState({}, '', `${path}${search}`)
      loadRows.mockResolvedValue({ rows, health: makeHealth() })
      await import('../../src/page/main.js')
      await waitFor(() => expect(loadRows).toHaveBeenCalled())
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
      return [1, 2, 3, 4, 5, 6].filter((n) => screen.queryAllByText(`Row ${n}`).length > 0).map((n) => `Row ${n}`)
    }

    it.each([
      ['?need=answer&repo=Example-Org/example-app', ['Row 5']],
      ['?need=review', ['Row 2']],
      ['?need=check', ['Row 4']],
      ['?repo=Example-Org/example-app', ['Row 5']],
    ])('%s shows the same rows at /rows and /v2/rows', async (search, expected) => {
      const plain = await shownAt('/rows', search)
      const older = await shownAt('/v2/rows', search)
      expect(older).toEqual(plain)
      expect(older).toEqual(expected)
    })
  })
})
