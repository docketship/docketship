import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { browserNow } from '../adapters/browser.js'
import type { ActionOp, SubjectKey } from '../core/model.js'
import type { PageRow, PageRowsPayload } from '../core/page-rows-types.js'
import { openThreadLink } from './open-thread.js'
import type { AckStorage } from './ack-store.js'
import { loadStartEnvironment, saveStartEnvironment, type StartEnvironments } from './environment-pref.js'
import { LAUNCH_OPS } from './launch-environment.js'
import type { StartAttempts } from './start-attempts.js'
import { createReloadGate, pageIsBusy, type LiveReload, type ReloadGate } from './live-reload.js'
import { reportSettledActions } from './row-log-signal.js'
import {
  ackSnoozeAnswer,
  applyDiff,
  applyPrefs,
  applySeen,
  applySavedView,
  applySnapshot,
  clearProjectSelection,
  createPickerState,
  defaultStorage,
  markNewClicked,
  clearNew as clearNewState,
  beginAct,
  clearDone,
  finishAct,
  selectAllProjects,
  selectRow,
  setFilterText,
  setGroupByValue,
  setRowLogValue,
  setColumnOrderValue,
  setViewEpicValue,
  setViewValue,
  clearUrlFilterValue,
  setUrlFilterValue,
  holdsRepeat,
  isUnansweredBanner,
  showErrorMessage,
  toggleExpand as toggleExpandState,
  toggleProjectSelection,
  toggleSortKey,
  type ActArgs,
  type PageApi,
  type PickerStateDeps,
  type RowAct,
  type PickerView,
  type RowsEvent,
  type StreamStatus,
  type ViewSnapshot,
} from './page-state.js'
import type { Storage as SelectionStorage } from './project-select.js'
import {
  clearModelSelection,
  loadAuto,
  loadModelSelection,
  loadRuntimeMode,
  saveAuto,
  saveModelSelection,
  saveRuntimeMode,
  type ModelSelection,
  type ProviderInstance,
  type ProvidersPayload,
  type RuntimeMode,
} from './provider-pref.js'
import { ACTION_SPEC, isLaunchOp } from '../core/action-spec.js'
import { matchesJamesPr } from '../core/present.js'
import { ACTION_UI } from './action-ui.js'
import { actionFor, keyAction, type SortKey } from './rows-model.js'
import { isSnoozableDate, SNOOZE_KEYS, snoozeUntil, snoozeUntilDate, tomorrowDate, type SnoozeChoice } from './snooze-until.js'
import type { ViewId } from './view-ids.js'
import type { Column } from './layout.js'
import type { GroupBy } from './view-pref.js'

import { errorMessage } from '../util/errors.js'
import type { RowUrlFilter } from './row-url-filter.js'
import { logEvent } from './picker-log.js'
import { UNDO_MS, UNDO_OPS, useUndoable, type Undoable } from './use-undoable.js'
import { createRowChurnTracker, rowKeysFields } from './row-churn.js'

/** Which banner `text` is, for the event log. */
const bannerKind = (text: string): 'unanswered' | 'error' => (isUnansweredBanner(text) ? 'unanswered' : 'error')

interface SnoozeMenuState {
  key: SubjectKey
  picking: boolean
}

export interface UsePickerPageOptions {
  /** LIVE-RELOAD (#79): reload when the stream names another build, once no input has focus, no popover is open and no action is in flight. Absent: never reloads. */
  liveReload?: LiveReload
  now?: () => string
  storage?: AckStorage
  selectionStorage?: SelectionStorage
  /** #2113: the first rows read failed (`refused`: the hub answered 401 or 403). The page starts on that connection state with no rows, until a snapshot arrives. */
  firstLoadFailure?: 'refused' | 'reconnecting'
  /** docketship#5472: `initial` is the payload cache's copy, not a live read. `UsePickerPage.synced` stays false until a snapshot, a refresh or a sync read lands. */
  cached?: boolean
  /** docketship#3075: the need and repo the page URL named; only the rows that match show. */
  urlFilter?: RowUrlFilter | null
  /** How long a Close or Close PR press waits for an Undo. Default `UNDO_MS`; a test passes a short one. */
  undoMs?: number
  /** Default true. The arrow, Enter, S, digit and R keys act on the selected row. A v2 page draws no selection, so it turns the key layer off and neither listener is registered. */
  keyboard?: boolean
}

/** What a press came to: accepted, or the text of why not. */
export type ActResult = { ok: true } | { ok: false; message: string }

interface ActOptions {
  inline?: boolean
}

