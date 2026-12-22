import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { EnvChip, EnvView } from '../../../packages/hub/src/env-service.ts'
import { browserNow } from '../../adapters/browser.js'
import { ownerName } from '../../core/owner.js'
import { ownerQueue } from '../../core/attention.js'
import type { AttentionRow } from '../../core/attention.js'
import type { LaneView } from '../../core/merge-lane-card.js'
import { blocksFromOrders } from '../../core/needs-matrix.js'
import type { ScorecardDay } from '../../core/scorecard.js'
import type { BugList, ListedBug } from '../../core/bug-budget.js'
import { whyLive, type WhyLine } from '../../core/why-live.js'
import { whyLiveInput } from '../../core/why-live-items.js'
import type { RunwayResponse } from '../../usage/runway-response.js'
import { loadAttention as loadAttentionRows, loadOpenRows as loadOpenRowsRead, type WhyHubRow } from '../attention-api.js'
import { ciRequest, chipRequest, investigateBrief, type InvestigateRequest } from '../components/env-panel.js'
import { autostartApi, type AutostartApi, type AutostartState } from '../autostart-api.js'
import { bugApi } from '../bug-api.js'
import { openThreadLink } from '../open-thread.js'
import { knownRepoNames, repoOfKey } from '../repo-filter.js'
import type { PriorityApi } from '../priority-types.js'
import type { Storage } from '../project-select.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { byRepoView, capacityView, finishingView, fleetView, movingChartOf, movingRows, multipleView, namesBug, needsTag, poolLabels, needsView, pressFailure, issueUrl, prUrl, qualityView, stalledView, statusView, type NeedsView, type Points, type StalledRow as StalledRowView } from './model.js'
import { useV2Band, type V2Band } from './bands.js'
import { BusyLabel, failureOf, startedNote, startThread, useBusy, type AskWhy } from './busy.js'
import { clock, DASH, FRAME, hiddenNeedsOf, MONO, Panel, st, StatusLine, useRead, useV2Theme, V2Frame, MoreLinks } from './frame.js'
import { Skeleton } from './skeleton.js'
import { useOrders } from './use-orders.js'
import { markReadsStale, useCachedRead } from './read-cache.js'
import { threadOf, useStalledVerbs, type Kickstart, type RowVerb, type StalledVerbs } from './use-stalled-verbs.js'
import './home-v2.css'

// docketship#5078 (reqts/home-hierarchy.md): the redesigned home at `/` (the former current page is retired). The markup and styles are the approved mockup's
// (`reqts/mockups/home-hierarchy-2026-12-01.html`), with its colors as custom properties of `.v2-root`. It reads the hub through the loaders the current home takes (`GET /api/env`, `/api/runway`,
// `/api/scorecard`, `/api/merge-lane`, `/api/rows`, `/api/order/<repo>`). docketship#5083: the By repo sparklines and the Moving chart read `GET /api/env`'s 14-day `series`.

const POLL_MS = 60_000
const MS_DAY = 86_400_000
export interface HomeV2Props {
  loadEnv: (repos?: string | null) => Promise<EnvView>
  priority: PriorityApi
  askWhy: AskWhy
  loadAttention?: () => Promise<AttentionRow[]>
  /** `GET /api/build` for the MORE menu foot. Default: the hub's. */
  loadBuild?: () => Promise<string | null>
  loadRunway?: () => Promise<RunwayResponse>
  loadScorecard?: () => Promise<ScorecardDay[]>
  mergeLane?: { load(): Promise<LaneView[]> }
  loadRows?: () => Promise<WhyHubRow[]>
  autostart?: AutostartApi
  /** docketship#5109: a repo's listed bugs (`GET /api/bugs`), read for a release held by a bug so its Stalled button can start a Fix on the first bug. Default: the hub's. */
  loadBugs?: (repo: string) => Promise<BugList>
  /** docketship#5083: the Stalled buttons that act through the hub. Absent: every button starts a thread. */
  kickstart?: Kickstart
  envPollMs?: number
  /** The page's prefs storage for the theme choice. Default: the browser's. */
  storage?: Storage
}

const BAR_KEY = 'Bar: today as a multiple of its 14-day normal, drawn up to 4×. Tick: normal.'

interface CountRow { kind: 'count'; key: string; label: string; count: string; bar: number; delta: string | null; tone: 'green' | 'red' | 'ink'; inkColor: string; title: string; /** The hub's off-normal chip: the row opens the Investigate dialog. */ off: EnvChip | null }
interface RevertedRow { kind: 'reverted'; key: string; label: string; count: string; note: string; hot: boolean; title: string }

/** A heatmap count as a link to Needs you, narrowed by `bucket` and `age`; a zero count stays plain text. The link keeps the count's look. */
const needsLink = (n: number, text: JSX.Element | number, bucket?: string, age?: number): JSX.Element | number => {
  if (n === 0) return text
  const q = [bucket === undefined ? null : `bucket=${encodeURIComponent(bucket)}`, age === undefined ? null : `age=${age}`].filter((p): p is string => p !== null).join('&')
  return <a href={q === '' ? '/needs' : `/needs?${q}`} style={st('color: inherit; text-decoration: none')}>{text}</a>
}

/** The tooltip sentence that says where a linked count's click goes; empty for a zero count, which stays plain text. */
const goesTo = (n: number): string => (n === 0 ? '' : ` Click to open ${n === 1 ? 'it' : 'them'} on Needs you.`)

/** One-line text: clipped with an ellipsis, never wrapped. The full text goes in the element's `title`. */
const ONE_LINE = 'overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0'

