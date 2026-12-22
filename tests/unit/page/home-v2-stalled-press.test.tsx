// @vitest-environment jsdom
// docketship#5163: an epic's Stalled row sends the hub's `discuss` and `reply` verbs, opens its live thread, and keeps a Discuss, Second look or Fix conflict marked sent until the row changes.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HomeV2, type HomeV2Props } from '../../../src/page/v2/home-v2.js'
import { forgetReads } from '../../../src/page/v2/read-cache.js'
import { v2Env, v2Props, v2Rows } from '../../helpers/home-v2-props.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

const stalled = (): HTMLElement => screen.getByTestId('v2-stalled')
const row = async (): Promise<HTMLElement> => await waitFor(() => within(stalled()).getByTestId('v2-stalled-row'))
const button = (in_: HTMLElement, name: string | RegExp): HTMLButtonElement => within(in_).getByRole('button', { name }) as HTMLButtonElement
/** A row's two buttons: its press, then Discuss. A marked one reads `Sent ✓`, so a test finds it by place. */
const pair = (in_: HTMLElement): [HTMLButtonElement, HTMLButtonElement] => within(in_).getAllByRole('button') as [HTMLButtonElement, HTMLButtonElement]

interface Press { key: string; op: string; text?: string }

function hub(answer: unknown = { ok: true, status: 200, result: {} }): { presses: Press[]; kickstart: NonNullable<HomeV2Props['kickstart']> } {
  const presses: Press[] = []
  return {
    presses,
    kickstart: {
      act: async (key, op, args) => (presses.push({ key, op, ...(args === undefined ? {} : { text: args.text }) }), answer),
      rerunRelease: async () => answer,
    },
  }
}

describe('Discuss and Second look on a stalled epic row', () => {
  it('Discuss sends the hub\'s discuss verb on the epic\'s row, with the epic, issue, PR and cause', async () => {
    const { presses, kickstart } = hub({ ok: true, status: 200, result: { launch: {} } })
    const briefs: string[] = []
    render(<HomeV2 {...v2Props({ kickstart, askWhy: async (brief) => (briefs.push(brief), { threadId: 't1' }) })} />)
    fireEvent.click(button(await row(), 'Discuss'))
    await waitFor(() => expect(presses).toHaveLength(1))
    expect(presses[0]).toMatchObject({ key: 'pr:acme/app#91', op: 'discuss' })
    expect(presses[0]?.text).toContain('Epic: Epic one (acme/app#1).')
    expect(presses[0]?.text).toContain('PR: acme/app#91.')
    expect(briefs).toEqual([])
  })

  // The hub client answers a Discuss on a busy row as `{ threadId }` alone (src/page/hub-writes.ts, `resultOf`), so the address comes from the row the page read.
  it.each<[string, unknown]>([['a busy row', { threadId: '9' }], ['an idle row', { threadUrl: 'https://t3.example/thread/9' }]])('Discuss brings the live thread of %s forward and leaves the button pressable', async (_name, result) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { presses, kickstart } = hub({ ok: true, status: 200, result })
    render(<HomeV2 {...v2Props({ kickstart, loadRows: async () => v2Rows({ threadUrl: 'https://t3.example/thread/9' }) })} />)
    fireEvent.click(button(await row(), 'Discuss'))
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://t3.example/thread/9', '_blank', 'noreferrer'))
    expect(presses.map((p) => p.op)).toEqual(['discuss'])
    await waitFor(() => expect(button(stalled(), 'Opened ✓').disabled).toBe(false))
  })

  it('Second look sends the `reply` verb with the recheck brief', async () => {
    const { presses, kickstart } = hub()
    render(<HomeV2 {...v2Props({ kickstart, loadRows: async () => v2Rows({ pr: 'refused' }) })} />)
    fireEvent.click(button(await row(), 'Second look'))
    await waitFor(() => expect(presses).toHaveLength(1))
    expect(presses[0]).toMatchObject({ key: 'pr:acme/app#91', op: 'reply' })
    expect(presses[0]?.text).toMatch(/^Second look\. The owner does not trust the question below/)
  })

  it('a click on the row opens its live thread and starts none', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const briefs: string[] = []
    render(<HomeV2 {...v2Props({ ...hub(), loadRows: async () => v2Rows({ threadUrl: 'https://t3.example/thread/9' }), askWhy: async (brief) => (briefs.push(brief), { threadId: 't1' }) })} />)
    const first = await row()
    expect(first.getAttribute('title')).toBe('Click to open its live thread.')
    fireEvent.click(first)
    expect(open).toHaveBeenCalledWith('https://t3.example/thread/9', '_blank', 'noreferrer')
    expect(briefs).toEqual([])
  })
})

