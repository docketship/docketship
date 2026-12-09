// @vitest-environment jsdom
// docketship#5082 (reqts/v2-subpages.md, Merge lane): /v2/merge-lane reads the same `GET /api/merge-lane` as /merge-lane and keeps its functions: the pause form with its typed reason, Resume (and
// Resume every repo for a workspace pause), the fold toggle on each batch, the 15 second poll and the read-error notice.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LaneBatch, LaneView } from '../../src/core/merge-lane-card.js'
import type { MergeLaneApi } from '../../src/page/merge-lane-api.js'
import { MergeLaneV2 } from '../../src/page/v2/merge-lane-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { loadAttention } from '../helpers/v2-hidden-needs.js'
import { expectMoreMenuHoldsTheme } from '../helpers/v2-more-menu.js'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const NOW = new Date('2026-12-02T14:21:00Z')
const CHECK_NAMES = ['lint', 'typecheck', 'unit', 'contract', 'integration', 'build', 'test-app', 'e2e', 'deploy']
const checks = (): LaneBatch['checks'] => CHECK_NAMES.map((name, i) => ({ name, state: i < 6 ? 'passed' : i === 6 ? 'running' : 'queued' }))
const pr = (number: number, title: string): LaneBatch['prs'][number] => ({ number, title, url: `https://github.com/acme/app/pull/${number}`, tag: 'in batch', tone: 'green', actions: [{ op: 'open-pr' }] })

const testingBatch = (): LaneBatch => ({
  id: 'batch-0412', base: 'develop', state: 'testing', tone: 'blue', since: '2026-12-02T14:00:00Z', branch: 'merge-lane/candidate-0412', candidateSha: '9f3c2a10000', baseSha: '147562c0000',
  deadline: '2026-12-02T14:32:00Z', checks: checks(), progress: 6 / 9,
  prs: [pr(5092, 'fix(page): the needs page keeps a card'), pr(5095, 'feat(page): /v2 live layout'), pr(5098, 'docs(reqts): the sub-pages follow the design')],
  outcome: 'If green, 3 PRs land in this order: #5092, #5095, #5098',
})

const lane = (over: Partial<LaneView> & { repo: string }): LaneView => ({ paused: null, frozen: null, checks: CHECK_NAMES, formWindowMs: 600_000, testTimeoutMs: 2_700_000, batches: [], ...over })
const ACME = lane({ repo: 'acme/app', batches: [testingBatch()] })
const PAUSED = lane({ repo: 'acme/prediction', paused: { scope: 'repo', reason: 'hotfix freeze', at: '2026-12-02T09:12:00Z' } })

const apiOf = (lanes: LaneView[]): MergeLaneApi & { load: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> } => ({
  load: vi.fn(async () => lanes),
  pause: vi.fn(async () => undefined),
  resume: vi.fn(async () => undefined),
})

const mount = (api: MergeLaneApi, pollMs?: number, extra: Partial<ComponentProps<typeof MergeLaneV2>> = {}) => {
  const askWhy = vi.fn(async () => ({ threadId: 'thread-1' }))
  return { askWhy, ...render(<MergeLaneV2 api={api} askWhy={askWhy} now={() => NOW} timeZone="UTC" storage={memoryStorage()} {...(pollMs === undefined ? {} : { pollMs })} {...extra} />) }
}

