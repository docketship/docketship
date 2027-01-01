import { browserNow } from '../adapters/browser.js'
import { isRouteOwnedPrefKey } from '../util/pref-keys.js'
import type { ActionOp, Presentation, SubjectKey } from '../core/model.js'
import { applyPageRowsDiff } from '../core/page-rows-diff.js'
import type { PageHealth, PageRow, PageRowsDiff, PageRowsPayload, PageTier } from '../core/page-rows-types.js'
import { acknowledge, baselineProject, loadAcks, type AckStatus, type AckStorage } from './ack-store.js'
import { seenKindOfPrefKey, type SeenKind, type SeenSnapshot } from './seen-model.js'
import { loadNewClicked, loadNewCleared, saveNewClicked, saveNewCleared } from './new-clicked-store.js'
import { saveCachedPayload } from './payload-cache.js'
import type { ModelSelection, ProvidersPayload, RuntimeMode } from './provider-pref.js'
import {
  effectiveProjects,
  loadSelection,
  saveSelection,
  selectAll,
  selectNone,
  toggle,
  type Selection,
  type Storage as SelectionStorage,
} from './project-select.js'
import { ackKey, ackStatus, applyView, buildSections, byEpicGroups, epicChoices, epicGroups, epicKeyOf, filterEntries, newEntries, nextSort, projectSummaries, scopedEpic, sortEntries, visibleRows, type ProjectSummary, type RowEntry, type RowGroup, type RowSection, type SectionId, type SortKey, type SortSpec } from './rows-model.js'
import { rowMatchesUrlFilter, type RowUrlFilter } from './row-url-filter.js'
import { loadColumnOrder, saveColumnOrder } from './column-order.js'
import type { Column } from './layout.js'
import { loadGroupBy, loadRowLog, loadView, loadViewEpic, saveGroupBy, saveRowLog, saveView, saveViewEpic, type GroupBy } from './view-pref.js'
import type { ViewId } from './view-ids.js'

/**
 * No DOM, no React, no zod or node imports here (same constraint `rows-model.ts` carries), with one exception: `defaultStorage()`
 * below reads the browser's `localStorage` global.
 *
 * Story #315: the page's state is the server's rows and health plus UI preferences. A row's section, buttons and label are never
 * decided here; every reducer that takes server data stores it and re-derives the view.
 */



/** PICKER-14's start overrides: an absent field falls back to the project config default (`src/core/action-request.ts`'s launch fields). */
interface StartOverrides {
  modelSelection?: ModelSelection
  runtimeMode?: RuntimeMode
}

/** The args an op takes beyond its name, and the launch overrides: the body of the hub's `POST <hub>/api/rows/<id>:<verb>` after `op`. */
export interface ActArgs extends StartOverrides {
  /** `snooze`: an ISO time with offset, or null for "until it changes". */
  until?: string | null
  /** `answer-with-text`, `reply`, `comment-line`, `file-follow-up`, `answer-input`. */
  text?: string
  /** `answer-input`: the name of the owner input the text answers (the input's text up to its first colon). */
  input?: string
  /** `flag`: the owner's note on what is wrong with the card. */
  note?: string
  /** `flag`: the card's rendered text. */
  cardText?: string
  /** `flag`: the bucket the page showed. */
  bucket?: string
  /** `comment-line` (docketship#4104): the file, the 1-based line and the side of the diff the comment is on; its note goes in `text`. */
  path?: string
  line?: number
  side?: 'LEFT' | 'RIGHT'
  /** `start-attempts` (docketship#4105): one model per attempt, 2 to 4, in attempt order. */
  models?: ModelSelection[]
  /** `start-attempts`: one id per chooser press, so the hub answers a repeat with the first answer. */
  requestId?: string
  /** `keep-attempt` (docketship#4698): the attempt whose PR the owner keeps. */
  index?: number
  /** `bind`. */
  threadId?: string
  /** `close`. */
  as?: 'done' | 'dropped'
  /** `accept-item`, `file-follow-up`. */
  itemText?: string
  /** `merge`, `merge-now` (#363): the head commit the row showed; the bridge merges only that head. */
  headSha?: string
  /** `merge`, `merge-now` (#3194): the facts kind the PR row's card showed; the hub refuses a press from a card that did not show a hold the row now has. */
  shownState?: string
  /** `start`, `start-new`, `answer`, `review` (ENV-4, #744; #1446): the T3 environment to launch on; absent means `local`. */
  environmentId?: string
}

/** The `result` of a launch op: `existing` is true when a thread already owned the row's worktree and nothing was started (PICKER-41). */
export interface ThreadResult {
  threadId: string
  existing?: boolean
  /** PICKER-71: true when the route told T3 to show the existing thread; absent when the focus failed or no link exists. */
  opened?: true
  /** SPEND-8: which runner a Start used and why. */
  runner?: 'local'
  reason?: string
}

