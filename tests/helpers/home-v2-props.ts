// docketship#5163: fixtures for the /v2 home's read and press tests. One repo, one epic whose story waits on a red PR.
import type { EnvView } from '../../packages/hub/src/env-service.ts'
import type { AttentionRow } from '../../src/core/attention.js'
import type { WhyHubRow } from '../../src/page/attention-api.js'
import type { OrderView, PriorityApi } from '../../src/page/priority-types.js'
import type { HomeV2Props } from '../../src/page/v2/home-v2.js'
import type { RunwayResponse } from '../../src/usage/runway-response.js'
import { TEST_OWNER } from './test-owner.js'

const DAY = 86_400_000

const slots = { total: 4, busy: 3, reserved: 1, waiting: 0 }

export const v2Env: EnvView = {
  owner: TEST_OWNER,
  machines: [{ machine: 'alpha', state: 'hot', loadOne: 9, maxLoad: 8, cores: 4, loadPerCore: 2.25, cpuBusy: 0.99, freeMemoryPct: 25, slots } as EnvView['machines'][number]],
  machinesDown: [], reserveSlots: 1,
  chips: [{ id: 'merges', label: 'Merges', state: 'off', deltaPct: 212.5, today: 25, normal: 8, day: '2026-11-30' }],
  ci: [], releases: [], develop: [],
  series: { days: [], repos: [] },
  workLeft: { days: 7, estimate: false, addEpicBy: '2026-12-08', epics: [], repos: [{ repo: 'acme/app', days: 7, addEpicBy: null, open: 31, perDay: 1.3, donePct: 10 }] },
}

export const v2Attention: AttentionRow[] = [
  { repo: 'acme/app', key: 'story:acme/app#7', kind: 'story', title: 'Story 7', updatedAt: '2026-11-01T00:00:00Z', presentation: { need: 'answer', label: 'HIGH: pick a store', actions: [] } },
]

const v2Runway: RunwayResponse = {
  accounts: [{ key: 'k', label: 'Team 1', kind: 'claude-subscription', sources: [], usdLeft: null, windows: [{ name: '7d', usedPct: 40, resetAt: new Date(Date.now() + 3 * DAY).toISOString() }] } as unknown as RunwayResponse['accounts'][number]],
  signInProblems: [], providers: [], machineProblems: [],
  reserve: { windowDays: 14, dataDays: 0, measured: false, accounts: [] },
  pool: { launches: { kind: 'steady' }, interactive: { kind: 'steady' }, throttle: { kind: 'steady' }, inputs: { slope7dPctPerH: 0.2, slope5hPctPerH: null, windowMinutes: 120 } } as unknown as RunwayResponse['pool'],
  openrouter: null,
  series: {},
}

export const v2Order: OrderView = {
  order: { repo: 'acme/app', version: 1, epics: [{ epic: 'acme/app#1', stories: ['acme/app#7'] }] },
  epics: { 'acme/app#1': { number: 1, title: 'EPIC: Epic one: words', url: 'https://github.com/acme/app/issues/1', phase: 'build', closed: [] } },
  stories: { 'acme/app#7': { number: 7, title: 'the story', url: 'https://github.com/acme/app/issues/7', labels: [], epic: 'acme/app#1', blockedBy: [], state: 'ready', note: null } },
  cycles: [],
}

export interface RowOptions {
  /** The PR is red (a Retry CI row), conflicts with its base (a Fix conflict row), or its merge was refused (a Second look row). */
  pr?: 'red' | 'conflict' | 'refused'
  prActions?: Array<{ op: string; disabled?: string }>
  threadUrl?: string | null
  /** The failing check's name; a new name is a new detail on the row. */
  check?: string
}

/** The story row and its PR row, as `GET /api/rows` answers them. */
export function v2Rows({ pr = 'red', prActions, threadUrl = null, check = 'test-app' }: RowOptions = {}): WhyHubRow[] {
  const actions = prActions ?? [{ op: pr === 'red' ? 'rerun-checks' : pr === 'conflict' ? 'fix' : 'merge' }, { op: 'discuss' }, { op: 'reply' }]
  const prFacts = pr === 'red' ? { kind: 'red', why: ['checks'], failing: [{ name: check, line: null }] } : pr === 'conflict' ? { kind: 'red', why: ['conflict'], base: 'develop', failing: [] } : { kind: 'needs-review', holds: [`merge refused: ${check}`] }
  return [
    { key: 'story:acme/app#7', threadUrl, state: { kind: 'waiting', facts: { kind: 'in-review', prs: [{ repo: 'acme/app', number: 91 }] } }, presentation: { actions: [] } },
    { key: 'pr:acme/app#91', threadUrl, state: { kind: 'waiting', facts: prFacts }, presentation: { actions } },
  ] as unknown as WhyHubRow[]
}

export const v2Priority = (view: OrderView = v2Order): PriorityApi => ({ repos: async () => ['acme/app'], load: async () => view, save: async () => view })

export function v2Props(over: Partial<HomeV2Props> = {}): HomeV2Props {
  return {
    loadEnv: async () => v2Env,
    priority: v2Priority(),
    loadAttention: async () => v2Attention,
    loadRunway: async () => v2Runway,
    loadScorecard: async () => [],
    loadRows: async () => v2Rows(),
    mergeLane: { load: async () => [] },
    autostart: { load: async () => ({ paused: false, startsThisHour: 0, perHour: 5, running: 0, ready: 3 }), setPaused: async () => undefined },
    loadBugs: async () => ({ listed: [], hidden: 0, found: 0, fixed: 0 }),
    askWhy: async () => ({ threadId: 't1' }),
    envPollMs: 3_600_000,
    ...over,
  }
}