describe('MergeLaneV2 (docketship#5082)', () => {
  it('draws the status line, each lane panel, the testing batch and the how-it-works list from the hub lanes', async () => {
    mount(apiOf([ACME, PAUSED]))
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    expect(screen.getByRole('status').textContent).toBe('MERGE LANE3 PRs testing in 1 batch · 2 lanes · 1 paused with 0 PRs waiting')
    expect(within(panel).getByRole('button', { name: /batch-0412/ })).toBeTruthy()
    expect(within(panel).getByText('TESTING')).toBeTruthy()
    expect(within(panel).getByText('merge-lane/candidate-0412')).toBeTruthy()
    expect(within(panel).getByText('14:32')).toBeTruthy()
    expect(within(panel).getByText('· 11 min left')).toBeTruthy()
    expect(within(panel).getByText('6 OF 9')).toBeTruthy()
    expect(within(panel).getByText('· test-app running')).toBeTruthy()
    expect(within(panel).getAllByTestId('v2-ml-pr').map((r) => r.textContent)).toEqual([
      '#5092fix(page): the needs page keeps a cardIN BATCH',
      '#5095feat(page): /v2 live layoutIN BATCH',
      '#5098docs(reqts): the sub-pages follow the designIN BATCH',
    ])
    expect(within(panel).getByText('If green, 3 PRs land in this order: #5092, #5095, #5098')).toBeTruthy()
    expect(within(panel).getByRole('link', { name: 'Open candidate ↗' }).getAttribute('href')).toBe('https://github.com/acme/app/tree/merge-lane/candidate-0412')
    const paused = screen.getByRole('region', { name: 'acme/prediction lane' })
    expect(within(paused).getByText('PAUSED')).toBeTruthy()
    expect(screen.getByRole('region', { name: 'How the lane works' }).querySelectorAll('li')).toHaveLength(5)
  })

  it('posts the typed reason from the pause form and reads again', async () => {
    const api = apiOf([ACME])
    mount(api)
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    expect(within(panel).queryByLabelText('Reason for pausing')).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'Pause the lane' }))
    const pauseButton = within(panel).getByRole('button', { name: 'Pause lane' })
    expect((pauseButton as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(within(panel).getByLabelText('Reason for pausing'), { target: { value: '  deploy window  ' } })
    fireEvent.click(pauseButton)
    await waitFor(() => expect(api.pause).toHaveBeenCalledWith('acme/app', 'deploy window'))
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(within(panel).queryByLabelText('Reason for pausing')).toBeNull())
  })

  it('closes the pause form on Cancel without posting', async () => {
    const api = apiOf([ACME])
    mount(api)
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Pause the lane' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    expect(within(panel).queryByLabelText('Reason for pausing')).toBeNull()
    expect(api.pause).not.toHaveBeenCalled()
  })

  it('shows the pause reason and resumes one repo from the switch and from the Resume button', async () => {
    const api = apiOf([PAUSED])
    mount(api)
    const panel = await screen.findByRole('region', { name: 'acme/prediction lane' })
    expect(panel.textContent).toContain('hotfix freeze')
    expect(panel.textContent).toContain('09:12')
    fireEvent.click(within(panel).getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(api.resume).toHaveBeenCalledWith('acme/prediction'))
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(2))
    await within(panel).findByText('Resumed ✓')
    fireEvent.click(within(panel).getByRole('switch', { name: 'Resume the lane' }))
    await waitFor(() => expect(api.resume).toHaveBeenCalledTimes(2))
  })

  it('offers Resume every repo for a workspace pause and lifts the workspace switch', async () => {
    const api = apiOf([lane({ repo: 'acme/app', paused: { scope: 'workspace', reason: 'incident', at: '2026-12-02T09:12:00Z' } })])
    mount(api)
    await screen.findByText(/Paused \(every repo\)/)
    fireEvent.click(screen.getByRole('button', { name: 'Resume every repo' }))
    expect(api.resume).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Yes, resume every repo' }))
    await waitFor(() => expect(api.resume).toHaveBeenCalledWith(undefined))
  })

  it('shows the failure beside the button when the hub refuses the pause', async () => {
    const api = apiOf([ACME])
    api.pause.mockRejectedValueOnce(new Error('POST /api/merge-lane:pause answered 500'))
    mount(api)
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Pause the lane' }))
    fireEvent.change(within(panel).getByLabelText('Reason for pausing'), { target: { value: 'x' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Pause lane' }))
    expect((await within(panel).findByRole('alert')).textContent).toContain('answered 500')
  })

  it('folds and unfolds a batch from its heading', async () => {
    mount(apiOf([ACME]))
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    const fold = within(panel).getByRole('button', { name: /batch-0412/ })
    expect(fold.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(fold)
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    expect(within(panel).queryAllByTestId('v2-ml-pr')).toHaveLength(0)
    fireEvent.click(fold)
    expect(within(panel).getAllByTestId('v2-ml-pr')).toHaveLength(3)
  })

  it('reads again every 15 seconds and keeps the last lanes under a notice when a read fails', async () => {
    vi.useFakeTimers()
    const api = apiOf([ACME])
    mount(api)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(api.load).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(14_000) })
    expect(api.load).toHaveBeenCalledTimes(1)
    api.load.mockRejectedValueOnce(new Error('GET /api/merge-lane answered 503'))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(api.load).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('alert').textContent).toBe('The merge lane was not read: GET /api/merge-lane answered 503')
    expect(screen.getByRole('region', { name: 'acme/app lane' })).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(api.load).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says so when no repo batches', async () => {
    mount(apiOf([]))
    await screen.findByText(/opts in with merge_batch/)
    expect(screen.getByRole('status').textContent).toContain('No repo uses merge batches yet')
  })

  it('starts a thread about a lane from its Discuss button', async () => {
    const { askWhy } = mount(apiOf([ACME]))
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Discuss' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
    expect(String((askWhy.mock.calls as unknown[][])[0]?.[0])).toContain('acme/app')
  })
})

