import type { Action, ActionOp } from '../../core/model.js'
import type { PageHealth, PageRow } from '../../core/page-rows-types.js'
import { ownerQueue, type AttentionRow } from '../../core/attention.js'
import { ACTION_UI } from '../action-ui.js'
import { layoutActions } from '../row-grammar.js'
import { ackKey, ageSince, degradedTitle, formatAge, formatAgeBucket, isHigh, isUnacknowledged, rowMatchesFilter, unreadableTitle, type RowEntry, type RowGroup, type SectionId } from '../rows-model.js'
import { noteOf, stateWord } from '../row-format.js'
import { labelFor } from '../row-actions.js'
import { projectLabel } from '../project-summaries.js'
import type { ViewId } from '../view-ids.js'

// docketship#5082 (reqts/v2-subpages.md, Rows): the /v2 Rows page's view model over the rows `usePickerPage` already holds. The sections, state words, notes and actions all come from the
// same functions the current Rows page uses (`rows-model.ts`, `row-format.ts`, `row-grammar.ts`); this module only regroups the lists into the mockup's three sections and picks each cell's text.
// No DOM, React or node imports: `src/page/main.tsx` bundles this module.

export type RowsV2SectionId = 'blocked' | 'running' | 'ready' | 'other'

const SECTION_TITLE: Record<RowsV2SectionId, string> = { blocked: 'Blocked on you', running: 'Running', ready: 'Ready to start', other: 'Waiting on others' }

/** The rows shown before "SHOW n MORE" in the Blocked on you section. */
export const BLOCKED_SHOWN = 10

/** The mockup's section of each of the page's lists: the two lists that wait on the owner for a decision or a send-back are Blocked on you; Needs me off adds everything else under Waiting on others. */
const SECTION_OF: Record<SectionId, RowsV2SectionId | null> = {
  'you:blocked': 'blocked',
  'you:send-back': 'blocked',
  'you:ready': 'ready',
  'nothing:working': 'running',
  'you:fyi': 'other',
  'someone-else': 'other',
  'nothing:waiting': 'other',
  'nothing:epics': 'other',
  done: null,
}

export interface ListedEntry {
  list: SectionId
  entry: RowEntry
}

export interface RowsV2View {
  sections: Array<{ id: RowsV2SectionId; title: string; entries: RowEntry[] }>
  /** Rows in each section before the text filter (the status line and the Sections panel count these). */
  counts: Record<RowsV2SectionId, number>
  /** Blocked rows whose need is `fix` (red PRs and red environments the hub already runs a Fix on). Home's Needs panel and the Needs page leave these out of every count, so they are part of `counts.blocked` and not of their totals. */
  blockedFixes: number
  /** Blocked rows that Home and Needs fold into another card: they ask the same question as an older row, or their question is already answered. `dedupeNeeds` decides, over the same rows, so blocked minus fixes minus repeats is the Needs total. */
  blockedRepeats: number
  /** The blocked rows Home and Needs count (`ownerQueue`: no fixes, one row per question), for the header's hidden-repos note. */
  ownerRows: AttentionRow[]
  /** Blocked rows carrying the `stale` annotation. */
  staleBlocked: number
  /** Distinct repos with a running row. */
  runningProjects: number
}

export interface RowsV2Options {
  needsMe: boolean
  filter: string
  oldestFirst: boolean
  includeRepo: (repo: string) => boolean
}

/** The sort key: when the row last moved (its issue's last update, else when it was filed); null for a row with neither. */
const movedMs = (row: PageRow): number | null => {
  const at = row.updatedAt ?? ageSince(row)
  return at === null ? null : Date.parse(at)
}

/** Orders two rows by their last move. A row with no timestamp sorts after every dated row in either order; two undated rows order by number. */
function byMoved(a: PageRow, b: PageRow, oldestFirst: boolean): number {
  const [x, y] = [movedMs(a), movedMs(b)]
  if (x === null || y === null) return x === y ? a.number - b.number || a.key.localeCompare(b.key) : x === null ? 1 : -1
  return oldestFirst ? x - y : y - x
}

