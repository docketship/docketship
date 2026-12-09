// docketship#2951, reqts/picker-home-redesign.md piece 2 items 1 to 3 (and #2955, item 4: work left): `GET /api/env`, the picker home's environment state. Each connected machine's health, its thread slots with the reserve for the owner's own
// threads, and the pace chips against a 14-day normal. The numbers come from the same readings the launch gate uses (`launch-machine.ts`), so `hot` here is the test that holds launches.
import { ciChip, dailySeries, machineState, median, paceFromEvents, slotsWithReserve, windowDays, windowSeries, type CiChip, type EventPace, type SlotCount } from '../../../src/core/pace.ts'
import { currentOwner, type Owner } from '../../../src/core/owner.ts'
import { addEpicBy, donePerDay, epicDaysLeft, growthFactor, isJamesEpic, workLeft, type GrowthRecord } from '../../../src/core/work-left.ts'
import type { RepoOrder } from '../../../src/core/story-order.ts'
import type { EnvMachine, EnvWorkLeft } from '../../../src/core/env-board.ts'
import { BadRequest, Conflict, Forbidden, Unavailable } from '@feathersjs/errors'
import type { ActionOp } from '../../../src/core/model.ts'
import { serviceSchemas } from './schemas.ts'
import { orphansOf } from '../../../src/core/adopt-orphans.ts'
import type { IssueFacts } from '../../../src/core/model.ts'
import type { ReleaseHold } from './release.ts'
import type { EpicPhaseRow } from './epic-phase.ts'

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

/** One connected machine as its agent last reported it (a stale or absent load report leaves the machine out). */
interface EnvMachineFact {
  machine: string
  loadOne: number
  cores: number
  /** docketship#3012: the share of CPU time not idle (0 to 1) the agent last reported, the reading the launch gate admits on (#3005); null when it sent none. */
  cpuBusy: number | null
  /** The machine's load limit: its stored `maxLoad`, else twice its cores; null when none applies. */
  maxLoad: number | null
  freeMemoryBytes: number | null
  totalMemoryBytes: number | null
  /** Live threads on the machine. */
  threads: number
  /** docketship#3446: parked threads on the machine, each waiting on the owner with its run stopped. They are outside `threads`. Absent reads as 0. */
  waiting?: number
  /** The machine's thread cap (stored, else configured); null when it has none, so it has no slots to show (#2877). */
  maxThreads: number | null
}

/** One default-branch workflow run, for the CI chip. */
interface EnvCiRun {
  repo: string
  startedAt: string
  durationMs: number
}

export interface EnvSources {
  machines(): Promise<readonly EnvMachineFact[]>
  /** The owner, 2026-11-25: the machines the hub knows that have no load tile, each with why (agent not connected, or no load reading yet). Absent: none. */
  machinesDown?: () => Promise<ReadonlyArray<{ machine: string; reason: string }>>
  issues(at: Date): Promise<ReadonlyArray<Pick<IssueFacts, 'kind' | 'state' | 'stateReason' | 'closedAt' | 'repo' | 'number' | 'title' | 'labels' | 'author' | 'children' | 'createdAt' | 'blockedBy' | 'unlistedBlockers'>>>
  /** When each PR merged into a default branch, as ISO times. Absent: the merges chip has no history and reads `learning`. The hub wires it from `gh pr list` (`env-feeds.ts`). */
  mergedAt?: (at: Date) => Promise<readonly string[]>
  /** docketship#5083: the same merges with their repo, for the per-repo series. Absent: no PR counts in `series`. The hub wires it from the same `gh pr list` read (`env-feeds.ts`). */
  mergedByRepo?: (at: Date) => Promise<ReadonlyArray<{ repo: string; at: string }>>
  /** Default-branch workflow runs of the last two weeks. Absent: no CI chip shows. */
  ciRuns?: (at: Date) => Promise<readonly EnvCiRun[]>
  /** docketship#2956: the repos whose release is held, each with its blocker. Absent: no held line shows. */
  releaseHolds?: () => Promise<readonly ReleaseHold[]>
  /** The hub's `epic_phase_log` rows (#2953). Absent or empty: no closed epic has a Build record, so the growth factor reads 1.0 and `estimate`. */
  phaseLog?: () => Promise<readonly EpicPhaseRow[]>
  /** The stored priority order of each repo (#2952). Absent: epics follow their number. */
  orders?: () => Promise<readonly RepoOrder[]>
  /** docketship#3489: develop's head sha for each served repo, from the mirror's branch heads (no GitHub call). Absent: `develop` answers empty. */
  developHeads?: () => Promise<readonly DevelopHead[]>
  /** The stored `total.reserveSlots`, else the default. */
  reserveSlots(): number
  now(): Date
}