describe('MergeLaneV2 MORE menu', () => {
  it('puts the page links in the frame menu, beside the theme switch at its foot', async () => {
    mount(apiOf([ACME]))
    expectMoreMenuHoldsTheme('Docs')
  })
})

describe('MergeLaneV2 repos with no lane', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  it('names each repo in view that has no lane and says what gives a repo one', async () => {
    mount(apiOf([ACME]), undefined, { repos: async () => ['acme/app', 'acme/lib', 'acme/quiet'] })
    const line = await screen.findByTestId('v2-ml-no-lane')
    expect(line.textContent).toBe('No lane for acme/lib, acme/quiet. A repo gets a lane when its .github/docketship.yml sets merge_batch and names at least one checks.batch check. Any other repo merges one PR at a time, or through GitHub\'s merge queue.')
  })

  it('leaves out a repo the filter hides, and prints no line when every repo in view has a lane', async () => {
    history.replaceState(null, '', '/merge-lane?repos=acme/app')
    mount(apiOf([ACME]), undefined, { repos: async () => ['acme/app', 'acme/lib'] })
    await screen.findByRole('region', { name: 'acme/app lane' })
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('lane'))
    expect(screen.queryByTestId('v2-ml-no-lane')).toBeNull()
  })
})

describe('MergeLaneV2 lanes hidden by the repo filter', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  it('says how many lanes the filter hides, in the status line and the body, instead of claiming no repo uses batches', async () => {
    history.replaceState(null, '', '/merge-lane?repos=acme/other')
    mount(apiOf([ACME, PAUSED]))
    expect(await screen.findByText('2 lanes hidden by the repo filter', { selector: 'p' })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('2 lanes hidden by the repo filter')
    expect(screen.queryByText(/No repo uses merge batches yet/)).toBeNull()
  })

  it('says 1 lane hidden by the repo filter for a single lane', async () => {
    history.replaceState(null, '', '/merge-lane?repos=acme/other')
    mount(apiOf([ACME]))
    expect(await screen.findByText('1 lane hidden by the repo filter', { selector: 'p' })).toBeTruthy()
  })
})

describe('MergeLaneV2 Retry reading lanes', () => {
  it('offers Retry reading lanes beside the read error and reads again', async () => {
    const api = apiOf([ACME])
    api.load.mockRejectedValueOnce(new Error('GET /api/merge-lane answered 503'))
    mount(api)
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Retry reading lanes' }))
    expect(await screen.findByRole('region', { name: 'acme/app lane' })).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(api.load).toHaveBeenCalledTimes(2)
  })
})

