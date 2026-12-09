// @vitest-environment jsdom
// reqts/page-read-cache.md: a /v2 page that opens with a cached read draws it at once; a young answer sends no read, an old one is read again in the background.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EnvView } from '../../packages/hub/src/env-service.ts'
import type { LessonsApi } from '../../src/page/lessons-api.js'
import { HomeV2 } from '../../src/page/v2/home-v2.js'
import { LessonsV2 } from '../../src/page/v2/lessons-v2.js'
import { forgetReads, readEntry, writeEntry } from '../../src/page/v2/read-cache.js'
import { v2Attention, v2Env, v2Props } from '../helpers/home-v2-props.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { loadAttention } from '../helpers/v2-hidden-needs.js'
import { MOCKUP_NOW, pageLesson } from '../helpers/v2-lessons-mockup.js'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const MIN = 60_000
const slotsOf = (busy: number): EnvView['machines'][number]['slots'] => ({ total: 4, busy, reserved: 0, waiting: 0 })
const envBusy = (busy: number): EnvView => ({ ...v2Env, machines: [{ ...v2Env.machines[0]!, slots: slotsOf(busy) }] })
const keyNumber = (): string => screen.getAllByTestId('v2-key-number')[0]?.textContent ?? ''

describe('page read cache', () => {
  it('draws a cached answer younger than 5 minutes on the first render and sends no read for it', () => {
    writeEntry('env:*', envBusy(2), Date.now() - MIN)
    writeEntry('attention', v2Attention, Date.now() - MIN)
    const loadEnv = vi.fn(async () => envBusy(1))
    const loadAttention = vi.fn(async () => [])
    render(<HomeV2 {...v2Props({ loadEnv, loadAttention })} />)
    expect(keyNumber()).toContain('2')
    expect(keyNumber()).toContain('/ 4 BUSY')
    expect(loadEnv).not.toHaveBeenCalled()
    expect(loadAttention).not.toHaveBeenCalled()
  })

  it('draws a cached answer older than 5 minutes, marks the page updating, reads once and redraws with the fresh answer', async () => {
    writeEntry('env:*', envBusy(2), Date.now() - 10 * MIN)
    let answer: (env: EnvView) => void = () => undefined
    const loadEnv = vi.fn(() => new Promise<EnvView>((resolve) => void (answer = resolve)))
    render(<HomeV2 {...v2Props({ loadEnv })} />)
    expect(keyNumber()).toMatch(/^2/)
    expect(screen.getByTestId('v2-read-marker').textContent).toBe('updating…')
    expect(loadEnv).toHaveBeenCalledTimes(1)
    answer(envBusy(3))
    await waitFor(() => expect(keyNumber()).toMatch(/^3/))
    // The marker reads each keyed read's state through an effect, one render after the answer lands.
    await waitFor(() => expect(screen.queryByTestId('v2-read-marker')).toBeNull())
    expect(loadEnv).toHaveBeenCalledTimes(1)
    expect(readEntry<EnvView>('env:*')?.data.machines[0]?.slots?.busy).toBe(3)
  })

  it('keeps the page working from memory when localStorage.setItem throws', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    render(<HomeV2 {...v2Props({ loadEnv: async () => envBusy(3) })} />)
    await waitFor(() => expect(keyNumber()).toMatch(/^3/))
    expect(readEntry<EnvView>('env:*')?.data.machines[0]?.slots?.busy).toBe(3)
    expect(localStorage.getItem('docketship:read:env:*')).toBeNull()
  })

  it('writes an entry to localStorage, ignores one another build wrote, drops one that does not parse, and keeps one over 1 MB in memory only', () => {
    writeEntry('small', { n: 1 }, 5)
    expect(JSON.parse(localStorage.getItem('docketship:read:small') ?? 'null')).toMatchObject({ asOf: 5, data: { n: 1 } })
    localStorage.setItem('docketship:read:other', JSON.stringify({ build: 'old-build', asOf: 1, data: 1 }))
    expect(readEntry('other')).toBeUndefined()
    localStorage.setItem('docketship:read:broken', '{not json')
    expect(readEntry('broken')).toBeUndefined()
    expect(localStorage.getItem('docketship:read:broken')).toBeNull()
    writeEntry('big', 'x'.repeat(1_100_000), 7)
    expect(localStorage.getItem('docketship:read:big')).toBeNull()
    expect(readEntry<string>('big')?.asOf).toBe(7)
  })

  it('reads a stored entry after the memory is gone, as a reload does', () => {
    writeEntry('lessons', [1, 2], 9)
    // A new page starts with an empty memory map but the same storage.
    const text = localStorage.getItem('docketship:read:lessons')
    forgetReads()
    localStorage.setItem('docketship:read:lessons', text ?? '')
    expect(readEntry<number[]>('lessons')).toEqual({ data: [1, 2], asOf: 9 })
  })

  // Review of #5425: a press on one page changes what another page reads, so a press clears every cached read, not only its page's.
  it("clears every cached read when a press lands, another page's included, so the next draw reads again", async () => {
    writeEntry('orders', { stories: {} }, Date.now())
    const lessons = [pageLesson(1, { state: 'proposed' })]
    const list = vi.fn<LessonsApi['list']>().mockResolvedValueOnce(lessons).mockImplementation(() => new Promise(() => undefined))
    const api = { list, accept: vi.fn<LessonsApi['accept']>(async () => undefined), retire: vi.fn<LessonsApi['retire']>(async () => undefined) }
    render(<LessonsV2 api={api} askWhy={async () => ({ threadId: 't1' })} now={() => MOCKUP_NOW} storage={memoryStorage()} loadAttention={loadAttention} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept L-1' }))
    await waitFor(() => expect(api.accept).toHaveBeenCalledWith('L-1'))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(readEntry('lessons')).toBeUndefined()
    expect(localStorage.getItem('docketship:read:lessons')).toBeNull()
    expect(readEntry('orders')).toBeUndefined()
  })

  it('a write sweeps out entries another build wrote and entries older than 24 hours, and keeps a young one of this build', () => {
    const now = Date.now()
    const build = (): string | null => (JSON.parse(localStorage.getItem('docketship:read:probe') ?? 'null') as { build: string | null } | null)?.build ?? null
    writeEntry('probe', 1, now)
    const mine = build()
    forgetReads()
    localStorage.setItem('docketship:read:bugs:acme/app', JSON.stringify({ build: 'other-build', asOf: now, data: 1 }))
    localStorage.setItem('docketship:read:recurring:acme/app', JSON.stringify({ build: mine, asOf: now - 25 * 60 * MIN, data: 1 }))
    localStorage.setItem('docketship:read:env:young', JSON.stringify({ build: mine, asOf: now - MIN, data: 1 }))
    localStorage.setItem('other-app-key', 'keep')
    writeEntry('fresh', 2, now)
    expect(localStorage.getItem('docketship:read:bugs:acme/app')).toBeNull()
    expect(localStorage.getItem('docketship:read:recurring:acme/app')).toBeNull()
    expect(localStorage.getItem('docketship:read:env:young')).not.toBeNull()
    expect(localStorage.getItem('other-app-key')).toBe('keep')
  })
  // Review of #5449: the sweep parses every stored entry, so it runs at most once a minute.
  it('sweeps at most once a minute', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      forgetReads()
      writeEntry('probe', 1, Date.now())
      localStorage.setItem('docketship:read:bugs:acme/app', JSON.stringify({ build: 'other-build', asOf: Date.now(), data: 1 }))
      writeEntry('second', 2, Date.now())
      expect(localStorage.getItem('docketship:read:bugs:acme/app')).not.toBeNull()
      vi.setSystemTime(Date.now() + 61_000)
      writeEntry('third', 3, Date.now())
      expect(localStorage.getItem('docketship:read:bugs:acme/app')).toBeNull()
    } finally {
      vi.useRealTimers()
      forgetReads()
    }
  })
})
