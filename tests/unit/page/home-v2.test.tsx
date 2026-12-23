// @vitest-environment jsdom
// docketship#5078: the /v2 home beside the current home. Loading dashes, empty lines, `(sample)` labels, live values and the stored theme choice.
import { expectMoreMenuHoldsTheme } from '../../helpers/v2-more-menu.js'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JSX } from 'react'
import type { EnvView } from '../../../packages/hub/src/env-service.ts'
import type { AttentionRow } from '../../../src/core/attention.js'
import type { RunwayResponse } from '../../../src/usage/runway-response.js'
import { HomeV2, StalledRows, type HomeV2Props } from '../../../src/page/v2/home-v2.js'
import { stalledView } from '../../../src/page/v2/model.js'
import { bugView, type BugList, type ListedBug } from '../../../src/core/bug-budget.js'
import type { WhyLine } from '../../../src/core/why-live.js'
import { V2_THEME_KEY } from '../../../src/page/v2/theme.js'
import { forgetReads } from '../../../src/page/v2/read-cache.js'
import { useOrders } from '../../../src/page/v2/use-orders.js'
import type { PriorityApi } from '../../../src/page/priority-types.js'
import { TEST_OWNER } from '../../helpers/test-owner.js'

// Another file in the same worker can leave a repo filter in localStorage or the URL (`?repos=`), which hides these fixtures' repos.
beforeEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/v2')
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  history.replaceState(null, '', '/v2')
})

const priority: PriorityApi = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const env: EnvView = {
  owner: TEST_OWNER,
  machines: [
    { machine: 'alpha', state: 'hot', loadOne: 9, maxLoad: 8, cores: 4, loadPerCore: 2.25, cpuBusy: 0.99, freeMemoryPct: 25, slots: { total: 4, busy: 3, reserved: 1, waiting: 2 } },
    { machine: 'beta', state: 'ok', loadOne: 2, maxLoad: 8, cores: 4, loadPerCore: 0.5, cpuBusy: 0.55, freeMemoryPct: 50, slots: { total: 4, busy: 1, reserved: 1, waiting: 0 } },
  ],
  machinesDown: [], reserveSlots: 2,
  chips: [{ id: 'merges', label: 'Merges', state: 'off', deltaPct: 212.5, today: 25, normal: 8, day: '2026-11-30' }],
  ci: [{ repo: 'acme/app', off: true, deltaMin: -1.7, lastWeekMin: 5, thisWeekMin: 3.3 }],
  releases: [{ repo: 'acme/app', blocker: 'develop CI not green' }],
  develop: [],
  series: { days: [], repos: [] },
  workLeft: { days: 7, estimate: false, addEpicBy: '2026-12-08', epics: [], repos: [{ repo: 'acme/app', days: 7, addEpicBy: null, open: 31, perDay: 1.3, donePct: 10 }] },
}
const attention: AttentionRow[] = [{ repo: 'acme/app', key: 'story:acme/app#7', kind: 'story', title: 'Story 7', updatedAt: '2026-11-01T00:00:00Z', presentation: { need: 'answer' } }]
const runway: RunwayResponse = {
  accounts: [{ key: 'k', label: 'Team 1', kind: 'claude-subscription', sources: [], usdLeft: null, windows: [{ name: '7d', usedPct: 88, resetAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }], projection: null }],
  signInProblems: [], providers: [], machineProblems: [],
  reserve: { windowDays: 14, dataDays: 0, measured: false, accounts: [] },
  pool: { launches: { kind: 'steady' }, interactive: { kind: 'steady' }, throttle: { kind: 'steady' }, inputs: { slope7dPctPerH: 0.5, slope5hPctPerH: null, windowMinutes: 120, accountsWithoutBurn: [] } },
  openrouter: null,
  series: {},
}

const never = <T,>(): Promise<T> => new Promise<T>(() => undefined)
function props(over: Partial<HomeV2Props> = {}): HomeV2Props {
  return { loadEnv: async () => env, priority, loadAttention: async () => attention, loadRunway: async () => runway, loadScorecard: async () => [], loadRows: async () => [], askWhy: async () => ({ threadId: 't1' }), envPollMs: 3_600_000, ...over }
}
const home = (over?: Partial<HomeV2Props>): JSX.Element => <HomeV2 {...props(over)} />

describe('HomeV2 states', () => {
  it('shows each panel frame with a dash for its number while the reads are pending', () => {
    render(home({ loadEnv: never, loadAttention: never, loadRunway: never }))
    for (const panel of ['fleet', 'capacity', 'finishing', 'moving', 'stalled', 'needs-you', 'by-repo']) expect(screen.getByTestId(`v2-${panel}`)).toBeTruthy()
    expect(within(screen.getByTestId('v2-fleet')).getByTestId('v2-key-number').textContent).toBe('–')
    expect(within(screen.getByTestId('v2-capacity')).getByTestId('v2-key-number').textContent).toBe('–')
  })

  it('prints one line in an empty panel', async () => {
    render(home({ loadAttention: async () => [], loadEnv: async () => ({ ...env, releases: [] }) }))
    await screen.findByText('No stalled epics')
    expect(screen.getByText(`Nothing waits on ${TEST_OWNER.name}`)).toBeTruthy()
    expect(screen.getByText('No epic at 80% or more')).toBeTruthy()
  })
})

