// docketship#5163: a full page of sample data for the /v2 home in Chromium: two machines, the runway fixture's pools, four finishing epics, seven stalled ones,
// a held release and decisions in every age column.
import type { EnvView } from '../../packages/hub/src/env-service.ts'
import type { RunwayResponse } from '../../src/usage/runway-response.js'
import { v2Env } from './home-v2-props.js'
import { TEST_OWNER } from './test-owner.js'

const runwayFixture = (now: number): RunwayResponse => {
  const hour = 3_600_000
  const at = (h: number): string => new Date(now + h * hour).toISOString()
  const steady = { kind: 'steady' } as const
  return {
    accounts: [
      { key: 'k-work', label: 'Team', kind: 'claude-subscription', sources: [{ machineId: 'host-a', instanceId: 'claude-team' }, { machineId: 'host-b', instanceId: 'claude-team' }], usdLeft: null, windows: [{ name: '5h', usedPct: 12, resetAt: at(2.5) }, { name: '7d', usedPct: 15, resetAt: at(100) }], projection: null },
      { key: 'k-home', label: 'Ultra', kind: 'claude-subscription', sources: [{ machineId: 'host-a', instanceId: 'claude-ultra' }], usdLeft: null, windows: [{ name: '5h', usedPct: 72, resetAt: at(2) }, { name: '7d', usedPct: 71, resetAt: at(31) }], projection: null },
      { key: 'k-max', label: 'Max', kind: 'claude-subscription', sources: [{ machineId: 'host-a', instanceId: 'claude-max' }], usdLeft: null, windows: [{ name: '5h', usedPct: 8, resetAt: at(3) }, { name: '7d', usedPct: 52, resetAt: at(40) }], projection: null },
      { key: 'k-out', label: 'Pro', kind: 'claude-subscription', sources: [], usdLeft: null, windows: [], projection: null },
      { key: 'k-or', label: 'OpenRouter', kind: 'openrouter', sources: [], usdLeft: 49.5, windows: [{ name: 'week-allowance', usedPct: 1, resetAt: at(72) }], projection: null },
      { key: 'k-an', label: 'Anthropic', kind: 'openrouter', sources: [], usdLeft: 120, windows: [{ name: 'week-allowance', usedPct: 40, resetAt: at(100) }], projection: null },
    ],
    signInProblems: [{ machineId: 'host-b', instanceId: 'claude-ultra', message: null }],
    providers: [],
    machineProblems: [],
    reserve: { windowDays: 14, dataDays: 0, measured: false, accounts: [] },
    pool: { launches: { kind: 'in', hours: 50, at: at(50), label: '50 h' }, interactive: steady, throttle: { kind: 'after reset' }, inputs: { slope7dPctPerH: 1, slope5hPctPerH: 2, windowMinutes: 120, accountsWithoutBurn: [] } },
    openrouter: { kind: 'in', usdLeft: 12.5, allowanceUsd: 20, usdPerHour: 0.1, hours: 125, label: "$12.50 left this week; at this week's $0.10/h, 125 h" },
    series: {
      'k-work': Array.from({ length: 24 }, (_, i): [number, number] => [now - (23 - i) * hour, 50 + i * 0.5]),
      'k-home': Array.from({ length: 24 }, (_, i): [number, number] => [now - (23 - i) * hour, 8 + i * 0.1]),
    },
  }
}

const DAY = 86_400_000
const REPO = 'acme/widgets'
const ref = (n: number): string => `${REPO}#${n}`
const url = (n: number): string => `https://github.com/${REPO}/issues/${n}`

const STALLED = ['Public API', 'Billing export', 'Mobile sign-in', 'Search ranking', 'Audit log', 'Onboarding', 'Webhooks']
const FINISHING = ['One-command install', 'Release notes', 'Rate limits', 'Dark theme']
const days14 = Array.from({ length: 14 }, (_, i) => `2026-11-${String(17 + i).padStart(2, '0')}`)
const wave = (base: number): number[] => days14.map((_, i) => base + ((i * 7) % 5))