/**
 * What the hub's row verb answered. A 200 or 202 carries the op's result; a 409 carries `{ reason }` and a 502 `{ error }`, both as
 * `message`. #896: no answer carries a row; the rows stream is the only writer of rows. `unanswered`: the request threw (`status` 0) or a
 * proxy answered 502/504 for the bridge, so the outcome is unknown. The api throws only on an unexpected error.
 */
export type ActResponse =
  | { ok: true; status: 200 | 202; result: unknown }
  | { ok: false; status: number; message: string; unanswered?: true; stale?: StaleRow }

/** A press the hub refused because the row had moved on (409 "is not available on this row", or 404): the row as the hub reads it now, or null when it is gone. */
export interface StaleRow {
  row: PageRow | null
}

/** One event of the hub's row stream, as the page client builds it (`hub-reads.ts`). */
export type RowsEvent = { type: 'snapshot'; payload: PageRowsPayload } | { type: 'diff'; diff: PageRowsDiff }

/** #896: whether the rows stream is open, and when the page last heard any event from it (epoch ms; `null` before the first). */
export interface StreamStatus {
  /** `refused`: the hub answered 401 or 403 to the token, so a retry cannot help. */
  state: 'live' | 'reconnecting' | 'refused'
  heardAt: number | null
}

export interface PageApi {
  /** The hub's `GET /api/rows` and `GET /api/system/health`. */
  loadRows(): Promise<PageRowsPayload>
  /**
   * Opens the hub's socket, re-reads the full state on each reconnect, and returns an unsubscribe. LIVE-RELOAD (#79): `onBuild` gets the
   * bridge's build id on every connect. `onStatus` gets the connection state each time it changes or an event arrives.
   */
  connectRows(onEvent: (event: RowsEvent) => void, onBuild?: (buildId: string) => void, onStatus?: (status: StreamStatus) => void): () => void
  /** `GET /api/system/updater`: why this bridge may be behind develop, or null. Absent in a fake that does not poll it. */
  loadUpdaterProblem?(): Promise<string | null>
  /** The hub's `POST <hub>/api/rows/<id>:<verb>` with `{ ...args }`. */
  act(key: SubjectKey, op: ActionOp, args?: ActArgs): Promise<ActResponse>
  /** docketship#4105: the hub's `GET /api/rows/<id>/attempt-room`, the launches the story's budget window has left (null: the hub keeps no budget). Rejects on a hub that lacks the route. Absent in a fake that has none: the page then lists no Start N attempts. */
  attemptRoom?(key: SubjectKey): Promise<number | null>
  /** #395: `POST /api/theme-setup`, which starts the T3 thread that reports the theme selected in T3 Settings. */
  syncTheme(): Promise<ThreadResult>
  /** #406: `GET /api/theme-setup`, when the saved T3 theme report arrived (`null` before the first). */
  themeReportedAt(): Promise<string | null>
  /** docketship#1375, docketship#2362: the hub's `POST /api/system:fix-error` (the bridge's `/api/errors/fix` on a page with no hub), which starts a Fix thread from an error toast's key, text and detail, with no row behind it. */
  fixError(error: { key: string; text: string; detail?: string; investigate?: boolean }): Promise<ThreadResult>
  /** The Settings card's repo switch (`POST /api/repo-settings:switch` on a hub page): an unreadable repo's banner turns the repo off, with `remind` so a card offers to turn it back on. Absent in a fake that does not switch repos. */
  setRepoEnabled?(repo: string, enabled: boolean, remind?: boolean): Promise<unknown>
  /** PICKER-61, docketship#2362: the hub's `POST /api/system:refresh` (the bridge's `/api/refresh` on a page with no hub), asking the hub to drop its cached GitHub graphs and rescan; new rows arrive over the stream. */
  refresh(): Promise<void>
  /** Loads `GET /api/limits/providers?project=`: the provider/model catalog, valid runtime modes, and the project's config defaults. */
  loadProviders(project: string): Promise<ProvidersPayload>
  /** PICKER-54: `GET /api/me/prefs`, the bridge's flat preference map. */
  loadPrefs(): Promise<Record<string, string>>
  /** PICKER-54: `PUT /api/me/prefs/:key`, persisting one preference bridge-side. */
  savePref(key: string, value: string): Promise<void>
  /** #896: `GET /api/rows/seen`, this viewer's acks and New markers. Absent: the page keeps them in its own storage only. */
  loadSeen?(): Promise<SeenSnapshot>
  /** #896: `POST /api/rows/seen`, setting the named keys of one kind (a null value deletes the key). Absent: the page keeps them in its own storage only. */
  saveSeen?(kind: SeenKind, entries: Record<string, string | null>): Promise<void>
}