/** A Stalled row's text: the name on one line and the tag with its detail on one line, each ellipsized, so the row keeps its 58px. docketship#3700: the detail's `PR #N` links to the PR, and the tooltip names it as `owner/repo#N`. */
export function StalledText({ row }: { row: ReturnType<typeof stalledView>['rows'][number] }): JSX.Element {
  const epicRef = row.line?.epic.ref
  const home = epicRef === undefined ? null : epicRef.slice(0, epicRef.lastIndexOf('#'))
  const linkStyle = st('color: inherit; text-decoration: none')
  const stop = (e: { stopPropagation: () => void }): void => e.stopPropagation()
  // The detail's `PR #N` links to the PR (docketship#3700); each other `#N` or `owner/repo#N` links to that issue, in the row's repo unless the ref names one.
  const parts = row.detail.split(/(PR (?:[\w.-]+\/[\w.-]+)?#\d+|(?<![\w/-])(?:[\w.-]+\/[\w.-]+)?#\d+)/)
  let prLinked = false
  const body = parts.map((part, i) => {
    if (i % 2 === 0) return part
    if (part.startsWith('PR ')) {
      if (prLinked || row.prRef === undefined || row.prRef === null) return part
      prLinked = true
      return <a key={i} href={prUrl(row.prRef)} target="_blank" rel="noreferrer" title={`Open ${row.prRef} on GitHub.`} onClick={stop} style={linkStyle}>{part}</a>
    }
    const ref = part.startsWith('#') ? (home === null ? null : `${home}${part}`) : part
    return ref === null ? part : <a key={i} href={issueUrl(ref)} target="_blank" rel="noreferrer" title={`Open ${ref} on GitHub.`} onClick={stop} style={linkStyle}>{part}</a>
  })
  return (
    <span style={st('min-width: 0; display: block')} title={`${row.name}: ${row.tag} · ${row.detail}${row.prRef === undefined || row.prRef === null ? '' : ` (${row.prRef})`}`}>
      <span data-testid="v2-stalled-title" style={st(`display: block; font-weight: 600; ${ONE_LINE}`)}>{epicRef === undefined ? row.name : <a href={issueUrl(epicRef)} target="_blank" rel="noreferrer" title={`Open ${epicRef} on GitHub.`} onClick={stop} style={linkStyle}>{row.name}</a>}</span>
      <span data-testid="v2-stalled-meta" style={st(`display: block; font-size: 12px; color: var(--v2-muted); ${ONE_LINE}`)}>
        <span style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; color: ${row.tone === 'red' ? 'var(--v2-red-text)' : 'var(--v2-amber-text)'}`)}>{row.tag}</span>{' · '}{body}
      </span>
    </span>
  )
}

/** The five Moving rows (E2): PRs landed, stories closed and epics closed from the pace chips; Fixed 1st try and Reverted from the scorecard. Loading rows read a dash with an empty bar. */
const MOVING_NOUN: Record<string, readonly [string, string]> = { merges: ['PRs merged', 'PR merged'], stories: ['stories closed', 'story closed'], epics: ['epics closed', 'epic closed'] }

/** `Dec 1` of a `YYYY-MM-DD` day (UTC). */
const shortDay = (day: string): string => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

/** A Moving count row's tooltip with its own numbers: today's count so far, the normal by this time of day, and the multiple (docketship#5327). */
function movingTitle(row: ReturnType<typeof movingRows>[number]): string {
  if (row.today === null) return `No reading from the hub yet. ${BAR_KEY}`
  const [many, one] = MOVING_NOUN[row.id] ?? [row.label, row.label]
  const day = row.day === null ? 'today' : shortDay(row.day)
  const lead = `${row.today} ${row.today === 1 ? one : many} so far on ${day} (UTC)`
  if (row.normal === null || !(row.normal > 0)) return `${lead}; no normal yet, because the 14 days before it had none by this time of day. ${BAR_KEY}`
  const multiple = row.today / row.normal
  const shown = multiple >= 10 ? String(Math.round(multiple)) : multiple.toFixed(1)
  const verdict = row.pace.tone === 'green' ? 'more than 10% above normal' : row.pace.tone === 'red' ? 'more than 10% below normal' : 'within 10% of normal'
  return `${lead}; normal is ${Number(row.normal.toFixed(1))} by this time of day (the median of the 14 days before, each counted up to the same time of day). ${day} is running at ${shown}× normal, ${verdict}. ${BAR_KEY}`
}

/** The Moving heading's tooltip: the UTC day its three count rows cover. */
const movingHeadingTitle = (day: string | null): string => `The three counts are today so far${day === null ? '' : ` (${shortDay(day)}, UTC)`}, against the median of the 14 days before, each counted up to the same time of day. The chart keeps whole days.`

export function movingTableOf(moving: ReturnType<typeof movingRows> | null, quality: ReturnType<typeof qualityView>, scorecardRead: boolean): Array<CountRow | RevertedRow> {
  const loading = (id: string, label: string): ReturnType<typeof movingRows>[number] => ({ id, label, today: null, normal: null, day: null, off: null, pace: { text: DASH, arrow: '', value: DASH, tone: 'ink', bar: 0, count: DASH } })
  const counts = (moving ?? [loading('merges', 'PRs landed'), loading('stories', 'Stories closed'), loading('epics', 'Epics closed')]).map((row): CountRow => ({
    kind: 'count', key: row.id, label: row.label, count: row.today === null ? DASH : String(row.today), bar: row.pace.bar,
    delta: row.pace.arrow === '' ? null : row.pace.text, tone: row.pace.tone, inkColor: 'var(--v2-text)',
    title: movingTitle(row), off: row.off,
  }))
  const dash = (key: string, label: string): CountRow => ({ kind: 'count', key, label, count: DASH, bar: 0, delta: null, tone: 'ink', inkColor: 'var(--v2-faint)', title: BAR_KEY, off: null })
  if (quality === null) return [...counts, dash('fixed', 'Fixed 1st try'), { kind: 'reverted', key: 'reverted', label: 'Reverted', count: DASH, note: scorecardRead ? 'No quality data yet' : '', hot: false, title: '' }]
  const m = quality.fixMultiple === null ? null : multipleView(quality.fixMultiple)
  const fixed: CountRow = {
    kind: 'count', key: 'fixed', label: 'Fixed 1st try', count: quality.fixed, bar: m?.bar ?? 0,
    delta: quality.fixPoints === null ? null : `${quality.fixPoints > 0 ? '+' : ''}${quality.fixPoints} pts`, tone: m?.tone ?? 'ink', inkColor: 'var(--v2-faint)', off: null,
    title: quality.fixRunsToday === 0
      ? `No first Fix launch ran today, so there is no rate to compare; normal is ${quality.normal}. ${BAR_KEY}`
      : `${quality.fixed} of first Fix launches turned a red PR green with no rerun today; normal is ${quality.normal}${quality.fixPoints === null ? '' : `, so today is ${quality.fixPoints > 0 ? '+' : ''}${quality.fixPoints} points`}. ${BAR_KEY}`,
  }
  const reverted: RevertedRow = {
    kind: 'reverted', key: 'reverted', label: 'Reverted', count: String(quality.reverted), hot: quality.reverted > 0,
    note: `of ${quality.merged} merged · normal ${quality.revertedNormal} of ${quality.mergedNormal}`,
    title: `Auto-merged PRs a later Revert named: ${quality.reverted} of the ${quality.merged} merged today. Normal ${quality.revertedNormal} of ${quality.mergedNormal}.`,
  }
  return [...counts, fixed, reverted]
}

/** The Fleet key number's tooltip. */
const fleetTip = (f: NonNullable<ReturnType<typeof fleetView>>): string => `${f.busy} of ${f.total} thread slots busy across ${f.machines.length} ${f.machines.length === 1 ? 'machine' : 'machines'}; ${Math.max(0, f.total - f.busy - f.reserved)} open, ${f.reserved} held in reserve.`

/** The merge lane page. `navHref` takes no `merge-lane` page id until frame.tsx adds one; the path is what it returns for an unbuilt page. */
const MERGE_LANE_HREF = '/merge-lane'

const KEY = `font-family: ${MONO}; font-size: 18px`
const TITLE = 'font-weight: 600; letter-spacing: 0.04em; white-space: nowrap'
const EMPTY = 'font-size: 12px; color: var(--v2-faint)'
const GRID_ROW = 'display: grid; align-items: center; font-size: 12px; gap: 6px'

/** The sparkline's drawn width per band: the mockups set 120 (wide and phone), 84 (desktop) and 96 (tablet). The viewBox stays 120 wide and stretches. */
const SPARK_WIDTH: Record<V2Band, number> = { wide: 120, desktop: 84, tablet: 96, phone: 120 }

function Sparkline({ points, stroke, idle, band = 'wide' }: { points: Points | null; stroke: number; idle: boolean; band?: V2Band }): JSX.Element {
  if (points === null) return <span style={st('color: var(--v2-faint)')}>{DASH}</span>
  return (
    <svg width={SPARK_WIDTH[band]} height="20" viewBox="0 0 120 20" preserveAspectRatio="none" aria-hidden="true" style={band === 'wide' ? undefined : st('display: block')}>
      {idle ? <line x1="0" y1="17" x2="120" y2="17" stroke="var(--v2-dash)" strokeWidth="1.4" strokeDasharray="3 3" /> : <polyline fill="none" stroke="var(--v2-text)" strokeWidth={stroke} points={points.map(([x, y]) => `${x},${y}`).join(' ')} />}
    </svg>
  )
}

/** `MMM D` of the day `back` days before `from` (UTC), upper case: the Moving chart's left label. */
function chartStart(from: string | undefined, back: number, now: number): string {
  const base = from === undefined ? now : Date.parse(`${from}T00:00:00Z`)
  return new Date(base - back * MS_DAY).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).toUpperCase()
}

type ByRepoRow = ReturnType<typeof byRepoView>[number]

const ciStyle = (r: ByRepoRow, all: boolean): string => `${r.ci.tone === 'green' ? 'color: var(--v2-green-text)' : r.ci.tone === 'faint' && !all ? 'color: var(--v2-faint)' : ''}`
/** A By repo CI text. A repo whose CI run is slower than last week's reads as a button that opens the Investigate dialog; every other CI text stays plain. */
function CiText({ r, all, onInvestigate }: { r: ByRepoRow; all: boolean; onInvestigate?: (request: InvestigateRequest) => void }): JSX.Element {
  const slow = r.ci.slow
  if (all || slow === undefined || onInvestigate === undefined) return <>{r.ci.text}</>
  return <button type="button" aria-label={`${r.repo} CI ${r.ci.text}: investigate`} title={`${r.repo} CI is slower than last week. Opens the investigation.`} onClick={() => onInvestigate(ciRequest(slow))} style={st('font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline dotted; text-underline-offset: 3px; text-align: inherit; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap')}>{r.ci.text}</button>
}
/** The release cell's text, linked to the Rows page narrowed to the repo; the All repos row's link is unfiltered. */
const releaseLink = (r: ByRepoRow): JSX.Element | string => (r.release === null ? DASH : <a href={r.full === null ? '/rows' : `/rows?repo=${encodeURIComponent(r.full)}`} style={st('color: inherit; text-decoration: none')}>{r.release.text}</a>)

/** By repo's tooltips with the row's own values. */
function repoTips(r: ByRepoRow, all: boolean): { open: string; perDay: string; days: string; ci: string; flag: string } {
  const where = all ? 'across all repos' : `in ${r.repo}`
  const who = all ? 'All repos' : r.repo
  return {
    open: `${r.open} open stories ${where}.`,
    perDay: `${who} closed ${r.perDay} stories a day, averaged over the last 14 days.`,
    days: r.daysLeft === null ? `No days-left estimate ${where}: no story closed in the last 14 days.` : `About ${Math.round(r.daysLeft)} days of work left ${where}: the open stories, scaled by how much epics grow once built, divided by ${r.perDay} closed a day.`,
    ci: all ? `CI time per repo, this week's median against last week's: ${r.ci.text}.` : `${r.repo} CI time, this week's median against last week's: ${r.ci.text}.`,
    flag: r.flag === 'STUCK' ? `STUCK: ${r.repo} has open stories but closed none recently.` : r.quiet ? `IDLE: ${r.repo} has no open stories and closed none in the last 14 days.` : '',
  }
}

/** The By repo table: the 1440 table (wide), the 1024 table with ellipsized CI and Release cells (desktop), or the 768 table with a CI and Release line under each row (tablet). */
function ByRepoTable({ env, band, onInvestigate }: { env: EnvView; band: Exclude<V2Band, 'phone'>; onInvestigate?: (request: InvestigateRequest) => void }): JSX.Element {
  const wide = band === 'wide'
  const tablet = band === 'tablet'
  const rows = byRepoView(env)
  const th = (extra: string): ReturnType<typeof st> => st(`font-weight: 400; ${wide ? '' : 'font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); white-space: nowrap; '}${extra}`)
  // docketship#5471: the table's columns (CI, RELEASE, the sparklines) hold their own widths, so a window narrower than their sum scrolls the table sideways in place of pushing the page wider.
  return (
    <div style={st('overflow-x: auto; max-width: 100%')}>
    <table style={st('width: 100%; border-collapse: collapse; font-size: 13px')}>
      <thead>
        <tr style={st(`font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); height: 26px`)}>
          <th scope="col" style={th('text-align: left')}>REPO</th>
          <th scope="col" style={th('text-align: right')}>OPEN</th>
          <th scope="col" style={th(`text-align: right${wide ? '' : `; padding-left: ${tablet ? 12 : 14}px`}`)}>CLOSED / DAY</th>
          <th scope="col" style={th(`text-align: right; padding-right: ${wide ? 24 : 18}px${wide ? '' : `; padding-left: ${tablet ? 12 : 14}px`}`)}>DAYS LEFT</th>
          <th scope="col" style={th('text-align: left')}>{wide ? 'PRS LANDED · 14D' : 'PRS · 14D'}</th>
          <th scope="col" style={th('text-align: left')}>{wide ? 'ISSUES CLOSED · 14D' : 'ISSUES · 14D'}</th>
          {tablet ? null : <th scope="col" style={th(`text-align: left${wide ? '' : '; width: 190px'}`)}>CI TIME VS NORMAL</th>}
          {tablet ? null : <th scope="col" style={th(`text-align: left${wide ? '' : '; width: 128px'}`)}>RELEASE</th>}
        </tr>
      </thead>
      <tbody style={st(`font-family: ${MONO}`)}>
        {rows.map((r, i) => {
          const all = i === 0
          const idle = r.quiet
          const stroke = all ? 1.6 : 1.4
          const rowStyle = `${all ? 'font-weight: 700' : idle ? 'color: var(--v2-faint)' : ''}`
          const cellTop = tablet ? 'border-top: 1px solid var(--v2-hairline); padding-top: 8px; ' : wide ? '' : 'border-top: 1px solid var(--v2-hairline); height: 40px; white-space: nowrap; '
          const days = r.daysLeft === null ? DASH : `${Math.round(r.daysLeft)}D`
          const tip = repoTips(r, all)
          const cells = (
            <>
              <th scope="row" style={st(`${cellTop}text-align: left; font-family: 'Space Grotesk', sans-serif; font-weight: ${all ? 600 : 400}${tablet ? '; white-space: nowrap' : ''}`)}>
                {r.full === null ? r.repo : <a href={`/scorecard?repo=${encodeURIComponent(r.full)}`} style={st('color: inherit; text-decoration: none')}>{r.repo}</a>}{r.flag === 'STUCK' ? <>{' '}<span title={tip.flag} style={st('font-size: 10px; letter-spacing: 0.04em; font-weight: 700; color: var(--v2-amber-text)')}>STUCK</span></> : idle ? <>{' '}<span title={tip.flag} style={st('font-size: 10px; letter-spacing: 0.04em')}>IDLE</span></> : null}
              </th>
              <td title={tip.open} style={st(`${cellTop}text-align: right`)}>{r.open}</td>
              <td title={tip.perDay} style={st(`${cellTop}text-align: right`)}>{r.perDay}</td>
              <td title={tip.days} style={st(`${cellTop}text-align: right; padding-right: ${wide ? 24 : 18}px`)}>{days}</td>
              <td title="PRs merged into the repo's default branch on each of the last 14 days." style={st(`${cellTop}${wide ? '' : 'padding-right: 8px'}`)}><Sparkline points={r.sparks?.prs ?? null} stroke={stroke} idle={idle} band={band} /></td>
              <td title="Stories closed as completed on each of the last 14 days." style={st(`${cellTop}${wide || tablet ? '' : 'padding-right: 8px'}`)}><Sparkline points={r.sparks?.issues ?? null} stroke={stroke} idle={idle} band={band} /></td>
            </>
          )
          if (tablet) {
            return (
              <Fragment key={r.repo}>
                <tr style={st(rowStyle)}>{cells}</tr>
                <tr style={st(`${idle ? 'color: var(--v2-faint)' : ''}`)}>
                  <td colSpan={6} style={st(`padding: 0 0 8px; font-family: 'Space Grotesk', sans-serif; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 0`)}>
                    <span style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted); margin-right: 4px')}>CI</span>
                    <span title={tip.ci} style={st(ciStyle(r, all))}><CiText r={r} all={all} onInvestigate={onInvestigate} /></span>
                    <span style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted); margin: 0 4px 0 18px')}>RELEASE</span>
                    <span style={st(r.release === null ? 'color: var(--v2-faint)' : 'color: var(--v2-amber-text); font-weight: 600')} title={r.release?.title}>{releaseLink(r)}</span>
                  </td>
                </tr>
              </Fragment>
            )
          }
          return (
            <tr key={r.repo} style={st(`height: 40px; ${wide ? 'border-top: 1px solid var(--v2-hairline); ' : ''}${rowStyle}`)}>
              {cells}
              <td title={tip.ci} style={st(`${cellTop}font-family: 'Space Grotesk', sans-serif; ${all ? 'font-weight: 400; ' : ''}font-size: 12px${wide ? '' : '; overflow: hidden; text-overflow: ellipsis; max-width: 0'}; ${ciStyle(r, all)}`)}><CiText r={r} all={all} onInvestigate={onInvestigate} /></td>
              {r.release === null ? <td style={st(`${cellTop}color: var(--v2-faint)${wide ? '' : '; font-size: 12px'}`)}>{DASH}</td> : <td title={r.release.title} style={st(`${cellTop}font-family: 'Space Grotesk', sans-serif; font-weight: 600; font-size: 12px; color: var(--v2-amber-text); ${wide ? 'max-width: 190px; ' : 'max-width: 0; '}${ONE_LINE}`)}>{releaseLink(r)}</td>}
            </tr>
          )
        })}
      </tbody>
    </table>
    </div>
  )
}

/** The 390 By repo: one card per repo showing repo, open and days left; a tap opens the rest (closed per day, CI, the two sparklines, release). A STUCK repo starts open, as in the mockup. */
function ByRepoCards({ env, onInvestigate }: { env: EnvView; onInvestigate?: (request: InvestigateRequest) => void }): JSX.Element {
  const rows = byRepoView(env)
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(rows.filter((r) => r.flag === 'STUCK').map((r) => r.repo)))
  const toggle = (repo: string): void => setOpen((held) => { const next = new Set(held); if (!next.delete(repo)) next.add(repo); return next })
  const lbl = 'font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted)'
  return (
    <>
      <div style={st('display: grid; grid-template-columns: minmax(0, 1fr) 56px 64px 16px; gap: 6px; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint)')}><span>REPO</span><span style={st('text-align: right')}>OPEN</span><span style={st('text-align: right')}>DAYS LEFT</span><span /></div>
      {rows.map((r, i) => {
        const all = i === 0
        const idle = r.quiet
        const isOpen = open.has(r.repo)
        const stroke = all ? 1.6 : 1.4
        const num = `font-family: ${MONO}; font-size: 13px; text-align: right${all ? '; font-weight: 700' : ''}`
        const tip = repoTips(r, all)
        return (
          <div key={r.repo} data-testid="v2-repo-card" style={st(`border-top: 1px solid var(--v2-hairline)${idle ? '; color: var(--v2-faint)' : ''}`)}>
            <button type="button" aria-expanded={isOpen} aria-label={`${r.repo}: ${isOpen ? 'hide' : 'show'} details`} onClick={() => toggle(r.repo)} style={st(`display: grid; grid-template-columns: minmax(0, 1fr) 56px 64px 16px; align-items: center; min-height: 44px; gap: 6px; width: 100%; font: inherit; color: inherit; background: none; border: 0; padding: 0; text-align: left`)}>
              <span style={st(`${ONE_LINE}${all ? '; font-weight: 600' : ''}`)}>
                {r.repo}{r.flag === 'STUCK' ? <>{' '}<span style={st('font-size: 10px; letter-spacing: 0.04em; font-weight: 700; color: var(--v2-amber-text)')}>STUCK</span></> : idle ? <>{' '}<span style={st('font-size: 10px; letter-spacing: 0.04em')}>IDLE</span></> : null}
              </span>
              <span title={tip.open} style={st(num)}>{r.open}</span>
              <span title={tip.days} style={st(num)}>{r.daysLeft === null ? DASH : `${Math.round(r.daysLeft)}D`}</span>
              <span aria-hidden="true" style={st('color: var(--v2-faint); text-align: right')}>{isOpen ? '⌄' : '›'}</span>
            </button>
            {isOpen ? (
              <div style={st('display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px 12px; padding: 2px 0 12px; font-size: 12px; color: var(--v2-text)')}>
                <div title={tip.perDay}><div style={st(lbl)}>CLOSED / DAY</div><div style={st(`font-family: ${MONO}`)}>{r.perDay}</div></div>
                <div title={tip.ci} style={st('min-width: 0')}><div style={st(lbl)}>CI TIME VS NORMAL</div><div style={st(`${ONE_LINE}; ${ciStyle(r, all)}`)}><CiText r={r} all={all} onInvestigate={onInvestigate} /></div></div>
                <div><div style={st(lbl)}>PRS LANDED · 14D</div><Sparkline points={r.sparks?.prs ?? null} stroke={stroke} idle={idle} band="phone" /></div>
                <div><div style={st(lbl)}>ISSUES CLOSED · 14D</div><Sparkline points={r.sparks?.issues ?? null} stroke={stroke} idle={idle} band="phone" /></div>
                <div style={st('grid-column: 1 / -1; min-width: 0')}><div style={st(lbl)}>RELEASE</div><div title={r.release?.title} style={st(r.release === null ? 'color: var(--v2-faint)' : `color: var(--v2-amber-text); font-weight: 600; ${ONE_LINE}`)}>{releaseLink(r)}</div></div>
              </div>
            ) : null}
          </div>
        )
      })}
    </>
  )
}

/** How long a sent press keeps its row on screen after the read drops it, before the panel lets it go. */
const SENT_HELD_MS = 120_000
const NO_LINES: readonly WhyLine[] = []
const NO_ROWS: readonly WhyHubRow[] = []

/** docketship#5163: a hub verb's refusal reads like the other presses', except that the stale 409 of a Discuss names the row, which may not be a PR. */
const ROW_CHANGED = 'This row changed since the page read it.'

const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null && key in value ? (value as Record<string, unknown>)[key] : undefined)

/**
 * One Stalled row: its press button and Discuss each show their own busy, done and failure state, and `reload` reads the rows again after a press. The press is a step the row offers
 * (`src/core/kickstart.ts`); a row with none opens its thread or its PR. Discuss sends the hub's verb, else opens the live thread, else starts one, so it is never greyed for want of an op.
 * A `held` row is the snapshot a sent press keeps on screen after the read dropped it. `sent`: the hub took this row's press within `SENT_HELD_MS`, so the button takes no second one.
 */
function StalledRow({ row, kickstart, verbs, hubRows, discuss, reload, held = false, sent = false, onSent }: { row: StalledRowView; kickstart: Kickstart | undefined; verbs: StalledVerbs; hubRows: readonly WhyHubRow[]; discuss: (brief: string) => unknown; reload?: () => void; held?: boolean; sent?: boolean; onSent?: () => void }): JSX.Element {
  const pressBusy = useBusy()
  const discussBusy = useBusy()
  const [retryable, setRetryable] = useState(false)
  const [confirming, setConfirming] = useState(false)
  // What the Discuss button's busy word is about: a thread the page starts (a row click, or a row with no hub verb), the hub's `discuss`, or a live thread it brought forward.
  const [talking, setTalking] = useState<'starting' | 'sending' | 'opened'>('starting')
  const brief = `${row.name}: ${row.tag} · ${row.detail}`
  const press = row.press
  const talk = verbs.discuss(row)
  const refusal = press.kind === 'unavailable' ? press.reason : null
  const confirm = press.kind === 'row' ? press.confirm : undefined
  const unavailable = refusal !== null
  const acts = !unavailable && press.kind !== 'discuss' && kickstart !== undefined
  const marked = sent || verbs.sent(row, row.button)
  const talkMarked = verbs.sent(row, 'Discuss')
  const working = pressBusy.phase === 'busy' || discussBusy.phase === 'busy'
  // A refusal lands in this row: the stale 409 becomes one plain sentence and reads the rows again; any other failure keeps the hub's words.
  const refused = (message: string, stale?: string): { ok: false; message: string } => {
    const failure = pressFailure(message)
    setRetryable(failure.retryable)
    if (failure.stale) reload?.()
    return { ok: false, message: failure.stale ? (stale ?? failure.message) : failure.message }
  }
  const throughHub = async (send: () => Promise<unknown>, stale: string | undefined, taken: (answer: unknown) => void): Promise<unknown> => {
    let answer: unknown
    try {
      answer = await send()
    } catch (error) {
      return refused(error instanceof Error ? error.message : String(error), stale)
    }
    const failed = failureOf(answer)
    if (failed !== null) return refused(failed, stale)
    setRetryable(false)
    taken(answer)
    reload?.()
    return answer
  }
  const kick = async (): Promise<unknown> => {
    if (held) return { ok: false, message: `The press on ${row.name} already went to the hub.` }
    if (refusal !== null) return { ok: false, message: refusal }
    if (press.kind === 'discuss' || press.kind === 'unavailable' || kickstart === undefined) {
      const answer = await discuss(`Kickstart: ${row.button}. ${brief}`)
      // Live, 2026-12-22: a second Set up CI press started a second thread on the same release.
      if (failureOf(answer) === null) verbs.keep(row, row.button)
      return answer
    }
    // A rerun or a merge ends within minutes and can fail exactly as before, so neither keeps a mark past `SENT_HELD_MS`. The other steps hand the PR to a thread.
    const handsOff = press.kind === 'row' && press.op !== 'rerun-checks' && press.op !== 'merge' && press.op !== 'merge-now'
    const args = press.kind !== 'row' || (press.text === undefined && press.headSha === undefined) ? undefined : { ...(press.text === undefined ? {} : { text: press.text }), ...(press.headSha === undefined ? {} : { headSha: press.headSha }) }
    return throughHub(() => (press.kind === 'row' ? (args === undefined ? kickstart.act(press.key, press.op) : kickstart.act(press.key, press.op, args)) : kickstart.rerunRelease(press.repo, press.check)), undefined, () => {
      if (handsOff) verbs.keep(row, row.button)
      onSent?.()
    })
  }
  // docketship#5024: a Discuss on a row that has a thread launches nothing, and the page brings that thread forward. A busy row can answer with no address, so the one the page read on the row stands in.
  const sendDiscuss = (verb: RowVerb): Promise<unknown> => throughHub(verb.send, ROW_CHANGED, (answer) => {
    const url = field(field(answer, 'result') ?? answer, 'threadUrl') ?? verb.thread
    const live = typeof url === 'string' && url !== ''
    if (!live) return verbs.keep(row, 'Discuss')
    setTalking('opened')
    openThreadLink(url)
  })
  const startThreadHere = (): void => {
    setTalking('starting')
    void discussBusy.run(async () => discuss(brief))
  }
  const pressDiscuss = (): void => {
    if (talk === null) return thread === null ? startThreadHere() : openThreadLink(thread)
    setTalking('sending')
    void discussBusy.run(async () => sendDiscuss(talk))
  }
  const thread = threadOf(row.line, hubRows)
  const rowClick = (): void => {
    if (thread !== null) openThreadLink(thread)
  }
  const error = pressBusy.error ?? discussBusy.error
  const title = refusal ?? (marked ? `Sent for ${row.name}; the button opens again when the row reads something else.` : held ? `Sent for ${row.name}; the row updates when the new run starts.` : acts ? `${row.button} for ${row.name}, through the hub.` : `Starts a thread to ${row.button.toLowerCase()} for ${row.name}.`)
  const talkTitle = talkMarked ? `Sent for ${row.name}; the button opens again when the row reads something else.` : `Talk through ${row.name}'s blocker in a thread.`
  const opensInstead = unavailable && !working && !marked && !held && (thread !== null || row.prRef != null)
  // The title holds the same reason; a touch or keyboard user sees this line (#5474). A button that opens the thread or the PR instead works, so it needs no reason under it.
  const why = opensInstead ? null : refusal
  return (
    <div data-testid="v2-stalled-row" {...(held ? { 'data-settled': 'true' } : {})} title={thread === null ? undefined : 'Click to open its live thread.'} onClick={rowClick} className="v2-st" style={st(`border-top: 1px solid var(--v2-hairline)${thread === null ? '' : '; cursor: pointer'}${held ? '; opacity: 0.52' : ''}`)}>
      <StalledText row={row} />
      {/* Live, 2026-12-04: a press the row cannot take is no dead end. A thread already on the PR opens; else the PR opens on GitHub; only a row with neither greys. */}
      {opensInstead && thread !== null ? (
        <button type="button" title={`${refusal ?? ''} This opens the live thread.`.trim()} onClick={(e) => { e.stopPropagation(); openThreadLink(thread) }} className="v2-btn" style={st('font: inherit; font-size: 12px; font-weight: 600; border: 0; border-radius: 999px; background: var(--v2-text); color: var(--v2-on-fill)')}>Open thread</button>
      ) : opensInstead && row.prRef != null ? (
        <a href={prUrl(row.prRef)} target="_blank" rel="noreferrer" title={refusal ?? undefined} onClick={(e) => e.stopPropagation()} className="v2-btn" style={st('font: inherit; font-size: 12px; font-weight: 600; border: 0; border-radius: 999px; background: var(--v2-text); color: var(--v2-on-fill); text-decoration: none; text-align: center')}>Open PR ↗</a>
      ) : confirming && confirm !== undefined && !working && !marked && !held ? (
        <button type="button" title={confirm} autoFocus onClick={(e) => { e.stopPropagation(); setConfirming(false); void pressBusy.run(kick) }} className="v2-btn" style={st('font: inherit; font-size: 12px; font-weight: 600; border: 0; border-radius: 999px; background: var(--v2-text); color: var(--v2-on-fill)')}>{`Confirm ${row.button.toLowerCase()}`}</button>
      ) : (
        <button type="button" title={title} disabled={working || unavailable || marked || held} aria-busy={pressBusy.phase === 'busy' ? 'true' : undefined} onClick={(e) => { e.stopPropagation(); if (confirm === undefined) void pressBusy.run(kick); else setConfirming(true) }} className="v2-btn" style={st(`font: inherit; font-size: 12px; font-weight: 600; border: 0; border-radius: 999px${unavailable ? '; background: var(--v2-track); color: var(--v2-muted); cursor: not-allowed' : '; background: var(--v2-text); color: var(--v2-on-fill)'}`)}><BusyLabel phase={held || marked ? 'done' : pressBusy.phase} busyText={acts ? 'Sending…' : 'Starting…'} doneText={acts || marked || held ? 'Sent' : 'Started'}>{row.button}</BusyLabel></button>
      )}
      {confirming && confirm !== undefined && !working && !marked && !held ? <button type="button" onClick={(e) => { e.stopPropagation(); setConfirming(false) }} className="v2-btn2" style={st('font: inherit; color: inherit; font-size: 12px; background: none; border: 1px solid var(--v2-text); border-radius: 999px')}>Cancel</button> : <button type="button" title={talkTitle} disabled={working || talkMarked} aria-busy={discussBusy.phase === 'busy' ? 'true' : undefined} onClick={(e) => { e.stopPropagation(); pressDiscuss() }} className="v2-btn2" style={st('font: inherit; color: inherit; font-size: 12px; background: none; border: 1px solid var(--v2-text); border-radius: 999px')}><BusyLabel phase={talkMarked ? 'done' : discussBusy.phase} busyText={talking === 'starting' ? 'Starting…' : 'Sending…'} doneText={talkMarked ? 'Sent' : talking === 'starting' ? 'Started' : talking === 'opened' ? 'Opened' : 'Sent'}>Discuss</BusyLabel></button>}
      {why === null ? null : <span className="v2-cap" data-testid="v2-stalled-why" style={st('grid-column: 1 / -1')}>{why}</span>}
      {error === null ? null : (
        <span className="v2-err" role="alert" data-testid="v2-stalled-error" style={st('grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px')}>
          {error}
          {pressBusy.phase === 'failed' && retryable ? <button type="button" className="v2-btn2" style={st('font: inherit; font-size: 12px; background: none; border: 1px solid var(--v2-text); border-radius: 999px')} onClick={(e) => { e.stopPropagation(); void pressBusy.run(kick) }}>Retry</button> : null}
          {row.prRef == null ? null : <a href={prUrl(row.prRef)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} style={st('color: inherit; font-size: 12px')}>Open PR ↗</a>}
          <button type="button" className="v2-btn2" style={st('font: inherit; font-size: 12px; background: none; border: 1px solid var(--v2-text); border-radius: 999px')} onClick={(e) => { e.stopPropagation(); pressBusy.reset(); discussBusy.reset() }}>Dismiss</button>
        </span>
      )}
    </div>
  )
}

/** The Investigate dialog in v2 dress: the same title, differential, checks and note as v1's `InvestigateDialog`. Escape and a click on the backdrop close it. */
function InvestigateModal({ request, busy, onConfirm, onCancel }: { request: InvestigateRequest; busy: boolean; onConfirm: () => void; onCancel: () => void }): JSX.Element {
  const dialogRef = useRef<HTMLDivElement | null>(null)
  // The element focused when the dialog opened, read in the first render, before the confirm button's autoFocus moves focus.
  const [opener] = useState<Element | null>(() => document.activeElement)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onCancel() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onCancel])
  // Page scroll locks while the dialog is open; Cancel, Escape, the backdrop and an unmount all put back the prior value and the opener's focus (#5474).
  useEffect(() => {
    const prior = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prior
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [opener])
  /** Tab and Shift+Tab wrap over the dialog's own focusable elements. */
  const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Tab') return
    const dialog = dialogRef.current
    if (dialog === null) return
    const items = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    const first = items[0]
    const last = items[items.length - 1]
    if (first === undefined || last === undefined) { e.preventDefault(); dialog.focus(); return }
    const at = document.activeElement
    if (e.shiftKey && (at === first || !dialog.contains(at))) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && (at === last || !dialog.contains(at))) { e.preventDefault(); first.focus() }
  }
  const { diff } = request
  const lower = (line: string): string => `${line.charAt(0).toLowerCase()}${line.slice(1)}`
  return (
    <div className="v2-modal-backdrop" data-testid="v2-investigate-backdrop" onClick={onCancel} style={st('position: fixed; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(0, 0, 0, 0.45)')}>
      <div ref={dialogRef} tabIndex={-1} className="v2-modal" role="dialog" aria-modal="true" aria-labelledby="v2-investigate-title" onClick={(e) => e.stopPropagation()} onKeyDown={trapTab} style={st(`${FRAME} width: 100%; max-width: 460px; max-height: 100%; overflow: auto; box-sizing: border-box; padding: 20px; background: var(--v2-panel, var(--v2-ground)); color: var(--v2-text); display: flex; flex-direction: column; gap: 12px`)}>
        <h2 id="v2-investigate-title" style={st('margin: 0; font-size: 16px; font-weight: 600')}>{request.title}</h2>
        <div aria-label={request.facts} title={request.facts} style={st('display: flex; align-items: baseline; gap: 12px')}>
          <span style={st(`font-family: ${MONO}; font-size: 18px; color: ${diff.up ? 'var(--v2-green-text)' : 'var(--v2-red-text)'}`)}>{`${diff.up ? '▲' : '▼'} ${diff.change}`}</span>
          <span style={st('display: flex; flex-direction: column; font-size: 12px')}>
            <span>{diff.now}</span>
            <span style={st('color: var(--v2-muted)')}>{diff.normal}</span>
          </span>
        </div>
        <div style={st('font-size: 10px; letter-spacing: 0.05em; color: var(--v2-muted)')}>THE INVESTIGATION</div>
        <ul style={st('margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; font-size: 12px')}>
          {request.looksFor.map((line) => <li key={line}><span aria-hidden="true" style={st('margin-right: 6px')}>+</span>{`Looks for: ${lower(line)}`}</li>)}
          {request.rulesOut.map((line) => <li key={line} style={st('color: var(--v2-muted)')}><span aria-hidden="true" style={st('margin-right: 6px')}>−</span>{`Rules out: ${lower(line)}`}</li>)}
        </ul>
        <p style={st('margin: 0; font-size: 11px; color: var(--v2-muted)')}>Claude starts a thread in the docketship checkout that reports back there. It opens no pull request.</p>
        <div style={st('display: flex; justify-content: flex-end; gap: 8px')}>
          <button type="button" className="v2-ghost" onClick={onCancel}>Cancel</button>
          <button type="button" className="v2-pill" disabled={busy} aria-busy={busy ? 'true' : undefined} autoFocus onClick={onConfirm}><BusyLabel phase={busy ? 'busy' : 'idle'} busyText="Starting…" doneText="Started">Start investigation</BusyLabel></button>
        </div>
      </div>
    </div>
  )
}