type EnvChipId = 'merges' | 'stories' | 'epics'
export interface EnvChip extends EventPace {
  id: EnvChipId
  label: string
}
export interface EnvCi extends Pick<CiChip, 'deltaMin'> {
  repo: string
  /** True when this week's median moved enough against last week's to flag. */
  off: boolean
  lastWeekMin: number
  thisWeekMin: number
}
/** One repo's develop head: the sha the live build is compared with. */
interface DevelopHead {
  repo: string
  sha: string
}

/** docketship#5083: the days the series covers; the home's sparklines and Moving chart draw 14. */
const SERIES_DAYS = 14

/** One repo's counts per day over `EnvSeries.days`, oldest first: PRs merged into its default branch, and stories closed as completed. */
interface EnvSeriesRepo {
  repo: string
  prs: number[]
  issues: number[]
}
/** docketship#5083: `days` are the 14 complete UTC days ending the day before the judged day (`chips[].day`, today); each repo has one count per day. */
interface EnvSeries {
  days: string[]
  repos: EnvSeriesRepo[]
}

export interface EnvView {
  machines: EnvMachine[]
  /** The owner, 2026-11-25: each machine the hub knows with no tile in `machines`, and why; System health draws it as a down machine instead of leaving it out. */
  machinesDown: Array<{ machine: string; reason: string }>
  reserveSlots: number
  chips: EnvChip[]
  ci: EnvCi[]
  /** One line per repo whose release is held: the repo and the check that holds it. */
  releases: ReleaseHold[]
  workLeft: EnvWorkLeft
  /** docketship#5083: PRs landed and stories closed per day over the last 14 complete days, per repo. */
  series: EnvSeries
  /** docketship#3489: develop's head sha per served repo that has one in the mirror, in repo order; the home's "Why isn't it live?" card says "merged, not deployed" when the live build differs. */
  develop: DevelopHead[]
  /** docketship#3293: the owner the briefs and page strings name, from the config (or `gh api user` at boot). */
  owner: Owner
}

const oneDecimal = (value: number): number => Math.round(value * 10) / 10

/** Every repo with runs in both weeks, with the two weekly medians in minutes and `off` when the median moved enough to flag (the owner, 2026-11-11: every repo has a CI pill); repos in name order. */
function ciChips(runs: readonly EnvCiRun[], now: Date): EnvCi[] {
  const byRepo = new Map<string, { last: number[]; this: number[] }>()
  for (const run of runs) {
    const age = now.getTime() - Date.parse(run.startedAt)
    if (!(age >= 0) || age >= 2 * WEEK_MS) continue
    const held = byRepo.get(run.repo) ?? { last: [], this: [] }
    byRepo.set(run.repo, held)
    ;(age < WEEK_MS ? held.this : held.last).push(run.durationMs)
  }
  return [...byRepo.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([repo, weeks]) => {
      const chip = ciChip(weeks.last, weeks.this)
      return weeks.last.length === 0 || weeks.this.length === 0 ? [] : [{ repo, off: chip.show, deltaMin: chip.deltaMin, lastWeekMin: oneDecimal(median(weeks.last) / 60_000), thisWeekMin: oneDecimal(median(weeks.this) / 60_000) }]
    })
}