function noopStorage(): AckStorage {
  let warned = false
  return {
    getItem: () => null,
    setItem: () => {
      if (!warned) {
        warned = true
        console.warn('picker: localStorage is unavailable; preferences will not persist locally')
      }
    },
  }
}

/** `localStorage`, falling back to a no-op store when it's unavailable (private browsing, SSR-like test environments). */
export function defaultStorage(): AckStorage {
  try {
    return typeof localStorage === 'undefined' ? noopStorage() : localStorage
  } catch {
    return noopStorage()
  }
}

/** The health of a page with no rows read yet: nothing known, nothing down. */
export function emptyHealth(): PageHealth {
  return { github: null, t3: [], asOf: new Date(browserNow()).toISOString(), environments: [], tier: {}, buildError: null, unreachable: [], environmentLabels: {}, down: [], autoMergeNoPrRows: [], relay: null, store: null }
}

/** One project's rows, sections and the tier that feeds its repo. */
export interface Block {
  project: string
  label: string
  /** The project's listed rows, before the text filter. */
  rows: PageRow[]
  sections: RowSection[]
  /** LIVE-2 (#32): the tier that feeds this project's repo; null when the health names none. */
  tier: PageTier | null
}

/** Zero selected projects: no data to show. One: the single-project view. Two or more: the grouped view. */
type ViewMode = 'empty' | 'single' | 'grouped'

function viewModeFor(count: number): ViewMode {
  return count === 0 ? 'empty' : count === 1 ? 'single' : 'grouped'
}

const NO_COLLAPSED: ReadonlySet<SectionId> = new Set()

/**
 * Rows in display order: epic groups in the grouped (2+ project) view; in the single-project view, either status sections
 * (`groupBy: 'state'`) or epic groups (`groupBy: 'epic'`), or none for the dependency graph (`groupBy: 'deps'`).
 */
function flatten(blocks: readonly Block[], mode: ViewMode, groupBy: GroupBy, sort: SortSpec | null = null): PageRow[] {
  return blocks.flatMap((b) => {
    if (mode === 'grouped') return epicGroups(b.rows, b.sections, sort).flatMap((g) => g.rows.map((e) => e.row))
    if (mode === 'single' && groupBy === 'epic') return byEpicGroups(b.rows, b.sections, sort).flatMap((g) => g.rows.map((e) => e.row))
    // The dependency graph draws no rows, so no row can be selected or started from the keyboard.
    if (mode === 'single' && groupBy === 'deps') return []
    return visibleRows(b.sections, NO_COLLAPSED)
  })
}

function filterBlocks(source: readonly Block[], effective: readonly string[]): Block[] {
  const keep = new Set(effective)
  return source.filter((b) => keep.has(b.project))
}

/** First visit to a project records its current rows as acknowledged, so only later changes show NEW or CHANGED. */
function withBaseline(storage: AckStorage, acks: Map<string, AckStatus>, rows: readonly PageRow[]): Map<string, AckStatus> {
  const projects = new Set(rows.map((r) => r.project))
  return [...projects].reduce(
    (current, project) =>
      baselineProject(storage, current, project, rows.filter((r) => r.project === project).map((r) => [ackKey(r), ackStatus(r)] as const)),
    acks,
  )
}

export interface PickerStateDeps {
  storage: AckStorage
  /** #896: where `saveCachedPayload` writes the row cache; the raw `localStorage`, never the preference `storage`. Defaults to `defaultStorage()`. */
  cacheStorage?: AckStorage
  selectionStorage: SelectionStorage
  now: () => string
}

/**
 * reqts/row-actions-ux.md §3: what a press has done to its row so far. `pending` lasts from the press to the answer; a background op
 * (it launches a thread) shows the row as Running meanwhile, a foreground op holds the row in place with the wait text. `done` and
 * `failed` stay on the row's notes cell until the page clears them. `unconfirmed`: the bridge never answered (a thrown fetch or a proxy
 * 502/504), so the press may still have landed; `from` is the section the row was in, and the note clears once the row leaves it.
 * `launched`: the bridge accepted a background press, but the stream has not yet moved the row, which reads its old section for a few
 * seconds. The page sends no second press of `op` on the row meanwhile (the bridge would refuse it: the row is busy by then); the note
 * clears once the row leaves `from`, and the hold lapses after `LAUNCH_HOLD_MS`.
 */
export type RowAct =
  | { phase: 'pending'; op: ActionOp; pattern: 'background' | 'foreground'; since: string }
  | { phase: 'done'; op: ActionOp }
  | { phase: 'failed'; op: ActionOp; text: string }
  | { phase: 'unconfirmed'; op: ActionOp; pattern: 'background' | 'foreground'; from: Presentation['section'] }
  | { phase: 'launched'; op: ActionOp; from: Presentation['section']; at: string }