describe('HomeV2 data', () => {
  it('draws the fleet and the pace from the environment read', async () => {
    render(home())
    const fleet = screen.getByTestId('v2-fleet')
    await waitFor(() => expect(within(fleet).getByTestId('v2-key-number').textContent).toContain('4 / 8'))
    expect(within(fleet).getByText('99% HOT')).toBeTruthy()
    expect(within(fleet).getByTestId('v2-parked').textContent).toContain('2')
    expect(screen.getByTestId('v2-moving').textContent).toContain('▲ 3.1×')
  })

  it('draws the capacity pools from the runway read', async () => {
    render(home())
    const cap = screen.getByTestId('v2-capacity')
    await within(cap).findByText('TEAM 1')
    expect(cap.textContent).toContain('88%')
  })

  // The owner, 2026-12-03 (option A of the Capacity design sprint): each pool reads its usage now and its forecast at the
  // reset, draws the forecast as a hatched run past the fill, and marks the even-pace point under the bar.
  it('reads now → at reset, hatches the forecast and marks even pace', async () => {
    const hour = 3_600_000
    const projection = { launches: { kind: 'unknown' }, interactive: { kind: 'unknown' }, throttle: { kind: 'unknown' }, used7dPct: 69, inputs: { slope7dPctPerH: 0.5, readings7d: 12, slope5hPctPerH: null, readings5h: 0, windowMinutes: 120 } } as const
    const withBurn: RunwayResponse = { ...runway, accounts: [{ ...runway.accounts[0]!, label: 'Team 2', windows: [{ name: '7d', usedPct: 69, resetAt: new Date(Date.now() + 26 * hour).toISOString() }], projection }] }
    render(home({ loadRunway: async () => withBurn }))
    const cap = screen.getByTestId('v2-capacity')
    await within(cap).findByText('TEAM 2')
    expect(within(cap).getByTestId('v2-cap-number').textContent).toBe('69 → 82%')
    expect(within(cap).getByTestId('v2-cap-forecast').style.width).toBe('13%')
    expect(within(cap).getByTestId('v2-cap-pace').style.left).toMatch(/^8[45](\.\d)?%$/)
  })

  it('draws Antigravity display-only pools without a launch cap tick and leaves the Claude headline margin unchanged', async () => {
    const hour = 3_600_000
    const agyProjection = { launches: { kind: 'unknown' }, interactive: { kind: 'unknown' }, throttle: { kind: 'unknown' }, used7dPct: 12, inputs: { slope7dPctPerH: 0.5, readings7d: 6, slope5hPctPerH: null, readings5h: 0, windowMinutes: 120 } } as const
    const withAgy: RunwayResponse = {
      ...runway,
      accounts: [
        ...runway.accounts,
        { key: 'agy-g', label: 'Agy Gemini', kind: 'antigravity', sources: [{ machineId: 'machine-a', instanceId: 'antigravity' }], usdLeft: null, windows: [{ name: '7d', usedPct: 12, resetAt: new Date(Date.now() + 26 * hour).toISOString() }], projection: agyProjection },
        { key: 'agy-3p', label: 'Agy 3P', kind: 'antigravity', sources: [{ machineId: 'machine-a', instanceId: 'antigravity' }], usdLeft: null, windows: [{ name: '7d', usedPct: 0, resetAt: null }], projection: null },
      ],
    }
    render(home({ loadRunway: async () => withAgy }))
    const cap = screen.getByTestId('v2-capacity')
    await within(cap).findByText('AGY GEMINI')
    expect(within(cap).getByText('AGY 3P')).toBeTruthy()
    // Claude pool still has a dashed launch-cap tick; the two Antigravity pools do not.
    expect(within(cap).getAllByTestId('v2-cap-tick')).toHaveLength(1)
    // Gemini has forecast 12 + 0.5*26 = 25% and even-pace caret; untouched 3P reads 0% with no caret.
    expect(cap.textContent).toContain('12 → 25%')
    expect(cap.textContent).toContain('0%')
    expect(within(cap).getAllByTestId('v2-cap-pace')).toHaveLength(2)
    // Headline margin stays identical to Claude-only runway (Team 1 at 88% over 70% cap -> -3D).
    expect(within(cap).getByTestId('v2-key-number').textContent).toBe('-3D')
  })
})

describe('HomeV2 Moving rows', () => {
  it('draws five equal rows: three paces, Fixed 1st try and Reverted', async () => {
    const today = new Date().toISOString().slice(0, 10)
    const rows = [
      { repo: 'acme/app', day: today, metric: 'fix-first-try' as const, hits: 86, total: 100, sumMs: 0 },
      { repo: 'acme/app', day: today, metric: 'hands-off-merge' as const, hits: 65, total: 65, sumMs: 0 },
    ]
    render(home({ loadScorecard: async () => rows }))
    const moving = screen.getByTestId('v2-moving')
    await waitFor(() => expect(moving.textContent).toContain('of 65 merged'))
    for (const label of ['PRs landed', 'Stories closed', 'Epics closed', 'Fixed 1st try', 'Reverted']) expect(moving.textContent, label).toContain(label)
    expect(within(moving).getByText('▲ 3.1×').style.color).toContain('--v2-green-text')
  })
})

const DAYS = Array.from({ length: 14 }, (_, i) => `2026-11-${String(17 + i).padStart(2, '0')}`)
const withSeries = (prs: number[], issues: number[]): EnvView => ({ ...env, chips: [...env.chips, { id: 'stories', label: 'Stories', state: 'ok', deltaPct: 0, today: 1, normal: 1, day: '2026-11-30' }], series: { days: DAYS, repos: [{ repo: 'acme/app', prs, issues }] } })