const refOf = (issue: Pick<IssueFacts, 'repo' | 'number'>): string => `${issue.repo.toLowerCase()}#${issue.number}`

type WorkIssue = Awaited<ReturnType<EnvSources['issues']>>[number]

/**
 * Days of work left (reqts/picker-home-redesign.md piece 2 item 4). Open stories in owner-written epics, each epic's count scaled by its repo's growth factor (the median of
 * final ÷ story count at Build start over the repo's closed owner-written epics), divided by the stories done per day. Epics split across repos run in repo-name order.
 */
function workLeftOf(issues: readonly WorkIssue[], rows: readonly EpicPhaseRow[], orders: readonly RepoOrder[], doneStories: ReadonlyArray<{ repo: string; at: string }>, now: Date): EnvWorkLeft {
  const buildStart = new Map<string, EpicPhaseRow>()
  for (const row of rows) {
    const id = `${row.repo.toLowerCase()}#${row.epic}`
    const held = buildStart.get(id)
    if (row.phase === 'build' && (held === undefined || row.at < held.at)) buildStart.set(id, row)
  }
  const closedByRepo = new Map<string, GrowthRecord[]>()
  for (const issue of issues) {
    if (issue.kind !== 'epic' || issue.state !== 'closed' || !isJamesEpic(issue)) continue
    const start = buildStart.get(refOf(issue))
    if (start === undefined) continue
    const repo = issue.repo.toLowerCase()
    closedByRepo.set(repo, [...(closedByRepo.get(repo) ?? []), { atBuild: start.storyCount, final: issue.children.length }])
  }
  const open = issues.filter((issue) => issue.kind === 'epic' && issue.state === 'open' && isJamesEpic(issue))
  // Every repo the runner reads gets a row, with or without open work (the owner, 2026-11-11).
  const repoNames = [...new Set(issues.map((issue) => issue.repo.toLowerCase()))].sort()
  let estimate = false
  const epicsOut: EnvWorkLeft['epics'] = []
  const reposOut: NonNullable<EnvWorkLeft['repos']> = []
  const grown = new Map<string, number>()
  // reqts/adopt-orphan-issues.md: the open issues in no open epic, counted per repo.
  const outsideByRepo = new Map<string, number>()
  for (const orphan of orphansOf(issues)) outsideByRepo.set(orphan.repo.toLowerCase(), (outsideByRepo.get(orphan.repo.toLowerCase()) ?? 0) + 1)
  for (const repo of repoNames) {
    const { factor, estimate: guessed } = growthFactor(closedByRepo.get(repo) ?? [])
    const epics = open.filter((issue) => issue.repo.toLowerCase() === repo).sort((a, b) => a.number - b.number)
    const openByEpic = new Map<string, number>()
    const titles = new Map<string, string>()
    let repoOpen = 0
    let repoClosed = 0
    for (const epic of epics) {
      const count = epic.children.filter((child) => child.state === 'open').length
      repoOpen += count
      repoClosed += epic.children.length - count
      // An epic with no open story has no days left; it stays out of the list (the home hides it).
      if (count === 0) continue
      openByEpic.set(refOf(epic), count)
      titles.set(refOf(epic), epic.title)
    }
    if (guessed && repoOpen > 0) estimate = true
    // This repo's own pace: its closed stories per day over the pace window.
    const perDay = donePerDay(dailySeries(doneStories.filter((d) => d.repo.toLowerCase() === repo).map((d) => d.at), now))
    const days = workLeft(repoOpen, factor, perDay)
    grown.set(repo, repoOpen * factor)
    const order = orders.find((o) => o.repo.toLowerCase() === repo) ?? { repo, version: 0, epics: [] }
    const perEpic = epicDaysLeft(order, openByEpic, perDay, factor)
    // With no closes in the pace window there is no day to give an epic, so the repo lists none (as before per-repo pace).
    for (const [ref, epicDays] of perEpic) epicsOut.push({ epic: ref, title: titles.get(ref) ?? ref, days: epicDays, repo, open: openByEpic.get(ref) ?? 0 })
    // Progress signals (the owner, 2026-11-11): stories added a day over the pace window, closes a day over the last 3 full days, and open stories behind an open blocker.
    const repoStories = issues.filter((i) => i.kind === 'story' && i.repo.toLowerCase() === repo)
    const dayMs = 86_400_000
    const today = Math.floor(now.getTime() / dayMs) * dayMs
    const within = (at: string | null, days: number): boolean => at !== null && Date.parse(at) >= today - days * dayMs && Date.parse(at) < today
    const addedPerDay = Math.round((repoStories.filter((i) => within(i.createdAt, 14)).length / 14) * 10) / 10
    const recentPerDay = Math.round((repoStories.filter((i) => i.state === 'closed' && i.stateReason?.toUpperCase() === 'COMPLETED' && within(i.closedAt, 3)).length / 3) * 10) / 10
    const blocked = repoStories.filter((i) => i.state === 'open' && ((i.unlistedBlockers ?? 0) > 0 || i.blockedBy.some((b) => b.state === 'open'))).length
    reposOut.push({ repo, addedPerDay, recentPerDay, blocked, days, addEpicBy: days === null ? null : addEpicBy(now, days), open: repoOpen, outside: outsideByRepo.get(repo) ?? 0, perDay: Math.round(perDay * 10) / 10, donePct: repoClosed + repoOpen === 0 ? 100 : Math.round((100 * repoClosed) / (repoClosed + repoOpen)) })
  }
  // The headline is every project together: the slots are shared, so any repo's stories keep them full (the owner, 2026-11-11). Open stories (grown) over the combined pace.
  const grownOpen = [...grown.values()].reduce((sum, n) => sum + n, 0)
  const totalPerDay = reposOut.reduce((sum, r) => sum + r.perDay, 0)
  const days = workLeft(grownOpen, 1, totalPerDay)
  return { days, estimate, addEpicBy: days === null ? null : addEpicBy(now, days), epics: epicsOut, repos: reposOut }
}

