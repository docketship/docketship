// reqts/frame-summary-screen.md: the picker home's cards as the wall frame paints them. `boardOf()` runs the functions the picker's components run (`src/core/env-board.ts`,
// `src/core/needs-board.ts`, `src/core/runway-view.ts`, `src/core/home-summary.ts`) over the hub's `/api/env`, `/api/runway` and needs-you rows, so the frame page only draws.
import type { FrameBoard } from '@docketship/contracts'
import type { EnvView } from '../../packages/hub/src/env-service.js'
import type { RunwayResponse } from '../usage/runway-response.js'
import { ownerQueue, needsYouTotal, type AttentionRow } from '../core/attention.js'
import { machineName, machineTileOf, repoRowsOf, shortDate, slotCountsOf, slotNote } from '../core/env-board.js'
import { backlogSummary, healthSummary, needsCardSummary } from '../core/home-summary.js'
import { needsCountsOf, needsMatrixOf } from '../core/needs-board.js'
import type { ScorecardDay } from '../core/scorecard.js'
import { allowanceWindow, displayNames, dollarsLeft, loginDots, poolIsHot, runwayHead, subscriptionWindow } from '../core/runway-view.js'
import { capacityView, fleetView, movingRows, multipleView, qualityView } from '../page/v2/model.js'

type BoardEnv = Pick<EnvView, 'machines' | 'chips' | 'ci' | 'workLeft'> & Partial<Pick<EnvView, 'releases' | 'machinesDown'>>

interface BoardInputs {
  env: BoardEnv
  /** The hub's `GET /api/runway` body, or null when it did not answer or answered another shape. */
  runway: RunwayResponse | null
  /** The rows of the hub's `needs-you` section. */
  needsRows: readonly AttentionRow[]
  /** Bugs the home lists across every repo; the Needs you summary counts them. */
  bugs: number
  /** The open typed asks the home lists as ask cards. */
  asks: number
  /** The hub's `GET /api/scorecard?days=15` rows, or null when it did not answer; the Moving block's quality line reads them. */
  scorecard: readonly ScorecardDay[] | null
  now: Date
}

/** The last path part of a repo: `acme/widgets` reads `prediction`. */
const repoName = (repo: string): string => repo.split('/').pop() ?? repo

/** `3 releases held: bitty-city, careers-ops, prediction`, or the one held release as the picker words it; null when none is held. */
function releaseLineOf(releases: NonNullable<BoardEnv['releases']>): string | null {
  const first = releases[0]
  if (first === undefined) return null
  if (releases.length === 1) return `Release held: ${first.repo}, ${first.blocker}`
  return `${releases.length} releases held: ${releases.map((r) => repoName(r.repo)).join(', ')}`
}

function runwayOf(runway: RunwayResponse, now: Date): NonNullable<FrameBoard['runway']> {
  const names = displayNames(runway.accounts)
  const rows: NonNullable<FrameBoard['runway']>['rows'] = []
  for (const account of runway.accounts.filter((a) => a.kind === 'claude-subscription')) {
    const week = subscriptionWindow(account, '7d', now)
    const five = subscriptionWindow(account, '5h', now)
    rows.push({
      name: names.get(account.key) ?? account.label,
      kind: 'subscription',
      weekPct: week === null ? null : week.usedPct,
      weekTick: week === null ? null : week.tickPct,
      weekAhead: week !== null && week.ahead,
      fivePct: five === null ? null : five.usedPct,
      fiveTick: five === null ? null : five.tickPct,
      fiveAhead: five !== null && five.ahead,
      pctText: week === null ? '–' : `${Math.round(week.usedPct)}%`,
      dots: loginDots(account, runway.signInProblems).map((d) => d.signedIn),
    })
  }
  for (const account of runway.accounts.filter((a) => a.kind === 'openrouter')) {
    const allowance = allowanceWindow(account, now)
    rows.push({
      name: names.get(account.key) ?? account.label,
      kind: 'api',
      weekPct: allowance === null ? null : allowance.usedPct,
      weekTick: allowance === null ? null : allowance.tickPct,
      weekAhead: false,
      fivePct: null,
      fiveTick: null,
      fiveAhead: false,
      pctText: dollarsLeft(account.usdLeft),
      dots: [],
    })
  }
  return { head: rows.length === 0 ? '' : runwayHead(runway.accounts, runway.pool.launches, now), hot: poolIsHot(runway.pool.launches), rows }
}

