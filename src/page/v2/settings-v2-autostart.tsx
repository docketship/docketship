import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { ProviderInstance } from '../../config/config.js'
import { DEFAULT_ADMIT_CPU_BUSY, DEFAULT_ADMIT_LOAD_PER_CORE, DEFAULT_MIN_FREE_MEMORY_GB, DEFAULT_PARK_AFTER_MINUTES } from '../../limits/admit-defaults.js'
import { cellProblem } from '../../model-select/cell-problem.js'
import { ANY_ACCOUNT } from '../../model-select/lane.js'
import { CATEGORIES, LANES, type Category, type ModelSelectConfig } from '../../model-select/types.js'
import { errorText } from '../error-text.js'
import { SERVER_STOP_MAX, serverStopProblems, type ServerStopSetting } from '../../core/server-stop.js'
import { statusReviewTimeProblem } from '../../core/status-review-setting.js'
import type { HubServerStopView, HubStatusReviewView, HubStoryBudgetView } from '../hub-setup-types.js'
import { REPO_MISSING, formatLocalTime, resetAhead } from '../rows-model.js'
import { fromLimitsDraft, toLimitsDraft, clockText, type LimitsDraft } from '../settings-limits-card.js'
import { catalogModel, draftFor, fromDraft as cellFromDraft, NOT_IN_T3, ROW_LABELS, toDraft as cellToDraft, type CellDraft } from '../settings-model-select-card.js'
import { readAge, SYNC_POLL_MS } from '../settings-repos-card.js'
import type { AutostartRepos, LimitsView, OfferedRepos, RepoSwitch, SettingsApi, SyncHealth } from '../settings-types.js'
import { FIELDS, parseDraft, toDraft as budgetToDraft, type BudgetDraft } from '../settings-story-budget-card.js'
import { MONO, Panel, st } from './frame.js'
import { startVisiblePoll } from './visible-poll.js'
import { CARD, type Discuss } from './settings-v2-general.js'
import { limitsProblems, thresholdProblem, totalColumnLabel, totalColumnName } from './settings-v2-model.js'
import { Act, Fail, Foot, Head, NOTE, Num, Sel, Tag, Toggle, Warn } from './settings-v2-parts.js'
import { Skeleton } from './skeleton.js'
import { Advanced } from './remembered-open.js'

// docketship v2 Settings, Autostart section: the five cards of `/settings` as the approved mockup draws them. Each loads and saves through the same `SettingsApi` calls as the cards in `settings-*-card.tsx`.

const EMPTY_LIMITS: LimitsDraft = { machineThreads: '', machineHourly: '', machineLoad: '', machineAdmitLoad: '', machineAdmitBusy: '', machineMinFreeGb: '', totalThreads: '', totalHourly: '', parkAfter: '' }
const NO_LIMIT = 'no limit'
const LIM_GRID = 'display: grid; grid-template-columns: minmax(0, 1fr) 170px 170px; column-gap: 14px; align-items: center'
const MUTED = 'font-size: 12px; line-height: 17px; color: var(--v2-muted)'

/** A failed read's red line, with a button that clears it and runs the read again. */
function ReadFail({ error, what, retry }: { error: string | null; what: string; retry: () => void }): JSX.Element | null {
  return error === null ? null : (
    <>
      <Fail text={error} />
      <button type="button" className="v2-ghost" onClick={retry}>{`Retry reading ${what}`}</button>
    </>
  )
}