describe('MergeLaneV2 hidden repos (docketship#5357)', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  it('counts the owner-queue rows of repos the filter hides under the repo filter', async () => {
    history.replaceState(null, '', '/v2/merge-lane?repos=acme/app')
    mount(apiOf([ACME]), undefined, { loadBuild: async () => null, loadAttention })
    expect((await screen.findByTestId('v2-hidden-needs')).textContent).toBe('1 hidden need you')
  })
})

const WORKSPACE_PAUSED = lane({ repo: 'acme/app', paused: { scope: 'workspace', reason: 'incident', at: '2026-12-02T09:12:00Z' } })

describe('MergeLaneV2 pause scope (docketship#5457)', () => {
  it('asks before a workspace-wide resume, names the scope, and keeps the lane paused on Keep paused', async () => {
    const api = apiOf([WORKSPACE_PAUSED])
    mount(api)
    await screen.findByText(/Paused \(every repo\)/)
    fireEvent.click(screen.getByRole('switch', { name: 'Resume the lane' }))
    const confirm = screen.getByRole('group', { name: 'Confirm resuming every repo' })
    expect(confirm.textContent).toContain('every repo in the workspace')
    expect(confirm.textContent).toContain('acme/app')
    expect(api.resume).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep paused' }))
    expect(screen.queryByRole('group', { name: 'Confirm resuming every repo' })).toBeNull()
    expect(api.resume).not.toHaveBeenCalled()
  })

  it('opens the pause form as a disclosure: aria-expanded, focused reason input, closes on Escape', async () => {
    const api = apiOf([ACME])
    mount(api)
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    const toggle = within(panel).getByRole('button', { name: 'Pause the lane' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const input = within(panel).getByLabelText('Reason for pausing')
    expect(document.activeElement).toBe(input)
    expect(toggle.getAttribute('aria-controls')).toBe(input.closest('form')?.id)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(within(panel).queryByLabelText('Reason for pausing')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(api.pause).not.toHaveBeenCalled()
  })

  it('disables the header control while a pause is posting', async () => {
    const api = apiOf([ACME])
    let release: () => void = () => undefined
    api.pause.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    mount(api)
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    const toggle = within(panel).getByRole('button', { name: 'Pause the lane' })
    fireEvent.click(toggle)
    fireEvent.change(within(panel).getByLabelText('Reason for pausing'), { target: { value: 'window' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Pause lane' }))
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(true))
    release()
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false))
  })
})

describe('MergeLaneV2 frozen, waiting and empty states (docketship#5457)', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  it('prints the freeze reason, its expiry and the waiting count instead of "No PR is waiting to land"', async () => {
    mount(apiOf([lane({ repo: 'acme/app', frozen: { until: '2026-12-02T16:00:00Z', reason: 'release freeze' }, waiting: 3 })]))
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    expect(panel.textContent).toContain('Frozen: release freeze, until 16:00')
    expect(panel.textContent).toContain('3 PRs waiting to land')
    expect(panel.textContent).not.toContain('No PR is waiting to land')
  })

  it('prints the freeze note above the batches of a frozen lane that has batches', async () => {
    mount(apiOf([lane({ repo: 'acme/app', frozen: { until: '2026-12-02T16:00:00Z', reason: 'release freeze' }, batches: [testingBatch()] })]))
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    expect(panel.textContent).toContain('Frozen: release freeze, until 16:00')
  })

  it('says how long a batch is overdue instead of "due now"', async () => {
    const overdue = { ...testingBatch(), deadline: '2026-12-02T14:11:00Z' }
    mount(apiOf([lane({ repo: 'acme/app', batches: [overdue] })]))
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    expect(within(panel).getByText('· overdue 10 min')).toBeTruthy()
    expect(panel.textContent).not.toContain('due now')
  })

  it('keeps "0 batches open" as text on a paused lane with no batch', async () => {
    mount(apiOf([PAUSED]))
    const panel = await screen.findByRole('region', { name: 'acme/prediction lane' })
    expect(panel.querySelector('.v2-ml-empty')?.textContent).toContain('0 batches open')
    expect(panel.textContent).toContain('hotfix freeze')
  })

  it('names the active repo filter and offers Show all repos when the filter leaves no lane', async () => {
    history.replaceState(null, '', '/merge-lane?repos=acme/other')
    mount(apiOf([]))
    const note = await screen.findByTestId('v2-ml-filter-empty')
    expect(note.textContent).toContain('acme/other')
    expect(screen.queryByText(/No repo uses merge batches yet/)).toBeNull()
    expect(screen.getByRole('status').textContent).not.toContain('No repo uses merge batches yet')
    fireEvent.click(within(note).getByRole('button', { name: 'Show all repos' }))
    await screen.findByText(/opts in with merge_batch/)
    expect(screen.queryByTestId('v2-ml-filter-empty')).toBeNull()
  })

  it('offers Show all repos beside the hidden-lanes line', async () => {
    history.replaceState(null, '', '/merge-lane?repos=acme/other')
    mount(apiOf([ACME]))
    const note = await screen.findByTestId('v2-ml-filter-empty')
    expect(note.textContent).toContain('1 lane hidden by the repo filter')
    fireEvent.click(within(note).getByRole('button', { name: 'Show all repos' }))
    expect(await screen.findByRole('region', { name: 'acme/app lane' })).toBeTruthy()
  })

  it('counts a forming batch in the status line', async () => {
    const forming: LaneBatch = { ...testingBatch(), id: 'batch-0413', state: 'forming', checks: [], branch: undefined, prs: [pr(5101, 'fix(page): a'), pr(5102, 'fix(page): b')] }
    mount(apiOf([lane({ repo: 'acme/app', batches: [forming] })]))
    await screen.findByRole('region', { name: 'acme/app lane' })
    expect(screen.getByRole('status').textContent).toBe('MERGE LANEno batch testing · 2 PRs forming in 1 batch · 1 lane · none paused')
  })

  it('gives a green and a landing batch their own pill tooltip', async () => {
    const green: LaneBatch = { ...testingBatch(), id: 'batch-g', state: 'green' }
    const landing: LaneBatch = { ...testingBatch(), id: 'batch-l', state: 'landing' }
    mount(apiOf([lane({ repo: 'acme/app', batches: [green, landing] })]))
    await screen.findByRole('region', { name: 'acme/app lane' })
    const tip = (id: string): string => String(within(screen.getByTestId(`v2-ml-batch-${id}`)).getByText(id === 'batch-g' ? 'GREEN' : 'LANDING').getAttribute('title'))
    expect(tip('batch-g')).toContain('passed')
    expect(tip('batch-l')).toContain('merging')
    expect(tip('batch-g')).not.toContain('running on the candidate')
    expect(tip('batch-l')).not.toContain('running on the candidate')
  })

  it('shows failed checks as visible text and the check bar as a progressbar', async () => {
    const failed: LaneBatch = { ...testingBatch(), state: 'bisecting', checks: CHECK_NAMES.map((name, i) => ({ name, state: i < 6 ? 'passed' : i === 6 ? 'failed' : 'queued' })) }
    mount(apiOf([lane({ repo: 'acme/app', batches: [failed] })]))
    const panel = await screen.findByRole('region', { name: 'acme/app lane' })
    expect(within(panel).getByText('· 1 failed')).toBeTruthy()
    const bar = within(panel).getByRole('progressbar', { name: 'Checks on the candidate' })
    expect(bar.getAttribute('aria-valuemin')).toBe('0')
    expect(bar.getAttribute('aria-valuemax')).toBe('9')
    expect(bar.getAttribute('aria-valuenow')).toBe('6')
    expect(bar.getAttribute('aria-valuetext')).toBe('6 of 9 checks passed, 1 failed')
  })
})

describe('MergeLaneV2 polls and refresh after a write (docketship#5457)', () => {
  it('keeps the confirmed pause when a slow poll from before the write resolves after it', async () => {
    vi.useFakeTimers()
    const pausedAcme = lane({ repo: 'acme/app', batches: [testingBatch()], paused: { scope: 'repo', reason: 'deploy window', at: '2026-12-02T14:20:00Z' } })
    const api = apiOf([ACME])
    mount(api)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    let releasePoll: (lanes: LaneView[]) => void = () => undefined
    api.load.mockImplementationOnce(() => new Promise<LaneView[]>((resolve) => { releasePoll = resolve }))
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    const panel = screen.getByRole('region', { name: 'acme/app lane' })
    api.load.mockImplementationOnce(async () => [pausedAcme])
    fireEvent.click(within(panel).getByRole('button', { name: 'Pause the lane' }))
    fireEvent.change(within(panel).getByLabelText('Reason for pausing'), { target: { value: 'deploy window' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Pause lane' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(within(panel).getByRole('switch', { name: 'Resume the lane' })).toBeTruthy()
    await act(async () => { releasePoll([ACME]); await vi.advanceTimersByTimeAsync(0) })
    expect(within(panel).getByRole('switch', { name: 'Resume the lane' })).toBeTruthy()
    expect(within(panel).queryByRole('button', { name: 'Pause the lane' })).toBeNull()
  })

  it('does not call a write done when the read after it fails, and says the lanes were not refreshed', async () => {
    const api = apiOf([PAUSED])
    mount(api)
    const panel = await screen.findByRole('region', { name: 'acme/prediction lane' })
    api.load.mockRejectedValueOnce(new Error('GET /api/merge-lane answered 503'))
    fireEvent.click(within(panel).getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(api.resume).toHaveBeenCalledWith('acme/prediction'))
    const alerts = await within(panel).findAllByRole('alert')
    expect(alerts.map((a) => a.textContent).join(' ')).toContain('the lanes were not refreshed')
    expect(within(panel).queryByText('Resumed ✓')).toBeNull()
  })

  it('shows when the lanes were last read beside the error and Retry once a read fails with lanes held', async () => {
    vi.useFakeTimers()
    const api = apiOf([ACME])
    mount(api)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    api.load.mockRejectedValueOnce(new Error('GET /api/merge-lane answered 503'))
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(screen.getByTestId('v2-ml-asof').textContent).toMatch(/^Showing the read of \d\d:\d\d\.$/)
    expect(screen.getByRole('button', { name: 'Retry reading lanes' })).toBeTruthy()
  })

  it('shows no read time when the first read failed', async () => {
    const api = apiOf([ACME])
    api.load.mockRejectedValueOnce(new Error('GET /api/merge-lane answered 503'))
    mount(api)
    await screen.findByRole('alert')
    expect(screen.queryByTestId('v2-ml-asof')).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry reading lanes' })).toBeTruthy()
  })
})

describe('merge-lane-v2.css (docketship#5457)', () => {
  it('sizes the PR status tag column to its content, so a long tag does not overflow a fixed 64px', () => {
    const css = readFileSync('src/page/v2/merge-lane-v2.css', 'utf8')
    const rule = css.split('\n').find((line) => line.startsWith('.v2-root .v2-ml-pr {')) ?? ''
    expect(rule).toContain('grid-template-columns: 52px minmax(0, 1fr) minmax(64px, max-content)')
    expect(rule).not.toMatch(/ 64px;/)
  })
})

// docketship#5472 (interface rule 4): first paint is a lane panel at final size, not a line of text.
describe('MergeLaneV2 skeleton (docketship#5472)', () => {
  it('draws a lane panel of skeleton blocks while the read hangs, with no "Reading…" text and no spinner role', () => {
    forgetReads()
    mount({ load: vi.fn(() => new Promise<never>(() => undefined)), pause: vi.fn(), resume: vi.fn() } as unknown as MergeLaneApi)
    const panel = screen.getByRole('region', { name: 'Merge lane' })
    expect(within(panel).getByTestId('v2-skeleton')).toBeTruthy()
    expect(panel.getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByText(/Reading the merge lane/)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('swaps the skeleton for the lane panels when the read answers', async () => {
    forgetReads()
    mount(apiOf([ACME]))
    await screen.findByRole('region', { name: 'acme/app lane' })
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Merge lane' })).toBeNull()
  })
})