/** What the component tree reads and calls; wraps `page-state.ts` (no DOM/React there) and the `PageApi`. */
export interface UsePickerPage {
  view: PickerView
  select(row: PageRow): void
  /** PICKER-12: opens or closes `key`'s title panel; a repeat call on the same key closes it. */
  toggleExpand(key: SubjectKey): void
  /** Empties the New list; its rows stay in their own sections. */
  clearNew(): void
  toggleProject(project: string): void
  selectAllProjects(): void
  clearProjects(): void
  setGroupBy(value: GroupBy): void
  /** #413: the header's Row log checkbox. */
  setRowLog(value: boolean): void
  /** docketship#2919: the column headers' drag, Alt+arrow keys and Reset. */
  setColumnOrder(value: Column[]): void
  /** Why this bridge may be behind develop (`GET /api/system/updater`, polled every minute), or null. */
  updaterProblem: string | null
  /** VIEWS-1: picks a built-in view; `null` is the Default layout. */
  setViewChoice(value: ViewId | null): void
  /** VIEWS-1: picks the epic the One epic view shows. */
  setViewEpic(epic: string | null): void
  /** PICKER-49: a click on the id, age or state column header. */
  toggleSort(key: SortKey): void
  /** PICKER-49: the filter input's text. */
  setFilter(text: string): void
  /** VIEWS-2 (#40): applies a saved view's view, epic, group-by, sort and filter at once. */
  applySaved(snapshot: ViewSnapshot): void
  /** Asks the hub to read again and reloads the rows. Rejects with the failure when the rows read fails, so a button can say so; the keyboard's R shows it in the banner. */
  refresh(): Promise<void>
  /** docketship#5458: drops the `?need=` and `?repo=` the page loaded with; every row is listed again. */
  clearUrlFilter(): void
  /** docketship#5467: narrows the rows to the `?need=` and `?repo=` a later address names, or lists them all for null. */
  setUrlFilter(next: RowUrlFilter | null): void
  /**
   * The one button handler: posts `op` for `row`. A launch op also sends the saved model and runtime. The response row replaces the
   * row in state; a refusal shows its text in `view.error`. Resolves true once the bridge accepted the action, false after a refusal
   * or a failed request, and false at once when a request for this row is already open.
   */
  act(row: PageRow, op: ActionOp, args?: ActArgs): Promise<boolean>
  /** docketship#5458: `act` with the reason it failed. `inline: true` means the caller shows a failure itself (an expand-panel box), so the press raises no banner and leaves no failed note on the row. */
  actWithResult(row: PageRow, op: ActionOp, args?: ActArgs, options?: ActOptions): Promise<ActResult>
  /** The Close or Close PR press waiting for an Undo (its status line reads "Closing <ref> in 5s · Undo"), or `cancelled` after Undo. */
  undo: Undoable
  /** Keys of the rows whose own request is open; a row shows a spinner while its key is here. */
  inFlight: ReadonlySet<SubjectKey>
  /** What each pressed row is doing or just did (reqts/row-actions-ux.md §3). */
  acts: PickerView['acts']
  /** PICKER-55: the row whose snooze popover is open (`picking`: its date input is showing), or `null`. */
  snoozeMenu: SnoozeMenuState | null
  openSnoozeMenu(key: SubjectKey): void
  closeSnoozeMenu(): void
  /** PICKER-55: choice 4 (Pick a date...) reveals the date input in the open popover. */
  pickSnoozeDate(): void
  /** PICKER-55: closes the popover and posts `snooze` with `until` (an ISO string with offset, or `null` for "until it changes"). */
  snooze(row: PageRow, until: string | null): Promise<boolean>
  /** PICKER-55: choices 1, 2, 3 and 5, resolved against the page clock. */
  snoozeChoice(row: PageRow, choice: SnoozeChoice): Promise<boolean>
  /** PICKER-55: choice 4's date input value (`yyyy-mm-dd`), snoozed until 09:00 local that day. */
  snoozeDate(row: PageRow, yyyyMmDd: string): Promise<boolean>
  /** PICKER-41: what the last launch or merge did, naming the row; `null` before one resolves, after `dismissNotice`, and while the next action is in flight. */
  notice: string | null
  dismissNotice(): void
  /** Clears `view.error`, the toast's close button (the next successful action also clears it). */
  dismissError(): void
  /** PICKER-14: the provider catalog and valid runtime modes, once `GET /api/limits/providers` resolves. */
  providers: ProviderInstance[]
  runtimeModes: readonly RuntimeMode[]
  /** The header dropdown/toggle's current choice; `null` until `GET /api/limits/providers` resolves. */
  modelSelection: ModelSelection | null
  /** #96: true once `GET /api/limits/providers` resolved; `modelSelection` is `null` afterwards when nothing is saved and the repo policy applies. */
  providersLoaded: boolean
  /** #96: per-project Start model from the repo policy (`GET /api/limits/providers`'s `policyModels`). */
  policyModels: NonNullable<ProvidersPayload['policyModels']>
  runtimeMode: RuntimeMode | null
  /** #804: true when Auto is the saved choice; `modelSelection` is `null` then. */
  autoModel: boolean
  /** #804: what Auto picks per tier (`GET /api/limits/providers`'s `auto`). */
  auto: ProvidersPayload['auto']
  setAutoModel(): void
  /** #96: `null` is "Repo policy": it clears the saved choice. */
  setModelSelection(value: ModelSelection | null): void
  setRuntimeMode(value: RuntimeMode): void
  /** ENV-4 (#744): the Start dropdown's options and per-repo choice; `null` while the bridge lists fewer than two environments. */
  startEnvironments: StartEnvironments | null
  /** docketship#4105: what an expanded story row needs to list Start N attempts; `null` until the catalog and its auto-model table load, and on a page whose hub cannot read the budget room. */
  startAttempts: StartAttempts | null
  /** #896: whether the rows stream is open, and when the page last heard it. */
  connection: StreamStatus
  /** #2113: false while the page holds no rows because the first read failed; true once a snapshot or a refresh has loaded them. */
  rowsLoaded: boolean
  /** docketship#5472: false while the rows on screen are the payload cache's copy and no live read has landed; true from a snapshot, a refresh or a sync read on. */
  synced: boolean
}