export function LimitsCard({ api, discuss }: { api: Pick<SettingsApi, 'limits' | 'saveLimits' | 'resetLimits'>; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const fid = (key: string): string => `${ids}-${key}`
  const [view, setView] = useState<LimitsView | null>(null)
  const [draft, setDraft] = useState<LimitsDraft>(EMPTY_LIMITS)
  const [error, setError] = useState<string | null>(null)
  /** The machine the shown numbers were loaded for; undefined is the machine the hub reads for this page. */
  const [loadedFor, setLoadedFor] = useState<string | undefined>(undefined)
  /** The machine the owner asked for last, so Retry reads the one that failed. */
  const [wanted, setWanted] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  /** A machine the owner pressed while the draft held unsaved numbers; null once they chose. */
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null)
  /** Field errors show after a Save attempt, then follow the draft until the next load. */
  const [tried, setTried] = useState(false)
  /** The newest read or save; an answer from an older one is dropped, so a slow machine cannot overwrite the one the owner moved to. */
  const latest = useRef(0)
  const apply = useCallback((next: LimitsView, target: string | undefined) => {
    setView(next)
    setDraft(toLimitsDraft(next.limits))
    setLoadedFor(target)
    setTried(false)
  }, [])
  /** Reads `target`'s numbers and shows them unless a newer read or save started meanwhile. A failure rejects. */
  const read = useCallback(async (target: string | undefined): Promise<void> => {
    const mine = ++latest.current
    setWanted(target)
    setLoading(true)
    try {
      const next = await (target === undefined ? api.limits() : api.limits(target))
      if (mine !== latest.current) return
      apply(next, target)
      setError(null)
    } finally {
      if (mine === latest.current) setLoading(false)
    }
  }, [api, apply])
  /** `read`, with a failure put in the card's red line while this read is still the newest. */
  const show = useCallback((target: string | undefined): void => {
    const pending = read(target)
    const mine = latest.current
    pending.catch((e: unknown) => { if (mine === latest.current) setError(errorText(e)) })
  }, [read])
  useEffect(() => show(undefined), [show])
  const set = (key: keyof LimitsDraft) => (value: string): void => setDraft((prev) => ({ ...prev, [key]: value }))
  const dirty = view !== null && JSON.stringify(draft) !== JSON.stringify(toLimitsDraft(view.limits))
  const problems = tried ? limitsProblems(draft) : {}
  /** An expert field that a refused Save marked: Advanced opens so the mark is on screen. */
  const advancedRefused = (['machineLoad', 'machineAdmitLoad', 'machineAdmitBusy', 'machineMinFreeGb', 'parkAfter'] as const).some((key) => problems[key] !== undefined)
  const onHub = view === null || view.forMachine === undefined || view.forMachine === view.machines?.[0]
  const parkText = draft.parkAfter.trim()
  const eff = view?.effective
  const machineCount = view?.machines?.length
  const totalLabel = totalColumnLabel(machineCount)
  const totalName = totalColumnName(machineCount)
  const pickMachine = (name: string): void => {
    if (dirty) setPendingSwitch(name)
    else show(name)
  }
  /** `control` is the id of the line's first field: the title becomes its label, so a press on the title focuses it. */
  const line = (label: string, mine: JSX.Element | string, both: JSX.Element | string, first = false, control?: string): JSX.Element => (
    <div key={label} className="v2-set-lim" style={st(`${LIM_GRID}; min-height: 40px; border-top: ${first ? '0' : '1px solid var(--v2-hairline)'}`)}>
      {control === undefined ? <span className="v2-set-lim-name" style={st('font-weight: 600')}>{label}</span> : <label htmlFor={control} className="v2-set-lim-name" style={st('font-weight: 600')}>{label}</label>}
      <span className="v2-set-lim-cell" data-cap="THIS MACHINE" style={st('text-align: right')}>{mine}</span>
      <span className="v2-set-lim-cell" data-cap={totalLabel} style={st('text-align: right')}>{both}</span>
    </div>
  )
  const dash = <span style={st('color: var(--v2-muted)')}>—</span>
  return (
    <Panel id="limits" label="Thread limits" title="Thread limits" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="THREAD LIMITS" side="GREY = DEFAULT" />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>Each Mac has its own numbers, and the totals apply across every machine the hub reads. Saved edits apply to the next Start.</div>
            <ReadFail error={error} what="limits" retry={() => { setError(null); show(wanted) }} />
            {view === null && error === null ? <Skeleton label="limits" rows={5} rowHeight={20} gap={20} /> : null}
            {view === null || eff === undefined ? null : (
              <>
                {view.machines === undefined || view.machines.length < 2 ? null : (
                  <div role="group" aria-label="Machine" style={st('display: flex; gap: 8px; margin-bottom: 10px; flex-wrap: wrap')}>
                    {view.machines.map((name) => <button key={name} type="button" className="v2-set-chip" aria-pressed={name === view.forMachine} onClick={() => pickMachine(name)}>{name.toUpperCase()}</button>)}
                  </div>
                )}
                {pendingSwitch === null ? null : (
                  <>
                    <Warn label="Unsaved limits">{`Unsaved limits for ${(view.forMachine ?? 'this machine').toUpperCase()} will be lost if you switch to ${pendingSwitch.toUpperCase()}.`}</Warn>
                    <div style={st('display: flex; gap: 10px; margin-bottom: 10px')}>
                      <button type="button" className="v2-ghost" onClick={() => { const next = pendingSwitch; setPendingSwitch(null); show(next) }}>Discard and switch</button>
                      <button type="button" className="v2-ghost" onClick={() => setPendingSwitch(null)}>Keep editing</button>
                    </div>
                  </>
                )}
                <div className="v2-set-lim v2-set-lim-head" style={st(`${LIM_GRID}; height: 26px; align-items: end; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint)`)}>
                  <span /><span style={st('text-align: right')}>THIS MACHINE</span><span style={st('text-align: right')}>{totalLabel}</span>
                </div>
                {line('Running threads at once',
                  <Num id={fid('machineThreads')} label="This machine running threads" value={draft.machineThreads} onChange={set('machineThreads')} placeholder={String(eff.machineMaxThreads)} min={1} error={problems.machineThreads} />,
                  <Num label={`${totalName} running threads`} value={draft.totalThreads} onChange={set('totalThreads')} placeholder={eff.totalMaxThreads === null ? NO_LIMIT : String(eff.totalMaxThreads)} min={1} width={100} error={problems.totalThreads} />, true, fid('machineThreads'))}
                {line('Autostarts per hour',
                  <Num id={fid('machineHourly')} label="This machine autostarts per hour" value={draft.machineHourly} onChange={set('machineHourly')} placeholder={eff.machineAutostartsPerHour === null ? NO_LIMIT : String(eff.machineAutostartsPerHour)} min={0} error={problems.machineHourly} />,
                  <Num label={`${totalName} autostarts per hour`} value={draft.totalHourly} onChange={set('totalHourly')} placeholder={NO_LIMIT} min={0} width={100} error={problems.totalHourly} />, false, fid('machineHourly'))}
                <div style={st(`${MUTED}; margin-top: 10px`)}>
                  {onHub ? <>{`This machine: ${view.usage.running} running, ${view.usage.autostartsLastHour ?? 'an unknown number'} autostarted in the last hour. `}</> : null}
                  {`It saves to ${view.file}. 0 autostarts per hour pauses autostart on this machine; a button press still starts a thread. `}
                </div>
                <Advanced id="limits" what="thread limits" forceOpen={advancedRefused}>
                  {line('Load limit', <Num id={fid('machineLoad')} label="This machine load limit" value={draft.machineLoad} onChange={set('machineLoad')} placeholder={eff.maxLoad === undefined ? 'twice its cores' : String(eff.maxLoad)} min={0.1} step="any" width={140} error={problems.machineLoad} />, dash, false, fid('machineLoad'))}
                  {line('Admit load per core', <Num id={fid('machineAdmitLoad')} label="This machine admit load per core" value={draft.machineAdmitLoad} onChange={set('machineAdmitLoad')} placeholder={String(DEFAULT_ADMIT_LOAD_PER_CORE)} min={0.01} step="any" error={problems.machineAdmitLoad} />, dash, false, fid('machineAdmitLoad'))}
                  {line('Admit CPU busy', <Num id={fid('machineAdmitBusy')} label="This machine admit CPU busy" value={draft.machineAdmitBusy} onChange={set('machineAdmitBusy')} placeholder={String(DEFAULT_ADMIT_CPU_BUSY)} min={0.01} max={1} step="any" error={problems.machineAdmitBusy} />, dash, false, fid('machineAdmitBusy'))}
                  {line('Free memory floor (GB)', <Num id={fid('machineMinFreeGb')} label="This machine free memory floor in GB" value={draft.machineMinFreeGb} onChange={set('machineMinFreeGb')} placeholder={String(DEFAULT_MIN_FREE_MEMORY_GB)} min={0} step="any" error={problems.machineMinFreeGb} />, dash, false, fid('machineMinFreeGb'))}
                  {line('Park after (minutes)', dash, <Num id={fid('parkAfter')} label="Park after (minutes)" value={draft.parkAfter} onChange={set('parkAfter')} placeholder={String(DEFAULT_PARK_AFTER_MINUTES)} min={0} step={1} error={problems.parkAfter} />, false, fid('parkAfter'))}
                  <div style={st(`${MUTED}; margin-top: 10px`)}>
                    {'A start waits while this machine’s 1-minute load average is above its load limit (blank: twice its cores). '}
                    {parkText === '0' ? 'Parking is off: a thread keeps its run while its question waits.' : `A thread whose question waits ${parkText === '' ? DEFAULT_PARK_AFTER_MINUTES : parkText} minutes is parked: its run stops, its slot frees, and the answer resumes it. 0 turns parking off.`}
                  </div>
                  <div style={st(`${MUTED}; margin-top: 6px`)}>The hub starts a thread on a machine only while its CPU busy share over the last minute is under the admit CPU busy (0 to 1) and macOS reports normal memory pressure; a machine whose agent reports no CPU busy share is held to the admit load per core instead, and one that reports no memory pressure to the free memory floor.</div>
                </Advanced>
                {eff.loadHold === undefined ? null : <Warn>{eff.loadHold}</Warn>}
                {eff.usageHold === undefined ? null : <Warn>{eff.usageHold}</Warn>}
                {eff.usagePace === undefined ? null : <Warn>{`${eff.usagePace}: ${eff.machineAutostartsPerHour ?? 'no limit'} an hour in force, ${eff.savedMachineAutostartsPerHour ?? 'unset'} saved`}</Warn>}
                {eff.autostartPausedAt === null ? null : <Warn>{`Autostart paused since ${clockText(eff.autostartPausedAt)}`}</Warn>}
                {view.problems.map((p) => <Warn key={p}>{p}</Warn>)}
                <Foot>
                  <Act kind="pill" busyText="SAVING…" doneText="Saved" disabled={loading} task={async () => {
                    if (Object.keys(limitsProblems(draft)).length > 0) {
                      setTried(true)
                      return { ok: false, message: 'Fix the fields marked above before saving.' }
                    }
                    const target = loadedFor
                    const mine = ++latest.current
                    const saved = await (target === undefined ? api.saveLimits(fromLimitsDraft(draft)) : api.saveLimits(fromLimitsDraft(draft), target))
                    if (mine === latest.current) apply(saved, target)
                    return undefined
                  }}>Save thread limits</Act>
                  {onHub ? <Act busyText="RESETTING…" doneText="Reset" disabled={loading} task={async () => { await api.resetLimits(); await read(loadedFor) }}>Reset to defaults</Act> : null}
                </Foot>
              </>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

export function StoryBudgetCard({ api, discuss }: { api: Pick<SettingsApi, 'storyBudget' | 'saveStoryBudget' | 'resetStoryBudget'>; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const [view, setView] = useState<HubStoryBudgetView | null>(null)
  const [draft, setDraft] = useState<BudgetDraft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const apply = useCallback((next: HubStoryBudgetView) => {
    setView(next)
    setDraft(budgetToDraft(next.limits))
  }, [])
  const load = useCallback(async (): Promise<void> => {
    apply(await api.storyBudget())
    setError(null)
  }, [api, apply])
  useEffect(() => void load().catch((e: unknown) => setError(errorText(e))), [load])
  return (
    <Panel id="budget" label="Story budget" title="Story budget" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="STORY BUDGET" />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>A story that spends its launches, turns or hours parks for a decision. A saved budget applies to the next launch.</div>
            <ReadFail error={error} what="budget" retry={() => { setError(null); void load().catch((e: unknown) => setError(errorText(e))) }} />
            {view === null && error === null ? <Skeleton label="story budget" rows={4} rowHeight={20} gap={20} /> : null}
            {view === null || draft === null ? null : (
              <>
                {FIELDS.map(({ field, label, whole }, i) => (
                  <div key={field} className="v2-set-bud" style={st(`display: grid; grid-template-columns: 180px 84px minmax(0, 1fr); column-gap: 14px; align-items: center; min-height: 40px; border-top: ${i === 0 ? '0' : '1px solid var(--v2-hairline)'}`)}>
                    <label htmlFor={`${ids}-${field}`} style={st('font-weight: 600')}>{label}</label>
                    <Num id={`${ids}-${field}`} label={label} value={draft[field]} onChange={(value) => setDraft((prev) => ({ ...(prev ?? draft), [field]: value }))} min={whole ? 1 : 0.1} step={whole ? 1 : 'any'} />
                    <span className="v2-cap" style={st('letter-spacing: 0.04em')}>{`DEFAULT ${view.defaults[field]}`}</span>
                  </div>
                ))}
                {view.problems.map((p) => <Warn key={p}>{p}</Warn>)}
                <Foot>
                  <Act kind="pill" busyText="SAVING…" doneText="Saved" task={async () => {
                    const parsed = parseDraft(draft)
                    if (!parsed.ok) throw new Error(parsed.problem)
                    apply(await api.saveStoryBudget(parsed.limits))
                  }}>Save story budget</Act>
                  <Act busyText="RESETTING…" doneText="Reset" task={async () => { await api.resetStoryBudget(); await load() }}>Reset to defaults</Act>
                </Foot>
              </>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

/** The catalog's name for a cell's model, or the saved slug when T3 lists none. */
function modelNameOf(draft: CellDraft, providers: ProviderInstance[]): string {
  return providers.find((p) => p.instanceId === draft.instanceId)?.models.find((m) => m.model === draft.model)?.label ?? draft.model
}

/** One tier x lane cell: model, provider and reasoning level from T3's catalog. A saved value the catalog lacks stays selected, marked "(not in T3)". */
function ModelCell({ label, cap, draft, providers, subscriptions, onChange }: { label: string; cap: string; draft: CellDraft; providers: ProviderInstance[]; subscriptions: string[] | undefined; onChange: (next: CellDraft) => void }): JSX.Element {
  const instance = providers.find((p) => p.instanceId === draft.instanceId)
  const models = instance?.models ?? []
  const model = models.find((m) => m.model === draft.model)
  const levels = model?.reasoning?.levels ?? []
  const problem = cellProblem(providers, cellFromDraft(draft))
  type Catalog = ReturnType<typeof catalogModel>
  // A pick keeps the cell's level when the new model offers it, else takes the model's default.
  const choose = (instanceId: string, next: Catalog, slug: string): void => {
    const keep = next?.reasoning?.levels.some((l) => l.id === draft.level) === true
    onChange({ ...draftFor(instanceId, next, slug), ...(keep ? { level: draft.level } : {}) })
  }
  // A provider pick keeps the model when the new provider lists it, else takes its first model.
  const pickProvider = (instanceId: string): void => {
    const listed = providers.find((p) => p.instanceId === instanceId)?.models ?? []
    const next = listed.find((m) => m.model === draft.model) ?? listed[0]
    choose(instanceId, next, next?.model ?? '')
  }
  const pickModel = (slug: string): void => choose(draft.instanceId, models.find((m) => m.model === slug), slug)
  const providerLabel = (p: ProviderInstance): string => (p.instanceId === ANY_ACCOUNT ? p.label : `${p.label} (${p.instanceId})`)
  const grouped = subscriptions !== undefined && subscriptions.length > 0
  const noLevels = levels.length === 0 && draft.level === ''
  const option = (p: ProviderInstance): JSX.Element => <option key={p.instanceId} value={p.instanceId}>{providerLabel(p)}</option>
  return (
    <span className="v2-set-model-cell" data-cap={cap} style={st('display: flex; flex-direction: column; gap: 6px; min-width: 0')}>
      <Sel label={`${label} model`} value={draft.model} onChange={pickModel} width={300}>
        {model === undefined ? <option value={draft.model}>{instance === undefined ? draft.model : draft.model + NOT_IN_T3}</option> : null}
        {models.map((m) => <option key={m.model} value={m.model} title={m.model}>{m.label}</option>)}
      </Sel>
      <span className="v2-set-cellrow" style={st('display: flex; gap: 6px; min-width: 0')}>
        <Sel label={`${label} provider`} value={draft.instanceId} onChange={pickProvider} width={194}>
          {instance === undefined ? <option value={draft.instanceId}>{draft.instanceId + NOT_IN_T3}</option> : null}
          {grouped ? (
            <>
              <optgroup label="Claude subscription">{providers.filter((p) => subscriptions.includes(p.instanceId)).map(option)}</optgroup>
              <optgroup label="API">{providers.filter((p) => !subscriptions.includes(p.instanceId)).map(option)}</optgroup>
            </>
          ) : providers.map(option)}
        </Sel>
        <Sel label={`${label} level`} value={draft.level} onChange={(level) => onChange({ ...draft, level })} width={96} disabled={noLevels}>
          {noLevels ? <option value="">no levels</option> : null}
          {draft.level !== '' && !levels.some((l) => l.id === draft.level) ? <option value={draft.level}>{model === undefined ? draft.level : draft.level + NOT_IN_T3}</option> : null}
          {levels.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
        </Sel>
      </span>
      {/* The hint follows the loaded table and the catalog, not an action of the owner, so it is a status; an alert is for a failure the owner just caused. */}
      {problem === null ? null : <div role="status" aria-label={`${label} problem`} className="v2-err">{problem}</div>}
    </span>
  )
}

export function ModelsCard({ api, discuss }: { api: Pick<SettingsApi, 'modelSelect' | 'saveModelSelect' | 'resetModelSelect'>; discuss: Discuss }): JSX.Element {
  const thresholdId = useId()
  const [threshold, setThreshold] = useState('')
  const [cells, setCells] = useState<Record<string, CellDraft> | null>(null)
  const [providers, setProviders] = useState<ProviderInstance[]>([])
  const [subscriptions, setSubscriptions] = useState<string[] | undefined>(undefined)
  const [overridden, setOverridden] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string[] | null>(null)
  /** Field errors show after a Save attempt, then follow the threshold until the next Save. */
  const [tried, setTried] = useState(false)
  /** Counts the owner's edits, so a reload after a save leaves a draft edited while the save ran. */
  const edits = useRef(0)
  const load = useCallback(async (editsAtSave?: number): Promise<void> => {
    const view = await api.modelSelect()
    setError(null)
    setOverridden(view.overridden)
    setProviders(view.providers)
    setSubscriptions(view.subscriptions)
    if (editsAtSave !== undefined && edits.current !== editsAtSave) return
    setThreshold(String(view.threshold))
    setCells(Object.fromEntries(CATEGORIES.flatMap((category) => LANES.map((lane) => [`${category}.${lane}`, cellToDraft(view.providers, view.table[category][lane])]))))
  }, [api])
  useEffect(() => void load().catch((e: unknown) => setError(errorText(e))), [load])
  const edit = (key: string, next: CellDraft): void => {
    edits.current += 1
    setCells((prev) => (prev === null ? prev : { ...prev, [key]: next }))
  }
  const editThreshold = (value: string): void => {
    edits.current += 1
    setThreshold(value)
  }
  const thresholdError = tried ? thresholdProblem(threshold) : null
  const save = async (): Promise<unknown> => {
    if (cells === null) return undefined
    if (thresholdProblem(threshold) !== null) {
      setTried(true)
      return { ok: false, message: 'Fix the fields marked above before saving.' }
    }
    setTried(false)
    setSaved(null)
    const table: NonNullable<ModelSelectConfig['table']> = {}
    for (const category of CATEGORIES) table[category] = Object.fromEntries(LANES.map((lane) => [lane, cellFromDraft(cells[`${category}.${lane}`]!)]))
    const editsAtSave = edits.current
    const { warnings } = await api.saveModelSelect({ threshold: Number(threshold), table })
    setSaved(warnings)
    await load(editsAtSave)
    return undefined
  }
  const GRID = 'display: grid; grid-template-columns: 70px minmax(0, 1fr) minmax(0, 1fr); column-gap: 14px'
  return (
    <Panel id="models" label="Autostart models" title="Autostart models" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="AUTOSTART MODELS" side={<Tag plain>{overridden ? 'EDITED HERE' : 'DEFAULTS'}</Tag>} />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>
              Autostart gives each story a tier and a kind, then a lane. Daily work splits into a coding row and a general row; a repo's kind comes from <span style={st(`font-family: ${MONO}`)}>modelSelect.kinds</span>, and a <span style={st(`font-family: ${MONO}`)}>kind:general</span> label on the issue wins over it. The Claude lane runs while an account has room: its 5-hour window is under 100% and its 7-day usage is under the threshold. When the account is out of 5-hour tokens, past the threshold, or needs re-login, the story runs on the OpenRouter lane.
              {' '}Pick “Any Claude subscription” as a cell's provider to run it on whichever Claude subscription instance has the most room, so the cell keeps working when T3 enables a different account's instance.
              {' '}The lists show the providers and models T3 has ready on this Mac. Saved edits apply to the next autostart.
            </div>
            <ReadFail error={error} what="models" retry={() => { setError(null); void load().catch((e: unknown) => setError(errorText(e))) }} />
            {cells === null && error === null ? <Skeleton label="autostart models" rows={6} rowHeight={20} gap={20} /> : null}
            {cells === null ? null : (
              <>
                <div style={st('display: flex; align-items: center; gap: 12px; margin-bottom: 12px')}>
                  <label htmlFor={thresholdId} style={st('font-weight: 600')}>Claude 7-day threshold (%)</label>
                  <Num id={thresholdId} label="Claude 7-day threshold (%)" value={threshold} onChange={editThreshold} min={0} max={100} width={70} error={thresholdError} />
                </div>
                <div data-testid="v2-models-summary" style={st(`${MUTED}; margin-bottom: 8px`)}>
                  {CATEGORIES.map((category: Category) => <div key={category}><span style={st('font-weight: 600; color: var(--v2-text)')}>{ROW_LABELS[category]}</span>{`: ${LANES.map((lane) => `${lane === 'claude' ? 'Claude' : 'OpenRouter'} ${modelNameOf(cells[`${category}.${lane}`]!, providers)}`).join('; ')}`}</div>)}
                </div>
                <Advanced id="models" what="model table" forceOpen={Object.values(cells).some((cell) => cellProblem(providers, cellFromDraft(cell)) !== null)}>
                  <div className="v2-set-model-head" style={st(`${GRID}; align-items: end; height: 26px; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint)`)}>
                    <span>TIER</span><span>CLAUDE LANE</span><span>OPENROUTER LANE</span>
                  </div>
                  {CATEGORIES.map((category: Category) => (
                    <div key={category} className="v2-set-model" style={st(`${GRID}; align-items: start; padding: 10px 0; border-top: 1px solid var(--v2-hairline)`)}>
                      <span style={st('font-weight: 600; padding-top: 6px')}>{ROW_LABELS[category]}</span>
                      {LANES.map((lane) => {
                        const key = `${category}.${lane}`
                        return <ModelCell key={lane} cap={lane === 'claude' ? 'CLAUDE LANE' : 'OPENROUTER LANE'} label={`${ROW_LABELS[category]} ${lane}`} draft={cells[key]!} providers={providers} subscriptions={subscriptions} onChange={(next) => edit(key, next)} />
                      })}
                    </div>
                  ))}
                </Advanced>
                {saved === null ? null : <div role="status" style={st(`${MUTED}; margin: 6px 0`)}>Saved. Applies to the next autostart.{saved.map((w) => <div key={w}>{w}</div>)}</div>}
                <Foot>
                  <Act kind="pill" busyText="SAVING…" doneText="Saved" task={save}>Save models</Act>
                  <Act busyText="RESETTING…" doneText="Reset" task={async () => { setSaved(null); await api.resetModelSelect(); setTried(false); await load() }}>Reset to defaults</Act>
                </Foot>
              </>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

/** The Repos card's "Add a repo": a text filter over the GitHub repos the registry lacks, a checkbox each, and an Add button. `onListed` takes the list the hub answers. */
function AddRepoControl({ api, onListed }: { api: Pick<SettingsApi, 'offeredRepos' | 'addRepos'>; onListed: (repos: RepoSwitch[]) => void }): JSX.Element {
  const [offered, setOffered] = useState<OfferedRepos | null>(null)
  const [filter, setFilter] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The GitHub list costs several gh calls on the hub machine, so the card reads it only once the owner opens the control.
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    void api.offeredRepos().then(setOffered, (e: unknown) => setOffered({ offered: [], problem: errorText(e) }))
  }, [api, open])
  if (!open) {
    return (
      <div style={st('border-top: 1px solid var(--v2-hairline); margin-top: 6px; padding: 12px 0 6px')}>
        <button type="button" className="v2-btn2" title="Lists the GitHub repos the hub's gh can see that this hub does not track yet." onClick={() => setOpen(true)} style={st('font: inherit; font-size: 12px; background: none; border: 1px solid var(--v2-text); border-radius: 999px; padding: 4px 12px')}>Add a repo</button>
      </div>
    )
  }
  if (offered === null) return <div style={st('border-top: 1px solid var(--v2-hairline); margin-top: 6px; padding: 12px 0 6px')}><Skeleton label="GitHub repos" rows={3} rowHeight={20} gap={12} /></div>
  const needle = filter.trim().toLowerCase()
  const shown = offered.offered.filter((repo) => repo.toLowerCase().includes(needle))
  const toggle = (repo: string): void => setPicked((now) => (now.includes(repo) ? now.filter((name) => name !== repo) : [...now, repo]))
  const add = async (): Promise<void> => {
    setAdding(true)
    setError(null)
    const chosen = picked
    try {
      onListed(await api.addRepos(chosen))
      setOffered((now) => (now === null ? now : { ...now, offered: now.offered.filter((repo) => !chosen.includes(repo)) }))
      setPicked([])
    } catch (e) {
      setError(errorText(e))
    } finally {
      setAdding(false)
    }
  }
  return (
    <div style={st('border-top: 1px solid var(--v2-hairline); margin-top: 6px; padding: 12px 0 6px')}>
      <div style={st('font-weight: 600; margin-bottom: 6px')}>Add a repo</div>
      {offered.problem === null ? null : <Warn label="GitHub repo list problem">{offered.problem}</Warn>}
      {offered.offered.length === 0 ? (
        offered.problem === null ? <div style={st(NOTE)}>Every GitHub repo the hub's gh can see is already listed.</div> : null
      ) : (
        <>
          <input className="v2-set-in" type="text" aria-label="Filter GitHub repos" placeholder="Filter by owner/name" value={filter} disabled={adding} onChange={(e) => setFilter(e.target.value)} style={st('width: 260px; max-width: 100%')} />
          <div style={st('max-height: 220px; overflow-y: auto; margin: 8px 0')}>
            {shown.length === 0 ? <div style={st(NOTE)}>No offered repo matches the filter.</div> : shown.map((repo) => (
              <label key={repo} style={st(`display: flex; align-items: center; gap: 8px; min-height: 32px; font-family: ${MONO}; font-size: 13px`)}>
                <input type="checkbox" aria-label={repo} checked={picked.includes(repo)} disabled={adding} onChange={() => toggle(repo)} />
                {repo}
              </label>
            ))}
          </div>
          <div style={st('display: flex; flex-wrap: wrap; gap: 10px; align-items: center')}>
            <button type="button" className="v2-pill" disabled={adding || picked.length === 0} aria-busy={adding ? 'true' : undefined} onClick={() => void add()}>{adding ? 'ADDING…' : 'Add repos'}</button>
            {picked.length === 0 ? null : <span style={st(MUTED)}>{`${picked.length} picked`}</span>}
          </div>
        </>
      )}
      {error === null ? null : (
        <div style={st('display: flex; gap: 10px; align-items: baseline')}>
          <Fail text={error} />
          <button type="button" className="v2-ghost" onClick={() => setError(null)} style={st('padding: 3px 10px')}>Dismiss</button>
        </div>
      )}
    </div>
  )
}

export function ReposCard({ api, onChanged, discuss }: { api: Pick<SettingsApi, 'repos' | 'setRepoEnabled' | 'syncHealth' | 'offeredRepos' | 'addRepos'>; /** Runs after the repo list changed, so the cards that read the registry read it again. */ onChanged?: () => void; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const [repos, setRepos] = useState<RepoSwitch[] | null>(null)
  const [sync, setSync] = useState<SyncHealth | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The failed health read's text, and when the last good read landed (ms), so a stale list says how old it is. */
  const [syncError, setSyncError] = useState<string | null>(null)
  const [syncReadAt, setSyncReadAt] = useState<number | null>(null)
  const loadRepos = useCallback((): void => {
    setError(null)
    void api.repos().then(setRepos, (e: unknown) => setError(errorText(e)))
  }, [api])
  const readSync = useCallback((): void => {
    void api.syncHealth().then((health) => {
      setSync(health)
      setSyncError(null)
      setSyncReadAt(browserNow())
    }, (e: unknown) => setSyncError(errorText(e)))
  }, [api])
  useEffect(loadRepos, [loadRepos])
  useEffect(() => {
    readSync()
    // A follower takes a lapsed lease within 10 s, so the card re-reads rather than keep a stale warning.
    return startVisiblePoll(readSync, SYNC_POLL_MS)
  }, [readSync])
  // Two toggles pressed together run one after the other: each answer holds the whole list, and answers arriving out of order would undo the earlier switch.
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const flip = (repo: string, next: boolean): Promise<unknown> => {
    const run = queue.current.then(async () => {
      setRepos(await api.setRepoEnabled(repo, next))
      onChanged?.()
    })
    queue.current = run.catch(() => undefined)
    return run
  }
  const nowIso = new Date(browserNow()).toISOString()
  const on = repos?.filter((r) => r.enabled).length ?? 0
  return (
    <Panel id="repos" label="Repos" title="Repos" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="REPOS" side={repos === null ? undefined : repos.length === 0 ? <span>NO REPOS</span> : <span style={st(`font-family: ${MONO}; font-size: 18px; color: var(--v2-text); letter-spacing: 0`)}>{on}<small style={st('font-size: 11px; color: var(--v2-faint)')}>{` / ${repos.length} ON`}</small></span>} />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>A repo that is off costs the bridge no GitHub call, has no rows and starts no thread, autostart included. A thread already running in it keeps running.</div>
            <ReadFail error={error} what="repos" retry={loadRepos} />
            {repos === null || repos.length > 0 ? null : <div style={st(NOTE)}>No repo is registered yet. Press Add a repo to track one.</div>}
            {repos === null ? null : (
              <div className="v2-set-repos" style={st('display: grid; grid-template-columns: 1fr 1fr; column-gap: 40px')}>
                {repos.map(({ repo, enabled }, i) => (
                  <div key={repo} style={st(`display: flex; justify-content: space-between; align-items: center; min-height: 40px; border-top: 1px solid var(--v2-hairline)${enabled ? '' : '; color: var(--v2-faint)'}`)}>
                    <label htmlFor={`${ids}-repo-${i}`} style={st(`font-family: ${MONO}; font-size: 13px; min-width: 0; overflow-wrap: anywhere`)}>{repo}</label>
                    <span style={st('display: inline-flex; align-items: center; gap: 8px')}>
                      <Toggle id={`${ids}-repo-${i}`} checked={enabled} label={repo} onToggle={(next) => flip(repo, next)} />
                    </span>
                  </div>
                ))}
              </div>
            )}
            {repos === null ? null : <AddRepoControl api={api} onListed={(list) => { setRepos(list); onChanged?.() }} />}
            {sync === null && syncError !== null ? <div role="alert" aria-label="Sync health problem" className="v2-err" style={st('margin: 6px 0')}>{`Sync health could not be read: ${syncError}`}</div> : null}
            {sync !== null && syncError !== null ? <Warn label="Sync health is stale">{`Sync health could not be read (${syncError}). The list below is the read from ${syncReadAt === null ? 'earlier' : clockText(new Date(syncReadAt).toISOString())}.`}</Warn> : null}
            {syncError === null ? null : <button type="button" className="v2-ghost" onClick={() => { setSyncError(null); readSync() }}>Retry reading sync health</button>}
            {sync === null || sync.store === 'ok' ? null : <Warn label="The shared sync store is unreachable">The shared sync store is unreachable, so the bridge cannot tell whether a sync holder is running. The read ages below do not move.</Warn>}
            {sync === null || sync.store !== 'ok' || !sync.stale ? null : (
              <Warn label="No sync holder">
                {sync.leaseExpiresAt === null ? 'There is no sync holder: no bridge has recorded a sync lease. The read ages below do not move.' : `The sync holder's lease ran out at ${formatLocalTime(sync.leaseExpiresAt)}, so no bridge is syncing GitHub. The read ages below do not move.`}
              </Warn>
            )}
            {sync === null || sync.repos.length === 0 ? null : (
              <div style={st(`${MUTED}; margin: 10px 0 12px`)}>
                {sync.repos.map((h) => (
                  <div key={h.repo} data-testid={`repo-health-${h.repo}`} style={st('padding: 6px 0; border-top: 1px solid var(--v2-hairline)')}>
                    <b style={st('font-weight: 600; color: var(--v2-text)')}>{h.repo}</b>
                    {` last issues read ${readAge(h.issuesAt, nowIso)}, last PRs read ${readAge(h.prsAt, nowIso)}`}
                    {h.rateLimitedResetAt !== null && resetAhead(h.rateLimitedResetAt, nowIso) ? ` GitHub reads are rate-limited until ${formatLocalTime(h.rateLimitedResetAt)}.` : h.rateLimited === true || h.rateLimitedResetAt !== null ? ' GitHub reads are rate-limited.' : ''}
                    {h.error === null ? null : (
                      <Warn label={`GitHub cannot read ${h.repo}`}>{`GitHub cannot read ${h.repo} (${h.tracker})${h.failingSince === null ? '' : ` since ${formatLocalTime(h.failingSince)}`}: ${h.error} ${REPO_MISSING.test(h.error) ? 'Update the registry tracker.' : 'docketship keeps retrying; turn the repo off if it should not be read.'}`}</Warn>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

export function AutostartReposCard({ api, refresh = 0, discuss }: { api: Pick<SettingsApi, 'autostartRepos' | 'repos' | 'saveAutostartRepos'>; /** Changes when the Repos card changed the registry; each change reads the list and the registry again. */ refresh?: number; discuss: Discuss }): JSX.Element {
  const [list, setList] = useState<AutostartRepos | null>(null)
  const [registry, setRegistry] = useState<RepoSwitch[]>([])
  const [registryReady, setRegistryReady] = useState(false)
  const [registryError, setRegistryError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pick, setPick] = useState('')
  // A second click before the save answers would send an order built from the old list.
  const [saving, setSaving] = useState(false)
  const loadList = useCallback((): void => {
    setError(null)
    void api.autostartRepos().then(setList, (e: unknown) => setError(errorText(e)))
  }, [api])
  const loadRegistry = useCallback((): void => {
    setRegistryError(null)
    void api.repos().then((found) => { setRegistry(found); setRegistryReady(true) }, (e: unknown) => setRegistryError(errorText(e)))
  }, [api])
  useEffect(() => {
    loadList()
    loadRegistry()
  }, [loadList, loadRegistry, refresh])
  const save = async (repos: string[]): Promise<void> => {
    setSaving(true)
    try {
      setList(await api.saveAutostartRepos(repos))
    } finally {
      setSaving(false)
    }
  }
  const names = (list?.repos ?? []).map((entry) => entry.repo)
  const move = (index: number, by: -1 | 1): Promise<void> => {
    const next = [...names]
    const [moved] = next.splice(index, 1)
    next.splice(index + by, 0, moved!)
    return save(next)
  }
  const addable = registry.filter(({ repo }) => !names.some((name) => name.toLowerCase() === repo.toLowerCase()))
  return (
    <Panel id="autostart-repos" label="Autostart repos" title="Autostart repos" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="AUTOSTART REPOS" />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>
              {list === null || list.set ? 'Autostart starts stories only in these repos, first repo first. A repo off the list gets no automatic start, retry, cleanup, fix or done-check. Threads already running finish.' : "No list is saved, so each repo's own autostart policy decides. Adding a repo turns the list on."}
            </div>
            <ReadFail error={error} what="autostart list" retry={loadList} />
            <ReadFail error={registryError} what="repos" retry={loadRegistry} />
            {list === null || list.repos.length > 0 ? null : <div style={st(NOTE)}>No repo is on the autostart list yet.</div>}
            {list === null || list.repos.length > 0 || !registryReady ? null : addable.length > 0 ? <div style={st(NOTE)}>Pick a repo below and press Add.</div> : <div style={st(NOTE)}><a href="#repos">Add a repo in the Repos card</a>, then pick it here.</div>}
            {list === null ? null : list.repos.map(({ repo, max, labels, running }, index) => (
              <div key={repo} className="v2-set-ar" style={st('display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 14px; align-items: center; min-height: 44px; border-top: 1px solid var(--v2-hairline)')}>
                <span className="v2-ell">
                  <span style={st(`font-family: ${MONO}; font-size: 12px; color: var(--v2-faint); margin-right: 8px`)}>{`${index + 1}.`}</span>
                  <b style={st('font-weight: 600')}>{repo}</b>{' '}
                  <span className="v2-set-ar-meta" style={st('font-size: 12px; color: var(--v2-muted)')}>{`(max ${max}, labels ${labels.join(', ') || 'none'}, running ${running})`}</span>
                </span>
                <span style={st('display: flex; gap: 6px')}>
                  <Act busyText="…" label={`Move ${repo} up`} disabled={saving || index === 0} task={() => move(index, -1)} style="padding: 3px 10px">Up</Act>
                  <Act busyText="…" label={`Move ${repo} down`} disabled={saving || index === list.repos.length - 1} task={() => move(index, 1)} style="padding: 3px 10px">Down</Act>
                  <Act busyText="…" label={`Remove ${repo}`} disabled={saving} task={() => save(names.filter((name) => name !== repo))} style="padding: 3px 10px; border-color: var(--v2-hairline); color: var(--v2-muted)">Remove</Act>
                </span>
              </div>
            ))}
            {list === null ? null : list.repos.flatMap(({ repo, backlog }) => (backlog === undefined || backlog === null ? [] : [
              <Warn key={`backlog-${repo}`}>{`${repo} starts no story: ${backlog.open} open story PRs, over its PR backlog cap of ${backlog.max}.`}</Warn>,
            ]))}
            {addable.length === 0 ? null : (
              <div className="v2-set-foot" style={st('display: flex; flex-wrap: wrap; gap: 10px; align-items: center; border-top: 1px solid var(--v2-hairline); padding: 12px 0 6px; margin-top: 6px')}>
                <Sel label="Add autostart repo" value={pick} onChange={setPick} width={220} disabled={saving}>
                  <option value="">Add a repo</option>
                  {addable.map(({ repo }) => <option key={repo} value={repo}>{repo}</option>)}
                </Sel>
                <Act busyText="ADDING…" doneText="Added" disabled={saving || pick === ''} task={async () => { await save([...names, pick]); setPick('') }}>Add</Act>
              </div>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

/** docketship#323: the repair kinds the card has a switch for, in the order the hub lists them, with the switch's label. */
const REPAIR_SWITCHES = [
  { kind: 'settleFinished', label: 'Settle finished threads' },
  { kind: 'settleReplaced', label: 'Settle replaced threads' },
  { kind: 'restartReview', label: 'Restart outdated reviews' },
] as const

/** docketship#341: how many of the newest nightly reports the card lists. */
const REPORTS_SHOWN = 3

/** docketship#341: a report's due instant as the card words it, `YYYY-MM-DD HH:MM`. */
const reportTime = (dueAt: string): string => dueAt.slice(0, 16).replace('T', ' ')

/** docketship#323: the repairs of one report, counted as the card words them. A `capped` repair sent nothing, so it counts as skipped; `left` counts the settles the cap held for the next run. */
function repairCounts(repairs: readonly { result: 'repaired' | 'skipped' | 'failed' | 'capped' | 'left' }[]): string {
  const count = (...results: string[]): number => repairs.filter((r) => results.includes(r.result)).length
  return `${count('repaired')} made, ${count('skipped', 'capped')} skipped, ${count('failed')} failed, ${count('left')} left`
}

/** docketship#303: the hub's optional daily status review. The switch and the time of day save together through `POST /api/status-review:save`; the hub re-arms its deadline when they change. docketship#323: each repair kind has its own switch, and a click saves only that kind. */
export function StatusReviewCard({ api, discuss }: { api: Pick<SettingsApi, 'statusReview' | 'saveStatusReview'>; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const [view, setView] = useState<HubStatusReviewView | null>(null)
  const [time, setTime] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const apply = useCallback((next: HubStatusReviewView) => {
    setView(next)
    setTime(next.time)
    setProblem(null)
  }, [])
  const load = useCallback(async (): Promise<void> => {
    apply(await api.statusReview())
    setError(null)
  }, [api, apply])
  useEffect(() => void load().catch((e: unknown) => setError(errorText(e))), [load])
  const save = async (enabled: boolean): Promise<void> => {
    const found = statusReviewTimeProblem(time)
    setProblem(found)
    if (found !== null) throw new Error(found)
    apply(await api.saveStatusReview({ enabled, time }))
  }
  const saveRepair = async (current: HubStatusReviewView, kind: (typeof REPAIR_SWITCHES)[number]['kind'], on: boolean): Promise<void> => {
    apply(await api.saveStatusReview({ enabled: current.enabled, time: current.time, repairs: { [kind]: on } }))
  }
  const newest = view?.reports[0]
  return (
    <Panel id="status-review" label="Daily status review" title="Daily status review" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="DAILY STATUS REVIEW" />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>Once a day the hub steps back across every tracked repo and writes one report of stalls no single row shows. Each repair kind is off until you turn it on. Off by default.</div>
            <ReadFail error={error} what="the daily status review" retry={() => { setError(null); void load().catch((e: unknown) => setError(errorText(e))) }} />
            {view === null && error === null ? <Skeleton label="daily status review" rows={2} rowHeight={20} gap={20} /> : null}
            {view === null ? null : (
              <>
                <div style={st('display: flex; align-items: center; gap: 12px; min-height: 40px; border-top: 1px solid var(--v2-hairline)')}>
                  <label htmlFor={`${ids}-time`} style={st('font-weight: 600; min-width: 180px')}>Time of day (UTC)</label>
                  <input id={`${ids}-time`} className="v2-set-in" type="time" aria-label="Daily status review time (UTC)" aria-invalid={problem === null ? undefined : 'true'} value={time} onChange={(e) => setTime(e.target.value)} />
                  <span className="v2-cap" style={st('letter-spacing: 0.04em')}>{`DEFAULT ${view.defaults.time}`}</span>
                </div>
                {problem === null ? null : <Warn>{problem}</Warn>}
                <div style={st('display: flex; align-items: center; gap: 12px; min-height: 40px; border-top: 1px solid var(--v2-hairline)')}>
                  <span style={st('font-weight: 600; min-width: 180px')}>Daily status review</span>
                  <Toggle checked={view.enabled} label="Daily status review" onToggle={(next) => save(next)} />
                </div>
                {REPAIR_SWITCHES.map(({ kind, label }) => (
                  <div key={kind} style={st('display: flex; align-items: center; gap: 12px; min-height: 40px; border-top: 1px solid var(--v2-hairline)')}>
                    <span style={st('font-weight: 600; min-width: 180px')}>{label}</span>
                    <Toggle checked={view.repairs[kind]} label={label} onToggle={(next) => saveRepair(view, kind, next)} />
                  </div>
                ))}
                {newest === undefined ? null : (
                  <div style={st(`${MUTED}; border-top: 1px solid var(--v2-hairline); padding-top: 8px`)}>
                    {newest.kind === 'report'
                      ? `Last report ${reportTime(newest.dueAt)} UTC: ${newest.stalls.length === 0 ? 'no stalls' : `${newest.stalls.length} ${newest.stalls.length === 1 ? 'stall' : 'stalls'}`}; repairs: ${repairCounts(newest.repairs ?? [])}`
                      : `Last report ${reportTime(newest.dueAt)} UTC was skipped: ${newest.error}`}
                  </div>
                )}
                {view.reports.length === 0 ? null : (
                  <ul aria-label="Nightly reports" style={st(`${MUTED}; list-style: none; margin: 0; padding: 8px 0 0`)}>
                    {view.reports.slice(0, REPORTS_SHOWN).map((report) => (
                      <li key={report.dueAt} data-report={report.dueAt} style={st('padding: 4px 0')}>
                        <div style={st('font-weight: 600')}>{report.kind === 'report' ? `${reportTime(report.dueAt)} UTC` : `${reportTime(report.dueAt)} UTC skipped: ${report.error}`}</div>
                        {report.kind === 'skipped' ? null : (
                          <ul style={st('list-style: none; margin: 0; padding: 0 0 0 12px')}>
                            {report.stalls.map((stall, n) => <li key={`stall-${n}`}>{`${stall.subject}: ${stall.detail}; clears: ${stall.clears}${stall.repair === undefined ? '' : `; repair: ${stall.repair}`}`}</li>)}
                            {(report.repairs ?? []).map((repair, n) => <li key={`repair-${n}`}>{`${repair.repair} ${repair.subject} ${repair.result}: ${repair.detail}`}</li>)}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <Foot>
                  <Act kind="pill" busyText="SAVING…" doneText="Saved" task={() => save(view.enabled)}>Save time</Act>
                </Foot>
              </>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

/** docketship#350: how long a quiet thread's preview servers stay up. Both limits save together through `POST /api/server-stop:save`; `docketship server-stop` reads them each minute. */
export function ServerStopCard({ api, discuss }: { api: Pick<SettingsApi, 'serverStop' | 'saveServerStop'>; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const [view, setView] = useState<HubServerStopView | null>(null)
  const [draft, setDraft] = useState({ minutes: '', pinnedHours: '' })
  const [error, setError] = useState<string | null>(null)
  const apply = useCallback((next: HubServerStopView) => {
    setView(next)
    setDraft({ minutes: String(next.minutes), pinnedHours: next.pinnedHours === null ? '' : String(next.pinnedHours) })
  }, [])
  const load = useCallback(async (): Promise<void> => {
    apply(await api.serverStop())
    setError(null)
  }, [api, apply])
  useEffect(() => void load().catch((e: unknown) => setError(errorText(e))), [load])
  const setting: ServerStopSetting = { minutes: Number(draft.minutes), pinnedHours: draft.pinnedHours.trim() === '' ? null : Number(draft.pinnedHours) }
  const problems = serverStopProblems(setting)
  const row = 'display: flex; align-items: center; gap: 12px; min-height: 40px; border-top: 1px solid var(--v2-hairline); padding: 4px 0'
  const label = 'font-weight: 600; min-width: 180px; flex: 0 1 260px'
  return (
    <Panel id="server-stop" label="Preview servers" title="Preview servers" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="PREVIEW SERVERS" />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>A preview server a thread started stops once the thread has been quiet this long. A pinned thread's servers stay up until you unpin it, unless you set a limit here.</div>
            <ReadFail error={error} what="the preview server limits" retry={() => { setError(null); void load().catch((e: unknown) => setError(errorText(e))) }} />
            {view === null && error === null ? <Skeleton label="preview servers" rows={2} rowHeight={20} gap={20} /> : null}
            {view === null ? null : (
              <>
                <div style={st(row)}>
                  <label htmlFor={`${ids}-minutes`} style={st(label)}>Stop after (minutes)</label>
                  <Num id={`${ids}-minutes`} label="Stop after (minutes)" value={draft.minutes} onChange={(minutes) => setDraft((held) => ({ ...held, minutes }))} min={1} max={SERVER_STOP_MAX.minutes} width={100} error={problems.minutes} />
                </div>
                <div style={st(row)}>
                  <label htmlFor={`${ids}-pinned`} style={st(label)}>Pinned threads, stop after (hours)</label>
                  <Num id={`${ids}-pinned`} label="Pinned threads, stop after (hours)" value={draft.pinnedHours} onChange={(pinnedHours) => setDraft((held) => ({ ...held, pinnedHours }))} placeholder="never" min={1} max={SERVER_STOP_MAX.pinnedHours} width={100} error={problems.pinnedHours} />
                </div>
                <Foot>
                  <Act kind="pill" busyText="SAVING…" doneText="Saved" disabled={problems.minutes !== null || problems.pinnedHours !== null} task={async () => apply(await api.saveServerStop(setting))}>Save preview servers</Act>
                  <Act busyText="RESETTING…" doneText="Reset" task={async () => apply(await api.saveServerStop(view.defaults))}>Reset to defaults</Act>
                </Foot>
              </>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}