describe('a press the hub took', () => {
  it('keeps Second look marked sent across a reload until the row\'s detail changes', async () => {
    const { presses, kickstart } = hub()
    const props = (check: string): HomeV2Props => v2Props({ kickstart, loadRows: async () => v2Rows({ pr: 'refused', check }) })
    const first = render(<HomeV2 {...props('base changed')} />)
    fireEvent.click(button(await row(), 'Second look'))
    await waitFor(() => expect(pair(within(stalled()).getByTestId('v2-stalled-row'))[0].textContent).toBe('Sent ✓'))
    first.unmount()

    const second = render(<HomeV2 {...props('base changed')} />)
    const [marked, discuss] = pair(await row())
    expect(marked.textContent).toBe('Sent ✓')
    expect(marked.disabled).toBe(true)
    expect(presses).toHaveLength(1)
    // Discuss has a mark of its own.
    expect(discuss.textContent).toBe('Discuss')
    expect(discuss.disabled).toBe(false)
    second.unmount()
    // The rows read after the cache's fresh window; a page that opens on a young cached answer sends no read (reqts/page-read-cache.md).
    forgetReads()

    render(<HomeV2 {...props('queue is full')} />)
    expect(button(await row(), 'Second look').disabled).toBe(false)
  })

  it.each<[string, string, Parameters<typeof v2Rows>[0]]>([['Discuss', 'discuss', {}], ['Fix conflict', 'fix', { pr: 'conflict' }]])('keeps %s marked sent across a reload', async (label, op, rows) => {
    const { presses, kickstart } = hub({ ok: true, status: 200, result: {} })
    const props = v2Props({ kickstart, loadRows: async () => v2Rows(rows) })
    const first = render(<HomeV2 {...props} />)
    const at = label === 'Discuss' ? 1 : 0
    fireEvent.click(button(await row(), label))
    await waitFor(() => expect(pair(within(stalled()).getByTestId('v2-stalled-row'))[at]!.textContent).toBe('Sent ✓'))
    first.unmount()
    render(<HomeV2 {...props} />)
    const marked = pair(await row())[at]!
    expect(marked.textContent).toBe('Sent ✓')
    expect(marked.disabled).toBe(true)
    expect(presses.map((p) => p.op)).toEqual([op])
  })

  // Live, 2026-12-22: Set up CI on one release started a second thread five minutes after the first.
  it('keeps Set up CI marked sent across a reload, so one release gets one thread, and opens it again when the blocker changes', async () => {
    const briefs: string[] = []
    const props = (blocker: string): HomeV2Props => v2Props({ kickstart: hub().kickstart, loadRows: async () => [], loadEnv: async () => ({ ...v2Env, releases: [{ repo: 'acme/app', blocker }] }), askWhy: async (brief) => (briefs.push(brief), { threadId: 't1' }) })
    const first = render(<HomeV2 {...props('develop has no CI checks')} />)
    fireEvent.click(button(await row(), 'Set up CI'))
    await waitFor(() => expect(briefs).toHaveLength(1))
    first.unmount()
    const second = render(<HomeV2 {...props('develop has no CI checks')} />)
    const marked = pair(await row())[0]
    expect(marked.textContent).toBe('Sent ✓')
    expect(marked.disabled).toBe(true)
    second.unmount()
    forgetReads()
    render(<HomeV2 {...props('a hold nobody named')} />)
    expect(button(await row(), 'Second look').disabled).toBe(false)
  })

  it('leaves Set up CI pressable when the thread did not start', async () => {
    render(<HomeV2 {...v2Props({ kickstart: hub().kickstart, loadRows: async () => [], loadEnv: async () => ({ ...v2Env, releases: [{ repo: 'acme/app', blocker: 'develop has no CI checks' }] }), askWhy: async () => { throw new Error('no agent') } })} />)
    fireEvent.click(button(await row(), 'Set up CI'))
    await waitFor(() => expect(within(stalled()).getByTestId('v2-stalled-error').textContent).toContain('no agent'))
    expect(button(await row(), /Set up CI|Failed/).disabled).toBe(false)
  })

  // A rerun that fails again can read exactly as before, so a kept mark would lock Retry CI for good.
  it('keeps Retry CI pressable after a reload', async () => {
    const { kickstart } = hub()
    const first = render(<HomeV2 {...v2Props({ kickstart })} />)
    fireEvent.click(button(await row(), 'Retry CI'))
    await waitFor(() => expect(button(stalled(), 'Sent ✓')).toBeDefined())
    first.unmount()
    render(<HomeV2 {...v2Props({ kickstart })} />)
    expect(button(await row(), 'Retry CI').disabled).toBe(false)
  })

  it('reads a Discuss the row no longer offers as a changed row, and rereads the rows', async () => {
    const { kickstart } = hub({ ok: false, status: 409, message: 'discuss is not available on this row' })
    const loadRows = vi.fn(async () => v2Rows())
    render(<HomeV2 {...v2Props({ kickstart, loadRows })} />)
    const discuss = button(await row(), 'Discuss')
    const reads = loadRows.mock.calls.length
    fireEvent.click(discuss)
    await waitFor(() => expect(within(stalled()).getByTestId('v2-stalled-error').textContent).toMatch(/^This row changed since the page read it\./))
    await waitFor(() => expect(loadRows.mock.calls.length).toBeGreaterThan(reads))
    expect(screen.queryByTestId('v2-note')).toBeNull()
  })

  it('Discuss starts a thread itself on a row that offers no discuss and has no thread', async () => {
    const { presses, kickstart } = hub()
    const briefs: string[] = []
    render(<HomeV2 {...v2Props({ kickstart, askWhy: async (brief) => (briefs.push(brief), { threadId: 't1' }), loadRows: async () => v2Rows({ prActions: [{ op: 'rerun-checks' }] }) })} />)
    const discuss = button(await row(), 'Discuss')
    expect(discuss.disabled).toBe(false)
    fireEvent.click(discuss)
    await waitFor(() => expect(briefs).toHaveLength(1))
    expect(presses).toEqual([])
    expect(within(stalled()).queryByTestId('v2-stalled-why')).toBeNull()
  })

  // Live, 2026-12-22: 17 red PRs had an ended thread and offered only `open` and `reply`, so Discuss was refused on each.
  it('Discuss opens the live thread of a row that offers no discuss', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { presses, kickstart } = hub()
    render(<HomeV2 {...v2Props({ kickstart, loadRows: async () => v2Rows({ prActions: [{ op: 'open' }, { op: 'reply' }], threadUrl: 'https://t3.example/thread/9' }) })} />)
    fireEvent.click(button(await row(), 'Discuss'))
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://t3.example/thread/9', '_blank', 'noreferrer'))
    expect(presses).toEqual([])
  })
})