/** The address a Discuss answer carries. docketship#5184: a Discuss on a row with a live thread launches nothing, so the page opens that thread itself. */
function discussedThreadOf(op: ActionOp, result: unknown): string | null {
  if (op !== 'discuss' || typeof result !== 'object' || result === null || !('threadUrl' in result)) return null
  return typeof result.threadUrl === 'string' && result.threadUrl !== '' ? result.threadUrl : null
}

/** What a launch op's `result` says about its thread: whether one already existed, and whether T3 was told to show it. */
function threadOutcome(result: unknown): { existing: boolean; opened: boolean } | null {
  if (typeof result !== 'object' || result === null || !('threadId' in result) || typeof result.threadId !== 'string') return null
  return { existing: 'existing' in result && result.existing === true, opened: 'opened' in result && result.opened === true }
}

/** #574: the launch ops whose thread comes forward in T3; every other launch runs in the background. */
const FOCUSING_OPS: ReadonlySet<ActionOp> = new Set<ActionOp>(['answer', 'thread-on-this'])

/** The notice for a resolved op, or null when the op needs none. */
/** How long `Done: <Label>` stays on a foreground op's row. */
const DONE_SHOWN_MS = 5_000

/** A Start, Start new or Retry the bridge queued because `running` threads already held the cap (docketship#537). */
function queuedOutcome(result: unknown): { running: number | null } | null {
  if (typeof result !== 'object' || result === null || !('queued' in result) || result.queued !== true) return null
  return 'running' in result && typeof result.running === 'number' ? { running: result.running } : { running: null }
}

function noticeFor(op: ActionOp, title: string, result: unknown): string | null {
  if (op === 'merge' || op === 'merge-now') {
    const updating = typeof result === 'object' && result !== null && 'updating' in result && result.updating === true
    return updating ? `Updating the branch of "${title}"; it merges when its checks pass` : `Merged "${title}"`
  }
  const queued = queuedOutcome(result)
  if (queued !== null) return queued.running === null ? `Queued "${title}"` : `Queued "${title}" (${queued.running} running)`
  const outcome = threadOutcome(result)
  if (outcome === null) return null
  if (op === 'start' || op === 'start-now' || op === 'start-new' || op === 'retry') return outcome.existing ? `A thread already exists for "${title}"` : `Started "${title}"`
  const noun = ACTION_UI[op].threadNoun
  if (noun === undefined) return null
  const [article, name] = noun
  // #574: only Answer and Thread on this bring their thread forward, so only they report whether T3 opened it.
  if (!FOCUSING_OPS.has(op)) return outcome.existing ? `${article === 'a' ? 'A' : 'An'} ${name} already exists for "${title}"` : `Started ${article} ${name} for "${title}"`
  if (!outcome.existing) return `Opened ${article} ${name} for "${title}"`
  return outcome.opened ? `Opened the existing ${name} for "${title}"` : `${article === 'a' ? 'A' : 'An'} ${name} already exists for "${title}"; T3 could not open it`
}

/**
 * SSE connect/disconnect on mount/unmount and the `keydown` handler, both here rather than in `page-state.ts` since they are
 * DOM/React-lifecycle concerns, not pure page state.
 */
