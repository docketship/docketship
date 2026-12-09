// docketship#2952: the hub's `order` service. One order per repo, stored as the shared pref `story-order:<repo>` (a JSON `RepoOrder`), written only here.
// `GET /api/order/<repo>` reads the repo's open epics and stories from the mirror and answers the stored order brought in line with them. `PUT /api/order/<repo>` validates a new order
// (409 for a stale version, 422 for a story ranked above an open story that blocks it) and stores it. Autostart reads the stored order through the launch sources (src/launch/autostart-pick.ts).
import { usagePace } from '../../../src/limits/usage-pace.ts'
import type { StoredAccountUsage } from '../../../src/usage/store.ts'
import { BadRequest, Conflict, NotFound, NotImplemented, Unprocessable } from '@feathersjs/errors'
import type { z } from 'zod'
import { epicPhaseOf } from '../../../src/core/epic-phase.ts'
import { closingEpics, storyBlockerOf } from '../../../src/core/epic-completion.ts'
import type { Facts, IssueFacts, PolicySnapshot, Row } from '../../../src/core/model.ts'
import { blockerNote, readyNote, storyState, type BlockerContext, type ReadyGate } from '../../../src/core/story-state.ts'
import { gatedPolicy } from '../../../src/launch/autostart-pick.ts'
import type { AutostartLaunch } from '../../../src/launch/shared-ledger.ts'
import { runningThreadCount, runningThreadsOf } from '../../../src/launch/start-queue.ts'
import { autostartThreadCap, effectiveLimits } from '../../../src/limits/effective.ts'
import type { LoadReading } from '../../../src/limits/load-gate.ts'
import { limitsFromPrefs } from '../../../src/limits/store.ts'
import { autostartBudgetNow } from './automation-launch.ts'
import { cycles, parseRepoOrder, reconcile, violations, type BlockerMap, type RepoOrder } from '../../../src/core/story-order.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { storyOrderKey } from '../../../src/util/pref-keys.ts'
import { saving, type CardDeps } from './settings-card-services.ts'
import { serviceSchemas } from './schemas.ts'
import { backlogOf } from '../../../src/core/pr-backlog.ts'

export interface OrderDeps extends Pick<CardDeps, 'read' | 'write'> {
  /** The repo's issues, open and closed, as the mirror holds them. */
  issues: (repo: string) => Promise<readonly MirrorIssue[]>
  /** The repo's PRs, so a blocker that is a PR reads `PR #N`. Absent: a PR blocker reads `#N`. */
  prs?: (repo: string) => Promise<readonly MirrorPr[]>
  /** The repos the hub serves, in the allowlist's spelling. */
  repos: () => string[]
  /** docketship#5027: the issue facts autostart reads, for every served repo, so `closing` counts each epic as the autostart queue does. Absent: `closing` is empty. */
  facts?: () => Promise<readonly IssueFacts[]>
  /** The hub's derived rows, for each story's state square. Absent: an open story reads `ready`, or `blocked` when it has an open blocker. */
  rows?: () => Promise<readonly Row[]>
  /**
   * docketship#3151: the launch sources behind the note of a ready story, as autostart reads them. With no policy and no autostart list, no ready story reads a note: the hub cannot tell why one has not started.
   * `host`, `configMaxThreads`, `load` and `autostartLaunches` are the Limits card's inputs (`CardDeps`); `autostartRepos` and `policy` are the rows service's.
   */
  launch?: {
    policy: () => PolicySnapshot | undefined
    autostartRepos: () => readonly string[] | null
    host: string
    configMaxThreads: number | undefined
    load?: (() => LoadReading | null) | undefined
    /** docketship#4934: the Claude accounts' stored usage readings; absent: no usage pace. */
    usage?: (() => readonly StoredAccountUsage[]) | undefined
    autostartLaunches: (() => readonly AutostartLaunch[]) | undefined
    now: () => Date
    /** PR #4123: the open story PRs per lowercase repo, as the launch runner counts them (`storyPrCounts`). Absent: no ready story reads a backlog hold. */
    storyPrs?: (() => Promise<ReadonlyMap<string, number>>) | undefined
  }
}

