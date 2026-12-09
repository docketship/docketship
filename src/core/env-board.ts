// docketship#2951, #2955, reqts/frame-summary-screen.md: what the picker home's System health, Pace and Backlog cards show, as plain data. The picker's React components
// (`src/page/components/env-panel.tsx`) and the wall frame's server (`src/frame/board.ts`) both read these functions, so the two screens cannot drift. Pure; no I/O.
import type { MachineState, SlotCount } from './pace.ts'

// The hub's env view (`packages/hub/src/env-service.ts`) builds these; they live here so core never imports the hub.
export interface EnvMachine {
  machine: string
  state: MachineState
  loadOne: number
  maxLoad: number | null
  cores: number
  loadPerCore: number
  /** docketship#3012: the agent's measured CPU busy share, 0 to 1; null when it reported none. */
  cpuBusy: number | null
  /** Percent of memory free, whole number; null when the agent reported none. */
  freeMemoryPct: number | null
  /** `waiting` (docketship#3446) counts the machine's parked threads; they hold no slot, so they sit outside `busy`. */
  slots: (SlotCount & { waiting: number }) | null
}

export interface EnvWorkLeft {
  /** Days of work the owner has written across every project, at the combined pace of all repos; null when no story was done per day. */
  days: number | null
  /** True while a repo with open stories has fewer than 3 closed epics with a Build record. */
  estimate: boolean
  /** The date the work runs out (UTC, `YYYY-MM-DD`); null with no days. */
  addEpicBy: string | null
  /** Each open owner-written epic in priority order, with the day it finishes in its own repo and its open stories. */
  epics: Array<{ epic: string; title: string; days: number; repo?: string; open?: number }>
  /**
   * Each repo with open owner-written stories, at that repo's own pace (the owner, 2026-11-11: one cross-repo pace made one repo's 287 open stories look like 6 days).
   * `days`, `addEpicBy` and `perDay` are null when the repo closed no story in the pace window; `donePct` is the share of its open epics' stories already closed. `outside` is its open issues in no open epic (not epics, bugs or `standing`; reqts/adopt-orphan-issues.md).
   */
  repos?: Array<{ repo: string; days: number | null; addEpicBy: string | null; open: number; perDay: number; donePct: number; addedPerDay?: number; recentPerDay?: number; blocked?: number; outside?: number }>
}
/** `Mini.local` and `studio.example.net` become `Mini` and `Studio`. */
export function machineName(machine: string): string {
  const first = machine.split('.')[0] ?? machine
  return first.charAt(0).toUpperCase() + first.slice(1)
}

export interface MachineTileView {
  /** The hub's machine id. */
  machine: string
  name: string
  hot: boolean
  /** The load meter's fill and the limit tick, as percents of the meter. */
  fillPct: number
  tickPct: number | null
  /** `0.2/core · 15% CPU · 33% mem free`. */
  read: string
  loadOne: number
  /** The meter's top: the machine's max load, else its load (at least 1). */
  limit: number
}

/** One machine tile of System health. */
export function machineTileOf(m: EnvMachine): MachineTileView {
  const limit = m.maxLoad ?? Math.max(m.loadOne, 1)
  const scale = Math.max(limit, m.loadOne) * 1.15
  const busy = m.cpuBusy === null || m.cpuBusy === undefined || !Number.isFinite(m.cpuBusy) ? '' : ` · ${Math.round(m.cpuBusy * 100)}% CPU`
  const memory = m.freeMemoryPct === null ? '' : ` · ${m.freeMemoryPct}% mem free`
  return {
    machine: m.machine,
    name: machineName(m.machine),
    hot: m.state === 'hot',
    fillPct: Math.min(100, (m.loadOne / scale) * 100),
    tickPct: m.maxLoad === null ? null : (m.maxLoad / scale) * 100,
    read: `${Math.round(m.loadPerCore * 10) / 10}/core${busy}${memory}`,
    loadOne: m.loadOne,
    limit,
  }
}

export interface SlotCounts {
  busy: number
  open: number
  /** Slots kept for the owner's own threads. */
  reserved: number
  /** docketship#3451: threads parked on the owner; each holds no slot and draws its own square. */
  waiting: number
}