/**
 * The Stalled rows with their buttons. Retry CI, Fix conflict and Rerun smoke press the hub (`kickstart`) and report in their own row; an epic row's Discuss and Second look send the hub's
 * row verbs when `hubRows` is read; every other button starts a thread through `discuss`. A sent kickstart keeps its row on screen for two minutes after the read drops it, so the panel
 * says what happened while the rerun starts. docketship#5163: the list stays mounted with no rows, so it drops a row's sent mark once the row's line (`lines`) reads something else.
 */
export function StalledRows({ rows, kickstart, discuss, reload, onHeld, hubRows, lines = NO_LINES, empty = 'No stalled epics' }: { rows: StalledRowView[]; kickstart: Kickstart | undefined; discuss: (brief: string) => unknown; reload?: () => void; /** Reports how many sent epic rows the panel holds on screen after the read dropped them, so the header counts them. A held release row is not counted. */ onHeld?: (count: number) => void; hubRows?: readonly WhyHubRow[]; lines?: readonly WhyLine[]; /** What the panel says with no row to show. */ empty?: string }): JSX.Element {
  const verbs = useStalledVerbs(kickstart, hubRows, lines)
  const [held, setHeld] = useState<Array<{ row: StalledRowView; at: number; index: number }>>([])
  const [now, setNow] = useState(() => browserNow())
  const live = new Set(rows.map((row) => row.key.toLowerCase()))
  const recent = held.filter((h) => now - h.at < SENT_HELD_MS)
  const kept = recent.filter((h) => !live.has(h.row.key.toLowerCase()))
  useEffect(() => {
    if (recent.length === 0) return undefined
    const timer = window.setInterval(() => setNow(browserNow()), 1000)
    return () => window.clearInterval(timer)
  }, [recent.length])
  // The header's number counts epics; a held release row stays on screen but is no epic (docketship#5465).
  const keptEpics = kept.filter((h) => !h.row.key.startsWith('release:')).length
  useEffect(() => {
    onHeld?.(keptEpics)
  }, [keptEpics, onHeld])
  // reqts/picker-stable-layout.md: keep held rows at their original index instead of prepending them to the top.
  const shown = [...rows]
  for (const item of [...kept].sort((a, b) => a.index - b.index)) {
    const at = Math.max(0, Math.min(shown.length, item.index))
    shown.splice(at, 0, item.row)
  }
  if (shown.length === 0) return <div style={st(EMPTY)}>{empty}</div>
  return <>{shown.map((row, index) => <StalledRow key={row.key} row={row} kickstart={kickstart} verbs={verbs} hubRows={hubRows ?? NO_ROWS} discuss={discuss} reload={reload} held={!live.has(row.key.toLowerCase())} sent={recent.some((h) => h.row.key === row.key && h.row.button === row.button)} onSent={() => setHeld((at) => [...at.filter((h) => h.row.key !== row.key), { row, at: browserNow(), index }])} />)}</>
}