type OrderView = z.infer<typeof serviceSchemas.order.get.result>

/** What a repo's open issues say about the order: the epics with their open stories, and each story's open blockers. */
interface Current {
  epics: Array<{ epic: string; stories: string[] }>
  blockedBy: Map<string, string[]>
  view: Pick<OrderView, 'epics' | 'stories'>
}

/** The open stories (as `owner/repo#N`, lowercase) whose row holds a thread slot, those whose row is in needs-you, and each story row's facts. */
interface StoryRows {
  running: ReadonlySet<string>
  needsYou: ReadonlySet<string>
  facts: ReadonlyMap<string, Facts>
}

const NO_ROWS: StoryRows = { running: new Set(), needsYou: new Set(), facts: new Map() }

function storyRowsOf(rows: readonly Row[]): StoryRows {
  const running = new Set<string>()
  const needsYou = new Set<string>()
  const facts = new Map<string, Facts>()
  for (const row of rows) {
    if (row.kind !== 'story') continue
    const ref = row.key.replace(/^story:/, '').toLowerCase()
    // A row with no facts (a partial row) leaves the story to its open blockers.
    if (row.state.facts !== undefined) facts.set(ref, row.state.facts)
    if (row.presentation.section === 'needs-you') needsYou.add(ref)
    else if (runningThreadsOf(row).length > 0) running.add(ref)
  }
  return { running, needsYou, facts }
}

/**
 * docketship#3151: what autostart would do in `repo` now, or null when the hub has no policy. The thread cap and the hourly budget are the ones the launch runner reads
 * (`autostartThreadCap`, `autostartBudgetNow`). A pause or a load hold names itself (docketship#3166) and leaves `slotsFull` and `budgetSpent` false, since neither is a full slot or a spent budget.
 */
function readyGateOf(repo: string, launch: NonNullable<OrderDeps['launch']>, prefs: Readonly<Record<string, string>>, rows: readonly Row[], openStoryPrs: number | undefined): ReadyGate | null {
  const policy = launch.policy()
  const list = launch.autostartRepos()
  // With neither a policy nor an allowlist the hub cannot tell why a story has not started.
  if (policy === undefined && list === null) return null
  const autostart = gatedPolicy(policy, list)(repo)?.autostart ?? null
  const { limits: stored } = limitsFromPrefs(prefs, launch.host)
  const limits = effectiveLimits({ stored, configMaxThreads: launch.configMaxThreads, load: launch.load?.(), usage: launch.usage === undefined ? null : usagePace(launch.usage(), launch.now()) })
  const paused = limits.autostartPausedAt !== null
  const loadHold = limits.loadHold !== undefined
  const usageHold = limits.usageHold !== undefined
  const held = paused || loadHold || usageHold
  const inRepo = runningThreadCount(rows.filter((row) => row.repo.toLowerCase() === repo.toLowerCase()))
  const slotsFull = !held && (autostartThreadCap(limits, 0) - runningThreadCount(rows) <= 0 || (autostart !== null && inRepo >= autostart.max))
  const launches = launch.autostartLaunches?.()
  const budgetSpent = !held && launches !== undefined && autostartBudgetNow({ limits, launches, machine: launch.host, at: launch.now() }) === 0
  const backlog = backlogOf(gatedPolicy(policy, list)(repo)?.autostart?.prBacklogMax, openStoryPrs)
  return { autostart, paused, loadHold, ...(usageHold ? { usageHold } : {}), slotsFull, budgetSpent, ...(backlog === null ? {} : { backlog }) }
}

