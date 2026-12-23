// @vitest-environment jsdom
// docketship#5082: /v2/lessons reads and presses the same hub routes as /lessons (`LessonsApi`) and keeps its functions: a chip per state and per repo, Accept on a proposed lesson, Retire on an active one, and no control that edits a lesson.
import { onlyReposOn } from '../helpers/repo-switches.js'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LessonsApi, PageLesson } from '../../src/page/lessons-api.js'
import { CACHE_KEY } from '../../src/page/payload-cache.js'
import { navHref } from '../../src/page/v2/frame.js'
import { LessonsV2 } from '../../src/page/v2/lessons-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { loadAttention } from '../helpers/v2-hidden-needs.js'
import { MOCKUP_LESSONS, MOCKUP_NOW, pageLesson } from '../helpers/v2-lessons-mockup.js'
import { expectMoreMenuHoldsTheme } from '../helpers/v2-more-menu.js'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  // The components test project shares one window across files.
  window.innerWidth = 1440
})

const fakeApi = (lessons: PageLesson[] = MOCKUP_LESSONS) => {
  let held = lessons
  const move = (id: string, state: PageLesson['state']): void => void (held = held.map((one) => (one.id === id ? { ...one, state } : one)))
  return {
    list: vi.fn<LessonsApi['list']>(async () => held),
    accept: vi.fn<LessonsApi['accept']>(async (id) => move(id, 'active')),
    retire: vi.fn<LessonsApi['retire']>(async (id) => move(id, 'retired')),
  }
}

const mount = async (api: LessonsApi = fakeApi(), askWhy = vi.fn(async () => ({ threadId: 'thread-1' })), extra: Partial<ComponentProps<typeof LessonsV2>> = {}) => {
  const view = render(<LessonsV2 api={api} askWhy={askWhy} now={() => MOCKUP_NOW} storage={memoryStorage()} undoMs={20} {...extra} />)
  await screen.findByRole('region', { name: 'Lessons' })
  return { askWhy, ...view }
}
const ids = (): string[] => screen.queryAllByTestId('v2-lesson').map((el) => el.getAttribute('data-id') ?? '')
const row = (id: string): HTMLElement => screen.getAllByTestId('v2-lesson').find((el) => el.getAttribute('data-id') === id)!
const chip = (name: string): HTMLElement => within(screen.getByRole('group', { name: 'Filters' })).getByRole('button', { name })