/** A page row as the owner-queue helpers read it. */
const asAttention = (row: PageRow): AttentionRow => ({ key: row.key, kind: row.kind, repo: row.repo, title: row.title, presentation: row.presentation, ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt }), ...(row.filedAt === null ? {} : { filedAt: row.filedAt }) })

/** Groups the listed rows into the mockup's sections, applies the repo filter and the text filter, and sorts each by when the row last moved. */
export function rowsV2View(listed: readonly ListedEntry[], opts: RowsV2Options): RowsV2View {
  const inRepo = listed.filter((l) => opts.includeRepo(l.entry.row.repo))
  const byId = (id: RowsV2SectionId): RowEntry[] => inRepo.filter((l) => SECTION_OF[l.list] === id).map((l) => l.entry)
  // A `HIGH:` decision in Blocked on you stays above the older rows, as it does on the list the page was built from (`buildSections`).
  const order = (entries: RowEntry[], id: RowsV2SectionId): RowEntry[] => [...entries].sort((a, b) => (id === 'blocked' ? Number(isHigh(b.row)) - Number(isHigh(a.row)) : 0) || byMoved(a.row, b.row, opts.oldestFirst))
  const all = { blocked: byId('blocked'), running: byId('running'), ready: byId('ready'), other: byId('other') }
  const blockedFixes = all.blocked.filter((e) => e.row.presentation.need === 'fix').length
  const ownerRows = ownerQueue(all.blocked.map((e) => asAttention(e.row)))
  const ids: RowsV2SectionId[] = opts.needsMe ? ['blocked', 'running', 'ready'] : ['blocked', 'running', 'ready', 'other']
  return {
    sections: ids.map((id) => ({ id, title: SECTION_TITLE[id], entries: order(all[id].filter((e) => opts.filter.trim() === '' || rowMatchesFilter(e.row, opts.filter)), id) })),
    counts: { blocked: all.blocked.length, running: all.running.length, ready: all.ready.length, other: all.other.length },
    blockedFixes,
    blockedRepeats: all.blocked.length - blockedFixes - ownerRows.length,
    ownerRows,
    staleBlocked: all.blocked.filter((e) => e.row.annotations.stale !== null).length,
    runningProjects: new Set(all.running.map((e) => e.row.repo)).size,
  }
}

export interface SignalMark {
  label: string
  title: string
  tone: 'amber' | 'muted'
}

/** The signal cell's marks, most urgent first: unreadable, lagging, stale, then NEW or CHANGED. The cell shows the first and its tooltip names the rest, as the current page's does. */
export function signalMarks(row: PageRow, acks: ReadonlyMap<string, string>, health: Pick<PageHealth, 'github'>, now: string): SignalMark[] {
  const marks: SignalMark[] = []
  const unreadable = unreadableTitle(row)
  const lag = degradedTitle(row, health, now)
  if (unreadable !== null) marks.push({ label: 'UNREADABLE', title: unreadable, tone: 'amber' })
  else if (lag !== null) marks.push({ label: 'LAGGING', title: lag, tone: 'amber' })
  const { stale } = row.annotations
  if (stale !== null) marks.push({ label: 'STALE', title: `No change since ${stale.since.slice(0, 10)}`, tone: 'amber' })
  if (isUnacknowledged(row, acks)) marks.push({ label: acks.has(ackKey(row)) ? 'CHANGED' : 'NEW', title: acks.has(ackKey(row)) ? 'Moved to another state since you last looked' : 'New since you last looked', tone: 'muted' })
  return marks
}

const WEEK_MS = 7 * 86_400_000

/** The age cell: a running row counts from its thread's start (`12m`); every other row from when it was filed, in the current page's buckets. `hot` is a week or more. */
export function ageCell(row: PageRow, section: RowsV2SectionId, now: string): { text: string; hot: boolean } {
  if (section === 'running') {
    const from = row.threadStartedAt ?? ageSince(row)
    return { text: from === null ? '' : formatAge(from, now), hot: false }
  }
  const from = ageSince(row)
  if (from === null) return { text: '', hot: false }
  return { text: formatAgeBucket(from, now), hot: Date.parse(now) - Date.parse(from) >= WEEK_MS }
}