function currentOf(repo: string, issues: readonly MirrorIssue[], rows: StoryRows, prs: readonly MirrorPr[], gate: ReadyGate | null): Current {
  const name = repo.toLowerCase()
  const refOf = (number: number, other?: string): string => `${(other ?? name).toLowerCase()}#${number}`
  const isEpic = (issue: MirrorIssue): boolean => issue.labels.some((label) => label.name === 'epic')
  const openEpics = issues.filter((issue) => issue.state === 'open' && isEpic(issue)).sort((a, b) => a.number - b.number)
  const epicNumbers = new Set(openEpics.map((issue) => issue.number))
  const stories = issues.filter((issue) => issue.state === 'open' && !isEpic(issue) && issue.parent != null && epicNumbers.has(issue.parent.number)).sort((a, b) => a.number - b.number)
  const view: Current['view'] = { epics: {}, stories: {} }
  const named: BlockerContext = { repo: name, epics: new Set(issues.filter(isEpic).map((issue) => refOf(issue.number))), prs: new Set(prs.map((pr) => refOf(pr.number))) }
  const blockedBy = new Map<string, string[]>()
  const notPlanned = (issue: Pick<MirrorIssue, 'stateReason'> | NonNullable<MirrorIssue['subIssues']>[number]): boolean => /not.?planned/i.test(issue.stateReason ?? '')
  const mirrored = new Set(issues.map((issue) => refOf(issue.number)))
  for (const epic of openEpics) {
    const held = issues.filter((issue) => issue.state === 'closed' && !isEpic(issue) && !notPlanned(issue) && issue.parent?.number === epic.number)
    // docketship#5050: the mirror drops a story closed before its closed-issue window; the epic's sub-issue list still holds it, and `closing` counts it from there.
    const dropped = (epic.subIssues ?? [])
      .filter((child) => child.state === 'closed' && !notPlanned(child) && !child.labels.includes('standing') && !mirrored.has(refOf(child.number, child.repo)))
      .map((child) => ({ number: child.number, title: child.title, url: `https://github.com/${child.repo ?? repo}/issues/${child.number}` }))
    const closed = [...held.map((c) => ({ number: c.number, title: c.title, url: c.url })), ...dropped].sort((a, b) => a.number - b.number)
    view.epics[refOf(epic.number)] = { number: epic.number, title: epic.title, url: epic.url, phase: epicPhaseOf(epic.labels.map((l) => l.name)), closed }
  }
  for (const story of stories) {
    const blockers = (story.blockedBy ?? []).filter((b) => b.state === 'open').map((b) => refOf(b.number, b.repo))
    const ref = refOf(story.number)
    if (blockers.length > 0) blockedBy.set(ref, blockers)
    // A story with no row yet falls back on its open blockers, so a blocked story never reads ready.
    const facts: Facts | null = rows.facts.get(ref) ?? (blockers.length > 0 ? { kind: 'blocked', refs: blockers } : null)
    const state = storyState(story, rows.running.has(ref), rows.needsYou.has(ref), facts)
    view.stories[ref] = { number: story.number, title: story.title, url: story.url, labels: story.labels.map((l) => l.name), epic: refOf(story.parent?.number ?? 0), blockedBy: blockers, state, note: state === 'blocked' ? blockerNote(facts, named) : state === 'ready' && gate !== null ? readyNote(story.labels.map((l) => l.name), gate) : null }
  }
  const epics = openEpics.map((epic) => ({ epic: refOf(epic.number), stories: stories.filter((s) => s.parent?.number === epic.number).map((s) => refOf(s.number)) }))
  return { epics, blockedBy, view }
}

/**
 * docketship#5027 (reqts/home-hierarchy.md, D35): `repo`'s epics at 80% or more, fewest stories left first, with what each remaining story waits on.
 * The count and the threshold are autostart's (`closingEpics`).
 */
function closingOf(repo: string, facts: readonly IssueFacts[], rows: StoryRows): OrderView['closing'] {
  const name = repo.toLowerCase()
  const byRef = new Map(facts.map((issue) => [`${issue.repo}#${issue.number}`.toLowerCase(), issue]))
  const numberOf = (ref: string): number => Number(ref.slice(ref.lastIndexOf('#') + 1))
  return closingEpics(facts)
    .filter((epic) => epic.epic.startsWith(`${name}#`))
    .sort((a, b) => a.open.length - b.open.length || b.done / b.total - a.done / a.total || numberOf(a.epic) - numberOf(b.epic))
    .map((epic) => ({
      epic: epic.epic,
      // Rounded down, so an epic under 80% never reads 80.
      percent: Math.floor((100 * epic.done) / epic.total),
      done: epic.done,
      total: epic.total,
      stories: [...epic.open]
        .sort((a, b) => numberOf(a) - numberOf(b))
        .map((story) => ({ story, blocker: storyBlockerOf(byRef.get(story), rows.facts.get(story) ?? null, rows.needsYou.has(story)) })),
    }))
}