/** Every machine's slots added up: busy, open (neither busy nor reserved), kept and waiting. Null when no machine reports slots. */
export function slotCountsOf(machines: readonly Pick<EnvMachine, 'slots'>[]): SlotCounts | null {
  const counted = machines.flatMap((m) => (m.slots === null ? [] : [m.slots]))
  if (counted.length === 0) return null
  return {
    busy: counted.reduce((n, c) => n + c.busy, 0),
    open: counted.reduce((n, c) => n + Math.max(0, c.total - c.busy - c.reserved), 0),
    reserved: counted.reduce((n, c) => n + c.reserved, 0),
    waiting: counted.reduce((n, c) => n + c.waiting, 0),
  }
}

/** `2 busy · 10 open · 2 kept for you · 11 waiting on you`. */
export function slotNote(counts: SlotCounts): string {
  return `${counts.busy} busy · ${counts.open} open · ${counts.reserved} kept for you${counts.waiting > 0 ? ` · ${counts.waiting} waiting on you` : ''}`
}

const MINUS = '−'
export const pctText = (value: number): string => `${value < 0 ? MINUS : '+'}${Math.abs(Math.round(value))}%`
export const minText = (value: number): string => `${value < 0 ? MINUS : '+'}${Math.abs(Math.round(value * 10) / 10)} min`
const repoName = (repo: string): string => repo.split('/').pop() ?? repo

export type RepoRow = NonNullable<EnvWorkLeft['repos']>[number]
export type RepoStatus = 'finishing' | 'shrinking' | 'steady' | 'growing' | 'stuck' | 'idle'

/**
 * A repo's progress status (the owner, 2026-11-11). `waiting` is its rows waiting on the owner or in review.
 * idle: little or no work and nothing moving. finishing: still closing and clears in 7 days or less (checked before stuck, so blocked work in a repo about to finish is fine).
 * stuck: half or more of its open work is blocked or waiting on the owner, or no closes in 3 days with real work open. shrinking: closes faster than it adds. growing: adds faster than it closes, or more than 14 days to clear. steady otherwise.
 */
export function repoStatus(r: RepoRow, waiting: number): RepoStatus {
  const recent = r.recentPerDay ?? r.perDay
  const net = (r.addedPerDay ?? 0) - r.perDay
  if (r.open === 0 || (r.open <= 10 && recent === 0 && r.perDay < 1)) return 'idle'
  if (r.days !== null && r.days <= 7 && recent > 0) return 'finishing'
  if ((r.blocked ?? 0) + waiting >= r.open / 2 || (r.open > 10 && recent === 0)) return 'stuck'
  if (net < 0) return 'shrinking'
  if (net > 0 || r.days === null || r.days > 14) return 'growing'
  return 'steady'
}

export interface RepoRowView {
  repo: string
  /** The repo's name without its owner. */
  name: string
  open: number
  status: RepoStatus
  /** Added minus closed a day; positive grows the backlog. */
  net: number
  /** `0.8/d`. */
  rate: string
  /** `19 d`, `< 1 d`, or `—` when the repo has no estimate. */
  days: string
  donePct: number
  row: RepoRow
}

/** The Backlog card's per-repo rows, the repo that closes most first. `waiting` is each repo's (lowercased) count of rows waiting on the owner. */
export function repoRowsOf(repos: readonly RepoRow[], waiting: Readonly<Record<string, number>> = {}): RepoRowView[] {
  return [...repos].sort((a, b) => b.perDay - a.perDay).map((r) => {
    const net = (r.addedPerDay ?? 0) - r.perDay
    return {
      repo: r.repo,
      name: repoName(r.repo),
      open: r.open,
      status: repoStatus(r, waiting[r.repo.toLowerCase()] ?? 0),
      net,
      rate: `${Math.abs(Math.round(net * 10) / 10)}/d`,
      days: r.days === null ? '—' : r.days < 1 ? '< 1 d' : `${r.days} d`,
      donePct: r.donePct,
      row: r,
    }
  })
}

/** `2026-11-19` reads `Nov 19`. The hub gives a UTC date, so the format is in UTC. */
export function shortDate(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date)
}