/** The repo caption under the id: the repo's short name in capitals. */
export const repoCaption = (row: PageRow): string => projectLabel(row.repo).toUpperCase()

export const stateCell = (row: PageRow): string => stateWord(row.presentation)

export const noteCell = (row: PageRow): string => noteOf(row)

/** The button text: the mockup's short words for the ops it names, the current page's label for every other. */
const SHORT_LABEL: Partial<Record<ActionOp, string>> = { open: 'Open thread', answer: 'Answer questions', settle: 'Mark done', 'thread-on-this': 'Discuss', 'resolve-conflict': 'Resolve conflict' }
export const buttonLabel = (row: PageRow, op: ActionOp): string => SHORT_LABEL[op] ?? labelFor(row, op)

/** The ops whose press needs typed text: the cell has no button for them, the expand panel holds their box, and the ... menu opens that panel. */
export const NEEDS_TEXT_OPS: ReadonlySet<ActionOp> = new Set<ActionOp>(['reply', 'answer-with-text', 'bind', 'accept-item', 'file-follow-up', 'comment-line'])

/** The ops that stand in for a missing primary as the first button, in the current page's companion order (without Snooze, which lives in the ... menu). */
const FIRST_BUTTON_OPS: readonly ActionOp[] = ['open', 'open-pr', 'open-blocker', 'stop', 'start-now']

export interface RowButtons {
  /** The first button: the row's primary action, else its companion (Open, Open PR, Stop, ...). Null when the row has none. */
  first: Action | null
  /** Discuss: the row's `thread-on-this` action, when it is not the first button. */
  discuss: Action | null
  /** Every action in the ... menu, in the server's order. */
  menu: Action[]
}

export function rowButtons(row: PageRow): RowButtons {
  const { primary, menu } = layoutActions(row.presentation.actions, row.presentation.primary)
  const discussOp: ActionOp = 'thread-on-this'
  const candidates = [primary, ...FIRST_BUTTON_OPS.map((op) => menu.find((a) => a.op === op) ?? null)]
  const pickFirst = candidates.find((a) => a !== null && a.op !== discussOp && !NEEDS_TEXT_OPS.has(a.op) && a.op !== 'snooze') ?? null
  const discuss = menu.find((a) => a.op === discussOp) ?? null
  return { first: pickFirst, discuss: pickFirst?.op === discussOp ? null : discuss, menu }
}

/** The label a text-needing menu item shows. */
export const textOpLabel = (row: PageRow, op: ActionOp): string => ACTION_UI[op].label

/** The sentence under a stale row's tooltip: when the last change was. */
export function staleTip(row: PageRow, now: string): string | null {
  const { stale } = row.annotations
  if (stale === null) return null
  return `${row.number > 0 ? `#${row.number}` : row.key} · stale for ${formatAgeBucket(stale.since, now)}`
}

/** The updated line: `UPDATED 4 S AGO`, `UPDATED 3 M AGO`. */
export function updatedText(asOf: string | null, now: string): string {
  if (asOf === null) return 'NOT UPDATED YET'
  const seconds = Math.max(0, Math.floor((Date.parse(now) - Date.parse(asOf)) / 1000))
  if (seconds < 60) return `UPDATED ${seconds} S AGO`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `UPDATED ${minutes} M AGO`
  return `UPDATED ${Math.floor(minutes / 60)} H AGO`
}

export interface ViewSection {
  key: string
  title: string
  entries: RowEntry[]
}

/** The groups a built-in view lists (`applyView`), as sections of the /v2 table: the repo filter applies, the groups keep the view's own order and titles, and an empty group drops. */
export function viewSections(groups: readonly RowGroup[], includeRepo: (repo: string) => boolean): ViewSection[] {
  return groups.map((g) => ({ key: g.key, title: g.title, entries: g.rows.filter((e) => includeRepo(e.row.repo)) })).filter((g) => g.entries.length > 0)
}

/** The age cell's section for a row listed by a view: a running row counts from its thread's start, any other from when it was filed. */
export const viewRowSection = (row: PageRow): RowsV2SectionId => (row.presentation.section === 'running' ? 'running' : 'other')