/** The state a hook holds; everything else derives from it. */
export interface PickerState {
  /** Every row the server sent, hidden ones included; the view lists the rest. */
  serverRows: PageRow[]
  /** The press each row is in the middle of, or just finished (see `RowAct`). Kept apart from `serverRows` so a stream frame never undoes it. */
  acts: Readonly<Record<SubjectKey, RowAct>>
  health: PageHealth
  acks: Map<string, AckStatus>
  /** #896: rows whose snooze or unsnooze the bridge answered before the stream showed it, with the snoozed state awaited. The next frame that shows it acks the row. */
  awaitingSnooze: Readonly<Record<SubjectKey, boolean>>
  selection: Selection
  groupBy: GroupBy
  /** VIEWS-1: the built-in view in force, `null` for the Default layout. Persisted. */
  view: ViewId | null
  /** VIEWS-1: the epic key One epic shows. Persisted. */
  viewEpic: string | null
  /** #413: an expanded row shows its status log. Persisted (`picker.rowLog`). */
  rowLog: boolean
  /** docketship#2919: the viewer's column order, saved per viewer (`picker.columnOrder`). */
  columnOrder: Column[]
  selectedKey: SubjectKey | null
  /** PICKER-12: the one row whose title panel is open; `null` when none is. */
  expandedKey: SubjectKey | null
  /** PICKER-62: `annotations.new` rows the owner has expanded, opened or acted on; they lose their dot and glow. Persisted through `deps.storage`. */
  newClicked: ReadonlySet<SubjectKey>
  /** `annotations.new` rows the owner cleared from the New list with its Clear button. Persisted through `deps.storage`. */
  newCleared: ReadonlySet<SubjectKey>
  /** PICKER-49: the sorted column header, `null` for the default order. Not persisted. */
  sort: SortSpec | null
  /** PICKER-49: the filter input's text; blank shows every row. Not persisted. */
  filter: string
  /** docketship#3075: the need and repo `/rows?need=...&repo=...` named at load. It stays for the life of the page and is not persisted. */
  urlFilter?: RowUrlFilter | null
  error: string | null
}

/** `PickerState` plus what every render needs, recomputed on each read (never stored). */
export interface PickerView extends PickerState {
  /** The switcher's summaries, derived from the listed rows. */
  projects: ProjectSummary[]
  /** One block per project, before the project choice and the text filter. */
  allBlocks: Block[]
  mode: ViewMode
  /** The selected projects' blocks with the filter and per-section sort applied: what the grid renders. */
  blocks: Block[]
  /** The same blocks before the filter, so the header summary counts stay the project's own while a filter narrows the grid. */
  summaryBlocks: Block[]
  /** The rows in display order, which the keyboard walks. */
  rows: PageRow[]
  /** VIEWS-1: the view's groups over `blocks`; `null` in the Default layout. */
  viewGroups: RowGroup[] | null
  /** The New list: `annotations.new` rows of the selected projects. A row stays in its section too. */
  newEntries: RowEntry[]
}

/** docketship#3075: the entries the URL's need and repo keep; every entry when the URL named none. */
function urlFiltered(entries: RowEntry[], filter: RowUrlFilter | null | undefined): RowEntry[] {
  return filter === null || filter === undefined ? entries : entries.filter((e) => rowMatchesUrlFilter(e.row, filter))
}

function deriveView(state: PickerState): PickerView {
  const listed = state.serverRows.filter((r) => !r.hidden)
  const projects = projectSummaries(listed)
  const allBlocks: Block[] = projects.map((p) => {
    const rows = listed.filter((r) => r.project === p.project)
    return { project: p.project, label: p.label, rows, sections: buildSections(rows, { clicked: state.newClicked }), tier: state.health.tier[p.project] ?? null }
  })
  const effective = effectiveProjects(state.selection, allBlocks)
  const mode = viewModeFor(effective.length)
  const summaryBlocks = filterBlocks(allBlocks, effective)
  const blocks = summaryBlocks.map((b) => ({
    ...b,
    sections: b.sections.map((s) => ({ ...s, rows: sortEntries(filterEntries(urlFiltered(s.rows, state.urlFilter), state.filter), state.sort) })),
  }))
  const viewGroups = state.view === null ? null : applyView(state.view, blocks, { epic: state.viewEpic, sort: state.sort })
  const rows = viewGroups === null ? flatten(blocks, mode, state.groupBy, state.sort) : viewGroups.flatMap((g) => g.rows.map((e) => e.row))
  return { ...state, projects, allBlocks, mode, blocks, summaryBlocks, rows, viewGroups, newEntries: newEntries(blocks.flatMap((b) => b.sections)).filter((e) => !state.newCleared.has(e.row.key)) }
}