/** `stalled: false` drops every stalled epic, its rows and the held release, so the Stalled panel is empty (docketship#5601); the finishing epics and decisions stay. */
export function fullPage(now: number, { stalled: withStalled = true }: { stalled?: boolean } = {}): { repo: string; env: EnvView; runway: unknown; scorecard: unknown[]; order: unknown; rows: unknown[]; attention: unknown[] } {
  const repos = ['acme/widgets', 'acme/gears', 'acme/docs']
  const slots = { total: 7, busy: 4, reserved: 1, waiting: 1 }
  const env: EnvView = {
    ...v2Env,
    owner: TEST_OWNER,
    machines: [
      { ...v2Env.machines[0]!, machine: 'alpha', slots },
      { ...v2Env.machines[0]!, machine: 'beta', state: 'ok', cpuBusy: 0.41, loadOne: 2, slots },
    ],
    chips: [
      { id: 'merges', label: 'Merges', state: 'off', deltaPct: 212.5, today: 25, normal: 8, day: '2026-11-30' },
      { id: 'stories', label: 'Stories', state: 'off', deltaPct: -50, today: 6, normal: 12, day: '2026-11-30' },
      { id: 'epics', label: 'Epics', state: 'ok', deltaPct: 0, today: 1, normal: 1, day: '2026-11-30' },
    ],
    ci: [{ repo: REPO, off: true, deltaMin: 2.1, lastWeekMin: 5, thisWeekMin: 7.1 }],
    releases: withStalled ? [{ repo: REPO, blocker: 'develop CI is not green' }] : [],
    series: { days: days14, repos: repos.map((repo, i) => ({ repo, prs: wave(3 + i), issues: wave(2 + i) })) },
    workLeft: { days: 7, estimate: false, addEpicBy: '2026-12-08', epics: [], repos: repos.map((repo, i) => ({ repo, days: 7 + i, addEpicBy: null, open: 31 - i * 9, perDay: 4 - i, donePct: 40 })) },
  }

  const stalled = (withStalled ? STALLED : []).map((name, i) => ({ epic: 100 + i, story: 200 + i, pr: 300 + i, name }))
  const finishing = FINISHING.map((name, i) => ({ epic: 400 + i, story: 500 + i, name, percent: 97 - i * 4 }))
  const all = [...stalled, ...finishing]
  const order = {
    order: { repo: REPO, version: 1, epics: all.map((e) => ({ epic: ref(e.epic), stories: [ref(e.story)] })) },
    epics: Object.fromEntries(all.map((e) => [ref(e.epic), { number: e.epic, title: `EPIC: ${e.name}: sample`, url: url(e.epic), phase: 'build', closed: [] }])),
    stories: Object.fromEntries(all.map((e) => [ref(e.story), { number: e.story, title: `${e.name} last step`, url: url(e.story), labels: [], epic: ref(e.epic), blockedBy: [], state: 'ready', note: null }])),
    cycles: [],
    closing: finishing.map((e, i) => ({ epic: ref(e.epic), percent: e.percent, stories: [{ story: ref(e.story), blocker: i === 0 ? { kind: 'question' } : null }] })),
  }
  const rows = stalled.flatMap((e, i) => [
    { key: `story:${ref(e.story)}`, threadUrl: null, state: { kind: 'waiting', facts: { kind: 'in-review', prs: [{ repo: REPO, number: e.pr }] } }, presentation: { actions: [] } },
    {
      key: `pr:${ref(e.pr)}`,
      threadUrl: null,
      state: { kind: 'waiting', facts: i % 3 === 2 ? { kind: 'needs-review', holds: ['merge refused: the base branch changed'] } : { kind: 'red', why: i % 3 === 1 ? ['conflict'] : ['checks'], base: 'develop', failing: [{ name: 'test-app', line: null }] } },
      presentation: { actions: [{ op: 'rerun-checks' }, { op: 'fix' }, { op: 'discuss' }, { op: 'reply' }] },
    },
  ])

  const ages = [0.2, 1.5, 4, 12]
  const attention = Array.from({ length: 36 }, (_, i) => ({
    repo: REPO,
    key: `story:${ref(600 + i)}`,
    kind: 'story',
    title: `Decide the sample question ${i + 1}`,
    url: url(600 + i),
    updatedAt: new Date(now - ages[i % 4]! * DAY).toISOString(),
    ...(i < 2 ? { closes: [ref(400 + i)] } : {}),
    presentation: { need: 'answer', label: i % 5 === 0 ? 'HIGH: pick a store' : 'pick a name', actions: [] },
  }))

  const today = new Date(now).toISOString().slice(0, 10)
  const before = new Date(now - 5 * DAY).toISOString().slice(0, 10)
  const scorecard = [
    { repo: REPO, day: today, metric: 'fix-first-try', hits: 6, total: 7, sumMs: 0 },
    { repo: REPO, day: before, metric: 'fix-first-try', hits: 89, total: 100, sumMs: 0 },
    { repo: REPO, day: today, metric: 'hands-off-merge', hits: 24, total: 25, sumMs: 0 },
    { repo: REPO, day: today, metric: 'merge-reverted', hits: 1, total: 25, sumMs: 0 },
    { repo: REPO, day: before, metric: 'hands-off-merge', hits: 90, total: 96, sumMs: 0 },
    { repo: REPO, day: before, metric: 'merge-reverted', hits: 0, total: 96, sumMs: 0 },
  ]
  return { repo: REPO, env, runway: runwayFixture(now), scorecard, order, rows, attention }
}