/** The built-in view chips beside Needs me, in the current page's order (Needs me is its own toggle on this page; Flow draws the state machine on the current Rows page). */
export const VIEW_CHIPS: readonly { id: ViewId; label: string }[] = [
  { id: 'everything', label: 'EVERYTHING' },
  { id: 'prs', label: 'PRS' },
  { id: 'fires', label: 'FIRES' },
  { id: 'stale', label: 'STALE' },
  { id: 'one-epic', label: 'ONE EPIC' },
]

/** A row the user acted on, held dimmed at its original slot until refresh or filter change so rows below do not jump under the cursor. */
export interface SettledRow {
  entry: RowEntry
  section: RowsV2SectionId
  index: number
  label: string
}

const NON_SETTLING_OPS: ReadonlySet<ActionOp> = new Set<ActionOp>(['open', 'open-pr', 'open-blocker', 'discuss', 'thread-on-this'])

/** True when `op` moves or removes the row from its section, so holding a dimmed placeholder prevents the list from jumping. */
export const isSettlingOp = (op: ActionOp): boolean => !NON_SETTLING_OPS.has(op)

/** The settled badge shown in a held row's actions cell after its press lands. */
export function settledLabelFor(op: ActionOp): string {
  if (op === 'start' || op === 'start-now' || op === 'start-new' || op === 'retry' || op === 'start-attempts') return 'Started ✓'
  if (op === 'merge' || op === 'merge-now') return 'Merged ✓'
  if (op === 'approve') return 'Approved ✓'
  if (op === 'snooze') return 'Snoozed ✓'
  if (op === 'unsnooze') return 'Unsnoozed ✓'
  if (op === 'close' || op === 'close-pr') return 'Closed ✓'
  if (op === 'settle') return 'Marked done ✓'
  if (op === 'fix' || op === 'resolve-conflict') return 'Fixing ✓'
  if (op === 'stop') return 'Stopped ✓'
  return 'Done ✓'
}

export interface RenderedRow {
  entry: RowEntry
  settledLabel: string | null
}

/** Merges settled placeholders that left `section` back at their original indexes, sorted ascending by index so earlier slots stay stable. */
export function mergeSettledEntries(entries: readonly RowEntry[], settled: ReadonlyMap<string, SettledRow>, section: RowsV2SectionId): RenderedRow[] {
  const present = new Set(entries.map((e) => e.row.key))
  const result: RenderedRow[] = entries.map((entry) => ({ entry, settledLabel: null }))
  const missing = [...settled.values()]
    .filter((s) => s.section === section && !present.has(s.entry.row.key))
    .sort((a, b) => a.index - b.index)
  for (const item of missing) {
    const at = Math.max(0, Math.min(result.length, item.index))
    result.splice(at, 0, { entry: item.entry, settledLabel: item.label })
  }
  return result
}

/** The groups of nodes that block each other in a loop: the strongly connected components of the blocker graph with more than one member, or one that blocks itself. Members and groups are sorted. A blocker that is not a key of `blockers` is ignored. */
export function dependencyCycles(blockers: ReadonlyMap<string, readonly string[]>): string[][] {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []
  let next = 0
  const visit = (id: string): void => {
    index.set(id, next)
    low.set(id, next)
    next += 1
    stack.push(id)
    onStack.add(id)
    for (const blocker of blockers.get(id) ?? []) {
      if (!blockers.has(blocker)) continue
      if (!index.has(blocker)) {
        visit(blocker)
        low.set(id, Math.min(low.get(id) ?? 0, low.get(blocker) ?? 0))
      } else if (onStack.has(blocker)) low.set(id, Math.min(low.get(id) ?? 0, index.get(blocker) ?? 0))
    }
    if (low.get(id) !== index.get(id)) return
    const members: string[] = []
    for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
      onStack.delete(member)
      members.push(member)
      if (member === id) break
    }
    if (members.length > 1 || (blockers.get(id) ?? []).includes(id)) cycles.push(members.sort())
  }
  for (const id of blockers.keys()) if (!index.has(id)) visit(id)
  return cycles.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''))
}
