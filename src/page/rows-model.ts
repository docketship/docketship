import { onlyBlockers } from '../core/blocker-hold.js'
import type { Action, ActionOp, Need, SubjectKey } from '../core/model.js'
import type { PageHealth, PageRow } from '../core/page-rows-types.js'
import { looseContains, looseMatches } from './loose-match.js'
import { byKey, filedKey, NO_PROJECT_LABEL, projectLabel } from './project-summaries.js'
import type { ViewId } from './view-ids.js'

// Story #315 (reqts/picker-page-rows.md): the page's view model over the server's rows. A row's section, subsection, label and
// buttons come from `row.presentation`; this module groups, orders, counts and navigates, and decides no button.
// No DOM, React, zod or node imports: `src/page/main.tsx` bundles this module.

/**
 * A list's id. The flat "by state" mode groups rows by who acts next (reqts/picker-page-rows.md): `you:*` lists wait on the owner, `someone-else` waits on
 * another person, `nothing:*` lists need no one, and `done` is the closed rows (the page draws none).
 */
export type SectionId = 'you:blocked' | 'you:ready' | 'you:send-back' | 'you:fyi' | 'someone-else' | 'nothing:working' | 'nothing:waiting' | 'nothing:epics' | 'done'

/** The heading group a list sits under. */
type SectionGroup = 'you' | 'someone-else' | 'nothing' | 'done'


const COLLAPSED_BY_DEFAULT: ReadonlySet<SectionId> = new Set(['nothing:waiting', 'done'])

export interface ChainPosition {
  /** The key of the chain's first row. */
  id: SubjectKey
  index: number
  length: number
}

/** A row in a section, with the display state the page derives around it. */
export interface RowEntry {
  row: PageRow
  chain: ChainPosition | null
  /** True for a chain member whose previous member sits right above it. */
  joinedAbove: boolean
  /** The row is `annotations.new` and the owner has not opened it yet. */
  fresh: boolean
}

export interface RowSection {
  id: SectionId
  group: SectionGroup
  title: string
  rows: RowEntry[]
  collapsedByDefault: boolean
}

/** The needs-you needs that send a row back to Claude; every other need waits on a decision from the owner. */
const SEND_BACK_NEEDS: ReadonlySet<Need> = new Set<Need>(['fix', 'stopped'])

/** True for a row whose label carries a `HIGH:` decision. */
export const isHigh = (row: PageRow): boolean => row.presentation.label.includes('HIGH:')

/** Facts kinds that put a row in needs-you, unless the row is addressed to someone else. */
const NEEDS_YOU_FACTS: ReadonlySet<string> = new Set(['needs-owner', 'red', 'needs-review', 'mergeable', 'env-red'])

/**
 * `forViewer` (src/core/addressee.ts) moved the row to Waiting for another person. It rewrites only the presentation, so the row's facts still
 * name a needs-you state (a decision, a red or reviewable PR, a closed story with items to accept) while its section reads `waiting`.
 * No core fact marks the move, and the label ("Waiting on <login>") is shared with rows that wait on checks, so this reads the mismatch.
 */
function isAddressedToSomeoneElse(row: PageRow): boolean {
  if (row.state.kind !== 'idle' || row.presentation.section !== 'waiting') return false
  const { facts } = row.state
  // docketship#4773: a PR held only by an open blocker reads waiting by its own facts.
  if (facts.kind === 'needs-review' && onlyBlockers(facts.holds) !== null) return false
  return NEEDS_YOU_FACTS.has(facts.kind) || (facts.kind === 'closed' && 'reviewItems' in facts && facts.reviewItems.length > 0)
}

/** A thread ended with `WAITING ON PERSON <login>`. */
function waitsOnPerson(row: PageRow): boolean {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return false
  const { ending } = row.state.work
  return ending.kind === 'waiting-on' && ending.wait.kind === 'person'
}

/** An outside reviewer's label holds the story (`held` with why `external`), and no thread is working on it. */
function isHeldExternal(row: PageRow): boolean {
  return row.presentation.section === 'waiting' && row.state.facts.kind === 'held' && row.state.facts.why.code === 'external'
}