// Live, 2026-12-04: five CI RED rows showed a grey Retry CI ("This PR row does not offer Retry CI right now") because a thread was already working on each PR, and a failed press left its error with no way out.
describe('a press the row cannot take', () => {
  it('opens the live thread already working on the PR, and sends nothing', async () => {
    const { presses, kickstart } = hub()
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    render(<HomeV2 {...v2Props({ kickstart, loadRows: async () => v2Rows({ prActions: [{ op: 'open' }], threadUrl: 'https://t3.example/thread/abc' }) })} />)
    const thread = button(await row(), 'Open thread')
    expect(thread.title).toBe('PR acme/app#91 or story acme/app#7 offers no action that restarts it right now. This opens the live thread.')
    fireEvent.click(thread)
    expect(presses).toEqual([])
    expect(open.mock.calls[0]?.[0]).toBe('https://t3.example/thread/abc')
  })

  it('links the PR on GitHub when no thread is working on it', async () => {
    const { kickstart } = hub()
    render(<HomeV2 {...v2Props({ kickstart, loadRows: async () => v2Rows({ prActions: [{ op: 'open-pr' }] }) })} />)
    const link = within(await row()).getByRole('link', { name: 'Open PR ↗' }) as HTMLAnchorElement
    expect(link.href).toBe('https://github.com/acme/app/pull/91')
    expect(link.title).toBe('PR acme/app#91 or story acme/app#7 offers no action that restarts it right now.')
  })

  it('clears a refused press with Dismiss and offers the PR', async () => {
    const { kickstart } = hub({ ok: false, status: 403, message: 'rerun-checks needs the maintainer role' })
    render(<HomeV2 {...v2Props({ kickstart })} />)
    fireEvent.click(button(await row(), 'Retry CI'))
    const error = await waitFor(() => within(stalled()).getByTestId('v2-stalled-error'))
    expect((within(error).getByRole('link', { name: 'Open PR ↗' }) as HTMLAnchorElement).href).toBe('https://github.com/acme/app/pull/91')
    fireEvent.click(within(error).getByRole('button', { name: 'Dismiss' }))
    expect(within(stalled()).queryByTestId('v2-stalled-error')).toBeNull()
    expect(button(await row(), 'Retry CI').disabled).toBe(false)
  })
})