export function usePickerPage(initial: PageRowsPayload, pageApi: PageApi, options: UsePickerPageOptions = {}): UsePickerPage {
  // #413: every row action reports its row when it settles, so an open row's log refetches.
  const api = useMemo(() => reportSettledActions(pageApi), [pageApi])
  const depsRef = useRef<PickerStateDeps | undefined>(undefined)
  depsRef.current ??= {
    storage: options.storage ?? defaultStorage(),
    cacheStorage: defaultStorage(),
    selectionStorage: options.selectionStorage ?? defaultStorage(),
    now: options.now ?? (() => new Date(browserNow()).toISOString()),
  }
  const deps = depsRef.current

  const [view, setView] = useState<PickerView>(() => createPickerState(initial, deps, options.urlFilter ?? null))
  const [connection, setConnection] = useState<StreamStatus>({ state: options.firstLoadFailure ?? 'live', heardAt: null })
  const [rowsLoaded, setRowsLoaded] = useState(options.firstLoadFailure === undefined)
  const [synced, setSynced] = useState(options.cached !== true)
  const [updaterProblem, setUpdaterProblem] = useState<string | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view

  // PICKER-14 (claude-conductor (retired) picker-page-design.md "Provider and approval pickers"): one global choice for the whole page rather than one per
  // project, so a launch on any row sends the same pick and never waits on a second fetch. Its default comes from the first
  // selected project's config (`GET /api/limits/providers?project=`), fetched once.
  const [providersPayload, setProvidersPayload] = useState<ProvidersPayload | null>(null)
  const [modelSelection, setModelSelectionState] = useState<ModelSelection | null>(null)
  const [autoModel, setAutoModelState] = useState(false)
  const [runtimeMode, setRuntimeModeState] = useState<RuntimeMode | null>(null)
  const fetchedProviderProject = useRef<string | null>(null)
  const firstProject = view.blocks[0]?.project
  const providerProject = firstProject === undefined || firstProject === '' ? null : firstProject

  useEffect(() => {
    if (providerProject === null || fetchedProviderProject.current === providerProject) return
    fetchedProviderProject.current = providerProject
    api.loadProviders(providerProject).then(
      (payload) => {
        setProvidersPayload(payload)
        setModelSelectionState(loadModelSelection(deps.selectionStorage, payload))
        setAutoModelState(loadAuto(deps.selectionStorage, payload))
        setRuntimeModeState(loadRuntimeMode(deps.selectionStorage, payload))
      },
      () => {
        // No default to fall back to when the fetch itself fails: the dropdowns stay hidden and a launch sends no override
        // (the bridge falls back to config).
        fetchedProviderProject.current = null
      },
    )
  }, [api, providerProject, deps])

  // PICKER-54: a one-time reconcile against the bridge's own copy of every preference. The locally-seeded storage already painted
  // the initial view, so a rejected fetch leaves that local state as-is.
  const [prefsLoaded, setPrefsLoaded] = useState(false)
  useEffect(() => {
    api.loadPrefs().then(
      (prefs) => {
        setView((v) => applyPrefs(v, deps.storage, deps.selectionStorage, prefs, deps))
        setPrefsLoaded(true)
      },
      () => console.warn('picker: failed to load preferences from the bridge'),
    )
  }, [api, deps])
  // #896: the acks and New markers are the viewer's record on the bridge. It is read on mount, when the tab regains focus and on each
  // stream snapshot, so another tab's acks appear here. A read in flight absorbs the triggers that arrive meanwhile.
  const seenReading = useRef(false)
  const refreshSeen = useCallback(() => {
    if (api.loadSeen === undefined || seenReading.current) return
    seenReading.current = true
    const done = (): void => {
      seenReading.current = false
    }
    api.loadSeen().then(
      (snapshot) => setView((v) => applySeen(v, deps.storage, snapshot)),
      () => console.warn('picker: failed to load acks from the bridge'),
    ).then(done, done)
  }, [api, deps])
  useEffect(() => {
    refreshSeen()
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshSeen()
    }
    window.addEventListener('focus', refreshSeen)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', refreshSeen)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshSeen])
  // #96: the saved model decides whether a launch sends one, so a bridge pref that lands after the providers fetch reloads it.
  useEffect(() => {
    if (prefsLoaded && providersPayload !== null) {
      setModelSelectionState(loadModelSelection(deps.selectionStorage, providersPayload))
      setAutoModelState(loadAuto(deps.selectionStorage, providersPayload))
    }
  }, [prefsLoaded, providersPayload, deps])

  const setModelSelection = useCallback(
    (value: ModelSelection | null) => {
      if (value === null) clearModelSelection(deps.selectionStorage)
      else saveModelSelection(deps.selectionStorage, value)
      setModelSelectionState(value)
      setAutoModelState(false)
    },
    [deps],
  )
  const setAutoModel = useCallback(() => {
    saveAuto(deps.selectionStorage)
    setModelSelectionState(null)
    setAutoModelState(true)
  }, [deps])
  const setRuntimeMode = useCallback(
    (value: RuntimeMode) => {
      saveRuntimeMode(deps.selectionStorage, value)
      setRuntimeModeState(value)
    },
    [deps],
  )

  // #145: every launch op sends the saved choice: only non-null values, and no args at all while both are `null` and the caller gave none.
  const withLaunchOverrides = useCallback(
    (args: ActArgs | undefined): ActArgs | undefined => {
      if (modelSelection === null && runtimeMode === null && !autoModel) return args
      return {
        ...args,
        ...(autoModel ? { modelMode: 'auto' } : {}),
        ...(modelSelection === null ? {} : { modelSelection }),
        ...(runtimeMode === null ? {} : { runtimeMode }),
      }
    },
    [modelSelection, autoModel, runtimeMode],
  )

  // ENV-4 (#744): the Start dropdown shows only when the bridge lists a second environment. The last choice per repo lives in the selection
  // storage (the bridge's prefs.json in the real page); `choiceTick` re-renders after a save, `prefsLoaded` after the bridge's copy lands.
  const [choiceTick, setChoiceTick] = useState(0)
  const environmentOptions = providersPayload?.environments
  const startEnvironments = useMemo<StartEnvironments | null>(() => {
    if (environmentOptions === undefined || environmentOptions.length < 2) return null
    return {
      options: environmentOptions,
      choiceFor: (repo) => loadStartEnvironment(deps.selectionStorage, repo, environmentOptions),
      choose: (repo, environmentId) => {
        saveStartEnvironment(deps.selectionStorage, repo, environmentId)
        setChoiceTick((n) => n + 1)
      },
    }
    // `choiceTick` and `prefsLoaded` are not read here: a new identity makes the rows re-read the storage.
  }, [environmentOptions, deps, choiceTick, prefsLoaded])

  // docketship#4105: Start N attempts needs the hub's budget read, the T3 catalog and the auto-model table the fill comes from.
  const attemptRoom = api.attemptRoom
  const startAttempts = useMemo<StartAttempts | null>(() => {
    if (attemptRoom === undefined || providersPayload === null || providersPayload.auto === undefined) return null
    return { room: (row) => attemptRoom.call(api, row.key), providers: providersPayload.providers, auto: providersPayload.auto }
  }, [api, attemptRoom, providersPayload])

  const rowChurn = useRef(createRowChurnTracker(browserNow)).current

  const applyEvent = useCallback(
    (event: RowsEvent) => {
      const held = new Set(viewRef.current.serverRows.map((r) => r.key))
      if (event.type === 'snapshot') logEvent('rows-applied', { kind: 'snapshot', count: event.payload.rows.length, added: event.payload.rows.filter((r) => !held.has(r.key)).length, removed: held.size - event.payload.rows.filter((r) => held.has(r.key)).length })
      else {
        const changedKeys = event.diff.upsert.filter((r) => held.has(r.key)).map((r) => r.key)
        logEvent('rows-applied', { kind: 'diff', added: event.diff.upsert.filter((r) => !held.has(r.key)).length, changed: changedKeys.length, removed: event.diff.remove.length, ...rowKeysFields([...event.diff.upsert.map((r) => r.key), ...event.diff.remove]) })
        for (const churn of rowChurn.note(changedKeys)) logEvent('row-churn', { ...churn })
      }
      setView((v) => (event.type === 'snapshot' ? applySnapshot(v, event.payload, deps) : applyDiff(v, event.diff, deps)))
      if (event.type === 'snapshot') {
        setRowsLoaded(true)
        setSynced(true)
        refreshSeen()
      }
    },
    [deps, refreshSeen, rowChurn],
  )

  // Each pure `page-state.ts` transition `(view, ...args, deps)` becomes a stable `(...args)` callback over `setView`, bound once.
  // PICKER-62: `markClicked` is acting on a New row, which counts as clicking it, like expanding it.
  const {
    select,
    toggleExpand,
    markClicked,
    clearNew,
    toggleProject,
    selectAllProjects: selectAll,
    clearProjects,
    setGroupBy,
    setRowLog,
    setColumnOrder,
    setViewChoice,
    setViewEpic,
    clearUrlFilter,
    setUrlFilter,
    toggleSort,
    setFilter,
    applySaved,
    dismissError,
  } = useMemo(() => {
    // A handler such as `onClick={clearNew}` passes its event, which the transition must not see in place of `deps`, so only the
    // transition's own arguments (its arity less `view` and `deps`) go through.
    const bind =
      <A extends unknown[]>(transition: (v: PickerView, ...rest: [...A, PickerStateDeps]) => PickerView) =>
      (...args: A) =>
        setView((v) => transition(v, ...(args.slice(0, transition.length - 2) as A), deps))
    const showError = bind(showErrorMessage)
    return {
      select: bind(selectRow),
      toggleExpand: bind(toggleExpandState),
      markClicked: bind(markNewClicked),
      clearNew: bind(clearNewState),
      toggleProject: bind(toggleProjectSelection),
      selectAllProjects: bind(selectAllProjects),
      clearProjects: bind(clearProjectSelection),
      setGroupBy: bind(setGroupByValue),
      setRowLog: bind(setRowLogValue),
      setColumnOrder: bind(setColumnOrderValue),
      setViewChoice: bind(setViewValue),
      setViewEpic: bind(setViewEpicValue),
      clearUrlFilter: bind(clearUrlFilterValue),
      setUrlFilter: bind(setUrlFilterValue),
      toggleSort: bind(toggleSortKey),
      setFilter: bind(setFilterText),
      applySaved: bind(applySavedView),
      dismissError: () => showError(null),
    }
  }, [deps])
  // PICKER-61: ask the bridge to re-fetch GitHub first; a failed ask must not stop the reload (Refresh is never worse than before).
  // docketship#5458: a failed rows read rejects, so the Refresh button reads the failure and never `Refreshed`.
  const refresh = useCallback(async (): Promise<void> => {
    await api.refresh().catch(() => undefined)
    const payload = await api.loadRows()
    setView((v) => applySnapshot(v, payload, deps))
    setRowsLoaded(true)
    setSynced(true)
    setView((v) => showErrorMessage(v, null, deps))
  }, [api, deps])
  // docketship#5458: a confirmed press re-reads the rows before its row says Done, so `serverRows` and the payload cache hold what the hub holds after the press. A failed read is not the press's failure: the stream still delivers the row.
  const syncRows = useCallback(async (): Promise<void> => {
    try {
      const payload = await api.loadRows()
      setView((v) => applySnapshot(v, payload, deps))
      setRowsLoaded(true)
      setSynced(true)
    } catch (e) {
      logEvent('rows-sync-failed', { text: errorMessage(e) })
    }
  }, [api, deps])

  const [notice, setNotice] = useState<string | null>(null)

  // The rows with a request open. Mirrored in a ref because a click must check-and-set synchronously: two clicks on one row in the
  // same tick (a mouse click, then the Enter shortcut before the spinner renders) must send one request.
  const inFlightRef = useRef<Set<SubjectKey>>(new Set())
  const [inFlight, setInFlight] = useState<ReadonlySet<SubjectKey>>(new Set())
  const publishInFlight = useCallback(() => setInFlight(new Set(inFlightRef.current)), [])

  // Close and Close PR wait for an Undo before they reach `actNow`; leaving the page commits the held press.
  const undo = useUndoable(options.undoMs ?? UNDO_MS)
  const keyboardEnabled = options.keyboard ?? true
  const undoPendingRef = useRef(false)
  undoPendingRef.current = undo.pending !== null
  const actNow = useCallback(
    async (row: PageRow, op: ActionOp, args?: ActArgs, options: ActOptions = {}): Promise<ActResult> => {
      if (inFlightRef.current.has(row.key)) {
        logEvent('press-held', { op, key: row.key, reason: 'in-flight' })
        return { ok: false, message: 'This row already has a press open' }
      }
      // error c174acd7: the row still reads Ready for seconds after a Start was accepted; a second press would be refused as busy.
      if (holdsRepeat(view.acts[row.key], op, row, deps.now())) {
        logEvent('press-held', { op, key: row.key, reason: 'repeat' })
        return { ok: false, message: 'That press was just accepted and the row has not moved yet' }
      }
      inFlightRef.current.add(row.key)
      publishInFlight()
      markClicked(row.key)
      setNotice(null)
      // reqts/row-actions-ux.md §3: a launch hands off at once (the row reads Running), anything else holds the row in place.
      const jamesApprove = op === 'approve' && row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'waiting-on' && row.state.work.ending.wait.kind === 'james'
      const pattern = !jamesApprove && ACTION_SPEC[op].pending === 'background' ? 'background' : 'foreground'
      setView((v) => beginAct(v, row, op, pattern, deps.now()))
      let outcome: RowAct | null = null
      // docketship#5458: a failure the caller shows itself raises no banner and leaves no failed note on the row.
      const fail = (message: string): ActResult => {
        if (options.inline !== true) {
          outcome = { phase: 'failed', op, text: message }
          setView((v) => showErrorMessage(v, message, deps))
        }
        return { ok: false, message }
      }
      try {
        // #363: Merge sends the head the row showed, so `gh pr merge` merges that head and nothing newer.
        const ending = row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'waiting-on' && row.state.work.ending.wait.kind === 'james' ? row.state.work.ending : null
        const candidates = op === 'merge' && row.kind === 'story' && ending !== null ? view.serverRows.filter((r) => r.kind === 'pr' && r.closes.some((ref) => `story:${ref}`.toLowerCase() === row.key.toLowerCase()) && matchesJamesPr(ending.text, { repo: r.repo, number: r.number })) : []
        const shownSha = row.headSha ?? (candidates.length === 1 ? candidates[0]?.headSha : null)
        const withHead = (op === 'merge' || op === 'merge-now') && shownSha != null ? { ...args, headSha: shownSha } : args
        // #3194: a PR row's Merge names the state its card showed, so a hold that appeared after the render is refused instead of passing as the review.
        const sent = (op === 'merge' || op === 'merge-now') && row.kind === 'pr' ? { ...withHead, shownState: row.state.facts.kind } : withHead
        const launching = LAUNCH_OPS.has(op) && startEnvironments !== null ? { ...sent, environmentId: startEnvironments.choiceFor(row.repo) } : sent
        const response = await api.act(row.key, op, isLaunchOp(op) && !jamesApprove ? withLaunchOverrides(launching) : launching)
        if (!response.ok && response.unanswered) {
          // The bridge never answered, so the press may still land: a note on the row (and a banner once several pile up), not a failure.
          outcome = { phase: 'unconfirmed', op, pattern, from: row.presentation.section }
          return { ok: false, message: response.message }
        }
        if (!response.ok && response.stale !== undefined) {
          // The row moved on before the press landed: the hub's row replaces ours and a quiet notice names what it reads now; no error banner.
          const fresh = response.stale.row
          logEvent('press-stale', { op, key: row.key, label: fresh?.presentation.label ?? null })
          // A row the hub no longer lists (a merged PR, a closed issue) leaves the page, so its card cannot be pressed into the same 404 again.
          setView((v) => applyDiff(v, fresh === null ? { upsert: [], remove: [row.key], health: v.health } : { upsert: [fresh], remove: [], health: v.health }, deps))
          const moved = fresh === null ? `${row.title} is no longer listed` : `${fresh.kind === 'pr' ? `PR #${fresh.number}` : fresh.title} now reads ${fresh.presentation.label}`
          setNotice(moved)
          return { ok: false, message: moved }
        }
        if (!response.ok) return fail(response.message)
        const discussed = discussedThreadOf(op, response.result)
        if (discussed !== null) openThreadLink(discussed)
        // docketship#5458: the rows the hub holds after a foreground press are on the page and in the cache before the row says Done.
        if (pattern === 'foreground' && ACTION_SPEC[op].pending !== 'link') await syncRows()
        if (pattern === 'foreground' && ACTION_SPEC[op].pending !== 'link') outcome = { phase: 'done', op }
        // Nothing launched for an opened thread, so the row holds no launch and Discuss stays pressable.
        if (pattern === 'background') outcome = discussed === null ? { phase: 'launched', op, from: row.presentation.section, at: deps.now() } : { phase: 'done', op }
        setView((v) => showErrorMessage(v, null, deps))
        // PICKER-55: the row acks its own snooze or unsnooze, so only a snooze that wakes later (or someone else's change) reads CHANGED.
        if (op === 'snooze' || op === 'unsnooze') setView((v) => ackSnoozeAnswer(v, row.key, op === 'snooze', deps))
        setNotice(discussed === null ? noticeFor(op, row.title, response.result) : `Opened the thread for "${row.title}"`)
        return { ok: true }
      } catch (e) {
        return fail(errorMessage(e))
      } finally {
        inFlightRef.current.delete(row.key)
        publishInFlight()
        logEvent('press-outcome', { op, key: row.key, phase: outcome?.phase ?? null })
        setView((v) => finishAct(v, row.key, outcome))
        if (outcome?.phase === 'done') window.setTimeout(() => setView((v) => clearDone(v, row.key)), DONE_SHOWN_MS)
      }
    },
    [api, deps, markClicked, publishInFlight, startEnvironments, syncRows, withLaunchOverrides, view.serverRows, view.acts],
  )

  /** The one button handler: Close and Close PR hold for the undo window (the row's buttons are disabled meanwhile), every other op goes straight to `actNow`. */
  const actWithResult = useCallback(
    (row: PageRow, op: ActionOp, args?: ActArgs, options?: ActOptions): Promise<ActResult> => {
      if (!UNDO_OPS.has(op)) return actNow(row, op, args, options)
      if (undo.pending?.id === row.key) return Promise.resolve({ ok: false, message: 'This row already has a close waiting for Undo' })
      return new Promise<ActResult>((resolve) => {
        undo.start({ id: row.key, label: `Closing ${row.key.slice(row.key.indexOf(':') + 1)}`, restored: `Restored ${row.key.slice(row.key.indexOf(':') + 1)}`, commit: () => void actNow(row, op, args, options).then(resolve), cancel: () => resolve({ ok: false, message: 'Cancelled' }) })
      })
    },
    [actNow, undo],
  )
  const act = useCallback((row: PageRow, op: ActionOp, args?: ActArgs): Promise<boolean> => actWithResult(row, op, args).then((result) => result.ok), [actWithResult])
  const inFlightWithHeld = useMemo<ReadonlySet<SubjectKey>>(() => (undo.pending === null ? inFlight : new Set([...inFlight, undo.pending.id])), [inFlight, undo.pending])

  // PICKER-55: one popover open at a time.
  const [snoozeMenu, setSnoozeMenu] = useState<SnoozeMenuState | null>(null)
  const snoozeMenuRef = useRef(snoozeMenu)
  snoozeMenuRef.current = snoozeMenu
  // These close over state setters only, so they are bound once.
  const { dismissNotice, openSnoozeMenu, closeSnoozeMenu, pickSnoozeDate } = useMemo(
    () => ({
      dismissNotice: () => setNotice(null),
      openSnoozeMenu: (key: SubjectKey) => setSnoozeMenu({ key, picking: false }),
      closeSnoozeMenu: () => setSnoozeMenu(null),
      pickSnoozeDate: () => setSnoozeMenu((m) => (m === null ? m : { ...m, picking: true })),
    }),
    [],
  )
  const snooze = useCallback(
    (row: PageRow, until: string | null) => {
      setSnoozeMenu(null)
      return act(row, 'snooze', { until })
    },
    [act],
  )
  const snoozeChoice = useCallback((row: PageRow, choice: SnoozeChoice) => snooze(row, snoozeUntil(choice, new Date(deps.now()))), [deps, snooze])
  const snoozeDate = useCallback(
    (row: PageRow, yyyyMmDd: string) =>
      isSnoozableDate(yyyyMmDd, tomorrowDate(new Date(deps.now()))) ? snooze(row, snoozeUntilDate(yyyyMmDd)) : Promise.resolve(false),
    [deps, snooze],
  )

  // The popover belongs to one row: close it when that row leaves the page or stops offering Snooze (a push changed it), or when the selection moves on.
  const menuSelectedRef = useRef(view.selectedKey)
  useEffect(() => {
    const moved = menuSelectedRef.current !== view.selectedKey
    menuSelectedRef.current = view.selectedKey
    setSnoozeMenu((m) => {
      if (m === null) return m
      const row = view.rows.find((r) => r.key === m.key)
      return row === undefined || actionFor(row, 'snooze') === undefined || moved ? null : m
    })
  }, [view.rows, view.selectedKey])

  // LIVE-RELOAD (#79): the gate defers a reload past anything in progress; the effects below re-ask it when that can have cleared.
  const reloadGateRef = useRef<ReloadGate | undefined>(undefined)
  if (options.liveReload !== undefined) {
    reloadGateRef.current ??= createReloadGate({
      loadedBuildId: options.liveReload.loadedBuildId,
      busy: () => inFlightRef.current.size > 0 || undoPendingRef.current || snoozeMenuRef.current !== null || pageIsBusy(document),
      reload: () => {
        logEvent('build-reload', { loaded: options.liveReload?.loadedBuildId ?? null })
        options.liveReload?.reload()
      },
    })
  }
  // The banner at the top of the page: logged when its text appears or goes, with which banner it is.
  const bannerRef = useRef<string | null>(null)
  useEffect(() => {
    const text = view.error
    if (text === bannerRef.current) return
    if (bannerRef.current !== null) logEvent('banner-cleared', { banner: bannerKind(bannerRef.current) })
    if (text !== null) logEvent('banner-shown', { banner: bannerKind(text), text })
    bannerRef.current = text
  }, [view.error])
  useEffect(() => {
    const unsubscribe = api.connectRows(applyEvent, (buildId) => {
      logEvent('build-seen', { build: buildId, loaded: options.liveReload?.loadedBuildId ?? null })
      reloadGateRef.current?.onBuild(buildId)
    }, setConnection)
    return unsubscribe
  }, [api, applyEvent])
  useEffect(() => {
    if (api.loadUpdaterProblem === undefined) return
    const poll = () => void api.loadUpdaterProblem?.().then(setUpdaterProblem, () => {})
    poll()
    const timer = setInterval(poll, 60_000)
    return () => clearInterval(timer)
  }, [api])
  useEffect(() => {
    reloadGateRef.current?.recheck()
  }, [inFlight, snoozeMenu])
  useEffect(() => {
    const gate = reloadGateRef.current
    if (gate === undefined) return
    // Focus leaving a field and a popover closing change no React state, so poll while the page may be waiting.
    const timer = setInterval(gate.recheck, 250)
    const onFocusOut = () => void setTimeout(gate.recheck, 0)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      clearInterval(timer)
      document.removeEventListener('focusout', onFocusOut)
    }
  }, [])

  useEffect(() => {
    if (!keyboardEnabled) return undefined
    const onKey = (event: KeyboardEvent) => {
      // The project dropdown (PICKER-16) owns its keys: typing r/s in its search input, arrows in its list, and Enter/ArrowDown on its
      // trigger must not also refresh, snooze, move the row, or start one.
      if (event.target instanceof Element && event.target.closest('input, textarea, [data-slot^="combobox-"]') !== null) return
      const current = viewRef.current
      const { expandedKey } = current
      if (event.key === 'Escape' && expandedKey !== null) {
        event.preventDefault()
        setView((v) => toggleExpandState(v, expandedKey, deps))
        return
      }
      // The By dependency view draws cards, not rows: `rows` is empty there, so only Refresh matches.
      const action = keyAction(event.key, current.rows, current.selectedKey)
      if (action === null) return
      // A focused real <button> (e.g. the row menu's trigger) gets its own native Enter behavior instead of competing with this shortcut.
      if (event.key === 'Enter' && document.activeElement instanceof HTMLButtonElement) return
      const row = current.rows.find((r) => r.key === (action.type === 'refresh' ? null : action.key))
      event.preventDefault()
      switch (action.type) {
        case 'refresh':
          void refresh().catch((e: unknown) => setView((v) => showErrorMessage(v, errorMessage(e), deps)))
          return
        case 'select':
          if (row !== undefined) setView((v) => selectRow(v, row, deps))
          return
        case 'snooze-menu':
          openSnoozeMenu(action.key)
          return
        case 'act':
          if (row !== undefined) void act(row, action.op)
          return
      }
    }
    // PICKER-55: while the snooze popover is open, 1-3 and 5 pick, 4 reveals the date input, Esc closes. Capture phase: focus sits on
    // a popover item then, and the base-ui menu stops keydown from bubbling to `document`, so the bubble-phase `onKey` never sees the digit.
    const onSnoozeKey = (event: KeyboardEvent) => {
      const menu = snoozeMenuRef.current
      if (menu === null) return
      if (event.target instanceof Element && event.target.closest('input, textarea, [data-slot^="combobox-"]') !== null) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setSnoozeMenu(null)
        return
      }
      const choice = SNOOZE_KEYS[event.key]
      const row = viewRef.current.rows.find((r) => r.key === menu.key)
      if (choice !== undefined) {
        event.preventDefault()
        if (row !== undefined) void snoozeChoice(row, choice)
        return
      }
      if (event.key === '4') {
        event.preventDefault()
        pickSnoozeDate()
      }
    }
    document.addEventListener('keydown', onSnoozeKey, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onSnoozeKey, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [keyboardEnabled, deps, refresh, act, snoozeChoice, pickSnoozeDate, openSnoozeMenu])

  return {
    view,
    select,
    toggleExpand,
    clearNew,
    toggleProject,
    selectAllProjects: selectAll,
    clearProjects,
    setGroupBy,
    setRowLog,
    setColumnOrder,
    updaterProblem,
    setViewChoice,
    setViewEpic,
    toggleSort,
    setFilter,
    applySaved,
    refresh,
    clearUrlFilter,
    setUrlFilter,
    act,
    actWithResult,
    undo,
    inFlight: inFlightWithHeld,
    acts: view.acts,
    snoozeMenu,
    openSnoozeMenu,
    closeSnoozeMenu,
    pickSnoozeDate,
    snooze,
    snoozeChoice,
    snoozeDate,
    notice,
    dismissNotice,
    dismissError,
    providers: providersPayload?.providers ?? [],
    runtimeModes: providersPayload?.runtimeModes ?? [],
    modelSelection,
    autoModel,
    auto: providersPayload?.auto,
    setAutoModel,
    providersLoaded: providersPayload !== null,
    policyModels: providersPayload?.policyModels ?? {},
    runtimeMode,
    setModelSelection,
    setRuntimeMode,
    startEnvironments,
    startAttempts,
    connection,
    rowsLoaded,
    synced,
  }
}