export class OrderService {
  /** One write at a time per repo, so two drags that read the same version cannot both pass the check. */
  private readonly writing = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: OrderDeps) {}

  /** The id is the repo as one URL-encoded path segment, which Feathers hands over undecoded. */
  private served(id: string): string {
    const name = ((): string => { try { return decodeURIComponent(id) } catch { return id } })()
    const repo = this.deps.repos().find((known) => known.toLowerCase() === name.toLowerCase())
    if (repo === undefined) throw new NotFound(`the hub serves no repo ${name}`)
    return repo
  }

  private async read(repo: string): Promise<{ stored: RepoOrder | null; current: Current; closing: OrderView['closing'] }> {
    const [prefs, issues, rows, prs, facts] = await Promise.all([this.deps.read(), this.deps.issues(repo), this.deps.rows?.() ?? Promise.resolve([]), this.deps.prs?.(repo) ?? Promise.resolve([]), this.deps.facts?.() ?? Promise.resolve([])])
    const openStoryPrs = (await this.deps.launch?.storyPrs?.())?.get(repo.toLowerCase())
    const gate = this.deps.launch === undefined ? null : readyGateOf(repo, this.deps.launch, prefs, rows, openStoryPrs)
    const storyRows = rows.length === 0 ? NO_ROWS : storyRowsOf(rows)
    const current = currentOf(repo, issues, storyRows, prs, gate)
    return { stored: parseRepoOrder(prefs[storyOrderKey(repo)]), current, closing: closingOf(repo, facts, storyRows) }
  }

  private viewOf(repo: string, stored: RepoOrder | null, current: Current, closing: OrderView['closing']): OrderView {
    return { order: reconcile(stored, current.epics, repo.toLowerCase()), ...current.view, cycles: cycles(current.blockedBy), closing }
  }

  async get(id: string): Promise<OrderView> {
    const repo = this.served(id)
    const { stored, current, closing } = await this.read(repo)
    return this.viewOf(repo, stored, current, closing)
  }

  /** `PUT /api/order/<repo>`. */
  async update(id: string, data: unknown): Promise<OrderView> {
    const repo = this.served(id)
    const parsed = serviceSchemas.order.update.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a version and epics, each with its stories', { issues: parsed.error.issues })
    const run = async (): Promise<OrderView> => {
      const writer = this.deps.write
      if (writer === undefined) throw new NotImplemented('This hub has no shared store to write the story order to')
      const { stored, current, closing } = await this.read(repo)
      const held = stored?.version ?? 0
      if (parsed.data.version !== held) throw new Conflict(`the order is at version ${held}; the write carries ${parsed.data.version}`, { version: held })
      // A story that closed, or left its epic, since the page read drops out; a story the page did not know goes last.
      const next = reconcile({ repo: repo.toLowerCase(), version: held, epics: parsed.data.epics }, current.epics, repo.toLowerCase())
      const blockedBy: BlockerMap = current.blockedBy
      const refused = violations(next, blockedBy)
      if (refused.length > 0) throw new Unprocessable(`a story cannot rank above a story that blocks it: ${refused.map((v) => `${v.story} is blocked by ${v.blocker}`).join('; ')}`, { violations: refused })
      const saved: RepoOrder = { ...next, version: held + 1 }
      await saving('the story order', () => writer.set(storyOrderKey(repo), JSON.stringify(saved)))
      return this.viewOf(repo, saved, current, closing)
    }
    const key = repo.toLowerCase()
    const turn = (this.writing.get(key) ?? Promise.resolve()).then(run, run)
    this.writing.set(key, turn.catch(() => undefined))
    return turn
  }
}