/** Keeps the current selection if its row is still listed; else falls back to the first row (or none). */
function withSelectedFallback(view: PickerView): PickerView {
  // A filter can hide the expanded row; closing it now keeps Escape and a later un-filter from acting on it.
  const open = view.expandedKey !== null && view.rows.some((r) => r.key === view.expandedKey)
  const base = open || view.expandedKey === null ? view : { ...view, expandedKey: null }
  if (base.rows.some((r) => r.key === base.selectedKey)) return base
  return { ...base, selectedKey: base.rows[0]?.key ?? null }
}

/** The initial state for a freshly loaded page: baselines acks, restores the saved selection and group-by, picks a first row. */
export function createPickerState(initial: PageRowsPayload, deps: PickerStateDeps, urlFilter: RowUrlFilter | null = null): PickerView {
  const state: PickerState = {
    serverRows: initial.rows,
    acts: {},
    health: initial.health,
    acks: withBaseline(deps.storage, loadAcks(deps.storage), initial.rows),
    awaitingSnooze: {},
    // docketship#3075: a deep link shows its rows in every project, whatever project choice an earlier visit saved.
    selection: urlFilter === null ? loadSelection(deps.selectionStorage) : selectAll(),
    groupBy: loadGroupBy(deps.selectionStorage),
    view: loadView(deps.selectionStorage),
    viewEpic: loadViewEpic(deps.selectionStorage),
    rowLog: loadRowLog(deps.selectionStorage),
    columnOrder: loadColumnOrder(deps.selectionStorage),
    selectedKey: null,
    expandedKey: null,
    newClicked: loadNewClicked(deps.storage),
    newCleared: loadNewCleared(deps.storage),
    sort: null,
    filter: '',
    urlFilter,
    error: null,
  }
  return withSelectedFallback(deriveView(state))
}

/** #896: acks every awaited row that `rows` now shows in its awaited snoozed state, and drops it from the awaited set. */
function settleSnoozeAcks(rows: PageRow[], acks: Map<string, AckStatus>, awaiting: PickerState['awaitingSnooze'], deps: PickerStateDeps): Pick<PickerState, 'acks' | 'awaitingSnooze'> {
  let settled = acks
  const awaitingSnooze = { ...awaiting }
  for (const [key, snoozed] of Object.entries(awaiting)) {
    const row = rows.find((r) => r.key === key)
    if (row === undefined || (row.annotations.snoozed !== null) !== snoozed) continue
    settled = ackRow(deps.storage, settled, row)
    delete awaitingSnooze[key]
  }
  return { acks: settled, awaitingSnooze }
}

function withServerData(state: PickerState, rows: PageRow[], health: PageHealth, deps: PickerStateDeps): PickerView {
  const acked = settleSnoozeAcks(rows, withBaseline(deps.storage, state.acks, rows), state.awaitingSnooze, deps)
  return withSelectedFallback(deriveView({ ...withoutLanded(state, rows), serverRows: rows, health, ...acked }))
}

/**
 * The stream's `snapshot` (or a manual refresh's rows read): replaces every row and the health, re-baselines acks against the
 * new rows, and caches the payload (PICKER-29) so the next reload (`main.tsx`) paints at once instead of blocking on a fetch. A payload with no rows leaves the
 * current rows, health and cache as they are.
 */
export function applySnapshot(state: PickerState, payload: PageRowsPayload, deps: PickerStateDeps): PickerView {
  // the hub answers `rows: []` until the bridge's first derive (a restart, a Refresh press at load); the stream's snapshot is guarded the same way. Rows that really leave arrive as a diff's `remove`.
  if (payload.rows.length === 0 && state.serverRows.length > 0) return withSelectedFallback(deriveView(state))
  saveCachedPayload(deps.cacheStorage ?? defaultStorage(), payload)
  return withServerData(state, payload.rows, payload.health, deps)
}

/** The stream's `diff`: upserts replace in place or append, removes drop, and the health is the diff's. */
export function applyDiff(state: PickerState, diff: PageRowsDiff, deps: PickerStateDeps): PickerView {
  const rows = applyPageRowsDiff(state.serverRows, diff)
  saveCachedPayload(deps.cacheStorage ?? defaultStorage(), { rows, health: diff.health })
  return withServerData(state, rows, diff.health, deps)
}

/** The banner shown once several presses are unanswered, instead of each press's raw `Failed to fetch`. */
const UNANSWERED_BANNER = 'The hub is not answering; presses may still land. Rows update when it answers.'

/** True when `text` is the banner raised by several unanswered presses. */
export const isUnansweredBanner = (text: string): boolean => text === UNANSWERED_BANNER

const unconfirmedCount = (acts: PickerState['acts']): number => Object.values(acts).filter((a) => a.phase === 'unconfirmed').length

/**
 * The banner after `acts` changed. A second unconfirmed press raises it (unless another error already shows); it goes away with the
 * second-to-last note.
 */