/** docketship#5091: the Moving block, from the same `movingRows` and `qualityView` the /v2 home runs. */
function movingOf(env: BoardEnv, scorecard: readonly ScorecardDay[] | null, now: Date): FrameBoard['moving'] {
  const rows = movingRows(env).map((r) => ({ id: r.id as 'merges' | 'stories' | 'epics', label: r.label, today: r.today, normal: r.normal, tone: r.pace.tone, arrow: r.pace.arrow, value: r.pace.value, bar: r.pace.bar, count: r.pace.count }))
  const quality = scorecard === null ? null : qualityView(scorecard, now.toISOString().slice(0, 10))
  if (quality === null) return { rows, quality: null }
  const fix = quality.fixMultiple === null ? null : multipleView(quality.fixMultiple)
  return {
    rows,
    quality: { fixed: quality.fixed, normal: quality.normal, fixPoints: quality.fixPoints, tone: fix?.tone ?? 'ink', bar: fix?.bar ?? 0, reverted: quality.reverted, merged: quality.merged, revertedNormal: quality.revertedNormal, mergedNormal: quality.mergedNormal },
  }
}

const pctOf = (part: number | null | undefined): number | null => (part === null || part === undefined || !Number.isFinite(part) ? null : Math.min(100, Math.max(0, Math.round(part))))

/** A machine the hub knows and has no load reading from: it keeps its place on the frame, with empty bars. `machinesDownOf` (env-service.ts) words the reason. */
const downMachine = (m: { machine: string; reason: string }): FrameBoard['health']['machines'][number] => ({ name: machineName(m.machine), machine: m.machine, hot: false, state: m.reason.startsWith('agent not connected') ? 'offline' : 'silent', fillPct: 0, tickPct: null, read: m.reason, cpuPct: null, memPct: null })

export function boardOf({ env, runway, needsRows, bugs, asks, scorecard, now }: BoardInputs): FrameBoard {
  const slots = slotCountsOf(env.machines)
  const queue = ownerQueue(needsRows)
  const wl = env.workLeft
  const fleet = fleetView(env, null, null)
  const capacity = runway === null ? null : capacityView(runway, now).margin
  const waitingByRepo = needsRows.reduce<Record<string, number>>((acc, row) => { const k = row.repo.toLowerCase(); acc[k] = (acc[k] ?? 0) + 1; return acc }, {})
  return {
    health: {
      summary: healthSummary(env.machines),
      hot: env.machines.some((m) => m.state === 'hot'),
      machines: [...env.machines.map((m) => { const t = machineTileOf(m); return { name: t.name, machine: m.machine, hot: t.hot, state: t.hot ? ('hot' as const) : ('ok' as const), fillPct: t.fillPct, tickPct: t.tickPct, read: t.read, cpuPct: pctOf(m.cpuBusy === null ? null : m.cpuBusy * 100), memPct: pctOf(m.freeMemoryPct === null ? null : 100 - m.freeMemoryPct) } }), ...(env.machinesDown ?? []).map(downMachine)],
      slots: slots === null ? null : { ...slots, note: slotNote(slots) },
      releaseLine: releaseLineOf(env.releases ?? []),
      releasesHeld: (env.releases ?? []).length,
    },
    headline: {
      busy: fleet.busy,
      total: fleet.total,
      waiting: needsYouTotal(needsRows),
      daysLeft: wl.days,
      capacity: capacity === null ? null : { text: capacity.text, negative: capacity.negative },
    },
    moving: movingOf(env, scorecard, now),
    backlog: {
      summary: backlogSummary({ days: wl.days, epics: wl.epics.length }),
      hot: wl.days !== null && wl.days < 3,
      hero: wl.days === null ? '' : `${wl.days} ${wl.days === 1 ? 'day' : 'days'}`,
      estimate: wl.estimate,
      addBy: wl.addEpicBy === null ? null : shortDate(wl.addEpicBy),
      repos: repoRowsOf(wl.repos ?? [], waitingByRepo).map((v) => ({ name: v.name, open: v.open, status: v.status, netUp: v.net > 0, rate: v.rate, days: v.days, donePct: v.donePct })),
    },
    runway: runway === null ? null : runwayOf(runway, now),
    needs: {
      summary: needsCardSummary(needsYouTotal(needsRows), asks, bugs),
      bugs,
      counts: needsCountsOf(queue),
      // One card per question (`ownerQueue`), so the bars add up to `headline.waiting`.
      // The home's Do-now bucket also counts the stories an item blocks, read from each repo's priority order; the frame reads none, so `blocks` is empty.
      matrix: needsMatrixOf(queue, {}, now.getTime()),
    },
  }
}