// docketship#5083: the By repo sparklines and the Moving chart draw the hub's 14-day series, and no `(sample)` label stays.
describe('HomeV2 14-day series', () => {
  const prs = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 4]
  const issues = [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 4]

  it('draws By repo\'s PRs landed and issues closed from the series, with no sample note, and keeps CI and release live', async () => {
    // docketship#5106: the panel renders only the markup of its width band, so the test pins the desktop width it
    // describes. CI's jsdom window was narrower than 1024px, so the band left the eight-column table out.
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1440)
    try {
      render(home({ loadEnv: async () => withSeries(prs, issues) }))
      const panel = screen.getByTestId('v2-by-repo')
      await within(panel).findAllByText('app')
      expect(within(panel).getAllByRole('table').length).toBeGreaterThan(0)
      const lines = [...panel.querySelectorAll('polyline')].map((p) => p.getAttribute('points'))
      // 2 repo rows (All repos, app) x 2 sparklines. The app row's PRs line: 12 empty days at y 17, then 2 and 4 against a busiest day of 4.
      expect(lines).toHaveLength(4)
      expect(lines[2]).toBe('0,17 9.2,17 18.5,17 27.7,17 36.9,17 46.2,17 55.4,17 64.6,17 73.8,17 83.1,17 92.3,17 101.5,17 110.8,9.5 120,2')
      expect(panel.textContent).not.toMatch(/sample/i)
      expect(panel.querySelector('[title*="Sample"]')).toBeNull()
      expect(panel.textContent).toContain('1.7 min faster')
      expect(panel.textContent).toContain('held · develop CI')
    } finally {
      width.mockRestore()
    }
  })

  it('runs the phone band\'s cards, and no table, under the desktop band\'s width (#5106), with no sample note', async () => {
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390)
    try {
      render(home({ loadEnv: async () => withSeries(prs, issues) }))
      const panel = screen.getByTestId('v2-by-repo')
      await within(panel).findAllByText('app')
      expect(within(panel).queryAllByRole('table')).toHaveLength(0)
      expect(panel.textContent).not.toMatch(/sample/i)
    } finally {
      width.mockRestore()
    }
  })

  it('draws the Moving chart as daily multiples of normal from the same series, with no (sample) label', async () => {
    render(home({ loadEnv: async () => withSeries([2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 4], issues) }))
    const moving = screen.getByTestId('v2-moving')
    await waitFor(() => expect(moving.textContent).toContain('▲ 3.1×'))
    // The median of the PRs is 2, so a day of 2 sits on the dashed normal line (y 83.5), 1 PR at half of it (95.5) and 4 PRs at twice it (59.6).
    expect(screen.getByTestId('v2-chart-prs').getAttribute('points')).toBe('0.0,83.5 30.8,83.5 61.5,83.5 92.3,83.5 123.1,83.5 153.8,83.5 184.6,83.5 215.4,83.5 246.2,83.5 276.9,83.5 307.7,83.5 338.5,83.5 369.2,95.5 400.0,59.6')
    expect(screen.getByTestId('v2-chart-stories')).toBeTruthy()
    expect(moving.textContent).not.toMatch(/sample/i)
    expect(moving.querySelector('[title*="ample"]')).toBeNull()
  })

  it('reads dashes and draws no line while the hub sends no days', async () => {
    render(home())
    const moving = screen.getByTestId('v2-moving')
    await waitFor(() => expect(moving.textContent).toContain('▲ 3.1×'))
    expect(screen.queryByTestId('v2-chart-prs')).toBeNull()
    const panel = screen.getByTestId('v2-by-repo')
    await within(panel).findAllByText('app')
    expect(panel.querySelectorAll('polyline')).toHaveLength(0)
  })
})

describe('HomeV2 build (docketship#5170)', () => {
  it('shows the live build at the foot of the MORE menu as seven characters', async () => {
    render(home({ loadBuild: async () => 'abcdef0123456789' }))
    fireEvent.click(screen.getByRole('button', { name: /MORE/ }))
    expect((await screen.findByTestId('v2-build')).textContent).toBe('Build abcdef0')
  })
})

describe('HomeV2 hidden needs', () => {
  it('counts the owner-queue rows of repos the filter hides, as v1 does', async () => {
    history.replaceState(null, '', '/v2?repos=acme/other')
    const rows: AttentionRow[] = [...attention, { repo: 'acme/other', key: 'story:acme/other#1', kind: 'story', title: 'Story 1', updatedAt: '2026-11-01T00:00:00Z', presentation: { need: 'answer' } }]
    render(home({ loadAttention: async () => rows }))
    expect((await screen.findByTestId('v2-hidden-needs')).textContent).toBe('1 hidden need you')
  })

  it('shows no notice when the filter hides nothing', async () => {
    render(home())
    await waitFor(() => expect(screen.getByTestId('v2-needs-you').textContent).toContain('NEEDS YOU1'))
    expect(screen.queryByTestId('v2-hidden-needs')).toBeNull()
  })
})

describe('HomeV2 theme', () => {
  it('stores the choice under its own key and a reload keeps it', async () => {
    const first = render(home())
    const root = (): HTMLElement => screen.getByTestId('v2-root')
    expect(root().getAttribute('data-v2-theme')).toBe('system')
    // The theme switch sits inside the More menu.
    expect(screen.queryByRole('button', { name: 'DARK' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /MORE/ }))
    fireEvent.click(screen.getByRole('button', { name: 'DARK' }))
    expect(root().getAttribute('data-v2-theme')).toBe('dark')
    expect(localStorage.getItem(V2_THEME_KEY)).toBe('dark')
    first.unmount()
    render(home())
    expect(screen.getByTestId('v2-root').getAttribute('data-v2-theme')).toBe('dark')
    fireEvent.click(screen.getByRole('button', { name: /MORE/ }))
    expect(screen.getByRole('button', { name: 'DARK' }).getAttribute('aria-pressed')).toBe('true')
  })
})