function bannerFor(state: PickerState, acts: PickerState['acts'], raised: boolean): string | null {
  const several = unconfirmedCount(acts) >= 2
  if (state.error === UNANSWERED_BANNER && !several) return null
  return raised && several && state.error === null ? UNANSWERED_BANNER : state.error
}

function withAct(state: PickerState, key: SubjectKey, act: RowAct | null): PickerView {
  const { [key]: _gone, ...rest } = state.acts
  const acts = act === null ? rest : { ...rest, [key]: act }
  return withSelectedFallback(deriveView({ ...state, acts, error: bannerFor(state, acts, act?.phase === 'unconfirmed') }))
}

/** True once the stream shows the row gone or in another section than the one the unconfirmed or launched press started from. */
const landed = (act: RowAct, key: SubjectKey, rows: readonly PageRow[]): boolean =>
  (act.phase === 'unconfirmed' || act.phase === 'launched') && rows.find((r) => r.key === key)?.presentation.section !== act.from

/** How long an accepted background press holds a repeat of itself while the stream still shows the old section. A launch re-derive took 3 s on 2026-11-02. */
const LAUNCH_HOLD_MS = 10_000

/** True while `act` holds a repeat of `op` on a row that still reads the section it was pressed in. */
export function holdsRepeat(act: RowAct | undefined, op: ActionOp, row: PageRow, now: string): boolean {
  return act?.phase === 'launched' && act.op === op && act.from === row.presentation.section && Date.parse(now) - Date.parse(act.at) < LAUNCH_HOLD_MS
}

/** `acts` without the unconfirmed notes whose press the new `rows` show landed. */
function withoutLanded(state: PickerState, rows: readonly PageRow[]): PickerState {
  const acts = Object.fromEntries(Object.entries(state.acts).filter(([key, act]) => !landed(act, key, rows)))
  return Object.keys(acts).length === Object.keys(state.acts).length ? state : { ...state, acts, error: bannerFor(state, acts, false) }
}

/** A press begins: the row enters its pending pattern. */
export function beginAct(state: PickerState, row: PageRow, op: ActionOp, pattern: 'background' | 'foreground', since: string): PickerView {
  return withAct(state, row.key, { phase: 'pending', op, pattern, since })
}

/** The bridge answered (or the request failed): the pending state becomes `done`, `failed`, `unconfirmed`, or nothing. */
export function finishAct(state: PickerState, key: SubjectKey, outcome: RowAct | null): PickerView {
  // A frame may have shown the press land while the request was still open; then there is nothing left to confirm.
  return withAct(state, key, outcome !== null && landed(outcome, key, state.serverRows) ? null : outcome)
}

/** Clears `done` once the owner has had time to read it; a newer press on the row stays. */
export function clearDone(state: PickerState, key: SubjectKey): PickerView {
  return state.acts[key]?.phase === 'done' ? withAct(state, key, null) : withSelectedFallback(deriveView(state))
}

/**
 * PICKER-54: reconciles the bridge's own copy of every preference (`GET /api/me/prefs`, applied once on mount by `use-picker-page.ts`)
 * into the locally-seeded view. Writes each `[key, value]` into `storage`, then re-derives acks, selection and the rest from the
 * now-current storage.
 */
export function applyPrefs(
  state: PickerState,
  storage: AckStorage,
  selectionStorage: SelectionStorage,
  prefs: Record<string, string>,
  _deps: PickerStateDeps,
): PickerView {
  // #896: the acks and New markers come from `GET /api/rows/seen` (`applySeen`), not from the preferences.
  // A Settings card or the autostart list is written through its own route, which the generic PUT refuses; a fresh browser would send each one back and fail.
  for (const [key, value] of Object.entries(prefs)) if (seenKindOfPrefKey(key) === undefined && !isRouteOwnedPrefKey(key)) storage.setItem(key, value)
  const acks = withBaseline(storage, loadAcks(storage), state.serverRows)
  return withSelectedFallback(
    deriveView({
      ...state,
      acks,
      selection: loadSelection(selectionStorage),
      groupBy: loadGroupBy(selectionStorage),
      view: loadView(selectionStorage),
      viewEpic: loadViewEpic(selectionStorage),
      rowLog: loadRowLog(selectionStorage),
      columnOrder: loadColumnOrder(selectionStorage),
      newClicked: loadNewClicked(storage),
      newCleared: loadNewCleared(storage),
    }),
  )
}

/**
 * #896: merges the bridge's seen record (`GET /api/rows/seen`) into the stored acks and New markers, then re-derives them. Another tab's acks
 * and clicks appear; this tab's own, including ones the bridge has not saved yet, stay.
 */
export function applySeen(state: PickerState, storage: AckStorage, snapshot: SeenSnapshot): PickerView {
  storage.applySeen?.(snapshot)
  return withSelectedFallback(
    deriveView({
      ...state,
      acks: withBaseline(storage, loadAcks(storage), state.serverRows),
      newClicked: loadNewClicked(storage),
      newCleared: loadNewCleared(storage),
    }),
  )
}