describe('LessonsV2 (docketship#5082)', () => {
  it('draws the status line, a chip per state with its count, and the active lessons first, 12 of 15', async () => {
    await mount()
    expect(screen.getByRole('status').textContent).toBe('58 LESSONS15 active (12 promotable) · 43 promoted · 0 proposed · 0 superseded · 0 retired')
    const chips = within(screen.getByRole('group', { name: 'Filters' })).getAllByRole('button').map((b) => b.textContent)
    expect(chips).toEqual(['ALL 58', 'PROPOSED 0', 'ACTIVE 15', 'PROMOTED 43', 'SUPERSEDED 0', 'RETIRED 0', 'DOCKETSHIP/DOCKETSHIP', 'ALL'])
    expect(ids()).toEqual(['L-8', 'L-24', 'L-25', 'L-30', 'L-31', 'L-39', 'L-42', 'L-46', 'L-47', 'L-48', 'L-49', 'L-51'])
    expect(row('L-8').textContent).toContain('+17 / -0')
    expect(row('L-8').textContent).toContain('PROMOTABLE')
    expect(row('L-8').textContent).toContain('DOCKETSHIP/DOCKETSHIP')
    expect(screen.getByText('12 OF 15')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'SHOW 3 MORE ›' }))
    expect(ids()).toHaveLength(15)
    expect(row('L-52').textContent).not.toContain('PROMOTABLE')
  })

  it('keeps the promoted lessons closed until SHOW, and a state chip lists that state alone', async () => {
    await mount()
    expect(ids()).not.toContain('L-100')
    fireEvent.click(screen.getByRole('button', { name: 'Show promoted lessons' }))
    expect(ids()).toContain('L-100')
    expect(row('L-100').textContent).toContain('RULE PR #3000')
    expect(within(row('L-100')).queryByRole('button', { name: /Retire/ })).toBeNull()
    fireEvent.click(chip('PROMOTED 43'))
    expect(ids()[0]).toBe('L-100')
    expect(ids()).toHaveLength(12)
    expect(screen.getByText('12 OF 43')).toBeTruthy()
  })

  it('filters by a repo chip and by ALL, and keeps a cross-repo lesson under ALL only', async () => {
    await mount(fakeApi([pageLesson(1), pageLesson(2, { repo: 'acme/app' }), pageLesson(3, { repo: '*', source: { file: '~/.claude/MISTAKES.md' } })]))
    expect(ids()).toEqual(['L-1', 'L-2', 'L-3'])
    expect(row('L-3').textContent).toContain('ALL REPOS; BACKFILL: ~/.claude/MISTAKES.md')
    fireEvent.click(chip('ACME/APP'))
    expect(ids()).toEqual(['L-2'])
    expect(screen.getByRole('status').textContent).toContain('1 LESSON')
    fireEvent.click(chip('ALL'))
    expect(ids()).toEqual(['L-1', 'L-2', 'L-3'])
  })

  it('presses Accept on a proposed lesson and Retire on an active one, then reads the lessons again', async () => {
    const api = fakeApi([pageLesson(1, { helped: 1 }), pageLesson(2, { state: 'proposed', seen: 2 })])
    await mount(api)
    expect(ids()).toEqual(['L-2', 'L-1'])
    expect(row('L-2').textContent).toContain('SEEN 2')
    expect(within(row('L-1')).queryByRole('button', { name: 'Accept L-1' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Accept L-2' }))
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2))
    expect(api.accept).toHaveBeenCalledWith('L-2')
    fireEvent.click(await screen.findByRole('button', { name: 'Retire L-1' }))
    await waitFor(() => expect(api.retire).toHaveBeenCalledWith('L-1'))
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('shows the hub\'s refusal of a press and reads the lessons again', async () => {
    const api = fakeApi([pageLesson(1)])
    api.retire.mockRejectedValue(new Error('lesson L-1 is already retired'))
    await mount(api)
    fireEvent.click(screen.getByRole('button', { name: 'Retire L-1' }))
    expect((await screen.findByRole('alert')).textContent).toContain('lesson L-1 is already retired')
    expect(api.list).toHaveBeenCalledTimes(2)
  })

  it('shows the hub\'s refusal of a retire and lets the owner dismiss it', async () => {
    const api = fakeApi([pageLesson(1)])
    api.retire.mockRejectedValue(new Error('lesson L-1 is promoted'))
    await mount(api)
    fireEvent.click(screen.getByRole('button', { name: 'Retire L-1' }))
    expect((await screen.findByRole('alert')).textContent).toContain('lesson L-1 is promoted')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // Live, 2026-12-04: a desktop lesson row highlighted on hover and showed nothing on a click, so the rule text was never on screen.
  it('shows a lesson\'s rule text on desktop when its title is clicked', async () => {
    await mount(fakeApi([pageLesson(1, { text: 'Run the check on the head SHA.' })]))
    expect(row('L-1').textContent).not.toContain('Run the check on the head SHA.')
    fireEvent.click(within(row('L-1')).getByRole('button', { expanded: false }))
    expect(row('L-1').textContent).toContain('Run the check on the head SHA.')
  })

  it('shows the refusal of the first read, and says so when no lesson is stored', async () => {
    const failing = fakeApi()
    failing.list.mockRejectedValue(new Error('hub said no'))
    const { unmount } = render(<LessonsV2 api={failing} askWhy={vi.fn()} now={() => MOCKUP_NOW} storage={memoryStorage()} />)
    expect((await screen.findByRole('alert')).textContent).toBe('The lessons were not read: hub said no')
    unmount()
    await mount(fakeApi([]))
    expect(screen.getByText('No lesson is stored yet.')).toBeTruthy()
  })

  it('narrows to the repos the header filter has in view', async () => {
    localStorage.clear()
    history.replaceState(null, '', '/v2/lessons')
    onlyReposOn('acme/app')
    try {
      await mount(fakeApi([pageLesson(1), pageLesson(2, { repo: 'acme/app' }), pageLesson(3, { repo: '*' })]))
      expect(ids()).toEqual(['L-2', 'L-3'])
    } finally {
      history.replaceState(null, '', '/')
    }
  })

  it('says how many lessons the repo filter hides when it hides them all, not that none is stored', async () => {
    localStorage.clear()
    history.replaceState(null, '', '/v2/lessons')
    onlyReposOn('acme/app')
    try {
      await mount(fakeApi([pageLesson(1, { repo: 'acme/other' }), pageLesson(2, { repo: 'acme/other' })]))
      expect(screen.getByText('2 lessons in repos that are off')).toBeTruthy()
      expect(screen.queryByText('No lesson is stored yet.')).toBeNull()
    } finally {
      history.replaceState(null, '', '/')
    }
  })

  it('starts a thread about the panel with the panel\'s lessons', async () => {
    const { askWhy } = await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the active lessons panel in a new thread' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
    expect((askWhy.mock.calls[0] as unknown as [string])[0]).toContain('L-25')
  })

  it('marks MORE · LESSONS in the header, serves at /lessons, and links no retired Lessons page', async () => {
    await mount()
    expect(navHref('lessons')).toBe('/lessons')
    const more = screen.getByRole('button', { name: 'MORE · LESSONS' })
    fireEvent.click(more)
    expect(screen.queryByRole('link', { name: 'Current Lessons page' })).toBeNull()
  })
})

describe('LessonsV2 MORE menu', () => {
  it('puts the page links in the frame menu, beside the theme switch at its foot', async () => {
    await mount()
    expectMoreMenuHoldsTheme('Docs')
  })
})

describe('LessonsV2 hidden repos (docketship#5357)', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  it('counts the owner-queue rows of repos the filter hides under the repo filter', async () => {
    history.replaceState(null, '', '/v2/lessons')
    onlyReposOn('acme/app')
    await mount(undefined, undefined, { loadBuild: async () => null, loadAttention })
    expect((await screen.findByTestId('v2-hidden-needs')).textContent).toBe('1 hidden need you')
  })
})

describe('LessonsV2 while a press runs (docketship#5470)', () => {
  it('marks only the pressed lesson busy, with aria-busy and a Saving… label, and leaves every other verb enabled', async () => {
    const api = fakeApi([pageLesson(1), pageLesson(2, { state: 'proposed' }), pageLesson(3, { state: 'proposed' })])
    let release: () => void = () => undefined
    api.accept.mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
    await mount(api)
    const accept = screen.getByRole('button', { name: 'Accept L-2' })
    expect(accept.getAttribute('aria-busy')).toBeNull()
    fireEvent.click(accept)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Accept L-2' }).getAttribute('aria-busy')).toBe('true'))
    expect(screen.getByRole('button', { name: 'Accept L-2' }).textContent).toContain('Saving…')
    expect((screen.getByRole('button', { name: 'Accept L-2' }) as HTMLButtonElement).disabled).toBe(true)
    for (const name of ['Accept L-3', 'Retire L-1']) {
      const other = screen.getByRole('button', { name }) as HTMLButtonElement
      expect(other.disabled).toBe(false)
      expect(other.getAttribute('aria-busy')).toBeNull()
    }
    release()
    await waitFor(() => expect(screen.queryByText('Saving…')).toBeNull())
  })

  it('shows a short Saved ✓ confirmation after a press, then the lesson in its new group', async () => {
    const api = fakeApi([pageLesson(1), pageLesson(2, { state: 'proposed' })])
    await mount(api)
    fireEvent.click(screen.getByRole('button', { name: 'Accept L-2' }))
    expect(await screen.findByText('Saved ✓')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('Saved ✓')).toBeNull())
    expect(within(row('L-2')).getByRole('button', { name: 'Retire L-2' })).toBeTruthy()
  })

  it('says "Saved, refresh failed" with a Retry when the read after a press fails, and draws the lesson in its new group meanwhile', async () => {
    const api = fakeApi([pageLesson(1), pageLesson(2, { state: 'proposed' })])
    await mount(api)
    api.list.mockRejectedValueOnce(new Error('hub is restarting'))
    fireEvent.click(screen.getByRole('button', { name: 'Accept L-2' }))
    expect(await screen.findByText(/Saved, refresh failed/)).toBeTruthy()
    expect(api.accept).toHaveBeenCalledWith('L-2')
    expect(within(screen.getByRole('group', { name: 'Filters' })).getByRole('button', { name: /^PROPOSED/ }).textContent).toBe('PROPOSED 0')
    expect(screen.queryByRole('button', { name: 'Accept L-2' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText(/Saved, refresh failed/)).toBeNull())
    expect(api.list).toHaveBeenCalledTimes(3)
  })

  it('keeps the newest read when two presses overlap and their reads answer out of order', async () => {
    const api = fakeApi([pageLesson(1, { state: 'proposed' }), pageLesson(2, { state: 'proposed' })])
    await mount(api)
    const answers: Array<(lessons: PageLesson[]) => void> = []
    api.list.mockImplementation(() => new Promise<PageLesson[]>((resolve) => { answers.push(resolve) }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept L-1' }))
    await waitFor(() => expect(answers).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Accept L-2' }))
    await waitFor(() => expect(answers).toHaveLength(2))
    answers[1]?.([pageLesson(1), pageLesson(2)])
    answers[0]?.([pageLesson(1), pageLesson(2, { state: 'proposed' })])
    await waitFor(() => expect(screen.queryAllByText('Saved ✓')).toHaveLength(0))
    expect(within(screen.getByRole('group', { name: 'Filters' })).getByRole('button', { name: /^PROPOSED/ }).textContent).toBe('PROPOSED 0')
  })

  it('drops the row cache after a press, so the Needs page does not draw a card for the old state', async () => {
    const api = fakeApi([pageLesson(1)])
    await mount(api)
    localStorage.setItem(CACHE_KEY, '{"rows":[],"health":{}}')
    fireEvent.click(screen.getByRole('button', { name: 'Retire L-1' }))
    await waitFor(() => expect(api.retire).toHaveBeenCalledWith('L-1'))
    await waitFor(() => expect(localStorage.getItem(CACHE_KEY)).toBeNull())
  })
})

describe('LessonsV2 Retire waits for an Undo (docketship#5470)', () => {
  it('holds Retire for 5 s with a ticking Undo bar, and Undo sends nothing', async () => {
    const api = fakeApi([pageLesson(1)])
    await mount(api, undefined, { undoMs: 5000 })
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Retire L-1' }))
    expect(screen.getByTestId('v2-undo').textContent).toContain('Retiring L-1 in 5s')
    expect(api.retire).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(screen.getByTestId('v2-undo').textContent).toContain('Retiring L-1 in 3s')
    expect(api.retire).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByTestId('v2-undo')).getByRole('button', { name: 'Undo' }))
    expect(screen.getByTestId('v2-undo').textContent).toContain('Restored L-1')
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(api.retire).not.toHaveBeenCalled()
    expect(row('L-1')).toBeTruthy()
  })

  it('sends Retire once the 5 s pass without an Undo', async () => {
    const api = fakeApi([pageLesson(1)])
    await mount(api, undefined, { undoMs: 5000 })
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Retire L-1' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(4900) })
    expect(api.retire).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(api.retire).toHaveBeenCalledWith('L-1')
    expect(api.retire).toHaveBeenCalledTimes(1)
  })

  it('does not hold Accept: it sends at once', async () => {
    const api = fakeApi([pageLesson(2, { state: 'proposed' })])
    await mount(api, undefined, { undoMs: 60_000 })
    fireEvent.click(screen.getByRole('button', { name: 'Accept L-2' }))
    await waitFor(() => expect(api.accept).toHaveBeenCalledWith('L-2'))
    expect(screen.queryByTestId('v2-undo')).toBeNull()
  })
})

describe('LessonsV2 group toggles (docketship#5470)', () => {
  it('gives every group a SHOW or HIDE toggle, the first one included', async () => {
    await mount(fakeApi([pageLesson(1), pageLesson(2, { state: 'proposed' })]))
    expect(ids()).toEqual(['L-2', 'L-1'])
    fireEvent.click(screen.getByRole('button', { name: 'Hide proposed lessons' }))
    expect(ids()).toEqual(['L-1'])
    fireEvent.click(screen.getByRole('button', { name: 'Show proposed lessons' }))
    expect(ids()).toEqual(['L-2', 'L-1'])
  })

  it('does not trap a collapsed group when it moves to the top', async () => {
    await mount(fakeApi([pageLesson(1), pageLesson(2, { state: 'proposed' })]))
    fireEvent.click(screen.getByRole('button', { name: 'Hide active lessons' }))
    expect(ids()).toEqual(['L-2'])
    fireEvent.click(screen.getByRole('button', { name: 'Accept L-2' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Accept L-2' })).toBeNull())
    const show = await screen.findByRole('button', { name: 'Show active lessons' })
    expect(ids()).toEqual([])
    fireEvent.click(show)
    expect(ids()).toEqual(['L-1', 'L-2'])
  })
})

describe('LessonsV2 Discuss (docketship#5470)', () => {
  it('waits for the hub: the button is busy while the thread starts and a second click starts no second thread', async () => {
    let resolve: (started: { threadId: string }) => void = () => undefined
    const askWhy = vi.fn(() => new Promise<{ threadId: string }>((r) => { resolve = r }))
    await mount(undefined, askWhy)
    const discuss = screen.getByRole('button', { name: 'Discuss the active lessons panel in a new thread' })
    fireEvent.click(discuss)
    await waitFor(() => expect(discuss.getAttribute('aria-busy')).toBe('true'))
    fireEvent.click(discuss)
    expect(askWhy).toHaveBeenCalledTimes(1)
    resolve({ threadId: 'thread-9' })
    await waitFor(() => expect(discuss.getAttribute('aria-busy')).toBeNull())
    expect(screen.getByTestId('v2-note').textContent).toContain('thread-9')
  })

  it('shows the hub\'s refusal beside the button instead of a check mark', async () => {
    const askWhy = vi.fn(async () => { throw new Error('no T3 environment') })
    await mount(undefined, askWhy)
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the active lessons panel in a new thread' }))
    expect((await screen.findByRole('alert')).textContent).toContain('no T3 environment')
    expect(screen.getByTestId('v2-note').textContent).toContain("Couldn't start the thread: no T3 environment")
  })
})

describe('LessonsV2 evidence, links and captions (docketship#5470)', () => {
  const styleOf = (el: Element): string => el.getAttribute('style') ?? ''
  const evidence = (el: HTMLElement, text: string): Element => within(el).getAllByText(text)[0]!

  it('draws +0 in the faint color on a desktop row', async () => {
    await mount(fakeApi([pageLesson(1, { helped: 0 }), pageLesson(2, { helped: 3 })]))
    expect(styleOf(evidence(row('L-1'), '+0'))).toContain('var(--v2-faint)')
    expect(styleOf(evidence(row('L-2'), '+3'))).toContain('var(--v2-green-text)')
  })

  it('draws the phone card\'s evidence the way the desktop row does: neutral +0, amber harm, and the backfill caption', async () => {
    window.innerWidth = 390
    await mount(fakeApi([pageLesson(1, { helped: 0 }), pageLesson(2, { helped: 3, harmed: 2 }), pageLesson(3, { repo: '*', source: { file: '~/.claude/MISTAKES.md' } })]))
    for (const id of ['L-1', 'L-2', 'L-3']) fireEvent.click(within(row(id)).getAllByRole('button', { expanded: false })[0]!)
    const open = (id: string): HTMLElement => within(row(id)).getByText('EVIDENCE').parentElement as HTMLElement
    expect(styleOf(within(open('L-1')).getByText('+0'))).toContain('var(--v2-faint)')
    expect(styleOf(within(open('L-2')).getByText('/ -2'))).toContain('var(--v2-amber-text)')
    expect(row('L-3').textContent).toContain('ALL REPOS; BACKFILL: ~/.claude/MISTAKES.md')
  })

  it('links a PROMOTABLE row to the Needs page, where its Promote to rule card is', async () => {
    await mount()
    const link = within(row('L-8')).getByRole('link', { name: 'PROMOTABLE' })
    expect(link.getAttribute('href')).toBe('/needs')
    fireEvent.click(screen.getByRole('button', { name: 'SHOW 3 MORE ›' }))
    expect(within(row('L-52')).queryByRole('link', { name: 'PROMOTABLE' })).toBeNull()
  })

  it('links the rule PR of a promoted lesson and shows the open rule PR of a promoting one', async () => {
    const pr = (number: number, outcome: 'open' | 'merged') => ({ pr: { repo: 'acme/app', number, url: `https://github.com/acme/app/pull/${number}` }, rulePath: '.claude/rules/x.md', since: MOCKUP_NOW, outcome })
    await mount(fakeApi([pageLesson(1, { state: 'promoting', promotion: pr(77, 'open') }), pageLesson(2, { state: 'promoted', promotion: pr(78, 'merged') })]))
    const open = within(row('L-1')).getByRole('link', { name: 'RULE PR #77' })
    expect(open.getAttribute('href')).toBe('https://github.com/acme/app/pull/77')
    expect(row('L-1').textContent).toContain('RULE PR #77 OPEN')
    fireEvent.click(screen.getByRole('button', { name: 'Show promoted lessons' }))
    expect(within(row('L-2')).getByRole('link', { name: 'RULE PR #78' }).getAttribute('href')).toBe('https://github.com/acme/app/pull/78')
  })

  it('gives a desktop row its full title and caption as tooltips', async () => {
    await mount(fakeApi([pageLesson(1, { title: 'A very long lesson title '.repeat(8), repo: '*', source: { file: '~/.claude/MISTAKES.md' } })]))
    const line = row('L-1')
    expect(line.querySelector('[title="' + 'A very long lesson title '.repeat(8) + '"]')).not.toBeNull()
    expect(line.querySelector('[title="ALL REPOS; BACKFILL: ~/.claude/MISTAKES.md"]')).not.toBeNull()
  })

  it('reconciles the status line: every group once, and the counts add up to the total', async () => {
    await mount()
    expect(screen.getByRole('status').textContent).toBe('58 LESSONS15 active (12 promotable) · 43 promoted · 0 proposed · 0 superseded · 0 retired')
  })
})

describe('LessonsV2 filters (docketship#5470)', () => {
  const cross = (n: number): PageLesson => pageLesson(n, { repo: '*', title: `Cross lesson ${n}` })

  it('has a Cross-repo (*) chip that lists the cross-repo lessons alone', async () => {
    await mount(fakeApi([pageLesson(1), pageLesson(2, { repo: 'acme/app' }), cross(3)]))
    expect(screen.queryByRole('button', { name: 'Cross-repo (*)' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cross-repo (*)' }))
    expect(ids()).toEqual(['L-3'])
  })

  it('shows no Cross-repo chip when no cross-repo lesson is in view', async () => {
    await mount(fakeApi([pageLesson(1)]))
    expect(screen.queryByRole('button', { name: 'Cross-repo (*)' })).toBeNull()
  })

  it('searches the lessons by id, title, rule text and repo', async () => {
    await mount(fakeApi([pageLesson(1, { title: 'Run the head SHA check' }), pageLesson(2, { text: 'Never force-push develop.' }), pageLesson(3, { repo: 'acme/app' })]))
    const box = screen.getByRole('searchbox', { name: 'Search lessons' })
    fireEvent.change(box, { target: { value: 'head sha' } })
    expect(ids()).toEqual(['L-1'])
    fireEvent.change(box, { target: { value: 'FORCE-PUSH' } })
    expect(ids()).toEqual(['L-2'])
    fireEvent.change(box, { target: { value: 'acme' } })
    expect(ids()).toEqual(['L-3'])
    fireEvent.change(box, { target: { value: 'L-1' } })
    expect(ids()).toEqual(['L-1'])
  })

  it('offers Clear filters once any filter is on, and it resets the state chip, the repo chip and the search', async () => {
    await mount(fakeApi([pageLesson(1), pageLesson(2, { repo: 'acme/app' }), pageLesson(3, { state: 'proposed' })]))
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
    fireEvent.click(chip('ACTIVE 2'))
    fireEvent.click(chip('ACME/APP'))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search lessons' }), { target: { value: 'zzz' } })
    expect(ids()).toEqual([])
    expect(screen.getByText('No lesson matches these filters.')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]!)
    expect(ids()).toEqual(['L-3', 'L-1', 'L-2'])
    expect((screen.getByRole('searchbox', { name: 'Search lessons' }) as HTMLInputElement).value).toBe('')
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
  })
})

// docketship#5472 (interface rule 4): first paint is the filter bar's and the list's boxes at final size, not a line of text.
describe('LessonsV2 skeleton (docketship#5472)', () => {
  it('draws a lessons panel of skeleton blocks while the read hangs, with no "Reading…" text and no spinner role', () => {
    const api = { ...fakeApi(), list: vi.fn(() => new Promise<never>(() => undefined)) } as unknown as LessonsApi
    render(<LessonsV2 api={api} askWhy={vi.fn(async () => ({ threadId: 't' }))} now={() => MOCKUP_NOW} storage={memoryStorage()} undoMs={20} />)
    const panel = screen.getByRole('region', { name: 'Lessons (reading)' })
    expect(within(panel).getByTestId('v2-skeleton')).toBeTruthy()
    expect(panel.getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByText(/Reading the lessons/)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('replaces the skeleton with the lessons panel when the read answers', async () => {
    await mount()
    expect(screen.queryByRole('region', { name: 'Lessons (reading)' })).toBeNull()
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
  })
})