/** `GET /api/env`. */
/** Per-repo daily counts: `merged` (a PR merge with its repo) and the issues closed as completed stories, for the repos `named` plus any repo with a count. Repos in name order. */
function seriesOf(now: Date, merged: ReadonlyArray<{ repo: string; at: string }>, issues: ReadonlyArray<Pick<IssueFacts, 'kind' | 'state' | 'stateReason' | 'closedAt' | 'repo'>>, named: readonly string[]): EnvSeries {
  const names = new Map<string, string>()
  const note = (repo: string): string => (names.get(repo.toLowerCase()) ?? (names.set(repo.toLowerCase(), repo), repo)).toLowerCase()
  const prs = new Map<string, string[]>()
  for (const m of merged) prs.set(note(m.repo), [...(prs.get(note(m.repo)) ?? []), m.at])
  const closed = new Map<string, string[]>()
  for (const i of issues) {
    if (i.kind === 'story' && i.state === 'closed' && i.stateReason?.toUpperCase() === 'COMPLETED' && i.closedAt !== null) closed.set(note(i.repo), [...(closed.get(note(i.repo)) ?? []), i.closedAt])
  }
  for (const repo of named) note(repo)
  return {
    days: windowDays(now, SERIES_DAYS),
    repos: [...names.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([key, repo]) => ({ repo, prs: windowSeries(prs.get(key) ?? [], now, SERIES_DAYS), issues: windowSeries(closed.get(key) ?? [], now, SERIES_DAYS) })),
  }
}

export class EnvService {
  constructor(
    private readonly sources: EnvSources | undefined,
    /** docketship#2984: starts the Ask-why thread of a tapped orange chip (`rowsService.askWhy`). */
    private readonly runAskWhy: (data: unknown) => Promise<{ threadId: string; threadUrl: string | null }> = async () => { throw new Unavailable('This hub has no launch settings configured') },
    /** docketship#5083: the write path of `rerun-release`: the rerun on develop's head (the hub's `gh` login) and the viewer's role for an op. Absent: the verb answers 503. */
    private readonly releaseWrites?: { rerun(repo: string, headSha: string, kind: 'ci' | 'smoke'): Promise<number>; refusal(op: ActionOp): Promise<string | null> },
  ) {}