// The owner, 2026-12-04: the Needs page had no link in Home's header menu.
describe('HomeV2 MORE menu', () => {
  it('links Stats beside the theme switch and puts NEEDS in the top-level nav', () => {
    render(home())
    expect(within(screen.getByRole('navigation', { name: 'Pages' })).getByRole('link', { name: 'NEEDS' }).getAttribute('href')).toBe('/needs')
    expectMoreMenuHoldsTheme('Stats')
    expect(screen.getByRole('link', { name: 'Stats' }).getAttribute('href')).toBe('/stats')
  })
})

describe('HomeV2 phone menu', () => {
  // The hamburger shows only at 760px and below (home-v2.css); jsdom applies no stylesheet, so its trigger stays
  // `display: none` here and the queries pass `hidden: true` to reach it.
  it('holds every page, the repo filter and the theme switch, and closes on Escape', () => {
    render(home())
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    const panel = screen.getByRole('navigation', { name: 'Pages menu', hidden: true })
    const links = within(panel).getAllByRole('link', { hidden: true }).map((a) => a.textContent)
    expect(links).toEqual(['Home', 'Needs you', 'Rows', 'Priority', 'Merge lane', 'Stats', 'Scorecard', 'Lessons', 'Nightly review', 'Settings', 'Docs', 'API'])
    expect(within(panel).queryByRole('group', { name: 'Repos in view', hidden: true })).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: /^Repos:/, hidden: true }))
    expect(within(panel).getByRole('group', { name: 'Repos in view', hidden: true })).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: 'DARK', hidden: true }))
    expect(screen.getByTestId('v2-root').getAttribute('data-v2-theme')).toBe('dark')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('navigation', { name: 'Pages menu', hidden: true })).toBeNull()
  })
})