/** Acknowledges `row` if unacknowledged (persisting through `storage`); otherwise returns an equivalent, unchanged map. */
function ackRow(storage: AckStorage, acks: ReadonlyMap<string, AckStatus>, row: PageRow): Map<string, AckStatus> {
  return acks.get(ackKey(row)) === ackStatus(row) ? new Map(acks) : acknowledge(storage, acks, ackKey(row), ackStatus(row))
}

/** Selecting a row: acknowledges it (clearing NEW/CHANGED) and moves the cursor onto it. */
export function selectRow(state: PickerState, row: PageRow, deps: PickerStateDeps): PickerView {
  return deriveView({ ...state, acks: ackRow(deps.storage, state.acks, row), selectedKey: row.key })
}

/**
 * PICKER-55: the bridge answered the owner's snooze (`snoozed` true) or unsnooze, so the row acks at its new section and the change reads
 * neither NEW nor CHANGED. #896: the answer carries no row. When the stream has already shown the new state the row acks now; else
 * the next frame that shows it acks.
 */
export function ackSnoozeAnswer(state: PickerState, key: SubjectKey, snoozed: boolean, deps: PickerStateDeps): PickerView {
  return deriveView({ ...state, ...settleSnoozeAcks(state.serverRows, state.acks, { ...state.awaitingSnooze, [key]: snoozed }, deps) })
}

/**
 * PICKER-62: records `key` as clicked, so a New row loses its dot and glow, and persists the set through `deps.storage`. Keys that
 * are no longer `annotations.new` are dropped from the stored set, which keeps it small.
 */
export function markNewClicked(state: PickerState, key: SubjectKey, deps: PickerStateDeps): PickerView {
  const inNew = new Set(state.serverRows.filter((r) => !r.hidden && r.annotations.new).map((r) => r.key))
  const next = new Set([...state.newClicked, key].filter((k) => inNew.has(k)))
  if (next.size === state.newClicked.size && [...next].every((k) => state.newClicked.has(k))) return deriveView(state)
  saveNewClicked(deps.storage, next)
  return deriveView({ ...state, newClicked: next })
}

/**
 * The New section's Clear button: every row now in the New list leaves it and counts as clicked, so it also loses its glow. A row
 * that turns new later still lists. Keys that are no longer `annotations.new` are dropped from both stored sets.
 */
export function clearNew(state: PickerState, deps: PickerStateDeps): PickerView {
  const inNew = new Set(state.serverRows.filter((r) => !r.hidden && r.annotations.new).map((r) => r.key))
  const cleared = new Set([...state.newCleared, ...inNew].filter((k) => inNew.has(k)))
  const clicked = new Set([...state.newClicked, ...inNew].filter((k) => inNew.has(k)))
  saveNewCleared(deps.storage, cleared)
  saveNewClicked(deps.storage, clicked)
  return deriveView({ ...state, newCleared: cleared, newClicked: clicked })
}

/** A title click (PICKER-12): expands `key`'s row, or collapses it back to none on a repeat click of the same row. Expanding counts as a click on a New row (PICKER-62). */
export function toggleExpand(state: PickerState, key: SubjectKey, deps: PickerStateDeps): PickerView {
  const expanding = state.expandedKey !== key
  const clicked = expanding ? markNewClicked(state, key, deps) : state
  return deriveView({ ...clicked, expandedKey: expanding ? key : null })
}

/** Persists `selection` and recomputes which row (if any) stays selected under the new filter. */
function applySelection(state: PickerState, selection: Selection, deps: PickerStateDeps): PickerView {
  saveSelection(deps.selectionStorage, selection)
  return withSelectedFallback(deriveView({ ...state, selection }))
}

/** Toggling the last remaining project off is a no-op (item 1, inline spec): at least one project stays selected. */
export function toggleProjectSelection(state: PickerState, project: string, deps: PickerStateDeps): PickerView {
  const view = deriveView(state)
  const next = toggle(state.selection, project, view.projects)
  if (effectiveProjects(next, view.projects).length === 0) return view
  return applySelection(state, next, deps)
}

/** The dropdown's "Clear" (PICKER-16): stores an explicit empty selection, which the page renders as its `empty` mode ("Pick a project"). */
export function clearProjectSelection(state: PickerState, deps: PickerStateDeps): PickerView {
  return applySelection(state, selectNone(), deps)
}

export function selectAllProjects(state: PickerState, deps: PickerStateDeps): PickerView {
  return applySelection(state, selectAll(), deps)
}