  /**
   * docketship#5083: `POST /api/env:rerun-release`, the Stalled panel's Rerun smoke and its Retry CI on a held release. The viewer needs the role Re-run checks needs (the owner check). The repo's release must be held
   * by the check the body names (`develop CI` for `ci`, the smoke test for `smoke`), so a stale press on a release that has since cleared writes nothing.
   */
  async 'rerun-release'(data: unknown, _params?: unknown): Promise<{ repo: string; kind: 'ci' | 'smoke'; reran: number }> {
    const parsed = serviceSchemas.env['rerun-release'].data.safeParse(data)
    if (!parsed.success) throw new BadRequest(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
    const { repo, kind } = parsed.data
    const sources = this.sources
    const writes = this.releaseWrites
    if (sources === undefined || writes === undefined) throw new Unavailable('This hub has no release write path configured')
    const denied = await writes.refusal('rerun-checks')
    if (denied !== null) throw new Forbidden(denied)
    const hold = ((await sources.releaseHolds?.()) ?? []).find((h) => h.repo.toLowerCase() === repo.toLowerCase())
    if (hold === undefined) throw new Conflict(`${repo} has no held release`)
    const heldBy = /smoke/i.test(hold.blocker) ? 'smoke' : /\bCI\b/.test(hold.blocker) ? 'ci' : null
    if (heldBy !== kind) throw new Conflict(`${repo}'s release is held by "${hold.blocker}", which a ${kind === 'smoke' ? 'smoke' : 'CI'} rerun does not clear`)
    const head = ((await sources.developHeads?.()) ?? []).find((h) => h.repo.toLowerCase() === repo.toLowerCase())
    if (head === undefined) throw new Conflict(`The hub has no develop head for ${repo} yet`)
    return { repo, kind, reran: await writes.rerun(repo, head.sha, kind) }
  }

  /** `POST /api/env:ask-why`: a thread that investigates the change a pace chip shows. */
  async 'ask-why'(data: unknown, _params?: unknown): Promise<{ threadId: string; threadUrl: string | null }> {
    return this.runAskWhy(data)
  }

  async find(params: unknown): Promise<EnvView> {
    // The owner's repo choice (2026-11-13): `?repos=a/b,c/d` narrows the repo-bound numbers (work left, stories and epics pace, CI). Absent: every repo.
    const reposParam = (params as { query?: { repos?: unknown } } | undefined)?.query?.repos
    const only = typeof reposParam === 'string' ? new Set(reposParam.split(',').map((r) => r.trim().toLowerCase()).filter((r) => r !== '')) : null
    const sources = this.sources
    if (sources === undefined) throw new Unavailable('This hub has no environment sources configured')
    const now = sources.now()
    const facts = [...(await sources.machines())].sort((a, b) => a.machine.localeCompare(b.machine))
    const reserveSlots = sources.reserveSlots()
    const capped = facts.filter((m) => m.maxThreads !== null)
    const counts = new Map(capped.map((m, i) => [m.machine, slotsWithReserve(capped.map((c) => ({ total: c.maxThreads as number, busy: Math.min(c.threads, c.maxThreads as number) })), reserveSlots)[i] as SlotCount]))
    const machines = facts.map((m): EnvMachine => ({
      machine: m.machine,
      state: machineState(m.loadOne, m.maxLoad),
      loadOne: m.loadOne,
      maxLoad: m.maxLoad,
      cores: m.cores,
      loadPerCore: m.cores > 0 ? Math.round((m.loadOne / m.cores) * 100) / 100 : m.loadOne,
      cpuBusy: m.cpuBusy,
      freeMemoryPct: m.freeMemoryBytes === null || m.totalMemoryBytes === null || m.totalMemoryBytes <= 0 ? null : Math.round((m.freeMemoryBytes / m.totalMemoryBytes) * 100),
      slots: ((count) => (count === undefined ? null : { ...count, waiting: m.waiting ?? 0 }))(counts.get(m.machine)),
    }))
    const issues = (await sources.issues(now)).filter((issue) => only === null || only.has(issue.repo.toLowerCase()))
    const doneAt = (kind: 'story' | 'epic'): string[] =>
      issues.flatMap((i) => (i.kind === kind && i.state === 'closed' && i.stateReason?.toUpperCase() === 'COMPLETED' && i.closedAt !== null ? [i.closedAt] : []))
    const merges = (await sources.mergedAt?.(now)) ?? []
    const chips: EnvChip[] = [
      { id: 'merges', label: 'Merges per day', ...paceFromEvents(merges, now) },
      { id: 'stories', label: 'Stories done per day', ...paceFromEvents(doneAt('story'), now) },
      { id: 'epics', label: 'Epics done per day', ...paceFromEvents(doneAt('epic'), now) },
    ]
    const releases = [...((await sources.releaseHolds?.()) ?? [])].sort((a, b) => a.repo.localeCompare(b.repo))
    const develop = [...((await sources.developHeads?.()) ?? [])].sort((a, b) => a.repo.localeCompare(b.repo))
    const rows = (await sources.phaseLog?.()) ?? []
    const orders = (await sources.orders?.()) ?? []
    const shown = new Set(machines.map((m) => m.machine.toLowerCase()))
    const machinesDown = [...((await sources.machinesDown?.()) ?? [])].filter((m) => !shown.has(m.machine.toLowerCase())).sort((a, b) => a.machine.localeCompare(b.machine))
    const workLeft = workLeftOf(issues, rows, orders, issues.flatMap((i) => (i.kind === 'story' && i.state === 'closed' && i.stateReason?.toUpperCase() === 'COMPLETED' && i.closedAt !== null ? [{ repo: i.repo, at: i.closedAt }] : [])), now)
    // docketship#5083: the series follows the repo choice, as the stories and epics chips do. A repo By repo lists but no PR or story touched reads 14 zeros.
    const mergedByRepo = ((await sources.mergedByRepo?.(now)) ?? []).filter((m) => only === null || only.has(m.repo.toLowerCase()))
    const series = seriesOf(now, mergedByRepo, issues, (workLeft.repos ?? []).map((r) => r.repo))
    return { owner: currentOwner(), machines, machinesDown, reserveSlots, chips, ci: ciChips(((await sources.ciRuns?.(now)) ?? []).filter((run) => only === null || only.has(run.repo.toLowerCase())), now), workLeft, series, releases, develop }
  }
}

/** `20 min` under two hours, else `3 h`. */
const agoText = (s: number): string => (s < 7200 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`)

/**
 * The owner, 2026-11-25: each known machine with no load tile and why: its agent is not connected (with how long since the hub heard it, when the hub knows), or it is connected
 * with no load reading yet.
 */
export function machinesDownOf(input: { known: readonly string[]; connected: readonly string[]; withLoad: readonly string[]; lastSeenAgeS: ReadonlyMap<string, number | null> }): Array<{ machine: string; reason: string }> {
  const connected = new Set(input.connected.map((m) => m.toLowerCase()))
  const withLoad = new Set(input.withLoad.map((m) => m.toLowerCase()))
  const seen = new Set<string>()
  return input.known.flatMap((machine) => {
    const key = machine.toLowerCase()
    if (seen.has(key) || withLoad.has(key)) return []
    seen.add(key)
    if (connected.has(key)) return [{ machine, reason: 'agent connected · no load reading yet' }]
    const age = input.lastSeenAgeS.get(machine) ?? null
    return [{ machine, reason: age === null ? 'agent not connected' : `agent not connected · last seen ${agoText(age)} ago` }]
  })
}