export function HomeV2({ loadEnv, priority, askWhy, loadAttention = loadAttentionRows, loadBuild, loadRunway, loadScorecard, mergeLane, loadRows = loadOpenRowsRead, autostart = autostartApi, loadBugs = bugApi.load, kickstart, envPollMs = POLL_MS, storage }: HomeV2Props): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const band = useV2Band()

  const [note, setNote] = useState<ReactNode>(null)
  const [heldCount, setHeldCount] = useState(0)
  // docketship#5174: `+N MORE` lists the other stalled rows in the panel; closed is the first view, so the six panels keep their 1440×900 fit.
  const [stalledOpen, setStalledOpen] = useState(false)
  const discuss = useCallback((brief: string) => startThread(askWhy, brief, setNote), [askWhy])

  // docketship#5038 follow-up: an off-normal Moving row or a slow By repo CI cell asks to investigate; the dialog starts the thread with v1's brief.
  const [asking, setAsking] = useState<InvestigateRequest | null>(null)
  // The request being sent. A ref guards a second confirm in the same tick (`launching` only changes on the next render), and the settle closes the dialog only if it still shows this request, so a dialog opened meanwhile survives.
  const [launching, setLaunching] = useState<InvestigateRequest | null>(null)
  const sending = useRef(false)
  const closeAsking = useCallback((): void => setAsking(null), [])
  const confirmInvestigate = (request: InvestigateRequest): void => {
    if (sending.current) return
    sending.current = true
    setLaunching(request)
    const settle = (): void => { sending.current = false; setLaunching(null); setAsking((shown) => (shown === request ? null : shown)) }
    void askWhy(investigateBrief(request)).then(
      (started) => setNote(startedNote('Investigation started', started)),
      (error: unknown) => setNote(`Couldn't start the investigation: ${error instanceof Error ? error.message : String(error)}`),
    ).then(settle, settle)
  }

  /** docketship#5163 (reqts/home-hierarchy.md, "Interaction"): an item with no thread of its own starts one, with the values it shows in the first message. */
  const item = (name: string, shown: string, brief: string) => {
    const start = (): void => void discuss(`${brief}\nShown at ${clock(new Date(browserNow()))}`)
    return {
      role: 'button',
      tabIndex: 0,
      'aria-label': `${name}: start a thread about it (${shown})`,
      onClick: start,
      onKeyDown: (e: ReactKeyboardEvent<HTMLElement>): void => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        start()
      },
    }
  }

  // The repo choice reads the environment again for those repos, as the current home does.
  const repoFilter = useRepoFilter()
  const attentionRead = useRead(loadAttention, envPollMs, 'attention')
  const rowsRead = useRead(loadRows, envPollMs, 'rows:open')
  const ordersRead = useOrders(priority, envPollMs, repoFilter.includes)
  const orders = ordersRead.data
  const attention = attentionRead.data
  const knownRepos = useMemo(() => knownRepoNames([...ordersRead.repos, ...(attention ?? []).map((r) => r.repo), ...(rowsRead.data ?? []).map((r) => repoOfKey(r.key))]), [ordersRead.repos, attention, rowsRead.data])
  const envRepos = repoFilter.hubParam(knownRepos)
  // The count v1 shows under its repo selector: the owner queue of the repos the filter hides.
  const hiddenNeeds = attention === null ? 0 : hiddenNeedsOf(ownerQueue(attention.filter((r) => !repoFilter.includes(r.repo))))
  const envLoader = useCallback(() => loadEnv(envRepos), [loadEnv, envRepos])
  const envRead = useCachedRead(`env:${envRepos ?? '*'}`, envLoader, { pollMs: envPollMs, keepPrevious: true })
  const runwayRead = useRead(loadRunway, envPollMs, 'runway')
  const scorecardRead = useRead(loadScorecard, envPollMs, 'scorecard:all')
  const laneLoader = useMemo(() => (mergeLane === undefined ? undefined : () => mergeLane.load()), [mergeLane])
  const laneRead = useRead(laneLoader, envPollMs, 'merge-lane')
  const autoLoader = useCallback(() => autostart.load(), [autostart])
  const autoRead = useRead<AutostartState>(autoLoader, Math.min(30_000, envPollMs), 'autostart')
  // The toggle's write reads the state again and shows it at once; the next poll replaces it.
  const [autoNow, setAutoNow] = useState<AutostartState | null>(null)
  const autoBusyState = useBusy()
  const autoBusy = autoBusyState.phase === 'busy'
  const autoProblem = autoBusyState.error === null ? null : `Couldn't change autostart: ${autoBusyState.error}`
  useEffect(() => setAutoNow(null), [autoRead.data])
  const autoState = autoNow ?? autoRead.data
  const toggleAuto = (): void => {
    if (autoState === null) return
    void autoBusyState.run(async () => {
      await autostart.setPaused(!autoState.paused)
      markReadsStale()
      setAutoNow(await autostart.load())
      // The newest read wins: a poll that started before the write is dropped when it lands, so it cannot put the old state back.
      void autoRead.reload()
    })
  }

  const env = envRead.data
  const now = new Date(browserNow())
  const viewOrders = useMemo(() => Object.entries(orders ?? {}).filter(([repo]) => repoFilter.includes(repo)).map(([, view]) => view), [orders, repoFilter])
  const viewAttention = attention === null ? null : repoFilter.only(attention, (r) => r.repo)
  const viewRows = rowsRead.data === null ? null : rowsRead.data.filter((r) => repoFilter.includes(repoOfKey(r.key)))

  // docketship#5472: a panel draws skeleton blocks until the read it shows answers or fails; a read with no loader (no merge lane wired) never counts.
  const envLoading = env === null && envRead.status === 'loading'
  const fleet = env === null ? null : fleetView(env, autoState, laneRead.data === null ? null : laneRead.data.filter((l) => repoFilter.includes(l.repo)))
  const capacity = runwayRead.data === null ? null : capacityView(runwayRead.data, now)
  const finishing = orders === null ? null : finishingView(viewOrders)
  const finishingLoading = orders === null && !ordersRead.listFailed
  // docketship#5163: an empty line is only printed once every repo in view has been read.
  const unread = ordersRead.unread.filter((repo) => repoFilter.includes(repo))
  const ordersComplete = ordersRead.listed && unread.length === 0
  const unreadText = unread.length > 0 ? `${unread.join(', ')}: order not read \u00b7 retrying` : !ordersRead.listed && ordersRead.listFailed ? 'Epic order not read \u00b7 retrying' : null
  const unreadLine = unreadText === null ? null : <div role="status" data-testid="v2-unread" style={st('font-size: 11px; color: var(--v2-amber-text)')}>{unreadText}</div>
  // docketship#5109: the repos whose release a bug holds; each one's listed bugs say which bug the Stalled button fixes. A repo whose read fails has no entry, so its button starts a thread.
  // The repos are held as one string so each env poll, which makes a new `env` object, does not make a new loader: a new loader would restart the bugs read's poll timer.
  const heldByBugKey = [...new Set((env?.releases ?? []).filter((r) => repoFilter.includes(r.repo) && namesBug(r.blocker)).map((r) => r.repo))].sort().join('\n')
  const bugsLoader = useMemo(() => {
    if (heldByBugKey === '') return undefined
    const repos = heldByBugKey.split('\n')
    return async (): Promise<Record<string, readonly ListedBug[]>> => Object.fromEntries((await Promise.all(repos.map(async (repo) => [repo, (await loadBugs(repo).catch(() => null))?.listed] as const))).filter((entry): entry is readonly [string, ListedBug[]] => entry[1] !== undefined))
  }, [heldByBugKey, loadBugs])
  const bugsRead = useCachedRead(`bugs:${heldByBugKey.split('\n').join(',')}`, bugsLoader, { pollMs: envPollMs, keepPrevious: true })
  const whyInput = useMemo(() => whyLiveInput(viewOrders, viewRows ?? []), [viewOrders, viewRows])
  const whyLines = useMemo(() => whyLive(whyInput.epics, whyInput.items), [whyInput])
  // A held release comes from the environment read, so it shows even while no epic order has been read.
  const stalled = useMemo(() => (viewRows === null || env === null ? null : stalledView(whyLines, env.releases.filter((r) => repoFilter.includes(r.repo)), bugsRead.data ?? {}, kickstart === undefined ? undefined : viewRows.map((r) => ({ key: r.key, headSha: r.headSha, actions: r.presentation.actions })))), [whyLines, viewRows, env, repoFilter, bugsRead.data, kickstart])
  // reqts/page-read-cache.md: a press that lands drops the home's cached reads, so the next draw reads the state after it.
  const rowsReload = rowsRead.reload
  const envReload = envRead.reload
  const bugsReload = bugsRead.reload
  // A release kickstart changes the environment's `releases` and the bug list a hold names, so those reload with the rows.
  const afterPress = useCallback((): void => {
    markReadsStale()
    void rowsReload()
    void envReload()
    void bugsReload()
  }, [rowsReload, envReload, bugsReload])
  const needs: NeedsView | null = viewAttention === null ? null : needsView(ownerQueue(viewAttention), blocksFromOrders(viewOrders.flatMap((v) => Object.values(v.stories))), browserNow())
  const quality = scorecardRead.data === null ? null : qualityView(scorecardRead.data.filter((r) => repoFilter.includes(r.repo)), now.toISOString().slice(0, 10))
  const status = statusView(env, fleet, stalled === null || !ordersComplete ? null : { stuck: stalled.epics + heldCount, epics: whyInput.epics.length }, runwayRead.data, now)
  const owner = ownerName()
  const moving = env === null ? null : movingRows(env)
  const chart = env === null ? null : movingChartOf(env.series)
  const judgedDay = env?.chips.find((c) => c.id === 'merges')?.day
  const STALLED_SHOWN = 7
  const movingTable = movingTableOf(moving, quality, scorecardRead.data !== null)

  // docketship#5474: the DOM follows the drawn order. The wide grid puts Stalled left of Needs; below 1440px the panels stack with Needs first.
  const needsPanel = (
<Panel id="needs-you" label="Needs you" title="Needs you" className="v2-p v2-p-needs" style={`${FRAME} display: flex; flex-direction: column; gap: 10px`} stale={attentionRead} loading={attention === null && attentionRead.status === 'loading'} onDiscuss={discuss}>
  {(bubble) => (
    <>
      <div style={st(TITLE)}>NEEDS YOU{bubble}</div>
      {needs === null ? (viewAttention === null && attentionRead.status === 'loading' ? <Skeleton label="needs you" rows={7} rowHeight={32} gap={12} /> : <div style={st(EMPTY)}>{viewAttention === null ? DASH : `Nothing waits on ${owner}`}</div>) : (
        <>
          <div style={st('display: grid; grid-template-columns: repeat(3, minmax(0, 1fr))')}>
            <div title={`${needs.waiting} items wait on ${owner} in all.`}><div style={st(`font-family: ${MONO}; font-size: 26px; line-height: 30px`)}>{needs.waiting}</div><div style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted)')}>WAITING</div></div>
            <div title={`${needs.doNow} need ${owner} now: ${needs.rows.find((r) => r.bucket === 'now')?.what ?? 'the Do now row'}.`} style={st('padding-left: 12px; border-left: 1px solid var(--v2-hairline)')}><div style={st(`font-family: ${MONO}; font-size: 26px; line-height: 30px${needs.doNow > 0 ? '; color: var(--v2-red-text)' : ''}`)}>{needs.doNow}</div><div style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted)')}>DO NOW</div></div>
            <div title={`${needs.overWeek} have waited on ${owner} for more than a week.`} style={st('padding-left: 12px; border-left: 1px solid var(--v2-hairline)')}><div style={st(`font-family: ${MONO}; font-size: 26px; line-height: 30px${needs.overWeek > 0 ? '; color: var(--v2-red-text)' : ''}`)}>{needs.overWeek}</div><div style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted)')}>OVER A WEEK</div></div>
          </div>
          <table className="v2-heat" style={st(`width: 100%; border-collapse: separate; font-family: ${MONO}; font-size: 13px`)}>
            <thead>
              <tr style={st('font-size: 10px; color: var(--v2-muted)')}>
                <th scope="col" />
                {needs.ages.map((a) => <th key={a} scope="col" title={`Waiting ${a}`} style={st('font-weight: 400')}>{a.replace(/ /g, '').replace('–', '-').toUpperCase()}</th>)}
                <th scope="col" title="Every age" style={st('font-weight: 400; color: var(--v2-faint)')}>ALL</th>
              </tr>
            </thead>
            <tbody>
              {needs.rows.map((r) => {
                const now = r.bucket === 'now'
                const others = r.bucket === 'others'
                return (
                  <tr key={r.bucket} style={st(others ? 'height: 24px; color: var(--v2-faint)' : now ? 'height: 32px; font-weight: 700' : 'height: 32px')}>
                    <th scope="row" title={r.what} className="v2-heat-r" style={st(`text-align: left; font-family: 'Space Grotesk', sans-serif; ${now ? '' : 'font-weight: 400'}`)}>{r.name.toUpperCase()}</th>
                    {r.cells.map((c, i) => {
                      const cellTip = `${c.n} ${r.name.toLowerCase()} waiting ${needs.ages[i] ?? ''}.${goesTo(c.n)}`
                      if (others) return c.n === 0 ? <td key={i} /> : <td key={i} title={cellTip} style={st('text-align: center')}>{needsLink(c.n, c.n, r.bucket, i)}</td>
                      if (c.step === null) return <td key={i} title={`No ${r.name.toLowerCase()} waiting ${needs.ages[i] ?? ''}`} style={st('text-align: center; color: var(--v2-dash)')}>{DASH}</td>
                      return <td key={i} title={cellTip} style={st(`text-align: center; background: ${HEAT[c.step]}; ${c.step >= 4 ? 'color: #fff; ' : 'color: #1E211D; '}${c.n >= 20 && !now ? 'font-weight: 700; ' : ''}border-radius: 4px`)}>{needsLink(c.n, c.n, r.bucket, i)}</td>
                    })}
                    <td title={`${r.total} ${r.name.toLowerCase()} in all.${goesTo(r.total)}`} style={st(`text-align: center${now ? '' : others ? '' : '; color: var(--v2-faint)'}`)}>
                      {now && r.total > 0 ? <span style={st('display: inline-block; min-width: 24px; border: 1.5px solid var(--v2-red-text); border-radius: 4px; color: var(--v2-red-text)')}>{needsLink(r.total, r.total, r.bucket)}</span> : needsLink(r.total, r.total, r.bucket)}
                    </td>
                  </tr>
                )
              })}
              <tr style={st('height: 30px; color: var(--v2-faint); font-size: 12px')}>
                <th scope="row" className="v2-heat-r" style={st('text-align: left; font-family: \'Space Grotesk\', sans-serif; font-weight: 400; border-top: 1px solid var(--v2-hairline)')}>ALL</th>
                {needs.columnTotals.map((n, i) => (
                  <td key={i} title={`${n} waiting ${needs.ages[i] ?? ''}, every kind.${goesTo(n)}`} style={st('text-align: center; border-top: 1px solid var(--v2-hairline)')}>
                    {i === needs.columnTotals.length - 1 && n > 0 ? <span style={st('display: inline-block; min-width: 24px; border: 1.5px solid var(--v2-red-text); border-radius: 4px; color: var(--v2-red-text); font-weight: 700')}>{needsLink(n, n, undefined, i)}</span> : needsLink(n, n, undefined, i)}
                  </td>
                ))}
                <td title={`${needs.grand} waiting on ${owner} in all.${goesTo(needs.grand)}`} style={st('text-align: center; border-top: 1px solid var(--v2-hairline)')}><span style={st('display: inline-block; min-width: 28px; border: 1.5px solid var(--v2-text); border-radius: 4px; color: var(--v2-text); font-weight: 700')}>{needsLink(needs.grand, needs.grand)}</span></td>
              </tr>
            </tbody>
          </table>
          {needs.next.map((n, i) => (
            <div key={n.key} title="Answering it closes the epic." style={st(`display: flex; justify-content: space-between; align-items: baseline${i === 0 ? '; border-top: 1px solid var(--v2-hairline); padding-top: 8px' : ''}`)}>
              <span style={st('font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0')}><span style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted); font-weight: 400; margin-right: 6px')}>{i === 0 ? 'NEXT' : 'THEN'}</span>{n.url === null ? n.title : <a href={n.url} target="_blank" rel="noreferrer" style={st('color: inherit; text-decoration: none')}>{n.title}</a>}</span>
              <span style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted); white-space: nowrap; margin-left: 8px')}>CLOSES EPIC</span>
            </div>
          ))}
          <a href="/needs" className="v2-go" style={st('margin-top: auto; display: inline-flex; gap: 10px; border-radius: 999px; background: var(--v2-text); color: var(--v2-on-fill); font-size: 12px; font-weight: 600; letter-spacing: 0.05em; text-decoration: none')}><span>{`REVIEW THE ${needs.doNow > 0 ? needs.doNow : needs.waiting}`}</span><span>→</span></a>
        </>
      )}
    </>
  )}