/** A needs-you row whose only job is to be opened or dismissed ("Done, not yet seen"): a notice, with no decision for the owner. */
const isNotice = (row: PageRow): boolean => row.presentation.section === 'needs-you' && row.presentation.primary === 'open'

/** The id of the list a row sits in: who acts next, from its presentation and state. */
export function sectionIdOf(row: PageRow): SectionId {
  if (isHeldExternal(row) || isAddressedToSomeoneElse(row) || waitsOnPerson(row)) return 'someone-else'
  const { section, need } = row.presentation
  switch (section) {
    case 'needs-you':
      if (isNotice(row)) return 'you:fyi'
      return need !== undefined && SEND_BACK_NEEDS.has(need) ? 'you:send-back' : 'you:blocked'
    case 'proposed':
      return 'you:blocked'
    case 'ready':
      return 'you:ready'
    case 'tidy':
    case 'draft':
      return 'you:send-back'
    case 'running':
      return 'nothing:working'
    case 'waiting':
    case 'held':
    case 'snoozed':
      return 'nothing:waiting'
    case 'epics':
      return 'nothing:epics'
    case 'done':
      return 'done'
  }
}

/** `owner/repo#N` for a story, epic or PR key; `owner/repo@branch` for an env key. */
export function refOf(key: SubjectKey): string {
  return key.slice(key.indexOf(':') + 1)
}

export function displayId(row: PageRow): string {
  return row.number > 0 ? `#${row.number}` : refOf(row.key)
}

/** The action a row offers for `op`, or undefined. */
export function actionFor(row: PageRow, op: ActionOp): Action | undefined {
  return row.presentation.actions.find((a) => a.op === op)
}

// --- Ages ---