describe('a merge the hub gave up on', () => {
  const props = (kickstart: NonNullable<HomeV2Props['kickstart']>): HomeV2Props => v2Props({ kickstart, loadRows: async () => v2Rows({ pr: 'refused', prActions: [{ op: 'merge', confirm: 'Merge this PR? It is held: x' }, { op: 'discuss' }] as never }) })
  it('asks once, then merges on the second click', async () => {
    const { presses, kickstart } = hub()
    render(<HomeV2 {...props(kickstart)} />)
    fireEvent.click(button(await row(), 'Merge'))
    expect(presses).toEqual([])
    const confirm = button(stalled(), 'Confirm merge')
    expect(confirm.title).toBe('Merge this PR? It is held: x')
    fireEvent.click(confirm)
    await waitFor(() => expect(presses.map((p) => p.op)).toEqual(['merge']))
  })

  it('Cancel puts the button back and sends nothing', async () => {
    const { presses, kickstart } = hub()
    render(<HomeV2 {...props(kickstart)} />)
    fireEvent.click(button(await row(), 'Merge'))
    fireEvent.click(button(stalled(), 'Cancel'))
    expect(button(stalled(), 'Merge').disabled).toBe(false)
    expect(presses).toEqual([])
  })
})

describe('a sent mark', () => {
  // The same check can fail again word for word, so a mark with no end locks the button for good.
  it('expires, so a failure that reads the same can be pressed again', async () => {
    const { kickstart } = hub({ ok: true, status: 200, result: {} })
    const props = v2Props({ kickstart, loadRows: async () => v2Rows({ pr: 'conflict' }) })
    const first = render(<HomeV2 {...props} />)
    fireEvent.click(button(await row(), 'Fix conflict'))
    await waitFor(() => expect(button(stalled(), 'Sent ✓').disabled).toBe(true))
    first.unmount()
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000)
    render(<HomeV2 {...props} />)
    expect(button(await row(), 'Fix conflict').disabled).toBe(false)
  })
})

describe('a held release row', () => {
  // A rerun that fails again leaves the same blocker text, so a kept mark would never clear.
  it('says the press was sent and keeps no mark', async () => {
    const reruns: string[] = []
    const loadEnv = async (): Promise<typeof v2Env> => ({ ...v2Env, releases: [{ repo: 'acme/app', blocker: 'staging smoke test has not passed since the last merge' }] })
    const props = v2Props({ loadEnv, loadRows: async () => [], kickstart: { act: async () => ({ ok: true }), rerunRelease: async (_repo, check) => (reruns.push(check), { ok: true }) } })
    const first = render(<HomeV2 {...props} />)
    fireEvent.click(button(await row(), 'Rerun smoke'))
    await waitFor(() => expect(button(stalled(), 'Sent ✓')).toBeDefined())
    expect(reruns).toEqual(['smoke'])
    first.unmount()
    render(<HomeV2 {...props} />)
    expect(button(await row(), 'Rerun smoke').disabled).toBe(false)
  })
})