</Panel>
  )
  const stalledPanel = (
<Panel id="stalled" label="Stalled" title="Stalled · Kickstart" className="v2-p v2-p-stalled" style={`${FRAME} display: flex; flex-direction: column`} stale={[rowsRead, ordersRead, envRead]} loading={stalled === null && (rowsRead.status === 'loading' || envLoading)} onDiscuss={discuss}>
  {(bubble) => (
    <>
      <div className="v2-st-head" style={st('display: flex; align-items: baseline; margin-bottom: 4px')}>
        <span style={st(`${TITLE}; flex-grow: 1`)}>STALLED · KICKSTART{bubble}</span>
        <span style={st(`${KEY}; white-space: nowrap`)} data-testid="v2-key-number">{stalled === null || orders === null ? DASH : <>{stalled.epics + heldCount}<span style={st('font-size: 11px; color: var(--v2-faint)')}>{` OF ${whyInput.epics.length} EPICS`}</span></>}</span>
        {stalled === null || stalled.rows.length <= STALLED_SHOWN ? null : <button type="button" className="v2-cap" aria-expanded={stalledOpen} title={stalledOpen ? `Closes the list to the first ${STALLED_SHOWN} stalled epics.` : 'Lists every stalled epic here, each with its cause and buttons.'} onClick={() => setStalledOpen((open) => !open)} style={st('margin-left: 10px; padding: 0; border: 0; background: none; font: inherit; font-size: 11px; letter-spacing: 0.04em; color: var(--v2-muted); white-space: nowrap; cursor: pointer')}>{stalledOpen ? 'SHOW FEWER ‹' : `+${stalled.rows.length - STALLED_SHOWN} MORE ›`}</button>}
      </div>
      {unreadLine}
      {stalled === null ? (rowsRead.status === 'loading' || envLoading ? <Skeleton label="stalled" rows={4} rowHeight={58} gap={1} /> : null) : <StalledRows key={repoFilter.key} rows={stalledOpen ? stalled.rows : stalled.rows.slice(0, STALLED_SHOWN)} kickstart={kickstart} discuss={discuss} reload={afterPress} onHeld={setHeldCount} hubRows={viewRows ?? undefined} lines={whyLines} empty={ordersComplete ? 'No stalled epics' : DASH} />}
    </>
  )}
</Panel>
  )

  return (
    <V2Frame
      active="home"
      choice={choice}
      onPick={pick}
      knownRepos={knownRepos}
      repoFilter={repoFilter}
      hiddenNeeds={hiddenNeeds}
      emergencies={(fleet?.down ?? []).map((d) => ({ key: `machine-down:${d.name}`, kind: 'machine-down' as const, text: `${d.name.toUpperCase()} DOWN: ${d.reason}`, title: `${d.name} is down: ${d.reason}` }))}
      {...(loadBuild === undefined ? {} : { loadBuild })}
      moreMenu={<MoreLinks active="home" />}
    >
      <StatusLine state={status?.state ?? 'LOADING'} red={status?.state === 'STALLED'} lead={status?.state ?? DASH}>
        {status === null ? DASH : status.parts.join(' · ')}
        {status?.capacity == null ? null : <>{' · '}<span style={st(status.capacity.negative ? 'color: var(--v2-amber-text); font-weight: 600' : '')}>{status.capacity.text}</span></>}
      </StatusLine>
      {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}

      <div className="v2-home-grid">
        <div className="v2-home-left">
          <Panel id="fleet" label="Fleet" title="Fleet" className="v2-p v2-p-fleet" style={`${FRAME} display: flex; flex-direction: column; gap: 8px`} stale={[envRead, autoRead, laneRead]} loading={envLoading} onDiscuss={discuss}>
            {(bubble) => (
              <>
                <div style={st('display: flex; align-items: baseline')}>
                  <span style={st(`${TITLE}; flex-grow: 1`)}>FLEET{bubble}</span>
                  <span style={st(KEY)} data-testid="v2-key-number" title={fleet === null ? undefined : fleetTip(fleet)}>{fleet === null ? DASH : <>{fleet.busy}<span style={st('font-size: 11px; color: var(--v2-faint)')}>{` / ${fleet.total} BUSY`}</span></>}</span>
                </div>
                {fleet === null ? (envLoading ? <Skeleton label="fleet" rows={5} rowHeight={16} gap={10} /> : null) : (
                  <>
                    <div className="v2-sq" style={st('display: flex; gap: 3px')} role="img" aria-label={`${fleet.busy} busy, ${fleet.total - fleet.busy - fleet.reserved} open, ${fleet.reserved} reserved`} title={`One square per thread slot. Filled: busy (${fleet.busy}). Outlined: open (${fleet.total - fleet.busy - fleet.reserved}). Dashed: held in reserve (${fleet.reserved}).`}>
                      {Array.from({ length: fleet.busy }, (_, i) => <span key={`b${i}`} style={st('box-sizing: border-box; width: 12px; height: 12px; border-radius: 3px; background: var(--v2-text)')} />)}
                      {Array.from({ length: Math.max(0, fleet.total - fleet.busy - fleet.reserved) }, (_, i) => <span key={`o${i}`} style={st('box-sizing: border-box; width: 12px; height: 12px; border-radius: 3px; border: 1px solid var(--v2-faint)')} />)}
                      {Array.from({ length: fleet.reserved }, (_, i) => <span key={`r${i}`} style={st('box-sizing: border-box; width: 12px; height: 12px; border-radius: 3px; border: 1px dashed var(--v2-text)')} />)}
                    </div>
                    {/* Option A (reqts/mockups/fleet-parked-options-2026-12-02.html, approved 2026-12-02): one amber square per thread parked on the owner, under the slot strip. */}
                    {fleet.parked === 0 ? null : (
                      <div data-testid="v2-parked-strip" title={`${fleet.parked} threads stopped on a question for ${owner}. They hold no slot.`} style={st(`display: flex; align-items: center; gap: 8px; margin-bottom: ${fleet.machines.length <= 2 ? '10px' : '4px'}`)}>
                        <span style={st('display: flex; flex-wrap: wrap; gap: 3px; min-width: 0')}>
                          {Array.from({ length: fleet.parked }, (_, i) => <span key={`p${i}`} data-parked-square="" style={st('width: 12px; height: 12px; border-radius: 3px; background: #E5A24A')} />)}
                        </span>
                        <span style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-amber-text); font-weight: 700; white-space: nowrap')}>{`${fleet.parked} PARKED`}</span>
                      </div>
                    )}
                    {fleet.machines.map((m, i) => (
                      // The first row has the mockup's hover geometry (a 6px wider, 6px taller box); the highlight itself is a hover state.
                      <div key={m.name} className={i === 0 ? 'v2-mrow-first' : undefined} {...item(m.full, m.cpuPct === null ? 'no CPU reading' : `${m.cpuPct}% CPU busy`, `Machine ${m.full}: ${m.cpuPct === null ? 'no CPU reading' : `${m.cpuPct}% CPU busy`}, load ${m.loadOne} on ${m.cores} cores${m.hot ? ', hot' : ''}.`)} title={`${m.full}: ${m.cpuPct === null ? 'no CPU reading' : `${m.cpuPct}% CPU busy`}${m.hot ? '. HOT: launches on this machine wait until it cools.' : '.'} Click to start a thread about it, with these numbers.`} style={st(`cursor: pointer; ${GRID_ROW}; grid-template-columns: 76px minmax(0, 1fr) 58px${i === 0 ? '; position: relative; margin: 0 -6px; padding: 3px 6px; border-radius: 6px' : ''}`)}>
                        <span style={st(ONE_LINE)}>{m.name.toUpperCase()}</span>
                        <span style={st('height: 6px; border-radius: 3px; background: var(--v2-track); position: relative')}><span style={st(`position: absolute; left: 0; top: 0; bottom: 0; width: ${Math.min(100, Math.max(0, m.cpuPct ?? 0))}%; border-radius: 3px; background: ${m.hot ? '#E5A24A' : 'var(--v2-faint)'}`)} /></span>
                        <span style={st(`font-family: ${MONO}; text-align: right${m.hot ? '; font-weight: 700; color: var(--v2-amber-text)' : ''}`)}>{m.cpuPct === null ? DASH : `${m.cpuPct}%${m.hot ? ' HOT' : ''}`}</span>
                      </div>
                    ))}
                    <div className="v2-tri" style={st('margin-top: auto; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border-top: 1px solid var(--v2-hairline); padding-top: 12px')}>
                      <div title={fleet.autostart === null ? 'Autostart launches ready stories into open slots.' : `Autostart is ${fleet.autostart.state === 'ON' ? 'on' : 'paused'}; ${fleet.autostart.ready} stories queued (startable now, or waiting on blockers that close without ${owner})`}>
                        <div style={st(`font-family: ${MONO}; font-size: 16px; line-height: 20px`)}>
                          {fleet.autostart === null ? DASH : (
                            <button type="button" aria-label={fleet.autostart.state === 'ON' ? 'Pause autostart' : 'Resume autostart'} disabled={autoBusy} title={fleet.autostart.state === 'ON' ? 'Autostart is on. Click to pause it: no ready story launches until it is resumed.' : 'Autostart is paused. Click to resume it: ready stories launch into open slots again.'} onClick={toggleAuto} style={st(`font: inherit; line-height: inherit; color: inherit; background: none; border: 0; padding: 0; text-decoration: underline dotted; text-underline-offset: 4px; ${autoBusy ? 'cursor: wait; opacity: 0.6' : 'cursor: pointer'}`)}><BusyLabel phase={autoBusyState.phase} busyText={fleet.autostart.state === 'ON' ? 'Pausing…' : 'Resuming…'}>{fleet.autostart.state}</BusyLabel></button>
                          )}
                        </div>
                        <div className="v2-tri-lbl" style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted)')}>AUTOSTART</div>
                      </div>
                      <div data-testid="v2-parked" title={`${fleet.parked} threads parked on ${owner}: stopped on a question, holding no slot`}>
                        <div style={st(`font-family: ${MONO}; font-size: 16px; line-height: 20px${fleet.parked > 0 ? '; color: var(--v2-amber-text); font-weight: 700' : ''}`)}>{fleet.parked}</div>
                        <div className="v2-tri-lbl" style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted)')}>PARKED</div>
                      </div>
                      <div title={fleet.inLane === null ? 'PRs the merge lane is testing together before it merges them.' : `${fleet.inLane} PRs in the merge lane, tested together before they merge`}>
                        <div style={st(`font-family: ${MONO}; font-size: 16px; line-height: 20px`)}>{fleet.inLane === null ? DASH : <a href={MERGE_LANE_HREF} aria-label="Merge lane" style={st('color: inherit; text-decoration: underline dotted; text-underline-offset: 4px')}>{fleet.inLane}</a>}</div>
                        <div className="v2-tri-lbl" style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-muted)')}>MERGE LANE</div>
                      </div>
                    </div>
                    {autoProblem !== null ? <p role="alert" data-testid="v2-autostart-problem" style={st(`margin: 0; font-size: 11px; color: var(--v2-red-text); overflow-wrap: anywhere`)}>{autoProblem}</p> : autoRead.failed && autoRead.data === null ? <p role="alert" data-testid="v2-autostart-problem" style={st(`margin: 0; font-size: 11px; color: var(--v2-red-text); overflow-wrap: anywhere`)}>Couldn't read autostart: the hub did not answer.</p> : null}
                  </>
                )}
              </>
            )}
          </Panel>

          <Panel id="capacity" label="Capacity" title="Capacity" className="v2-p v2-p-capacity" style={`${FRAME} display: flex; flex-direction: column; gap: 8px`} stale={runwayRead} loading={capacity === null && runwayRead.status === 'loading'} onDiscuss={discuss}>
            {(bubble) => (
              <>
                <div style={st('display: flex; align-items: baseline')}>
                  <span style={st(`${TITLE}; flex-grow: 1`)}>CAPACITY{bubble}</span>
                  {capacity?.margin == null ? <span style={st(KEY)} data-testid="v2-key-number">{DASH}</span> : (
                    <span data-testid="v2-key-number" title={`Days automation can keep running under the launch cap, less the days left until the weekly reset. ${capacity.margin.title}`} style={st(`${KEY}; text-underline-offset: 4px; cursor: help; ${capacity.margin.negative ? 'color: var(--v2-amber-text); text-decoration: underline dotted var(--v2-amber-text)' : 'text-decoration: underline dotted'}`)}>{capacity.margin.text}</span>
                  )}
                </div>
                {capacity === null ? (runwayRead.status === 'loading' ? <Skeleton label="capacity" rows={4} rowHeight={14} gap={14} /> : null) : (
                  <>
                    {capacity.pools.length === 0 ? <div style={st(EMPTY)}>No pool has a weekly reading</div> : null}
                    {capacity.pools.map((p, pi) => {
                      // The owner, 2026-12-03 (Capacity design sprint, option A): solid fill is the usage now, the hatched run is the forecast at the reset, the dashed tick is the
                      // launch cap (for Claude pools) and the caret under the bar is where an even burn across the week would be. Amber once usage/forecast passes the cap, or a display-only pool forecasts out.
                      const hot = p.over || (p.capPct !== null ? p.forecastPct !== null && p.forecastPct > p.capPct : p.forecastOut)
                      const used = Math.min(100, p.usedPct)
                      const ahead = p.forecastPct === null ? 0 : Math.max(0, p.forecastPct - used)
                      const number = p.forecastPct === null ? `${Math.round(p.usedPct)}%` : p.forecastOut ? `${Math.round(p.usedPct)} → OUT` : `${Math.round(p.usedPct)} → ${p.forecastPct}%`
                      const title = [
                        `${p.name}: ${Math.round(p.usedPct)}% of its weekly allowance used now`,
                        p.forecastPct === null ? 'no burn rate yet, so no forecast' : p.forecastOut ? 'at its current burn it runs out before the reset' : `about ${p.forecastPct}% at the reset at its current burn`,
                        p.capPct === null ? 'display only, no automation launch cap' : `the launch cap is ${Math.round(p.capPct)}% (the dashed tick)${p.over ? ', and it is past it, so automation stops using it' : ''}`,
                        p.weekGonePct === null ? null : `${Math.round(p.weekGonePct)}% of its week is gone (the caret), so an even burn would read ${Math.round(p.weekGonePct)}%`,
                      ].filter((x) => x !== null).join('; ') + '.'
                      return (
                        <div key={p.name} {...item(p.name, `${Math.round(p.usedPct)}% used`, `Pool ${title}`)} title={`${title} Click to start a thread about it, with these numbers.`} style={st(`cursor: pointer; ${GRID_ROW}; grid-template-columns: 76px minmax(0, 1fr) 84px; padding-bottom: 4px`)}>
                          <span style={st(ONE_LINE)}>{poolLabels(capacity.pools.map((q) => q.name))[pi]}</span>
                          <span style={st('height: 6px; border-radius: 3px; background: var(--v2-track); position: relative')}>
                            {p.over && p.capPct !== null ? (
                              <>
                                <span style={st(`position: absolute; left: 0; top: 0; bottom: 0; width: ${p.capPct}%; border-radius: 3px 0 0 3px; background: var(--v2-text)`)} />
                                <span style={st(`position: absolute; left: ${p.capPct}%; top: 0; bottom: 0; width: ${used - p.capPct}%; border-radius: 0 3px 3px 0; background: #E5A24A`)} />
                              </>
                            ) : <span style={st(`position: absolute; left: 0; top: 0; bottom: 0; width: ${used}%; border-radius: 3px; background: ${hot ? 'var(--v2-text)' : 'var(--v2-faint)'}`)} />}
                            {ahead === 0 ? null : <span data-testid="v2-cap-forecast" style={st(`position: absolute; left: ${used}%; top: 0; bottom: 0; width: ${ahead}%; background: repeating-linear-gradient(135deg, ${hot ? '#E5A24A' : 'var(--v2-faint)'} 0 2px, transparent 2px 4px)`)} />}
                            {p.capPct === null ? null : <span data-testid="v2-cap-tick" style={st(`position: absolute; left: ${p.capPct}%; top: -3px; bottom: -3px; border-left: 1px dashed var(--v2-text)`)} />}
                            {p.weekGonePct === null ? null : <span data-testid="v2-cap-pace" style={st(`position: absolute; left: ${p.weekGonePct}%; top: 9px; width: 0; height: 0; transform: translateX(-4px); border-left: 4px solid transparent; border-right: 4px solid transparent; border-bottom: 5px solid var(--v2-muted)`)} />}
                          </span>
                          <span data-testid="v2-cap-number" style={st(`font-family: ${MONO}; text-align: right; white-space: nowrap${hot ? '; color: var(--v2-amber-text); font-weight: 700; cursor: help; text-decoration: underline dotted var(--v2-amber-text); text-underline-offset: 3px' : ''}`)}>{number}</span>
                        </div>
                      )
                    })}
                    {capacity.pools.length === 0 ? null : <div style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-faint)')}>{capacity.pools.some((p) => p.capPct !== null) ? 'SOLID NOW · HATCHED BY RESET · ┆ CAP · ▲ EVEN PACE' : 'SOLID NOW · HATCHED BY RESET · ▲ EVEN PACE'}</div>}
                    {capacity.openrouter === null ? null : (
                      <div style={st(`${GRID_ROW}; grid-template-columns: 76px minmax(0, 1fr) 70px; border-top: 1px solid var(--v2-hairline); padding-top: 6px`)} title="Spend on the OpenRouter fallback this week, used when every Claude pool is capped.">
                        <span>OPENROUTER</span>
                        <span style={st('font-size: 10px; letter-spacing: 0.04em; color: var(--v2-faint)')}>FALLBACK SPEND</span>
                        <span data-testid="v2-or-spend" style={st(`font-family: ${MONO}; text-align: right`)}>{capacity.openrouter.spendText}</span>
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </Panel>

          <Panel id="finishing" label="Closest to done" title="Finishing" className="v2-p v2-p-finishing" style={`${FRAME} display: flex; flex-direction: column; gap: 4px; flex-grow: 1`} stale={[ordersRead, envRead]} loading={finishingLoading} onDiscuss={discuss}>
            {(bubble) => (
              <>
                <div style={st(`${TITLE}; margin-bottom: 2px`)}>FINISHING{bubble}</div>
                {unreadLine}
                {finishing === null && finishingLoading ? <Skeleton label="finishing" rows={4} rowHeight={16} gap={8} /> : finishing === null || (finishing.length === 0 && !ordersComplete) ? <div style={st(EMPTY)}>{DASH}</div> : finishing.length === 0 ? <div style={st(EMPTY)}>No epic at 80% or more</div> : finishing.slice(0, 4).map((e) => (
                  // A row opens its epic's issue; its NEEDS tag opens the story that waits on the owner.
                  <div key={e.epic} className="v2-fin-row" onClick={() => { if (e.url !== null) window.open(e.url, '_blank', 'noopener') }} style={st(`display: flex; justify-content: space-between; font-size: 12px; gap: 8px${e.url === null ? '' : '; cursor: pointer'}`)}>
                    {e.url === null ? <span style={st(ONE_LINE)}>{e.name}</span> : <a href={e.url} target="_blank" rel="noreferrer" onClick={(ev) => ev.stopPropagation()} title={`${e.name}: ${e.percent}% of its stories closed. Opens the epic.`} style={st(`${ONE_LINE}; color: inherit; text-decoration: none`)}>{e.name}</a>}
                    <span style={st('white-space: nowrap')}>
                      {e.needsOwner === null ? null : (
                        <a href={`/needs?key=${encodeURIComponent(`story:${e.needsOwner.story}`)}`} onClick={(ev) => ev.stopPropagation()} title={`The last story, ${e.needsOwner.story.slice(e.needsOwner.story.lastIndexOf('#'))}, waits on ${owner}. Opens ${e.needsOwner.story.slice(e.needsOwner.story.lastIndexOf('#'))}'s card in Needs you.`} style={st('font-size: 10px; font-weight: 700; color: var(--v2-amber-text); letter-spacing: 0.04em; margin-right: 6px; text-decoration: none')}>{needsTag(owner)}</a>
                      )}
                      <span title={`${e.percent}% of the epic's stories are closed.`} style={st(`font-family: ${MONO}`)}>{e.percent}%</span>
                    </span>
                  </div>
                ))}
                <div className="v2-fin-foot" style={st('font-size: 11px; color: var(--v2-muted); letter-spacing: 0.02em; margin-top: auto; padding-top: 10px; border-top: 1px solid var(--v2-hairline)')}>{env === null ? 'BACKLOG' : <>{`BACKLOG · ${env.workLeft.days === null ? DASH : Math.round(env.workLeft.days)} DAYS OF WORK LEFT · `}<a href="#by-repo" style={st('color: inherit; text-decoration: none')}>BY REPO BELOW ↓</a></>}</div>
              </>
            )}
          </Panel>
        </div>

        <Panel id="moving" label="Moving" title="Moving" className="v2-p v2-p-moving" style={FRAME} stale={[envRead, scorecardRead]} loading={envLoading} onDiscuss={discuss}>
          {(bubble) => (
            <>
              <div style={st('display: flex; align-items: baseline; margin-bottom: 14px')}>
                <span style={st(`${TITLE}; flex-grow: 1`)}>MOVING{bubble}</span>
                <span title={movingHeadingTitle(moving?.[0]?.day ?? null)} style={st('font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); cursor: help')}>TODAY VS 14-DAY NORMAL</span>
              </div>
              {envLoading ? <Skeleton label="moving" rows={5} rowHeight={20} gap={12} /> : <div className="v2-mv-body">
                <div>
                  {movingTable.map((row, i) => {
                    const border = i === 0 ? '' : '; border-top: 1px solid var(--v2-hairline)'
                    if (row.kind === 'reverted') {
                      return (
                        <div key={row.key} className="v2-mv v2-mv-note" title={row.title} style={st(`cursor: help${border}`)}>
                          <span style={st('font-size: 12px')}>{row.label}</span>
                          <span style={st(`font-family: ${MONO}; font-size: 15px; text-align: right${row.hot ? '; color: var(--v2-red-text)' : ''}`)}>{row.count}</span>
                          <span style={st(`font-size: 11px; color: var(--v2-faint); ${ONE_LINE}`)}>{row.note}</span>
                          <span />
                        </div>
                      )
                    }
                    const color = row.tone === 'green' ? 'var(--v2-green-text)' : row.tone === 'red' ? 'var(--v2-red-text)' : row.inkColor
                    const off = row.off
                    return (
                      <div key={row.key} className="v2-mv" title={off === null ? row.title : `${row.title} Click to investigate.`} {...(off === null ? {} : { role: 'button', tabIndex: 0, 'aria-label': `${row.label}: investigate`, onClick: () => setAsking(chipRequest(off)), onKeyDown: (e: { key: string; preventDefault: () => void }) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setAsking(chipRequest(off)) } } })} style={st(`cursor: ${off === null ? 'help' : 'pointer'}; align-items: center${border}`)}>
                        <span style={st(`font-size: 12px${i === 0 ? '; font-weight: 600' : ''}`)}>{row.label}</span>
                        <span {...(row.key === 'merges' ? { 'data-testid': 'v2-prs-landed', title: row.title } : {})} style={st(`font-family: ${MONO}; font-size: 15px; text-align: right${i === 0 ? '; font-weight: 700' : ''}${row.key === 'merges' ? '; justify-self: end; text-decoration: underline dotted; text-underline-offset: 4px' : ''}`)}>{row.count}</span>
                        <span style={st('position: relative; height: 10px; display: block')}>
                          <span style={st('position: absolute; inset: 4px 0; background: var(--v2-hairline)')} />
                          <span style={st(`position: absolute; left: 0; top: 1px; bottom: 1px; width: ${(row.bar * 100).toFixed(1)}%; background: var(--v2-text)`)} />
                          <span style={st('position: absolute; left: 25.0%; top: -3px; bottom: -3px; width: 2px; background: var(--v2-faint)')} />
                        </span>
                        <span style={st('text-align: right')}><span style={st(`font-family: ${MONO}; font-size: 11px; color: ${row.delta === null ? 'var(--v2-faint)' : color}; white-space: nowrap`)}>{row.delta ?? DASH}</span></span>
                      </div>
                    )
                  })}
                </div>
                <div className="v2-mv-chart">
                  <div title="Each line is a day's count divided by the median of the 14 days shown (a series whose median is 0 divides by its mean); the dashed line is normal, and a line stops at 4×." style={st('cursor: help')}>
                    <div className="v2-mv-legend" style={st('display: flex; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-muted)')}>
                      <span style={st('flex-grow: 1')}>14 DAYS · MULTIPLE OF NORMAL</span>
                      <span style={st('color: var(--v2-text)')}>━ PRS LANDED</span>
                      <span style={st('color: var(--v2-muted)')}>━ STORIES CLOSED</span>
                    </div>
                    <div style={st('margin-top: 6px')}>
                      <svg width="100%" height="96" viewBox="0 0 400 112" preserveAspectRatio="none"  role="img" aria-label="PRs landed and stories closed per day as a multiple of normal, last 14 days" style={st('display: block')}>
                        <line x1="0" y1="83.5" x2="400" y2="83.5" stroke="var(--v2-faint)" strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
                        {chart?.prs == null ? null : <polyline data-testid="v2-chart-prs" fill="none" stroke="var(--v2-text)" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={chart.prs.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')} />}
                        {chart?.stories == null ? null : <polyline data-testid="v2-chart-stories" fill="none" stroke="var(--v2-text)" strokeWidth="1.5" strokeDasharray="1 0" strokeOpacity="0.45" strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={chart.stories.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')} />}
                      </svg>
                    </div>
                    <div style={st('display: flex; justify-content: space-between; font-size: 10px; color: var(--v2-faint); margin-top: 3px')}>
                      <span>{chartStart(judgedDay, 13, browserNow())}</span>
                      <span>DASHED: NORMAL</span>
                      <span>TODAY</span>
                    </div>
                  </div>
                </div>
              </div>}
            </>
          )}
        </Panel>

        <div className="v2-home-lower">
        {band === 'wide' ? <>{stalledPanel}{needsPanel}</> : <>{needsPanel}{stalledPanel}</>}
        </div>
      </div>

      <Panel id="by-repo" anchor="by-repo" label="By repo" title="By repo" className="v2-p v2-p-byrepo" style={`${FRAME} display: flex; flex-direction: column; gap: ${band === 'phone' ? 6 : 10}px${band === 'phone' ? '; padding-bottom: 8px' : ''}`} stale={envRead} loading={envLoading} onDiscuss={discuss}>
        {(bubble) => (
          <>
            <div style={st('display: flex; align-items: baseline')}>
              <span style={st(`${TITLE}; flex-grow: 1`)}>BY REPO{bubble}</span>
              <span style={st(`font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint)${band === 'phone' ? '; display: none' : ''}`)}>BACKLOG, OUTPUT AND CI PER REPO</span>
            </div>
            {env === null ? (envLoading ? <Skeleton label="by repo" rows={5} rowHeight={22} gap={14} /> : <div style={st(EMPTY)}>{DASH}</div>) : band === 'phone' ? <ByRepoCards env={env} onInvestigate={setAsking} /> : <ByRepoTable env={env} band={band} onInvestigate={setAsking} />}
          </>
        )}
      </Panel>
      {asking === null ? null : <InvestigateModal request={asking} busy={launching !== null} onConfirm={() => confirmInvestigate(asking)} onCancel={closeAsking} />}
    </V2Frame>
  )
}

/** The Needs you heat ramp, cream to deep red (`reqts/home-hierarchy.md`, Color). */
const HEAT: readonly string[] = ['#F0D88C', '#EDCB72', '#E9BC5E', '#E5A24A', '#C2452A', '#A8261F']