/** PICKER-8's "By state"/"By epic" toggle; a no-op re-derive when `value` already matches. */
export function setGroupByValue(state: PickerState, value: GroupBy, deps: PickerStateDeps): PickerView {
  if (state.groupBy === value) return deriveView(state)
  saveGroupBy(deps.selectionStorage, value)
  return withSelectedFallback(deriveView({ ...state, groupBy: value }))
}

/** #413: the header's Row log checkbox; persists `picker.rowLog` through `deps.selectionStorage`. */
export function setRowLogValue(state: PickerState, value: boolean, deps: PickerStateDeps): PickerView {
  saveRowLog(deps.selectionStorage, value)
  return deriveView({ ...state, rowLog: value })
}

/** docketship#2919: the column headers' drag, Alt+arrow keys and Reset; persists `picker.columnOrder` (a blank value for the default order). */
export function setColumnOrderValue(state: PickerState, value: Column[], deps: PickerStateDeps): PickerView {
  saveColumnOrder(deps.selectionStorage, value)
  return deriveView({ ...state, columnOrder: value })
}

/**
 * VIEWS-1: picks a built-in view (`null` is the Default layout). One epic with no epic chosen defaults to the selected row's epic,
 * scoped by project, whenever none is saved or the saved one is gone.
 */
export function setViewValue(state: PickerState, value: ViewId | null, deps: PickerStateDeps): PickerView {
  const current = deriveView(state)
  const selected = current.rows.find((r) => r.key === state.selectedKey)
  const known = state.viewEpic !== null && epicChoices(current.blocks).some((c) => c.key === state.viewEpic)
  const viewEpic =
    value === 'one-epic' && !known && selected !== undefined && epicKeyOf(selected) !== '' ? scopedEpic(selected.project, selected) : state.viewEpic
  saveView(deps.selectionStorage, value)
  saveViewEpic(deps.selectionStorage, viewEpic)
  return withSelectedFallback(deriveView({ ...state, view: value, viewEpic }))
}

/** VIEWS-1: the epic the One epic view shows. */
export function setViewEpicValue(state: PickerState, epic: string | null, deps: PickerStateDeps): PickerView {
  saveViewEpic(deps.selectionStorage, epic)
  return withSelectedFallback(deriveView({ ...state, viewEpic: epic }))
}

/** VIEWS-2 (#40): the parts of a state a saved view keeps. */
export interface ViewSnapshot {
  view: ViewId | null
  viewEpic: string | null
  groupBy: GroupBy
  sort: SortSpec | null
  filter: string
  /** docketship#5473: the Rows page's Needs me toggle and sort order, which `PickerState` does not hold. Absent in a view saved before. */
  needsMe?: boolean
  oldestFirst?: boolean
}

export function snapshotView(state: PickerState): ViewSnapshot {
  return { view: state.view, viewEpic: state.viewEpic, groupBy: state.groupBy, sort: state.sort, filter: state.filter }
}

/** VIEWS-2 (#40): restores a saved view's parts; the view, epic and group-by persist the way a hand-picked one does. */
export function applySavedView(state: PickerState, saved: ViewSnapshot, deps: PickerStateDeps): PickerView {
  saveView(deps.selectionStorage, saved.view)
  saveViewEpic(deps.selectionStorage, saved.viewEpic)
  saveGroupBy(deps.selectionStorage, saved.groupBy)
  return withSelectedFallback(deriveView({ ...state, view: saved.view, viewEpic: saved.viewEpic, groupBy: saved.groupBy, sort: saved.sort, filter: saved.filter }))
}

/** docketship#5458: the URL filter chip was dismissed; the rows stop narrowing to the `?need=` and `?repo=` the page loaded with. */
export function clearUrlFilterValue(state: PickerState, _deps: PickerStateDeps): PickerView {
  return withSelectedFallback(deriveView({ ...state, urlFilter: null }))
}

/** docketship#5467: the address changed to another `?need=` and `?repo=` while the page stayed open; the rows narrow to it (every project, as a deep link opens) or, for null, list in full again. */
export function setUrlFilterValue(state: PickerState, urlFilter: RowUrlFilter | null, _deps: PickerStateDeps): PickerView {
  return withSelectedFallback(deriveView({ ...state, urlFilter, ...(urlFilter === null ? {} : { selection: selectAll() }) }))
}

/** A click on a sortable column header (PICKER-49): see `nextSort` for the click cycle. */
export function toggleSortKey(state: PickerState, key: SortKey, _deps: PickerStateDeps): PickerView {
  return withSelectedFallback(deriveView({ ...state, sort: nextSort(state.sort, key) }))
}

/** The filter input changed (PICKER-49). */
export function setFilterText(state: PickerState, filter: string, _deps: PickerStateDeps): PickerView {
  return withSelectedFallback(deriveView({ ...state, filter }))
}

export function showErrorMessage(state: PickerState, message: string | null, _deps: PickerStateDeps): PickerView {
  return deriveView({ ...state, error: message })
}