export function formatAge(fromIso: string, nowIso: string): string {
  const minutes = Math.floor((Date.parse(nowIso) - Date.parse(fromIso)) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** The banner's clock time in the viewer's time zone, e.g. `3:42 PM`. */
export function formatLocalTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
}

const MINUTE_BUCKETS = [45, 30, 20, 10, 5]

/** The age column's label: `<5m`, then 5m, 10m, 20m, 30m, 45m, then whole hours, days, weeks, months (30 days) and years, rounded down. */
export function formatAgeBucket(fromIso: string, nowIso: string): string {
  const minutes = Math.floor((Date.parse(nowIso) - Date.parse(fromIso)) / 60_000)
  if (minutes < 60) {
    const bucket = MINUTE_BUCKETS.find((m) => minutes >= m)
    return bucket === undefined ? '<5m' : `${bucket}m`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  if (days < 30) return `${Math.floor(days / 7)}w`
  if (days < 365) return `${Math.floor(days / 30)}mo`
  return `${Math.floor(days / 365)}y`
}

/** What a row's age counts from: when its issue or PR was filed; null for an env row. */
export function ageSince(row: PageRow): string | null {
  return row.filedAt
}

/** The latest `resetAt` when GitHub reads are rate-limited, else null. */
export function rateLimitResetAt(health: Pick<PageHealth, 'github'>): string | null {
  return health.github?.kind === 'rate-limited' ? health.github.resetAt : null
}

/** #2446 E15: a read error that says the repo does not exist or cannot be found. Only that cause is fixed in the registry tracker; the bridge marks a repo unreadable after five failed reads of any cause. */
export const REPO_MISSING = /Could not resolve to a Repository|Not Found|404/

/** #2446 E19: whether a rate-limit reset time is still ahead of `now`. The hub falls back to the last good read's reset or the failure time, so a reset can already be past. */
export function resetAhead(resetAt: string, now: string): boolean {
  return Date.parse(resetAt) > Date.parse(now)
}

/** #1118: the tooltip on a row whose whole repo cannot be read, naming the error and the fix; null when it can be read. */
export function unreadableTitle(row: Pick<PageRow, 'unreadable' | 'repo'>): string | null {
  if (row.unreadable == null) return null
  const fix = REPO_MISSING.test(row.unreadable) ? 'Update its registry tracker.' : 'docketship keeps retrying; turn the repo off if it should not be read.'
  return `GitHub cannot read ${row.repo}: ${row.unreadable}. ${fix}`
}

/** The tooltip on a lagging row's mark, or null for a row that is not lagging. */
export function degradedTitle(row: Pick<PageRow, 'lagging'>, health: Pick<PageHealth, 'github'>, now: string): string | null {
  if (!row.lagging) return null
  const resetAt = rateLimitResetAt(health)
  if (resetAt === null) return 'GitHub reads for this issue have lagged, so this row may be stale'
  return resetAhead(resetAt, now) ? `GitHub reads are rate-limited until ${formatLocalTime(resetAt)}, so this row may be stale` : 'GitHub reads are rate-limited, so this row may be stale'
}

// --- Acknowledgements (the ack store keys) ---

/** The ack store's key for a row. */
export function ackKey(row: PageRow): string {
  return `${row.project}:${row.key}`
}

/**
 * What the ack store records for a row, so a move to another section reads CHANGED: `needs-you:<need>` (`needs-you:urgent` for a `HIGH:` label)
 * or the core section. The grouping into lists does not enter it, so acks stored before the lists existed stay valid.
 */
export function ackStatus(row: PageRow): string {
  const { section, need } = row.presentation
  if (section !== 'needs-you') return section
  return isHigh(row) ? 'needs-you:urgent' : need === undefined ? section : `needs-you:${need}`
}

/** A row is unacknowledged when its key was never acked, or its section changed since the last ack. */
export function isUnacknowledged(row: PageRow, acks: ReadonlyMap<string, string>): boolean {
  const seen = acks.get(ackKey(row))
  return seen === undefined || seen !== ackStatus(row)
}

// --- Chains ---

/** Kahn's order inside one component; members left in a cycle follow in key order. */
function chainOrder(members: readonly PageRow[]): SubjectKey[] {
  const keyOfRef = new Map(members.map((r) => [refOf(r.key), r.key]))
  const waitsOn = new Map(members.map((r) => [r.key, r.blockedBy.map((a) => keyOfRef.get(a.ref)).filter((k): k is SubjectKey => k !== undefined)]))
  const sorted = members.map((r) => r.key).sort(byKey)
  const order: SubjectKey[] = []
  const placed = new Set<SubjectKey>()
  let progress = true
  while (progress) {
    progress = false
    for (const key of sorted) {
      if (placed.has(key)) continue
      if ((waitsOn.get(key) ?? []).every((k) => placed.has(k))) {
        order.push(key)
        placed.add(key)
        progress = true
      }
    }
  }
  for (const key of sorted) if (!placed.has(key)) order.push(key)
  return order
}

/** The rows that share an epic and are linked by a `blocked_by` edge, in dependency order. A row with no link has no entry. */
export function computeChains(rows: readonly PageRow[]): Map<SubjectKey, ChainPosition> {
  const result = new Map<SubjectKey, ChainPosition>()
  const byParent = new Map<string, PageRow[]>()
  for (const row of rows) {
    if (row.kind === 'env' || row.kind === 'branch') continue
    const parent = row.kind === 'epic' ? '' : (row.epic?.key ?? '')
    byParent.set(parent, [...(byParent.get(parent) ?? []), row])
  }
  for (const siblings of byParent.values()) {
    const keyOfRef = new Map(siblings.map((r) => [refOf(r.key), r.key]))
    const links = new Map(siblings.map((r) => [r.key, new Set<SubjectKey>()]))
    for (const row of siblings) {
      for (const a of row.blockedBy) {
        const other = keyOfRef.get(a.ref)
        if (other === undefined) continue
        links.get(row.key)?.add(other)
        links.get(other)?.add(row.key)
      }
    }
    const seen = new Set<SubjectKey>()
    for (const start of siblings.map((r) => r.key).sort(byKey)) {
      if (seen.has(start)) continue
      const component: SubjectKey[] = [start]
      seen.add(start)
      for (let i = 0; i < component.length; i++) {
        for (const next of links.get(component[i] ?? '') ?? []) {
          if (!seen.has(next)) {
            seen.add(next)
            component.push(next)
          }
        }
      }
      if (component.length < 2) continue
      const order = chainOrder(siblings.filter((r) => component.includes(r.key)))
      const head = order[0] ?? start
      order.forEach((key, i) => result.set(key, { id: head, index: i + 1, length: order.length }))
    }
  }
  return result
}

// --- Sections ---

interface SectionDef {
  id: SectionId
  group: SectionGroup
  title: string
}

const SECTION_DEFS: readonly SectionDef[] = [
  { id: 'you:blocked', group: 'you', title: 'Blocked on you' },
  { id: 'you:ready', group: 'you', title: 'Ready to start' },
  { id: 'you:send-back', group: 'you', title: 'Send back to Claude' },
  { id: 'you:fyi', group: 'you', title: 'FYI' },
  { id: 'someone-else', group: 'someone-else', title: 'Someone else' },
  { id: 'nothing:working', group: 'nothing', title: 'Claude working' },
  { id: 'nothing:waiting', group: 'nothing', title: 'Waiting' },
  { id: 'nothing:epics', group: 'nothing', title: 'Epics' },
  { id: 'done', group: 'done', title: 'Done' },
]

const NO_CLICKS: ReadonlySet<SubjectKey> = new Set()

/** The title of a section id, for a view group. */
function sectionTitle(id: string): string {
  return SECTION_DEFS.find((d) => d.id === id)?.title ?? id
}

/** Position of a section id in page order. */
function sectionRank(id: string): number {
  return SECTION_DEFS.findIndex((d) => d.id === id)
}

/**
 * Every list in page order, each holding its rows: chains together, groups oldest-filed first. In `you:blocked` a group with a `HIGH:` row goes first.
 * `clicked` holds the `annotations.new` rows the owner has already opened.
 */
export function buildSections(rows: readonly PageRow[], opts: { clicked?: ReadonlySet<SubjectKey> } = {}): RowSection[] {
  const clicked = opts.clicked ?? NO_CLICKS
  const chains = computeChains(rows)
  const placed = new Map<SectionId, PageRow[]>()
  for (const row of rows) placed.set(sectionIdOf(row), [...(placed.get(sectionIdOf(row)) ?? []), row])
  return SECTION_DEFS.map((def) => {
    const groups = new Map<string, PageRow[]>()
    for (const row of placed.get(def.id) ?? []) {
      const groupId = chains.get(row.key)?.id ?? row.key
      groups.set(groupId, [...(groups.get(groupId) ?? []), row])
    }
    const urgentFirst = def.id === 'you:blocked'
    const ordered = [...groups.values()]
      .map((g) => [...g].sort((a, b) => (chains.get(a.key)?.index ?? 0) - (chains.get(b.key)?.index ?? 0)))
      .map((g) => ({ g, high: urgentFirst && g.some(isHigh), oldest: g.map(filedKey).sort()[0] ?? '9999', first: g[0]?.key ?? '' }))
      .sort((a, b) => Number(b.high) - Number(a.high) || (a.oldest === b.oldest ? byKey(a.first, b.first) : a.oldest < b.oldest ? -1 : 1))
    const entries: RowEntry[] = ordered.flatMap(({ g }) =>
      g.map((row, i) => ({
        row,
        chain: chains.get(row.key) ?? null,
        joinedAbove: i > 0,
        fresh: row.annotations.new && !clicked.has(row.key),
      })),
    )
    return { ...def, rows: entries, collapsedByDefault: COLLAPSED_BY_DEFAULT.has(def.id) }
  })
}

/** The New list: every entry whose row is `annotations.new`, in section order. A row stays in its section too. */
export function newEntries(sections: readonly RowSection[]): RowEntry[] {
  return sections.flatMap((s) => s.rows.filter((e) => e.row.annotations.new))
}


export {   projectSummaries, type ProjectSummary } from './project-summaries.js'

// --- Sort and filter ---

export type SortKey = 'id' | 'age' | 'state'
type SortDir = 'asc' | 'desc'

export interface SortSpec {
  key: SortKey
  dir: SortDir
}

/** A header click: a new column sorts ascending, a repeat click reverses to descending, and a third drops the sort. */
export function nextSort(current: SortSpec | null, key: SortKey): SortSpec | null {
  if (current?.key !== key) return { key, dir: 'asc' }
  return current.dir === 'asc' ? { key, dir: 'desc' } : null
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** What the id column sorts by: `owner/repo#N` with the digit run compared as a number. */
function idSortValue(row: PageRow): string {
  return refOf(row.key)
}

/** When a row's age starts, in ms; a row with no age starts at +Infinity and reads youngest. */
function ageStart(row: PageRow): number {
  const since = ageSince(row)
  return since === null ? Number.POSITIVE_INFINITY : Date.parse(since)
}

/** Negative when `a` sorts before `b` ascending. */
function compare(key: SortKey, a: PageRow, b: PageRow): number {
  switch (key) {
    case 'id':
      return collator.compare(idSortValue(a), idSortValue(b))
    case 'state':
      return collator.compare(a.presentation.label, b.presentation.label)
    case 'age': {
      // Ascending age is youngest first, so the later start sorts first.
      const [aStart, bStart] = [ageStart(a), ageStart(b)]
      return aStart === bStart ? 0 : bStart > aStart ? 1 : -1
    }
  }
}

/** A sorted copy of `entries`; a sorted list loses its chain joins. */
export function sortEntries(entries: RowEntry[], sort: SortSpec | null): RowEntry[] {
  if (sort === null) return entries
  const sign = sort.dir === 'asc' ? 1 : -1
  return entries.map((e) => ({ ...e, joinedAbove: false })).sort((a, b) => sign * compare(sort.key, a.row, b.row))
}

/** The filter input's match: a loose match (case, punctuation and one-letter slips ignored; `pkr` finds `picker`) on the row's title or its `#N` reference, a loose contains-match on its repo, epic code or state label, or a PR row's number (`397` or `#397`). A blank query matches every row. */
export function rowMatchesFilter(row: PageRow, query: string): boolean {
  const q = query.trim()
  if (q === '') return true
  // #403: a PR row's number matches whole, so `397` finds PR 397 and not every row whose reference contains those digits in order.
  if (row.kind === 'pr' && String(row.number) === q.replace(/^#/, '')) return true
  return looseMatches(q, row.title) || looseMatches(q, displayId(row)) || looseContains(q, row.repo) || (row.epicCode !== null && looseContains(q, row.epicCode)) || looseContains(q, row.presentation.label)
}

export function filterEntries(entries: RowEntry[], query: string): RowEntry[] {
  return query.trim() === '' ? entries : entries.filter((e) => rowMatchesFilter(e.row, query))
}

// --- Epic groups ---

export interface EpicGroup {
  /** The epic's subject key; `''` for rows with no epic. */
  epic: SubjectKey | ''
  /** `#N` for an epic with a number, else `''`. */
  label: string
  title: string
  url: string | null
  issue: number | null
  /** The epic's ladder prefix (`E2`); null when the registry has none. */
  handle: string | null
  rows: RowEntry[]
  /** Done stories under this epic, shown as a count. */
  done: number
  /** No open rows and at least one done story. */
  finished: boolean
}

/** The group a row sits under: an epic row is its own group; a story sits under its epic. */
export function epicKeyOf(row: PageRow): SubjectKey | '' {
  return row.kind === 'epic' ? row.key : (row.epic?.key ?? '')
}

const issueOf = (key: string): number | null => {
  const match = /#(\d+)$/.exec(key)
  return match?.[1] === undefined ? null : Number.parseInt(match[1], 10)
}

/** An epic header's title without a leading `EPIC:` tag. */
function epicTitleRest(title: string): string {
  const rest = title.replace(/^EPIC:\s*/i, '').trim()
  return rest === '' ? title : rest
}

interface EpicInfo {
  label: string
  title: string
  url: string | null
  issue: number | null
  handle: string | null
}

function epicInfo(rows: readonly PageRow[]): Map<string, EpicInfo> {
  const info = new Map<string, EpicInfo>()
  const describe = (key: string, title: string, url: string | null, handle: string | null) =>
    info.set(key, { label: issueOf(key) === null ? '' : `#${issueOf(key)}`, title: epicTitleRest(title), url, issue: issueOf(key), handle })
  for (const row of rows) if (row.epic !== null && !info.has(row.epic.key)) describe(row.epic.key, row.epic.title, row.epic.url, row.epicCode ?? row.epic.ladderId ?? null)
  for (const row of rows) if (row.kind === 'epic') describe(row.key, row.title, row.url, row.epicCode ?? row.ladderId)
  return info
}

function doneCounts(rows: readonly PageRow[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    if (row.kind !== 'story' || row.presentation.section !== 'done') continue
    const epic = epicKeyOf(row)
    counts.set(epic, (counts.get(epic) ?? 0) + 1)
  }
  return counts
}

function groupFor(epic: string, info: Map<string, EpicInfo>, rows: RowEntry[], done: Map<string, number>): EpicGroup {
  const known = info.get(epic)
  const doneCount = done.get(epic) ?? 0
  return {
    epic,
    label: known?.label ?? '',
    title: known?.title ?? 'No epic',
    url: known?.url ?? null,
    issue: known?.issue ?? null,
    handle: known?.handle ?? null,
    rows,
    done: doneCount,
    finished: rows.length === 0 && doneCount > 0,
  }
}

/** An epic row in the epics section is the group's header, not a row under it. */
const isHeaderRow = (section: RowSection, entry: RowEntry): boolean => section.id === 'nothing:epics' && entry.row.kind === 'epic'

/**
 * The all-projects view's groups: every non-done, non-snoozed row under its epic, in the order the server listed the rows.
 * A group with no rows is dropped.
 */
export function epicGroups(rows: readonly PageRow[], sections: readonly RowSection[], sort: SortSpec | null = null): EpicGroup[] {
  const groups = new Map<string, RowEntry[]>()
  for (const row of rows) if (!groups.has(epicKeyOf(row))) groups.set(epicKeyOf(row), [])
  for (const section of sections) {
    if (section.id === 'done') continue
    for (const entry of section.rows) {
      if (isHeaderRow(section, entry) || entry.row.presentation.section === 'snoozed') continue
      groups.set(epicKeyOf(entry.row), [...(groups.get(epicKeyOf(entry.row)) ?? []), entry])
    }
  }
  const info = epicInfo(rows)
  const done = doneCounts(rows)
  return [...groups]
    .filter(([, entries]) => entries.length > 0)
    .map(([epic, entries]) => groupFor(epic, info, sortEntries(entries, sort), done))
}

/**
 * The single-project "By epic" view's groups: every epic with a story, even one whose stories are all done (a header with a Done count).
 * A finished epic sorts after every epic with open rows.
 */
export function byEpicGroups(rows: readonly PageRow[], sections: readonly RowSection[], sort: SortSpec | null = null): EpicGroup[] {
  const order: string[] = []
  for (const row of rows) if (!order.includes(epicKeyOf(row))) order.push(epicKeyOf(row))
  const byEpic = new Map<string, RowEntry[]>()
  for (const section of sections) {
    if (section.id === 'done') continue
    for (const entry of section.rows) {
      if (isHeaderRow(section, entry)) continue
      byEpic.set(epicKeyOf(entry.row), [...(byEpic.get(epicKeyOf(entry.row)) ?? []), entry])
    }
  }
  const info = epicInfo(rows)
  const done = doneCounts(rows)
  const groups = order
    .map((epic) => groupFor(epic, info, sortEntries(byEpic.get(epic) ?? [], sort), done))
    .filter((g) => g.rows.length > 0 || g.done > 0)
  return groups.sort((a, b) => Number(a.finished) - Number(b.finished))
}

// --- Views ---

export interface RowGroup {
  key: string
  title: string
  rows: RowEntry[]
}

/** What a view reads of one project: its path, rows and sections. */
export interface ViewBlock {
  project: string
  rows: readonly PageRow[]
  sections: readonly RowSection[]
}

export interface EpicChoice {
  key: string
  label: string
}

/** An epic key is unique only within its project, so One epic scopes it as `project\nepicKey`. */
export const scopedEpic = (project: string, row: PageRow): string => `${project}\n${epicKeyOf(row)}`

interface ViewContext {
  project: string
  epic: string | null
  epicLabel: string
}

interface ViewSpec {
  filter(entry: RowEntry, ctx: ViewContext): boolean
  groupKey(entry: RowEntry, ctx: ViewContext): { key: string; title: string }
}

const byHome = (entry: RowEntry): { key: string; title: string } => {
  const id = sectionIdOf(entry.row)
  return { key: id, title: sectionTitle(id) }
}

const byProject = (_entry: RowEntry, ctx: ViewContext): { key: string; title: string } => ({ key: ctx.project, title: ctx.project === '' ? NO_PROJECT_LABEL : projectLabel(ctx.project) })

const VIEWS: Record<ViewId, ViewSpec> = {
  'needs-me': { filter: (e) => sectionIdOf(e.row) === 'you:blocked', groupKey: byHome },
  everything: {
    filter: (e) => e.row.presentation.section !== 'done' && e.row.presentation.section !== 'snoozed',
    groupKey: (e, ctx) => ({ key: scopedEpic(ctx.project, e.row), title: `${byProject(e, ctx).title} · ${ctx.epicLabel}` }),
  },
  prs: { filter: (e) => e.row.kind === 'pr' || e.row.state.facts.kind === 'in-review', groupKey: byHome },
  fires: { filter: (e) => sectionIdOf(e.row) === 'you:send-back', groupKey: byProject },
  stale: { filter: (e) => e.row.annotations.stale !== null && e.row.presentation.section !== 'snoozed', groupKey: byProject },
  // STL-9: the Flow view draws the state machine, not rows; it lists none.
  flow: { filter: () => false, groupKey: byHome },
  'one-epic': { filter: (e, ctx) => ctx.epic !== null && scopedEpic(ctx.project, e.row) === ctx.epic && e.row.presentation.section !== 'done', groupKey: byHome },
}

/** Section-keyed views list their groups in page order; Everything in the order epics first appear; the others in project order. */
const SECTION_GROUPED: ReadonlySet<ViewId> = new Set(['needs-me', 'prs', 'one-epic'])

/** One label per epic: the title when known, else `#N`, else `No epic`. */
function epicLabelOf(row: PageRow, info: Map<string, EpicInfo>): string {
  const known = info.get(epicKeyOf(row))
  return known === undefined ? 'No epic' : known.title === '' ? known.label : known.title
}

/** A row joins upward only when the row above it in the group is its chain's previous member; a filter can drop that member. */
function rejoin(entries: RowEntry[]): RowEntry[] {
  return entries.map((entry, i) => {
    const above = entries[i - 1]
    const joined = entry.joinedAbove && above !== undefined && entry.chain !== null && above.chain?.id === entry.chain.id && above.chain.index === entry.chain.index - 1
    return joined === entry.joinedAbove ? entry : { ...entry, joinedAbove: joined }
  })
}

/** The view's groups over `blocks` (already text-filtered and column-sorted); row order follows the sections, then `sort` per group. */
export function applyView(id: ViewId, blocks: readonly ViewBlock[], opts: { epic: string | null; sort: SortSpec | null }): RowGroup[] {
  const spec = VIEWS[id]
  const groups = new Map<string, RowGroup>()
  for (const block of blocks) {
    const info = epicInfo(block.rows)
    for (const entry of block.sections.flatMap((s) => s.rows)) {
      const ctx: ViewContext = { project: block.project, epic: opts.epic, epicLabel: epicLabelOf(entry.row, info) }
      if (!spec.filter(entry, ctx)) continue
      const g = spec.groupKey(entry, ctx)
      const group = groups.get(g.key) ?? { key: g.key, title: g.title, rows: [] }
      group.rows.push(entry)
      groups.set(g.key, group)
    }
  }
  const out = [...groups.values()]
  if (SECTION_GROUPED.has(id)) out.sort((a, b) => sectionRank(a.key) - sectionRank(b.key))
  if (id === 'everything') {
    const order = epicChoices(blocks).map((c) => c.key)
    out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
  }
  return out.map((g) => ({ ...g, rows: sortEntries(rejoin(g.rows), opts.sort) }))
}

/** The One epic select's choices: each project's epics once, in row order, labelled `project · epic` when `blocks` span several projects. */
export function epicChoices(blocks: readonly ViewBlock[]): EpicChoice[] {
  const seen = new Map<string, EpicChoice>()
  for (const block of blocks) {
    const info = epicInfo(block.rows)
    for (const row of block.rows) {
      if (epicKeyOf(row) === '') continue
      const key = scopedEpic(block.project, row)
      if (seen.has(key)) continue
      const label = epicLabelOf(row, info)
      const project = block.project === '' ? NO_PROJECT_LABEL : projectLabel(block.project)
      seen.set(key, { key, label: blocks.length > 1 ? `${project} · ${label}` : label })
    }
  }
  return [...seen.values()]
}

// --- Selection and keys ---

/** The rows a keyboard can reach: every section's rows except done (the page draws none), minus collapsed sections. */
export function visibleRows(sections: readonly RowSection[], collapsed: ReadonlySet<SectionId>): PageRow[] {
  return sections.filter((s) => s.id !== 'done' && !collapsed.has(s.id)).flatMap((s) => s.rows.map((e) => e.row))
}

/** The key one step from `selectedKey`; clamps at the ends. With no selection, the first row. */
export function nextSelection(rows: readonly PageRow[], selectedKey: SubjectKey | null, dir: 1 | -1): SubjectKey | null {
  if (rows.length === 0) return null
  const at = rows.findIndex((r) => r.key === selectedKey)
  if (at === -1) return rows[0]?.key ?? null
  return rows[Math.min(rows.length - 1, Math.max(0, at + dir))]?.key ?? null
}

export type KeyAction =
  | { type: 'select'; key: SubjectKey }
  /** Posts `op` for the row. */
  | { type: 'act'; key: SubjectKey; op: 'start' | 'unsnooze' }
  /** Opens the snooze popover for the row. */
  | { type: 'snooze-menu'; key: SubjectKey }
  | { type: 'refresh' }

/** An action a key or a graph node may fire: offered, enabled, and not asking for confirmation first. */
function plainAction(row: PageRow, op: ActionOp): boolean {
  const action = actionFor(row, op)
  return action !== undefined && action.disabled === undefined && action.confirm === undefined
}

/** What a key does on `rows` (the rows in display order) with `selectedKey` selected. Enter and S follow the row's own `presentation.actions`. */
export function keyAction(key: string, rows: readonly PageRow[], selectedKey: SubjectKey | null): KeyAction | null {
  if (key === 'r' || key === 'R') return { type: 'refresh' }
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    const next = nextSelection(rows, selectedKey, key === 'ArrowDown' ? 1 : -1)
    return next === null ? null : { type: 'select', key: next }
  }
  const row = rows.find((r) => r.key === selectedKey)
  if (row === undefined) return null
  if (key === 'Enter') return plainAction(row, 'start') ? { type: 'act', key: row.key, op: 'start' } : null
  if (key === 's' || key === 'S') {
    if (plainAction(row, 'unsnooze')) return { type: 'act', key: row.key, op: 'unsnooze' }
    return plainAction(row, 'snooze') ? { type: 'snooze-menu', key: row.key } : null
  }
  return null
}

// probe 1 for #1010