// docketship#5083: the Stalled panel's Retry CI, Fix conflict and Rerun smoke act through the hub. With no rows read, every other button and Discuss start a thread;
// the home's rows turn Second look and Discuss into row verbs (home-v2-stalled-press.test.tsx).
describe('HomeV2 kickstart buttons', () => {
  const line = (cause: 'ci-red' | 'conflict' | 'waiting', pr: string | null): WhyLine => ({
    epic: { ref: `acme/app#1-${cause}`, name: 'Epic one' }, ref: 'acme/app#7', title: 't', pr: 'PR #91', chain: cause === 'waiting' ? 'waits on #8' : null, sentence: cause === 'conflict' ? 'Conflicts with develop.' : 'test-app red.',
    targets: [...(pr === null ? [] : [`pr:${pr}`]), 'story:acme/app#7'], button: null, tone: 'stuck', track: [], cause,
  })
  const rowsOf = (...lines: WhyLine[]): ReturnType<typeof stalledView>['rows'] => stalledView(lines, [{ repo: 'acme/app', blocker: 'staging smoke test has not passed since the last merge' }, { repo: 'acme/lib', blocker: 'develop CI is not green' }, { repo: 'acme/doc', blocker: 'bug past budget' }]).rows

  function setup(result: unknown = { ok: true, status: 200, result: {} }) {
    const calls = { act: [] as Array<[string, string]>, release: [] as Array<[string, string]>, discuss: [] as string[], reload: 0 }
    const kickstart = { act: async (key: string, op: 'rerun-checks' | 'fix') => (calls.act.push([key, op]), result), rerunRelease: async (repo: string, kind: 'ci' | 'smoke') => (calls.release.push([repo, kind]), result) }
    render(<StalledRows rows={rowsOf(line('ci-red', 'acme/app#91'), line('conflict', 'acme/app#92'), line('waiting', null))} kickstart={kickstart} discuss={(brief) => calls.discuss.push(brief)} reload={() => { calls.reload += 1 }} />)
    return calls
  }

  it('labels each row by its cause: Retry CI, Fix conflict, Second look, and a release by the check that holds it', () => {
    setup()
    expect(screen.getAllByRole('button').map((b) => b.textContent).filter((t) => t !== 'Discuss')).toEqual(['Retry CI', 'Fix conflict', 'Second look', 'Rerun smoke', 'Retry CI', 'Second look'])
  })

  it('Retry CI presses rerun-checks on the stalled epic\'s PR row, says so in the row, and starts no thread', async () => {
    const calls = setup()
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry CI' })[0] as HTMLElement)
    await screen.findByRole('button', { name: 'Sent ✓' })
    expect(calls.act).toEqual([['pr:acme/app#91', 'rerun-checks']])
    expect(calls.reload).toBe(1)
    expect(calls.discuss).toEqual([])
  })

  // docketship#5261: the press sends the line's target exactly, so a target carrying the hub row's case reaches that row.
  it('presses Retry CI on the target\'s own key, capitals and all', async () => {
    const act: Array<[string, string]> = []
    render(<StalledRows rows={rowsOf(line('ci-red', 'Acme/App#2126'))} kickstart={{ act: async (key: string, op: 'rerun-checks' | 'fix' | 'start') => (act.push([key, op]), { ok: true }), rerunRelease: async () => ({ ok: true }) }} discuss={() => undefined} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry CI' })[0] as HTMLElement)
    await waitFor(() => expect(act).toEqual([['pr:Acme/App#2126', 'rerun-checks']]))
  })

  it('Fix conflict presses fix on the conflicting PR row', async () => {
    const calls = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Fix conflict' }))
    await waitFor(() => expect(calls.act).toEqual([['pr:acme/app#92', 'fix']]))
    expect(calls.discuss).toEqual([])
  })

  it('Rerun smoke and a release\'s Retry CI call the hub\'s rerun-release with the check', async () => {
    const calls = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Rerun smoke' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry CI' })[1] as HTMLElement)
    await waitFor(() => expect(calls.release).toEqual([['acme/app', 'smoke'], ['acme/lib', 'ci']]))
    expect(calls.act).toEqual([])
  })

  it('says why in the row when the hub refuses (a viewer below the role), and starts no thread', async () => {
    const calls = setup({ ok: false, status: 403, message: 'Re-run checks needs the maintainer role; dana-dev is a guest.' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry CI' })[0] as HTMLElement)
    const error = await screen.findByRole('alert')
    expect(error.textContent).toContain('Re-run checks needs the maintainer role; dana-dev is a guest.')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(calls.reload).toBe(0)
    expect(calls.discuss).toEqual([])
  })

  // docketship#5109: a release held by a bug past budget presses Start on the repo's first bug past budget; Retry CI would rerun a green CI.
  it('a release held by bug past budget reads the repo\'s bugs and Fix presses Start on the first bug past budget', async () => {
    const createdAt = new Date(Date.now() - 20 * 86_400_000).toISOString()
    const bug: ListedBug = { key: 'story:acme/app#2080', number: 2080, title: 'old bug', url: 'https://github.com/acme/app/issues/2080', tier: 'broken', tierSet: false, createdAt, failedFixes: 0, fixState: 'no fix yet', view: bugView({ tier: null, createdAt, failedFixes: 0 }, Date.now()) }
    const asked: string[] = []
    const act: Array<[string, string]> = []
    const discussed: string[] = []
    const kickstart = { act: async (key: string, op: 'rerun-checks' | 'fix' | 'start') => (act.push([key, op]), { ok: true }), rerunRelease: async () => ({ ok: true }) }
    const loadBugs = async (repo: string): Promise<BugList> => (asked.push(repo), { listed: [bug], hidden: 0, found: 0, fixed: 0 })
    render(home({ loadEnv: async () => ({ ...env, releases: [{ repo: 'acme/app', blocker: 'bug past budget' }] }), loadBugs, kickstart, askWhy: async (brief) => (discussed.push(brief), { threadId: 't1' }) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Fix #2080' }))
    await waitFor(() => expect(act).toEqual([['story:acme/app#2080', 'start']]))
    expect(asked).toContain('acme/app')
    expect(screen.queryByRole('button', { name: 'Retry CI' })).toBeNull()
    expect(discussed).toEqual([])
  })

  it('a release held by bug past budget keeps Second look while the bug read fails', async () => {
    render(home({ loadEnv: async () => ({ ...env, releases: [{ repo: 'acme/app', blocker: 'bug past budget' }] }), loadBugs: async () => { throw new Error('no hub') } }))
    expect(await screen.findByRole('button', { name: 'Second look' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry CI' })).toBeNull()
  })

  it('Second look and Discuss start a thread when no rows were read', () => {
    const calls = setup()
    fireEvent.click(screen.getAllByRole('button', { name: 'Second look' })[0] as HTMLElement)
    fireEvent.click(screen.getAllByRole('button', { name: 'Discuss' })[0] as HTMLElement)
    expect(calls.discuss).toHaveLength(2)
    expect(calls.act).toEqual([])
  })
})

// Button feedback: a Stalled button and a panel's Discuss bubble show a spinner and aria-busy while their call runs, a done word after, and the error in red.
describe('HomeV2 button feedback', () => {
  const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } => {
    let resolve: (value: T) => void = () => undefined
    let reject: (error: Error) => void = () => undefined
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }
  const stalled = (): ReturnType<typeof stalledView>['rows'] => stalledView([{
    epic: { ref: 'acme/app#1', name: 'Epic one' }, ref: 'acme/app#7', title: 't', pr: 'PR #91', chain: null, sentence: 'test-app red.',
    targets: ['pr:acme/app#91', 'story:acme/app#7'], button: null, tone: 'stuck', track: [], cause: 'ci-red',
  }], []).rows

  it('Retry CI shows aria-busy, a spinner and "Sending…" while the hub call runs, then "Sent ✓"', async () => {
    const hold = deferred<{ ok: true }>()
    const kickstart = { act: vi.fn(() => hold.promise), rerunRelease: vi.fn(async () => ({ ok: true })) }
    render(<StalledRows rows={stalled()} kickstart={kickstart} discuss={() => undefined} reload={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry CI' }))
    const busy = await screen.findByRole('button', { name: 'Sending…' })
    expect(busy.getAttribute('aria-busy')).toBe('true')
    expect(busy.querySelector('.v2-spin')).not.toBeNull()
    expect((busy as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Discuss' }) as HTMLButtonElement).disabled).toBe(true)
    hold.resolve({ ok: true })
    const done = await screen.findByRole('button', { name: 'Sent ✓' })
    expect(done.getAttribute('aria-busy')).toBeNull()
  })

  it('a refused press shows the hub message in red beside the button and leaves it clickable', async () => {
    const hold = deferred<unknown>()
    const kickstart = { act: vi.fn(() => hold.promise), rerunRelease: vi.fn(async () => ({ ok: true })) }
    render(<StalledRows rows={stalled()} kickstart={kickstart} discuss={() => undefined} reload={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry CI' }))
    await screen.findByRole('button', { name: 'Sending…' })
    hold.resolve({ ok: false, message: 'guest cannot rerun' })
    const error = await screen.findByText('guest cannot rerun')
    expect(error.className).toContain('v2-err')
    expect((screen.getByRole('button', { name: 'Retry CI' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a stale 409 reads as one plain sentence in the row and reads the rows again', async () => {
    let reloads = 0
    const kickstart = { act: async () => ({ ok: false, status: 409, message: 'rerun-checks is not available on this row' }), rerunRelease: async () => ({ ok: true }) }
    render(<StalledRows rows={stalled()} kickstart={kickstart} discuss={() => undefined} reload={() => { reloads += 1 }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry CI' }))
    const error = await screen.findByRole('alert')
    expect(error.textContent).toContain('Checks are already running, or this PR changed.')
    expect(error.textContent).not.toContain('rerun-checks')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(reloads).toBe(1)
  })

  it('a transport failure offers Retry in the row, which sends the press again', async () => {
    let presses = 0
    const kickstart = { act: async () => { presses += 1; if (presses === 1) throw new Error('the hub is down'); return { ok: true } }, rerunRelease: async () => ({ ok: true }) }
    render(<StalledRows rows={stalled()} kickstart={kickstart} discuss={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry CI' }))
    await screen.findByText('the hub is down')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('button', { name: 'Sent ✓' })
    expect(presses).toBe(2)
  })

  it('a second click while the first press is in flight sends nothing', async () => {
    const hold = deferred<unknown>()
    const kickstart = { act: vi.fn(() => hold.promise), rerunRelease: vi.fn(async () => ({ ok: true })) }
    render(<StalledRows rows={stalled()} kickstart={kickstart} discuss={() => undefined} />)
    const button = screen.getByRole('button', { name: 'Retry CI' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(kickstart.act).toHaveBeenCalledTimes(1)
    hold.resolve({ ok: true })
  })

  it('keeps a pressed row on screen after a success drops it from the data', async () => {
    const kickstart = { act: async () => ({ ok: true }), rerunRelease: async () => ({ ok: true }) }
    const { rerender } = render(<StalledRows rows={stalled()} kickstart={kickstart} discuss={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Retry CI' }))
    await screen.findByRole('button', { name: 'Sent ✓' })
    rerender(<StalledRows rows={[]} kickstart={kickstart} discuss={() => undefined} />)
    expect(screen.getByTestId('v2-stalled-row')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sent ✓' })).toBeTruthy()
  })

  it('offers the PR on GitHub in place of a button the PR row does not offer, names the reason, and sends nothing', () => {
    const act = vi.fn(async () => ({ ok: true }))
    const kickstart = { act, rerunRelease: vi.fn(async () => ({ ok: true })) }
    const rows = stalledView([{
      epic: { ref: 'acme/app#1', name: 'Epic one' }, ref: 'acme/app#7', title: 't', pr: 'PR #91', chain: null, sentence: 'test-app red.',
      targets: ['pr:acme/app#91', 'story:acme/app#7'], button: null, tone: 'stuck', track: [], cause: 'ci-red',
    }], [], {}, [{ key: 'pr:acme/app#91', actions: [{ op: 'open-pr' }] }]).rows
    render(<StalledRows rows={rows} kickstart={kickstart} discuss={() => undefined} />)
    expect(screen.queryByRole('button', { name: 'Retry CI' })).toBeNull()
    const link = screen.getByRole('link', { name: 'Open PR ↗' })
    expect(link.getAttribute('href')).toBe('https://github.com/acme/app/pull/91')
    expect(link.getAttribute('title')).toBe('PR acme/app#91 offers no action that restarts it right now.')
    fireEvent.click(link)
    expect(act).not.toHaveBeenCalled()
  })

  it('a panel Discuss bubble is busy until the thread starts, and a failed start shows its error', async () => {
    const hold = deferred<{ threadId: string }>()
    render(home({ askWhy: vi.fn(() => hold.promise) }))
    const bubble = await screen.findByRole('button', { name: 'Discuss the fleet panel in a new thread' })
    fireEvent.click(bubble)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discuss the fleet panel in a new thread' }).getAttribute('aria-busy')).toBe('true'))
    hold.reject(new Error('no thread service'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discuss the fleet panel in a new thread' }).getAttribute('aria-busy')).toBeNull())
    expect(screen.getAllByText(/no thread service/).some((e) => e.className.includes('v2-err'))).toBe(true)
  })
})

// docketship#5465: a failed order read is an inline error with Retry in its panels, never an empty "0 of 0" line; a release kickstart reads the page's own reads again; a held row follows the repo filter.
describe('HomeV2 reads and presses (#5465)', () => {
  beforeEach(() => forgetReads())
  const order = { order: { version: 1, epics: [] }, epics: {}, stories: {}, cycles: [] } as unknown as Awaited<ReturnType<PriorityApi['load']>>
  const priorityOf = (repos: PriorityApi['repos']): PriorityApi => ({ repos, load: async () => order, save: async () => order })

  it('shows an inline error and Retry in Finishing when the order list fails, then reads again on Retry', async () => {
    const repos = vi.fn<PriorityApi['repos']>().mockRejectedValueOnce(new Error('order service down')).mockResolvedValue([])
    render(home({ priority: priorityOf(repos) }))
    const finishing = screen.getByTestId('v2-finishing')
    const alert = await within(finishing).findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load finishing: order service down")
    expect(within(finishing).queryByText('No epic at 80% or more')).toBeNull()
    expect(within(screen.getByTestId('v2-stalled')).getByTestId('v2-key-number').textContent).toBe('–')
    expect(screen.getByTestId('v2-status').textContent).not.toContain('0 of 0 epics stalled')
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await within(finishing).findByText('No epic at 80% or more')
    expect(repos).toHaveBeenCalledTimes(2)
    expect(within(finishing).queryByRole('alert')).toBeNull()
  })

  it('shows the same error when every repo order fails to load', async () => {
    const load = vi.fn<PriorityApi['load']>().mockRejectedValueOnce(new Error('order read 500')).mockResolvedValue(order)
    render(home({ priority: { repos: async () => ['acme/app'], load, save: async () => order } }))
    const alert = await within(screen.getByTestId('v2-finishing')).findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load finishing: order read 500")
    expect(screen.queryByText('No epic at 80% or more')).toBeNull()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await screen.findByText('No epic at 80% or more')
  })

  it('polls the orders on its interval', async () => {
    const repos = vi.fn<PriorityApi['repos']>(async () => [])
    render(home({ priority: priorityOf(repos), envPollMs: 60 }))
    await waitFor(() => expect(repos.mock.calls.length).toBeGreaterThanOrEqual(3))
  })

  it('keeps the newest read when an older poll answers after it', async () => {
    let releaseOld: (repos: string[]) => void = () => undefined
    const repos = vi.fn<PriorityApi['repos']>()
      .mockImplementationOnce(() => new Promise<string[]>((resolve) => { releaseOld = resolve }))
      .mockResolvedValue(['new/repo'])
    const { result } = renderHook(() => useOrders(priorityOf(repos), 3_600_000, () => true))
    await waitFor(() => expect(repos).toHaveBeenCalledTimes(1))
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.repos).toEqual(['new/repo']))
    await act(async () => { releaseOld(['old/repo']) })
    expect(result.current.repos).toEqual(['new/repo'])
  })

  it('links BY REPO BELOW to the By repo panel', async () => {
    render(home())
    const link = await screen.findByRole('link', { name: 'BY REPO BELOW ↓' })
    expect(link.getAttribute('href')).toBe('#by-repo')
    expect(document.getElementById('by-repo')).toBe(screen.getByTestId('v2-by-repo'))
  })

  const heldRelease = { repo: 'acme/app', blocker: 'develop CI not green' }
  it('reads the environment, the rows and the bugs again after a release kickstart', async () => {
    const createdAt = new Date(Date.now() - 20 * 86_400_000).toISOString()
    const bug: ListedBug = { key: 'story:acme/app#2080', number: 2080, title: 'old bug', url: 'https://github.com/acme/app/issues/2080', tier: 'broken', tierSet: false, createdAt, failedFixes: 0, fixState: 'no fix yet', view: bugView({ tier: null, createdAt, failedFixes: 0 }, Date.now()) }
    const loadEnv = vi.fn(async () => ({ ...env, releases: [{ repo: 'acme/app', blocker: 'bug past budget' }] }))
    const loadRows = vi.fn(async () => [])
    const loadBugs = vi.fn(async (): Promise<BugList> => ({ listed: [bug], hidden: 0, found: 0, fixed: 0 }))
    const kickstart = { act: vi.fn(async () => ({ ok: true })), rerunRelease: vi.fn(async () => ({ ok: true })) }
    render(home({ loadEnv, loadRows, loadBugs, kickstart }))
    const fix = await screen.findByRole('button', { name: 'Fix #2080' })
    const before = { env: loadEnv.mock.calls.length, rows: loadRows.mock.calls.length, bugs: loadBugs.mock.calls.length }
    fireEvent.click(fix)
    await waitFor(() => expect(loadEnv.mock.calls.length).toBeGreaterThan(before.env))
    await waitFor(() => expect(loadRows.mock.calls.length).toBeGreaterThan(before.rows))
    await waitFor(() => expect(loadBugs.mock.calls.length).toBeGreaterThan(before.bugs))
  })

  it('keeps a sent release row on screen without counting it as an epic', async () => {
    let pressed = false
    const kickstart = { act: async () => ({ ok: true }), rerunRelease: async () => { pressed = true; return { ok: true } } }
    const loadEnv = vi.fn(async () => ({ ...env, releases: pressed ? [] : [heldRelease] }))
    render(home({ loadEnv, kickstart }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry CI' }))
    await waitFor(() => expect(loadEnv).toHaveBeenCalledTimes(2))
    const panel = screen.getByTestId('v2-stalled')
    expect(await within(panel).findByRole('button', { name: 'Sent ✓' })).toBeTruthy()
    expect(within(panel).getByTestId('v2-key-number').textContent).toBe('0 OF 0 EPICS')
  })

  it('drops a held row when the repo filter changes', async () => {
    let pressed = false
    const kickstart = { act: async () => ({ ok: true }), rerunRelease: async () => { pressed = true; return { ok: true } } }
    const loadEnv = vi.fn(async () => ({ ...env, releases: pressed ? [] : [heldRelease] }))
    render(home({ loadEnv, kickstart, priority: priorityOf(async () => ['acme/app', 'acme/other']) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry CI' }))
    const panel = screen.getByTestId('v2-stalled')
    expect(await within(panel).findByRole('button', { name: 'Sent ✓' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    const menu = screen.getByRole('navigation', { name: 'Pages menu', hidden: true })
    fireEvent.click(within(menu).getByRole('button', { name: /^Repos:/, hidden: true }))
    fireEvent.click(await within(menu).findByRole('checkbox', { name: 'acme/app', hidden: true }))
    await waitFor(() => expect(within(panel).queryByRole('button', { name: 'Sent ✓' })).toBeNull())
    expect(within(panel).queryByText('app release')).toBeNull()
  })
})

describe('HomeV2 emergencies (#5468)', () => {
  const dead = { ...env, machinesDown: [{ machine: 'gamma', reason: 'agent not connected' }, { machine: 'delta', reason: 'last heard 2h ago' }] }

  it('puts each dead machine in the emergency band with its reason, and not in the Fleet panel', async () => {
    render(home({ loadEnv: async () => dead }))
    const band = await screen.findByTestId('v2-emergency')
    const alerts = within(band).getAllByRole('alert')
    expect(alerts.map((a) => a.textContent)).toEqual(['GAMMA DOWN: agent not connected', 'DELTA DOWN: last heard 2h ago'])
    expect(alerts.every((a) => a.getAttribute('data-emergency') === 'machine-down')).toBe(true)
    expect(within(screen.getByTestId('v2-fleet')).queryByTestId('v2-machine-down')).toBeNull()
  })

  it('draws no band while every machine is up', async () => {
    render(home())
    await waitFor(() => expect(screen.getByTestId('v2-fleet').textContent).toContain('BUSY'))
    expect(screen.queryByTestId('v2-emergency')).toBeNull()
  })

  it('draws no red border on a 0 total in the Needs you matrix', async () => {
    // One row waiting on the owner for a short time: nothing is do-now and nothing is over a week, so both totals read 0.
    const fresh: AttentionRow[] = [{ repo: 'acme/app', key: 'story:acme/app#7', kind: 'story', title: 'Story 7', updatedAt: new Date(Date.now() - 3_600_000).toISOString(), presentation: { need: 'answer' } }]
    render(home({ loadAttention: async () => fresh }))
    await waitFor(() => expect(screen.getByTestId('v2-needs-you').textContent).toContain('NEEDS YOU1'))
    const redBorders = [...screen.getByTestId('v2-needs-you').querySelectorAll('[style]')].filter((el) => /border:[^;]*var\(--v2-red-text\)/.test(el.getAttribute('style') ?? ''))
    expect(redBorders.map((el) => el.textContent)).toEqual([])
    const redText = [...screen.getByTestId('v2-needs-you').querySelectorAll('[style]')].filter((el) => /color: var\(--v2-red-text\)/.test(el.getAttribute('style') ?? ''))
    expect(redText.filter((el) => (el.textContent ?? '').trim() === '0').map((el) => el.outerHTML.slice(0, 80))).toEqual([])
  })

  it('still marks a non-zero do-now total in red', async () => {
    const urgent: AttentionRow[] = [{ repo: 'acme/app', key: 'pr:acme/app#9', kind: 'pr', title: 'PR 9', updatedAt: new Date(Date.now() - 3_600_000).toISOString(), presentation: { need: 'merge' } }]
    render(home({ loadAttention: async () => urgent }))
    await waitFor(() => expect(screen.getByTestId('v2-needs-you').textContent).toContain('NEEDS YOU1'))
    const redBorders = [...screen.getByTestId('v2-needs-you').querySelectorAll('[style]')].filter((el) => /border:[^;]*var\(--v2-red-text\)/.test(el.getAttribute('style') ?? ''))
    // Whichever bucket the row falls in, a red border appears only around a non-zero count.
    expect(redBorders.every((el) => /^[1-9]/.test((el.textContent ?? '').trim()))).toBe(true)
  })
})

// docketship#5472 (interface rule 4): each panel's first paint is skeleton blocks at its answer's size, and a failed read draws none.
describe('HomeV2 skeletons (docketship#5472)', () => {
  const panels = ['fleet', 'capacity', 'finishing', 'moving', 'stalled', 'needs-you', 'by-repo']

  it('draws skeleton blocks in every panel while the reads hang, and marks each panel busy', () => {
    forgetReads()
    render(home({ loadEnv: never, loadAttention: never, loadRunway: never, loadRows: never, loadScorecard: never }))
    for (const id of panels) {
      const panel = screen.getByTestId(`v2-${id}`)
      expect(within(panel).getAllByTestId('v2-skeleton').length, id).toBeGreaterThan(0)
      expect(panel.getAttribute('aria-busy'), id).toBe('true')
    }
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('replaces the skeletons with the panels\' contents when the reads answer', async () => {
    forgetReads()
    render(home())
    await waitFor(() => expect(screen.queryAllByTestId('v2-skeleton')).toEqual([]))
    for (const id of panels) expect(screen.getByTestId(`v2-${id}`).getAttribute('aria-busy'), id).toBeNull()
  })

  it('draws no skeleton in the panels whose read failed, and shows the Retry instead', async () => {
    forgetReads()
    render(home({ loadEnv: async () => { throw new Error('env down') }, loadAttention: async () => { throw new Error('attention down') }, loadRunway: async () => { throw new Error('runway down') } }))
    await waitFor(() => expect(within(screen.getByTestId('v2-needs-you')).getByRole('alert')).toBeTruthy())
    expect(within(screen.getByTestId('v2-fleet')).queryByTestId('v2-skeleton')).toBeNull()
    expect(within(screen.getByTestId('v2-capacity')).queryByTestId('v2-skeleton')).toBeNull()
    expect(within(screen.getByTestId('v2-by-repo')).queryByTestId('v2-skeleton')).toBeNull()
  })
})
