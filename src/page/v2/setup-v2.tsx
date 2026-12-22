import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { ProviderInstance } from '../../config/config.js'
import type { ModelTable, SelectedModel } from '../../model-select/types.js'
import type { RepoApplyResult, RepoSetupRow } from '../../onboard/types.js'
import { errorText } from '../error-text.js'
import type { HubSettings } from '../hub-settings.js'
import type { HubSetupView } from '../hub-setup-types.js'
import type { Storage } from '../project-select.js'
import type { SetupApi, SetupData } from '../setup-types.js'
import type { LimitsView } from '../settings-types.js'
import { BusyError, BusyLabel, useBusy, type Busy } from './busy.js'
import { MONO, navHref, st, StatusLine, useV2Theme } from './frame.js'
import {
  ownersOf, PRESETS, presetOf, repoRows, setupV2Model, statusText,
  type LimitValues, type ModelCell, type ModelRow, type Section, type SetupV2Model, type SetupV2Sample, type StepTag,
} from './setup-v2-model.js'
import { v2ThemeCss, V2_CHOICES, type V2Choice } from './theme.js'
import { startVisiblePoll } from './visible-poll.js'
import './setup-v2.css'

// reqts/v2-setup.md: the redesigned Setup page at `/setup` (the former current page is retired). The shell is `reqts/mockups/v2-subpages/setup.html`;
// each of the eight steps is its approved section mockup (`reqts/mockups/v2-setup-sections/<n>-*.dc.html`). It reads the hub's `setup-page`, `setup`, `limits`,
// `story-budget` and `model-select` services and writes through their existing verbs. Values the hub does not have yet render only from `sample`, labeled `(sample)`.

/** The hub calls the page makes, as the current hub setup page makes them (`src/page/hub-settings.ts`). */
type SetupV2HubApi = Pick<HubSettings, 'setup' | 'limits' | 'storyBudget' | 'modelSelect' | 'saveLimits' | 'saveStoryBudget' | 'resetStoryBudget' | 'saveModelSelect' | 'setupGo' | 'setupPair' | 'revokeMachine'>

export interface SetupV2Props {
  hub: SetupV2HubApi
  /** The hub's `setup` service: detection, apply-repos, apply-repo-setup, record-choice, sign-in, apply-first-view (`src/page/setup-api.ts`). */
  steps: SetupApi
  /** Leaves the page; `location.assign` in the browser. */
  navigate: (url: string) => void
  /** Puts a command on the clipboard; a throw or a rejection reads as a failed copy. Default: `navigator.clipboard.writeText`. */
  copy?: (text: string) => void | Promise<void>
  /** The address another machine opens the hub at; the pairing field starts with it. Default: `location.origin`. */
  hubUrl?: string
  /** The hub runs with no agent of its own (section 2 state D). The hub does not send this yet; only fixtures set it. */
  hubOnly?: boolean
  /** Values the hub does not have yet; fixtures only. */
  sample?: SetupV2Sample
  /** The prefs storage for the theme choice. Default: the browser's. */
  storage?: Storage
}

interface Loaded {
  hub: HubSetupView
  steps: SetupData | null
  limits: LimitsView | null
  budget: { launches: number; turns: number; hours: number } | null
  models: { threshold: number; overridden: boolean; providers: ProviderInstance[] } | null
  /** docketship#5464: the error text of each read that failed, null for a read that answered. A failed read degrades its own steps only. */
  problems: { steps: string | null; limits: string | null; models: string | null }
}

const CHECK = <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="var(--v2-on-fill)" strokeWidth="1.9"><path d="M2 6.3l2.7 2.6L10 3.2" /></svg>
const SMALL_CHECK = <svg aria-hidden="true" width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="var(--v2-on-fill)" strokeWidth="2.2"><path d="M2 6.3l2.7 2.6L10 3.2" /></svg>
const TAG_COLOR: Record<StepTag, string> = { DONE: 'var(--v2-green-text)', 'TO DO': 'var(--v2-text)', 'YOUR MOVE': 'var(--v2-text)', BLOCKED: 'var(--v2-amber-text)', WAITING: 'var(--v2-faint)', LISTING: 'var(--v2-faint)' }
const THEME_LABEL: Record<V2Choice, string> = { system: 'SYSTEM', light: 'LIGHT', dark: 'DARK' }
const SAMPLE = ' (sample)'

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
const capital = (s: string): string => (s === '' ? s : s[0]!.toUpperCase() + s.slice(1))
const shortName = (repo: string): string => repo.split('/')[1] ?? repo
const hhmm = (iso: string): string => {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? iso : `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}
/** A long pairing code shown as its head and tail, as the mockup draws it; Copy copies the whole command. */
const shortCode = (code: string): string => (code.length > 24 ? `${code.slice(0, 12)}…${code.slice(-4)}` : code)
/** `owner/repo#N` from an issue URL, shown as the mockup's `repo#N`. */
const issueLabel = (url: string): string => {
  const m = /github\.com\/[^/]+\/([^/]+)\/issues\/(\d+)/.exec(url)
  return m === null ? url : `${m[1]}#${m[2]}`
}

/** The step's number ring: a filled check when done, a solid ring to do, a dashed amber ring blocked, a dashed faint ring waiting. */
function Ring({ s }: { s: Section }): JSX.Element {
  if (s.tag === 'DONE') return <span style={st('width: 24px; height: 24px; border-radius: 12px; background: var(--v2-text); display: inline-flex; align-items: center; justify-content: center')}>{CHECK}</span>
  const base = `font-family: ${MONO}; width: 24px; height: 24px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; box-sizing: border-box`
  if (s.tag === 'BLOCKED') return <span style={st(`${base}; border: 1.5px dashed var(--v2-amber-text); color: var(--v2-amber-text); font-weight: 700`)}>{s.n}</span>
  if (s.tag === 'WAITING') return <span style={st(`${base}; border: 1.5px dashed var(--v2-faint); color: var(--v2-faint)`)}>{s.n}</span>
  return <span style={st(`${base}; border: 1.5px solid var(--v2-text); font-weight: 700`)}>{s.n}</span>
}

/** One step: the ring, the title row with where it runs and its tag, and the body. */
function Step({ s, first, gap = 10, children }: { s: Section; first: boolean; gap?: number; children: ReactNode }): JSX.Element {
  return (
    <div role="group" aria-label={s.title} id={`step-${s.n}`} data-step={s.id} data-state={s.state} style={st(`display: grid; grid-template-columns: 34px minmax(0, 1fr); column-gap: 14px; padding: 16px 0; border-top: ${first ? '0' : '1px solid var(--v2-hairline)'}`)}>
      <span style={st('padding-top: 1px')}><Ring s={s} /></span>
      <div style={st(`min-width: 0; display: flex; flex-direction: column; gap: ${gap}px`)}>
        <div style={st('display: flex; align-items: baseline; gap: 12px')}>
          <span style={st('font-weight: 600; font-size: 14px')}>{s.title}</span>
          <span className="v2s-cap">{s.runsIn}</span>
          <span style={st('flex-grow: 1')} />
          <span className="v2s-tag" data-testid="v2-setup-tag" style={st(`color: ${TAG_COLOR[s.tag]}`)}>{s.tag}</span>
        </div>
        {children}
      </div>
    </div>
  )
}

/** A button's content while a call runs: the spinner and `busyText`; otherwise `idle`. A button whose success changes the page shows no "Done" word. */
const busyLabel = (busy: Busy, busyText: string, idle: ReactNode): ReactNode => (busy.phase === 'busy' ? <><span className="v2-spin" aria-hidden="true" />{busyText}</> : idle)

/** A command with a Copy button: "Copied ✓" after it copies, the error beside it when the clipboard refuses, and the full text one click away when the command is shown shortened. */
function Command({ text, shown, copy }: { text: string; shown?: string; copy: (text: string) => void | Promise<void> }): JSX.Element {
  const busy = useBusy()
  return (
    <>
      <code className="v2s-cmd" title={text}>{shown ?? text}</code>
      <button type="button" className="v2s-ghost" aria-busy={busy.phase === 'busy' ? 'true' : undefined} onClick={() => void busy.run(async () => { await copy(text) })}>
        <BusyLabel phase={busy.phase} busyText="Copying…" doneText="Copied">Copy</BusyLabel>
      </button>
      <BusyError phase={busy.phase} error={busy.error} />
      {shown !== undefined && shown !== text ? <details className="v2s-full"><summary>Show the full command</summary><code className="v2s-cmd v2s-full-cmd">{text}</code></details> : null}
    </>
  )
}

/** A failed read in place of a step's body: the error and the button that reads again. */
function Unread({ text, retry, label }: { text: string; retry: () => Promise<void>; label: string }): JSX.Element {
  const busy = useBusy()
  return (
    <div style={st('display: flex; align-items: center; gap: 12px; flex-wrap: wrap')}>
      <span role="alert" style={st('color: var(--v2-red-text); font-size: 12px')}>{text}</span>
      <button type="button" className="v2s-ghost" disabled={busy.phase === 'busy'} onClick={() => void busy.run(retry)}>{busyLabel(busy, 'Reading…', label)}</button>
    </div>
  )
}

const Problem = ({ text }: { text: string | null }): JSX.Element | null => (text === null ? null : <span role="alert" style={st('color: var(--v2-red-text); font-size: 12px')}>{text}</span>)

// ── 1 Who ────────────────────────────────────────────────────────────────────────────────────────────────

function WhoBody({ m, sample, reload, copy }: { m: SetupV2Model; sample: SetupV2Sample | undefined; reload: () => void; copy: (t: string) => void | Promise<void> }): JSX.Element {
  const who = m.who
  if (who.kind === 'signed-in') {
    const counts = sample?.who === undefined ? '' : `, owner of ${sample.who.repos} repos and member of ${sample.who.orgs} organizations${SAMPLE}`
    return (
      <>
        <div style={st('display: flex; align-items: center; gap: 12px')}>
          <span aria-hidden="true" style={st('width: 32px; height: 32px; border-radius: 16px; background: var(--v2-track); border: 1px solid var(--v2-text); flex: none')} />
          <div style={st('display: flex; flex-direction: column; gap: 2px')}>
            <span>Signed in to GitHub as <a href={`https://github.com/${who.login}`}><b>{who.login}</b></a>{`${counts}.`}</span>
            <span className="v2s-muted">docketship reads these repos and writes labels, issues and pull requests as this account.</span>
          </div>
        </div>
        <div style={st('display: flex; align-items: center; gap: 12px; flex-wrap: wrap')}>
          <button type="button" className="v2s-ghost" onClick={reload}>Re-check</button>
          {sample?.who === undefined ? null : <><span className="v2s-cap">TOKEN SCOPES</span><span className="v2s-mono" style={st('font-size: 12px; color: var(--v2-muted)')}>{`${sample.who.scopes.join(' · ')}${SAMPLE}`}</span></>}
        </div>
      </>
    )
  }
  return (
    <>
      {who.kind === 'not-signed-in' ? (
        <span>GitHub is not signed in on <b>{who.hubName.toUpperCase()}</b>, the machine that runs the hub. Run this there (over SSH for a hub-only box; it signs in by device code), then press Re-check.</span>
      ) : (
        <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`Signed in as ${who.login}, but the token lacks the ${who.scope} scope${who.scope === 'workflow' ? ', so docketship cannot push a branch that edits a GitHub Actions file' : ''}.`}</span>
      )}
      <div style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
        <Command text={who.command} copy={copy} />
        <button type="button" className="v2s-pill" onClick={reload}>Re-check</button>
      </div>
    </>
  )
}

// ── 2 This machine ──────────────────────────────────────────────────────────────────────────────────────

/** docketship#5464: how often step 2 reads the hub while it waits for an agent, and how many reads before it stops (5 minutes). */
const MACHINE_POLL_MS = 5_000
const MACHINE_POLL_MAX = 60

type MachineRowView = SetupV2Model['machine']['rows'][number]

/** One paired machine. Revoke asks first: it disconnects the machine at once. */
function MachineRow({ r, hub, sample, reload }: { r: MachineRowView; hub: SetupV2HubApi; sample: SetupV2Sample | undefined; reload: () => void }): JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const busy = useBusy()
  const revoke = (): void => { void busy.run(async () => { await hub.revokeMachine(r.id); setConfirming(false); reload() }) }
  return (
    <div data-testid="v2-setup-machine" style={st('display: flex; align-items: center; gap: 12px; min-height: 38px; flex-wrap: wrap; border-top: 1px solid var(--v2-hairline)')}>
      <span className="v2s-mono" style={st('font-size: 13px; font-weight: 700')}>{r.label.toUpperCase()}</span>
      {r.hub ? <span className="v2s-cap">THIS MACHINE · HUB</span> : null}
      <span className="v2s-muted" style={st('flex-grow: 1')}>{`${r.hub && sample?.t3Port !== undefined ? `T3 Code answers on port ${sample.t3Port}${SAMPLE} · ` : ''}${r.connected ? 'agent connected' : 'agent not connected'}`}</span>
      {confirming ? (
        <>
          <span className="v2s-muted">{`Revoke ${r.label}? It stops starting stories until it pairs again.`}</span>
          <button type="button" className="v2s-pill" disabled={busy.phase === 'busy'} onClick={revoke}>{busyLabel(busy, 'Revoking…', 'Confirm revoke')}</button>
          <button type="button" className="v2s-ghost" disabled={busy.phase === 'busy'} onClick={() => { setConfirming(false); busy.reset() }}>Cancel</button>
        </>
      ) : <button type="button" className="v2s-ghost" onClick={() => setConfirming(true)}>Revoke</button>}
      <BusyError phase={busy.phase} error={busy.error} />
    </div>
  )
}

function MachineBody({ m, hub, hubUrl, sample, reload, copy }: { m: SetupV2Model; hub: SetupV2HubApi; hubUrl: string; sample: SetupV2Sample | undefined; reload: () => void; copy: (t: string) => void | Promise<void> }): JSX.Element {
  const { machine } = m
  const [adding, setAdding] = useState(false)
  const [url, setUrl] = useState(hubUrl)
  const [pairing, setPairing] = useState<{ code: string; command: string; expiresAt: string } | null>(null)
  const pairBusy = useBusy()
  const pair = (): void => {
    void pairBusy.run(async () => {
      try { setPairing(await hub.setupPair(url.trim())) } catch (e) { setPairing(null); throw e }
    })
  }
  // The agent reports on its own time: read the hub again every 5 s while no agent is connected (or a code waits), for at most 5 minutes.
  const waiting = machine.kind !== 'connected' || pairing !== null
  const [gaveUp, setGaveUp] = useState(false)
  useEffect(() => {
    if (!waiting || gaveUp) return undefined
    let reads = 0
    const timer = setInterval(() => {
      reads += 1
      reload()
      if (reads >= MACHINE_POLL_MAX) { clearInterval(timer); setGaveUp(true) }
    }, MACHINE_POLL_MS)
    return () => clearInterval(timer)
  }, [waiting, gaveUp, reload])
  const recheck = (
    <div style={st('display: flex; align-items: center; gap: 12px; flex-wrap: wrap')}>
      <button type="button" className="v2s-ghost" onClick={() => { setGaveUp(false); reload() }}>Re-check</button>
      {gaveUp ? <span className="v2s-muted">Stopped checking after 5 minutes. Press Re-check to look again.</span> : <span className="v2s-cap">READS THE HUB EVERY 5 SECONDS FOR 5 MINUTES</span>}
    </div>
  )
  const shownCommand = pairing === null ? '' : pairing.command.replace(pairing.code, shortCode(pairing.code))
  const hubName = capital(machine.hubName)
  const rows = machine.rows.length === 0 ? null : (
    <div style={st('display: flex; flex-direction: column; border-bottom: 1px solid var(--v2-hairline)')}>
      {machine.rows.map((r) => <MachineRow key={r.id} r={r} hub={hub} sample={sample} reload={reload} />)}
    </div>
  )
  const expiry = pairing === null ? null : `THE CODE WORKS ONCE AND EXPIRES AT ${hhmm(pairing.expiresAt)} · THE MACHINE APPEARS ABOVE WHEN ITS AGENT CONNECTS`
  const urlField = (
    <div style={st('display: flex; align-items: center; gap: 12px; flex-wrap: wrap')}>
      <label htmlFor="v2s-hub-url">Hub address the other machine opens</label>
      <input id="v2s-hub-url" className="v2s-input" aria-label="Hub address the other machine opens" value={url} onChange={(e) => setUrl(e.target.value)} />
    </div>
  )
  const issue = (label: string): JSX.Element => <button type="button" className="v2s-pill" disabled={pairBusy.phase === 'busy'} onClick={pair}>{busyLabel(pairBusy, 'Issuing…', label)}</button>

  if (machine.kind === 'hub-only') {
    return (
      <>
        <span>{`${machine.hubName.toUpperCase()} runs the hub and keeps its store, but it does not run T3 Code, so it starts no story. Pair each machine that runs T3 Code.`}</span>
        <div style={st('display: flex; flex-direction: column; border-bottom: 1px solid var(--v2-hairline)')}>
          <div style={st('display: flex; align-items: center; gap: 12px; height: 38px; border-top: 1px solid var(--v2-hairline)')}>
            <span className="v2s-mono" style={st('font-size: 13px; font-weight: 700')}>{machine.hubName.toUpperCase()}</span>
            <span className="v2s-cap">HUB ONLY · NO AGENT</span>
            <span className="v2s-muted" style={st('flex-grow: 1')}>{`reachable at ${hubUrl}`}</span>
          </div>
        </div>
        {urlField}
        <div style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
          <span>On the laptop or desktop that runs T3 Code:</span>
          {pairing === null ? issue('Issue a code') : (
            <>
              <Command text={pairing.command} shown={shownCommand} copy={copy} />
              {issue('New code')}
            </>
          )}
        </div>
        {pairing === null ? null : <span className="v2s-cap">{`THE CODE CARRIES THE HUB ADDRESS · IT WORKS ONCE AND EXPIRES AT ${hhmm(pairing.expiresAt)} · THE MACHINE APPEARS ABOVE WHEN ITS AGENT CONNECTS`}</span>}
        <BusyError phase={pairBusy.phase} error={pairBusy.error} />
        {recheck}
      </>
    )
  }

  return (
    <>
      {machine.kind === 'connected' ? (
        <span>{machine.rows.some((r) => r.hub) ? `${hubName} runs the hub and starts each story in T3 Code. Add another machine when one is not enough.` : `${hubName} runs the hub; the machines below start each story in T3 Code.`}</span>
      ) : (
        <span>{`The hub runs on ${hubName}, but no agent has reported yet, so no machine can start a story. Run this on the machine that runs T3 Code:`}</span>
      )}
      {machine.kind === 'none' ? (
        <div style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
          <Command text="npx docketship setup" copy={copy} />
          <span className="v2s-cap">THIS STEP TURNS DONE WHEN THE AGENT CONNECTS</span>
        </div>
      ) : null}
      {rows}
      {adding ? (
        <>
          <div style={st('display: flex; align-items: center; gap: 12px; flex-wrap: wrap')}>
            <label htmlFor="v2s-hub-url">Hub address the other machine opens</label>
            <input id="v2s-hub-url" className="v2s-input" aria-label="Hub address the other machine opens" value={url} onChange={(e) => setUrl(e.target.value)} />
            {issue('Issue a code')}
          </div>
          <span className="v2s-muted">{`A LAN address, a tailnet name or a public HTTPS URL. A localhost address reaches only ${hubName}.`}</span>
          {pairing === null ? null : (
            <>
              <div style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
                <span>Run on the other machine:</span>
                <Command text={pairing.command} shown={shownCommand} copy={copy} />
              </div>
              <span className="v2s-cap">{expiry}</span>
            </>
          )}
        </>
      ) : machine.kind === 'connected' ? <div><button type="button" className="v2s-ghost" onClick={() => setAdding(true)}>Add another machine</button></div> : null}
      <BusyError phase={pairBusy.phase} error={pairBusy.error} />
      {waiting ? recheck : null}
    </>
  )
}

// ── 3 Limits ────────────────────────────────────────────────────────────────────────────────────────────

type LimitField = keyof LimitValues
const FIELDS: ReadonlyArray<{ field: LimitField; label: (machine: string) => string; note?: string }> = [
  { field: 'threads', label: (m) => `Stories at once on ${m}` },
  { field: 'perHour', label: () => 'Starts per hour', note: '0 PAUSES AUTOSTART' },
  { field: 'launches', label: () => 'Launches per story' },
  { field: 'turns', label: () => 'Turns per story' },
  { field: 'hours', label: () => 'Hours per story' },
]

const sameLimits = (a: LimitValues, b: LimitValues): boolean => a.threads === b.threads && a.perHour === b.perHour && a.launches === b.launches && a.turns === b.turns && a.hours === b.hours
const validLimits = (v: LimitValues): boolean => Number.isInteger(v.threads) && v.threads >= 1 && Number.isInteger(v.perHour) && v.perHour >= 0 && Number.isInteger(v.launches) && v.launches >= 1 && Number.isInteger(v.turns) && v.turns >= 1 && v.hours > 0

function LimitsBody({ m, view, hub, reload }: { m: SetupV2Model; view: LimitsView; hub: SetupV2HubApi; reload: () => void }): JSX.Element {
  const { limits } = m
  const hubName = capital(limits.hubName)
  const [draft, setDraft] = useState<Record<LimitField, string>>(() => ({ threads: String(limits.values.threads), perHour: String(limits.values.perHour), launches: String(limits.values.launches), turns: String(limits.values.turns), hours: String(limits.values.hours) }))
  const [advanced, setAdvanced] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const values: LimitValues = { threads: Number(draft.threads), perHour: Number(draft.perHour), launches: Number(draft.launches), turns: Number(draft.turns), hours: Number(draft.hours) }
  const preset = presetOf(values)
  const defaultPreset = presetOf(limits.defaults)

  const busy = useBusy()
  const current = limits.values
  /** Writes what changed from the saved values; `all` (a preset pick) writes every field. A field left alone keeps what the hub holds, including a null (unlimited) cap. */
  const save = (next: LimitValues, all: boolean): void => {
    if (!validLimits(next)) { setProblem('Each limit is a whole number of at least 1; starts per hour may be 0, and hours is above 0.'); return }
    setProblem(null)
    const machineChanged = all || next.threads !== current.threads || next.perHour !== current.perHour
    const budgetChanged = all || next.launches !== current.launches || next.turns !== current.turns || next.hours !== current.hours
    if (!machineChanged && !budgetChanged) return
    const machine = { ...view.limits.machine, ...(all || next.threads !== current.threads ? { maxThreads: next.threads } : {}), ...(all || next.perHour !== current.perHour ? { autostartsPerHour: next.perHour } : {}) }
    const d = limits.defaults
    const budget = { launches: next.launches, turns: next.turns, hours: next.hours }
    void busy.run(async () => {
      let machineSaved = false
      try {
        if (machineChanged) { await hub.saveLimits({ ...view.limits, machine }); machineSaved = true }
        if (budgetChanged) { if (budget.launches === d.launches && budget.turns === d.turns && budget.hours === d.hours) await hub.resetStoryBudget(); else await hub.saveStoryBudget(budget) }
      } catch (e) {
        reload()
        throw new Error(machineSaved && budgetChanged ? `The machine limits saved. The story limits did not: ${errorText(e)}` : `Nothing saved: ${errorText(e)}`)
      }
      reload()
    })
  }
  const pick = (v: LimitValues): void => {
    setDraft({ threads: String(v.threads), perHour: String(v.perHour), launches: String(v.launches), turns: String(v.turns), hours: String(v.hours) })
    save(v, true)
  }

  const head = advanced
    ? preset === 'custom' ? `Custom: ${values.threads} at once, ${values.perHour} starts an hour. No preset matches, so none is picked.` : `${PRESETS.find((p) => p.id === preset)!.label}: ${values.threads} at once, ${values.perHour} starts an hour.`
    : `How much work docketship may start at once on ${hubName}. Pick the one that fits; a pick saves it.`

  return (
    <>
      <span>{head}</span>
      {advanced ? (
        <div role="radiogroup" aria-label="Limits preset" style={st('display: flex; gap: 8px; flex-wrap: wrap')}>
          {PRESETS.map((p) => <button key={p.id} type="button" role="radio" aria-checked={preset === p.id} className={preset === p.id ? 'v2s-chip on' : 'v2s-chip'} onClick={() => pick(p.values)}>{p.label}</button>)}
          {preset === 'custom' ? <span style={st('font-size: 12px; border-radius: 999px; padding: 5px 12px; background: var(--v2-text); color: var(--v2-on-fill); font-weight: 600')}>Custom</span> : null}
        </div>
      ) : (
        <div role="radiogroup" aria-label="Limits preset" className="v2s-presets" style={st('display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px')}>
          {PRESETS.map((p) => {
            const on = preset === p.id
            return (
              <button key={p.id} type="button" role="radio" aria-checked={on} onClick={() => pick(p.values)} style={st(`font: inherit; text-align: left; background: ${on ? 'var(--v2-hover)' : 'none'}; color: var(--v2-text); border: ${on ? '1.5px solid var(--v2-text)' : '1px solid var(--v2-hairline)'}; border-radius: 14px; padding: 14px 16px; display: flex; flex-direction: column; gap: 6px; cursor: pointer`)}>
                <span style={st('display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px')}>
                  <span style={st(`width: 12px; height: 12px; border-radius: 6px; border: ${on ? '3.5px solid var(--v2-text)' : '1.5px solid var(--v2-faint)'}; box-sizing: border-box`)} />
                  {p.label}
                  {defaultPreset === p.id ? <span className="v2s-cap" style={st('font-weight: 400')}>DEFAULT</span> : null}
                </span>
                <span className="v2s-muted">{p.blurb(hubName)}</span>
                <span className="v2s-mono" style={st('font-size: 12px')}>{`${p.values.threads} at once · ${p.values.perHour} starts / hour`}</span>
              </button>
            )
          })}
        </div>
      )}
      {advanced ? (
        <>
          <div style={st('display: flex; flex-direction: column; border-bottom: 1px solid var(--v2-hairline)')}>
            {FIELDS.map(({ field, label, note }) => {
              const def = String(limits.defaults[field])
              const changed = draft[field] !== def
              return (
                <div key={field} className="v2s-adv" style={st('display: grid; grid-template-columns: 260px 110px minmax(0, 1fr) auto; align-items: center; column-gap: 16px; height: 44px; border-top: 1px solid var(--v2-hairline)')}>
                  <label htmlFor={`v2s-limit-${field}`}>{label(hubName)}</label>
                  <input id={`v2s-limit-${field}`} className="v2s-num" type="number" min={field === 'perHour' ? 0 : field === 'hours' ? 0.1 : 1} step={field === 'hours' ? 0.1 : 1} value={draft[field]} style={changed ? st('border-width: 1.5px') : undefined} onChange={(e) => setDraft((d) => ({ ...d, [field]: e.target.value }))} onBlur={() => { if (!sameLimits(values, current)) save(values, false) }} />
                  <span className="v2s-cap">{`DEFAULT ${def}${changed ? ' · CHANGED' : ''}${note === undefined ? '' : ` · ${note}`}`}</span>
                  <button type="button" className="v2s-ghost" disabled={!changed} onClick={() => { setDraft({ ...draft, [field]: def }); save({ ...values, [field]: limits.defaults[field] }, false) }}>Reset</button>
                </div>
              )
            })}
          </div>
          <span className="v2s-muted">A story that spends its launches, turns or hours parks for a decision. A button press still starts a thread when starts per hour is 0.</span>
          <div><button type="button" className="v2s-ghost" aria-expanded="true" onClick={() => setAdvanced(false)}>Hide advanced limits</button></div>
        </>
      ) : (
        <div style={st('display: flex; align-items: center; gap: 12px; flex-wrap: wrap')}>
          <button type="button" className="v2s-ghost" aria-expanded="false" onClick={() => setAdvanced(true)}>Advanced limits</button>
          <span className="v2s-cap">{`EACH STORY MAY USE ${values.launches} LAUNCHES, ${values.turns} TURNS AND ${values.hours} HOURS, THEN PARKS FOR A DECISION`}</span>
        </div>
      )}
      <Problem text={problem} />
      <BusyError phase={busy.phase} error={busy.error} />
      <span className="v2s-cap" aria-live="polite"><BusyLabel phase={busy.phase} busyText="Saving…" doneText="Saved">{''}</BusyLabel></span>
    </>
  )
}

// ── 4 Models ────────────────────────────────────────────────────────────────────────────────────────────

const LANE_NAME = { claude: 'Claude lane', openrouter: 'OpenRouter lane' } as const

/** The cell after a model pick (the effort kept when the new model takes it, else the model's default) or an effort pick. */
function nextCell(cell: SelectedModel, providers: readonly ProviderInstance[], change: { model?: string; effort?: string }): SelectedModel {
  const model = change.model ?? cell.model
  const listed = providers.find((p) => p.instanceId === cell.instanceId)?.models.find((m) => m.model === model)
  const reasoning = listed?.reasoning
  const held = String(cell.options?.[0]?.value ?? '')
  const effort = change.effort ?? (reasoning === undefined || reasoning.levels.some((l) => l.id === held) ? held : (reasoning.defaultLevel ?? reasoning.levels[0]?.id ?? ''))
  const optionId = reasoning?.optionId ?? cell.options?.[0]?.id
  return { instanceId: cell.instanceId, model, ...(effort === '' || optionId === undefined ? {} : { options: [{ id: optionId, value: effort }] }) }
}

function ModelPick({ row, lane, cell, onPick }: { row: ModelRow; lane: 'claude' | 'openrouter'; cell: ModelCell; onPick: (change: { model?: string; effort?: string }) => void }): JSX.Element {
  const models = cell.models.includes(cell.model) ? cell.models : [cell.model, ...cell.models]
  const efforts = cell.effort === '' || cell.efforts.includes(cell.effort) ? cell.efforts : [cell.effort, ...cell.efforts]
  return (
    <td>
      <div className="v2s-pick">
        <select className="v2s-sel" aria-label={`${row.label}, ${LANE_NAME[lane]} model`} value={cell.model} style={cell.replaced ? st('border-color: var(--v2-amber-text)') : undefined} onChange={(e) => onPick({ model: e.target.value })}>
          {models.map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
        <select className="v2s-sel eff" aria-label={`${row.label}, ${LANE_NAME[lane]} effort`} value={cell.effort} disabled={efforts.length === 0} onChange={(e) => onPick({ effort: e.target.value })}>
          {efforts.length === 0 ? <option value="">–</option> : efforts.map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
      </div>
      {cell.replaced ? <span className="v2s-cap" style={st('display: block; margin-top: 6px; color: var(--v2-amber-text); font-weight: 700')}>REPLACED · T3 DOES NOT LIST THE MODEL SAVED HERE</span> : null}
    </td>
  )
}

function ModelsBody({ m, table, providers, hub, reload }: { m: SetupV2Model; table: ModelTable; providers: readonly ProviderInstance[]; hub: SetupV2HubApi; reload: () => void }): JSX.Element {
  const { models } = m
  const busy = useBusy()
  const hubName = capital(models.hubName)
  if (models.kind !== 'table') {
    return (
      <>
        <span style={st('color: var(--v2-amber-text); font-weight: 600')}>
          {models.kind === 'hub-only' ? 'No T3 machine is paired yet, so T3 reports no models to this hub. Pair a T3 machine in step 2 first.' : `T3 on ${hubName} reports no signed-in provider, so no story can run. Sign in to Claude or OpenRouter in T3 Code's Settings, then press Re-check.`}
        </span>
        <div style={st('display: flex; gap: 10px; align-items: center')}><button type="button" className="v2s-ghost" onClick={reload}>Re-check</button><span className="v2s-cap">THE TABLE FILLS FROM WHAT T3 REPORTS</span></div>
      </>
    )
  }
  const pick = (row: ModelRow, lane: 'claude' | 'openrouter', change: { model?: string; effort?: string }): void => {
    const next: ModelTable = { ...table, [row.tier]: { ...table[row.tier], [lane]: nextCell(table[row.tier][lane], providers, change) } }
    void busy.run(async () => { await hub.saveModelSelect({ threshold: models.threshold, table: next }); reload() })
  }
  return (
    <>
      <span>docketship sizes each story as menial, daily or deep, then runs it on the Claude lane while your Claude account has room, and on the OpenRouter lane once it runs out. Each cell starts on a model T3 reports; pick another here or later in Settings.</span>
      <table className="v2s-models">
        <thead><tr><th className="v2s-cap" style={st('width: 34%')}>TIER · WHAT GOES HERE</th><th className="v2s-cap" style={st('width: 30%')}>CLAUDE LANE · RUNS FIRST</th><th className="v2s-cap">OPENROUTER LANE · WHEN CLAUDE IS OUT</th></tr></thead>
        <tbody>
          {models.rows.map((row) => (
            <tr key={row.tier}>
              <th scope="row" style={st('font-weight: 400')}><span style={st('font-weight: 600; font-size: 14px')}>{row.label}</span><br /><span className="v2s-muted">{row.blurb}</span></th>
              <ModelPick row={row} lane="claude" cell={row.cells.claude} onPick={(c) => pick(row, 'claude', c)} />
              <ModelPick row={row} lane="openrouter" cell={row.cells.openrouter} onPick={(c) => pick(row, 'openrouter', c)} />
            </tr>
          ))}
        </tbody>
      </table>
      <span className="v2s-cap">EACH MENU LISTS ONLY THE MODELS T3 REPORTS FOR THAT LANE&apos;S PROVIDER · THE SECOND MENU IS THE EFFORT THAT MODEL TAKES</span>
      <span className="v2s-cap">{`CLAUDE LANE: ${models.claudeProvider.toUpperCase()} IN T3 · OPENROUTER LANE: ${models.openrouterProvider.toUpperCase()} IN T3 · THE OPENROUTER LANE OPENS AT ${models.threshold}% OF THE 7-DAY WINDOW`}</span>
      <span className="v2s-cap">{`${models.rows.length * 2} CELLS SET ACROSS ${models.rows.length} TIERS · ${models.rows.reduce((n, r) => n + Number(r.cells.claude.replaced) + Number(r.cells.openrouter.replaced), 0)} REPLACED`}</span>
      <BusyError phase={busy.phase} error={busy.error} />
      <span className="v2s-cap" aria-live="polite"><BusyLabel phase={busy.phase} busyText="Saving…" doneText="Saved">{''}</BusyLabel></span>
    </>
  )
}

// ── 5 Repos ─────────────────────────────────────────────────────────────────────────────────────────────

const ROWS_FIRST = 8
const ROWS_MORE = 25
const OWNERS_SHOWN = 3
const X_ICON = <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" stroke="var(--v2-on-fill)" strokeWidth="1.6"><path d="M2 2l6 6M8 2l-6 6" /></svg>
const SEARCH_ICON = <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>

function ReposBody({ m, login, tracked, hub, steps, sample, reload }: { m: SetupV2Model; login: string | null; tracked: number; hub: Pick<SetupV2HubApi, 'setupGo'>; steps: SetupApi; sample: SetupV2Sample | undefined; reload: () => void }): JSX.Element {
  const { repos } = m
  const [chosen, setChosen] = useState<string[]>(repos.candidates)
  const [q, setQ] = useState('')
  const [owner, setOwner] = useState('all')
  const [limit, setLimit] = useState(ROWS_FIRST)
  const [allOwners, setAllOwners] = useState(false)
  const trackBusy = useBusy()
  const owners = useMemo(() => ownersOf(repos.all, login), [repos.all, login])
  // docketship#5464: a candidate the hub reports on a later read joins the chosen repos once; one the user removed stays removed.
  const seen = useRef(new Set(repos.candidates))
  useEffect(() => {
    const fresh = repos.candidates.filter((c) => !seen.current.has(c))
    if (fresh.length === 0) return
    for (const c of fresh) seen.current.add(c)
    setChosen((cur) => [...cur, ...fresh.filter((c) => !cur.includes(c))])
  }, [repos.candidates])

  if (repos.kind === 'listing') {
    const lines = sample?.listing ?? []
    return (
      <>
        <span>{`Listing the repos ${login ?? 'the account'} can reach: the account first, then each of its organizations. Search works on what has arrived.${SAMPLE}`}</span>
        <div style={st('display: flex; flex-direction: column; border-bottom: 1px solid var(--v2-hairline)')}>
          {lines.map((l) => (
            <div key={l.owner} style={st('display: grid; grid-template-columns: 220px 120px minmax(0, 1fr); align-items: center; height: 34px; border-top: 1px solid var(--v2-hairline)')}>
              <span className="v2s-mono" style={l.state === 'waiting' ? st('color: var(--v2-faint)') : undefined}>{l.owner}</span>
              {l.state === 'done' ? <span className="v2s-mono" style={st('color: var(--v2-green-text); font-weight: 700')}>{`${l.count ?? 0} repos`}</span> : <span className="v2s-mono" style={st('color: var(--v2-faint)')}>{l.state === 'listing' ? 'listing…' : 'waiting'}</span>}
              {l.state === 'done' ? <span className="v2s-cap">DONE</span> : l.state === 'listing' ? <span style={st('height: 4px; border-radius: 2px; background: var(--v2-track); position: relative; overflow: hidden')}><span style={st('position: absolute; left: 0; top: 0; bottom: 0; width: 40%; background: var(--v2-text)')} /></span> : <span />}
            </div>
          ))}
        </div>
      </>
    )
  }
  if (repos.kind === 'done') return <span>{repos.summary ?? `${plural(tracked, 'repo', 'repos')} tracked.`}</span>
  if (repos.kind === 'blocked') return <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{repos.reason}</span>
  if (repos.kind === 'waiting') return <span className="v2s-muted">The hub has not answered its setup detection yet.</span>

  const toggle = (name: string): void => setChosen((c) => (c.includes(name) ? c.filter((x) => x !== name) : [...c, name]))
  const rows = repoRows(repos.all, { q, owner, limit })
  const matching = repoRows(repos.all, { q, owner, limit: Number.POSITIVE_INFINITY }).length
  const filtered = q.trim() !== '' || owner !== 'all'
  const details = sample?.repoDetails
  const shownLine = `${filtered ? `${rows.length} MATCH` : `${rows.length} OF ${repos.all.length} SHOWN`}${details === undefined ? '' : ` · NEWEST PUSH FIRST${SAMPLE.toUpperCase()}`}`
  const ownerChips = allOwners ? owners : owners.slice(0, OWNERS_SHOWN)
  const hiddenOwners = owners.length - OWNERS_SHOWN
  const track = (): void => {
    // docketship#5278: `applyRepos` adds the machine's registry entries only. The hub's `setup-page:go` writes `autostart:repos` and `setup:completed-at`, which switch autostart on for the repos and offer the first-run walkthrough.
    void trackBusy.run(async () => { await steps.applyRepos(chosen); await hub.setupGo(chosen); reload() })
  }
  return (
    <>
      <span>Check the repos docketship should track. It reads their issues and pull requests and starts a story from each issue an epic lists. Start with one or two; add more in Settings.</span>
      {repos.all.length === 0 ? <span className="v2s-muted">{m.repos.reason ?? 'The hub offers no repo yet: its registry lists none and the GitHub account shows none.'}</span> : null}
      <div style={st('display: flex; flex-direction: column; gap: 6px')}>
        <span className="v2s-cap">{`CHOSEN · ${chosen.length}`}</span>
        {chosen.length === 0 ? <span className="v2s-muted">None yet. Search below and check a repo.</span> : null}
        <div style={st('display: flex; gap: 8px; flex-wrap: wrap')}>
          {chosen.map((c) => (
            <button key={c} type="button" className="v2s-remove" aria-label={`Remove ${c}`} onClick={() => toggle(c)} style={st(`font: inherit; font-family: ${MONO}; font-size: 12px; background: var(--v2-text); color: var(--v2-on-fill); border: 0; border-radius: 999px; padding: 5px 10px 5px 14px; display: inline-flex; gap: 8px; align-items: center; cursor: pointer`)}>{c}{X_ICON}</button>
          ))}
        </div>
      </div>
      <div style={st('display: flex; gap: 10px; align-items: center; flex-wrap: wrap')}>
        <label className="v2s-search" style={st('display: inline-flex; align-items: center; gap: 8px; border: 1.5px solid var(--v2-text); border-radius: 999px; padding: 0 14px; height: 34px; width: 320px; box-sizing: border-box')}>
          {SEARCH_ICON}
          <input type="search" aria-label="Search repos" placeholder={`Search ${repos.all.length} repos by name`} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <div role="group" aria-label="Owner" style={st('display: flex; gap: 6px; flex-wrap: wrap')}>
          <button type="button" className={owner === 'all' ? 'v2s-chip on' : 'v2s-chip'} onClick={() => setOwner('all')}>All owners</button>
          {ownerChips.map((o) => <button key={o.owner} type="button" className={owner === o.owner ? 'v2s-chip on' : 'v2s-chip'} onClick={() => setOwner(o.owner)}>{o.owner === login ? `${o.owner} · ${o.count}` : o.owner}</button>)}
          {!allOwners && hiddenOwners > 0 ? <button type="button" className="v2s-chip" onClick={() => setAllOwners(true)}>{`+ ${hiddenOwners} more`}</button> : null}
        </div>
      </div>
      <div style={st('display: flex; flex-direction: column')}>
        {rows.map((name) => {
          const d = details?.[name]
          return (
            <label key={name} style={st('display: flex; align-items: center; gap: 12px; height: 40px; border-top: 1px solid var(--v2-hairline); cursor: pointer')}>
              <input type="checkbox" aria-label={name} checked={chosen.includes(name)} onChange={() => toggle(name)} style={st('width: 15px; height: 15px; margin: 0; accent-color: var(--v2-text)')} />
              <span className="v2s-mono" data-testid="v2-setup-repo" style={st('font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 0 1 auto')}>{name}</span>
              {d?.private === true ? <span className="v2s-cap">PRIVATE</span> : null}
              <span className="v2s-muted" style={st('flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap')}>{d?.desc ?? ''}</span>
              {d?.pushed === undefined ? null : <span className="v2s-cap" style={st('white-space: nowrap')}>{`PUSHED ${d.pushed}`}</span>}
            </label>
          )
        })}
        {rows.length === 0 && repos.all.length > 0 ? <div style={st('height: 40px; border-top: 1px solid var(--v2-hairline); display: flex; align-items: center; color: var(--v2-muted)')}>{`No repo matches “${q}”.`}</div> : null}
        <div style={st('display: flex; align-items: center; gap: 12px; height: 44px; border-top: 1px solid var(--v2-hairline)')}>
          {matching > rows.length ? <button type="button" className="v2s-ghost" onClick={() => setLimit((l) => l + ROWS_MORE)}>{`Show ${ROWS_MORE} more`}</button> : null}
          <span className="v2s-cap">{shownLine}</span>
        </div>
      </div>
      <div style={st('display: flex; align-items: center; gap: 12px; flex-wrap: wrap')}>
        <button type="button" className="v2s-pill" disabled={chosen.length === 0 || trackBusy.phase === 'busy'} onClick={track}>{busyLabel(trackBusy, 'Tracking…', `Track ${plural(chosen.length, 'repo', 'repos')}`)}</button>
        <span className="v2s-cap">THE BUTTON IS OFF WHEN NONE IS CHOSEN · REPO SETUP AND EVENTS COME NEXT, PER CHOSEN REPO</span>
      </div>
      <BusyError phase={trackBusy.phase} error={trackBusy.error} />
    </>
  )
}

// ── 6 Repo setup ────────────────────────────────────────────────────────────────────────────────────────

interface RowDraft { label: boolean; epic: boolean; doneWhen: string }

function RepoSetupBody({ m, tracked, steps, reload }: { m: SetupV2Model; tracked: number; steps: SetupApi; reload: () => void }): JSX.Element {
  const { repoSetup } = m
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({})
  const [results, setResults] = useState<RepoApplyResult[]>([])
  const applyBusy = useBusy()
  const created = results.filter((r) => r.ok && r.epicUrl !== undefined)
  const createdLine = created.length === 0 ? null : <span>{'Created epic '}{created.map((r, i) => <span key={r.repo}>{i > 0 ? ', ' : ''}<a href={r.epicUrl}>{issueLabel(r.epicUrl!)}</a></span>)}{'.'}</span>
  const failed = results.filter((r) => !r.ok)

  if (repoSetup.kind === 'done') {
    return <span>{`${repoSetup.summary ?? `Epic label in place on ${plural(tracked, 'repo', 'repos')}.`} `}{created.length === 0 ? null : <>{'Created epic '}{created.map((r, i) => <span key={r.repo}>{i > 0 ? ', ' : ''}<a href={r.epicUrl}>{issueLabel(r.epicUrl!)}</a></span>)}{'. '}</>}docketship drafts its stories next; they appear on Needs me for approval.</span>
  }
  if (repoSetup.kind === 'blocked') return <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{repoSetup.reason}</span>
  if (repoSetup.kind === 'waiting') return <span className="v2s-muted">The hub has not answered its setup detection yet.</span>

  const draftOf = (row: RepoSetupRow): RowDraft => drafts[row.repo] ?? { label: row.needsLabel, epic: row.offerEpic && row.epicChecked, doneWhen: '' }
  const patch = (row: RepoSetupRow, change: Partial<RowDraft>): void => setDrafts((prev) => ({ ...prev, [row.repo]: { ...draftOf(row), ...change } }))
  const plan = repoSetup.rows.flatMap((row) => {
    const d = draftOf(row)
    const label = row.needsLabel && d.label
    const epic = row.offerEpic && d.epic && d.doneWhen.trim() !== '' ? { doneWhen: d.doneWhen.trim() } : undefined
    return label || epic !== undefined ? [{ repo: row.repo, label, ...(epic === undefined ? {} : { epic }) }] : []
  })
  const labels = plan.filter((p) => p.label).length
  const epics = plan.filter((p) => p.epic !== undefined).length
  const onRepo = plan.length === 1 ? ` ON ${shortName(plan[0]!.repo).toUpperCase()}` : ''
  const apply = (): void => {
    void applyBusy.run(async () => { const res = await steps.applyRepoSetup(plan); setResults(res.results); reload() })
  }
  return (
    <>
      <span>docketship starts work from an epic: an issue labeled <span className="v2s-mono">epic</span> that lists the stories it may start. Each tracked repo needs the label; a first epic gives docketship something to run today.</span>
      <div style={st('display: flex; flex-direction: column; border-bottom: 1px solid var(--v2-hairline)')}>
        {repoSetup.rows.map((row) => {
          const d = draftOf(row)
          return (
            <div key={row.repo} className="v2s-row6" data-testid="v2-setup-repo-setup-row">
              <span className="v2s-mono">{row.repo}</span>
              {row.needsLabel ? (
                <label style={st('display: inline-flex; gap: 8px; align-items: center; font-size: 12px')}><input type="checkbox" className="v2s-ck" checked={d.label} onChange={(e) => patch(row, { label: e.target.checked })} />Create epic label</label>
              ) : <span style={st('color: var(--v2-green-text); font-weight: 600; font-size: 12px')}>epic label in place</span>}
              {row.offerEpic ? (
                <span style={st('display: flex; gap: 10px; align-items: center')}>
                  <label style={st('display: inline-flex; gap: 10px; align-items: center')}><input type="checkbox" className="v2s-ck" checked={d.epic} onChange={(e) => patch(row, { epic: e.target.checked })} /><span style={st('font-size: 12px; white-space: nowrap')}>Create a first epic</span></label>
                  <input className="v2s-field" aria-label="Done-when for the first epic" placeholder="Done-when: one sentence a reviewer can check" value={d.doneWhen} style={d.epic && d.doneWhen !== '' ? undefined : st('border-color: var(--v2-hairline)')} onChange={(e) => patch(row, { doneWhen: e.target.value, ...(e.target.value !== '' ? { epic: true } : {}) })} />
                </span>
              ) : <span className="v2s-muted" style={st('font-size: 12px')}>has an open epic</span>}
              {row.error === undefined ? null : <span role="alert" style={st('grid-column: 1 / -1; color: var(--v2-red-text); font-size: 12px; padding-bottom: 8px')}>{row.error}</span>}
            </div>
          )
        })}
      </div>
      <div style={st('display: flex; align-items: center; gap: 14px; padding-top: 4px')}>
        <button type="button" className="v2s-pill" disabled={plan.length === 0 || applyBusy.phase === 'busy'} onClick={apply}>{busyLabel(applyBusy, 'Applying…', 'Apply')}</button>
        <span className="v2s-cap">{`CREATES ${plural(labels, 'LABEL', 'LABELS')} AND ${plural(epics, 'EPIC', 'EPICS')}${onRepo} · THE FIRST EPIC IS OPTIONAL`}</span>
        {plan.length === 0 ? <span className="v2s-muted" style={st('font-size: 12px')}>Pick at least one change above to apply.</span> : null}
      </div>
      {createdLine}
      {failed.map((r) => <span key={r.repo} role="alert" style={st('color: var(--v2-red-text); font-size: 12px')}>{`${r.repo}: ${r.message ?? 'failed'}`}</span>)}
      <BusyError phase={applyBusy.phase} error={applyBusy.error} />
    </>
  )
}

// ── 7 Events ────────────────────────────────────────────────────────────────────────────────────────────

/** docketship#5464: how often the page asks the hub whether the relay sign-in ended, and how long it keeps asking (a GitHub device code lives 15 minutes). */
const SIGN_IN_POLL_MS = 4_000
const SIGN_IN_WINDOW_MS = 15 * 60_000

/** GitHub's page that lists the Apps installed for the repo's owner: the account's own page, or the organization's. */
function installHref(repo: string, login: string | null): string {
  const owner = repo.split('/')[0] ?? repo
  return owner === login ? 'https://github.com/settings/installations' : `https://github.com/organizations/${owner}/settings/installations`
}

/** One repo's Keep polling button, with its own busy feedback. */
function KeepPolling({ repo, steps, reload }: { repo: string; steps: SetupApi; reload: () => void }): JSX.Element {
  const busy = useBusy()
  return (
    <span style={st('display: inline-flex; gap: 8px; align-items: center')}>
      <button type="button" className="v2s-ghost" disabled={busy.phase === 'busy'} onClick={() => void busy.run(async () => { await steps.declineApp(repo); reload() })}>{busyLabel(busy, 'Saving…', 'Keep polling')}</button>
      <BusyError phase={busy.phase} error={busy.error} />
    </span>
  )
}

function EventsBody({ m, login, steps, sample, reload }: { m: SetupV2Model; login: string | null; steps: SetupApi; sample: SetupV2Sample | undefined; reload: () => void }): JSX.Element {
  const { events } = m
  const [appPath, setAppPath] = useState(false)
  const [code, setCode] = useState<{ verificationUri: string; userCode: string } | null>(null)
  const [relayUp, setRelayUp] = useState(false)
  const [expired, setExpired] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const signInBusy = useBusy()
  const pollBusy = useBusy()
  // After the code shows, the relay login finishes in the background. Ask the hub whether it ended; stop on the end of the sign-in or when the code expires.
  useEffect(() => {
    if (code === null) return undefined
    let elapsed = 0
    let stopped = false
    let stop = (): void => undefined
    // A hidden tab sends no poll, so the 15 minute window counts only the ticks that ran.
    stop = startVisiblePoll(() => {
      elapsed += SIGN_IN_POLL_MS
      const expire = (): void => { stopped = true; stop(); setCode(null); setExpired(true) }
      steps.load().then(
        (d) => {
          if (stopped) return
          if (d.signIn.pending) { if (elapsed >= SIGN_IN_WINDOW_MS) expire(); return }
          stopped = true
          stop()
          setCode(null)
          if (d.signIn.error !== null) { setProblem(d.signIn.error); return }
          setRelayUp(true)
          reload()
        },
        () => { if (!stopped && elapsed >= SIGN_IN_WINDOW_MS) expire() },
      )
    }, SIGN_IN_POLL_MS)
    return () => { stopped = true; stop() }
  }, [code, steps, reload])
  // The install happens on github.com in another tab: read again when the user comes back to this one.
  const checking = events.kind === 'app' || (events.kind === 'choose' && appPath)
  useEffect(() => {
    if (!checking) return undefined
    const onShow = (): void => { if (document.visibilityState !== 'hidden') reload() }
    const onFocus = (): void => reload()
    document.addEventListener('visibilitychange', onShow)
    window.addEventListener('focus', onFocus)
    return () => { document.removeEventListener('visibilitychange', onShow); window.removeEventListener('focus', onFocus) }
  }, [checking, reload])
  /** Records keep-polling for each repo, one after another. A repo that fails does not stop the rest: the page reads again and names each one that failed. */
  const pollRepos = (repos: string[]): void => {
    setProblem(null)
    void pollBusy.run(async () => {
      const failures: string[] = []
      for (const repo of repos) {
        try { await steps.declineApp(repo) } catch (e) { failures.push(`${repo}: ${errorText(e)}`) }
      }
      reload()
      if (failures.length > 0) throw new Error(failures.join('; '))
    })
  }
  const signIn = (): void => {
    setProblem(null)
    setExpired(false)
    void signInBusy.run(async () => { setCode(await steps.signIn()) })
  }

  if (events.kind === 'done') return <span>{events.summary}</span>
  if (events.kind === 'blocked') return <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{events.reason}</span>
  if (events.kind === 'waiting') return <span className="v2s-muted">The hub has not answered its setup detection yet.</span>

  if (events.kind === 'choose' && !appPath) {
    return (
      <>
        <span>The hub needs to hear when an issue or pull request changes on a tracked repo. Either path works; the hub can switch later in Settings.</span>
        <div className="v2s-cards" style={st('display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px')}>
          <div className="v2s-card" style={st('border: 1.5px solid var(--v2-text); background: var(--v2-hover)')}>
            <span style={st('display: flex; align-items: baseline; gap: 8px')}><span style={st('font-weight: 600; font-size: 14px')}>GitHub App</span><span className="v2s-cap">FOR MORE THAN A FEW REPOS</span></span>
            <span>GitHub sends each change through the docketship relay; the hub sees it within seconds. Reads use the App&apos;s own rate limit.</span>
            <span className="v2s-cap">ONCE: REGISTER THE APP · INSTALL IT ON THE TRACKED REPOS · SIGN THE HUB IN TO THE RELAY</span>
            <div><button type="button" className="v2s-pill" onClick={() => setAppPath(true)}>Register the App</button></div>
          </div>
          <div className="v2s-card" data-testid="v2-setup-polling-card">
            <span style={st('display: flex; align-items: baseline; gap: 8px')}><span style={st('font-weight: 600; font-size: 14px')}>Polling</span><span className="v2s-cap">{events.polling.via === 'app' ? 'NO RELAY' : 'NO APP'}</span></span>
            <span>{`The hub re-reads each tracked repo once its last read is 15 minutes old, one repo at a time, through ${events.polling.via === 'app' ? 'the App’s installation token' : `the gh login on the hub machine${events.polling.login === null ? '' : ` (${events.polling.login})`}`}.`}</span>
            {events.polling.via === 'gh' && events.polling.problem !== null ? <span role="alert" style={st('color: var(--v2-amber-text); font-size: 12px')}>{events.polling.problem}</span> : null}
            <span className="v2s-cap">NO RELAY SIGN-IN · A CHANGE CAN TAKE UP TO 15 MINUTES TO SHOW</span>
            <div style={st('display: flex; flex-wrap: wrap; align-items: center; gap: 10px')}><button type="button" className="v2s-ghost" disabled={events.repos.length === 0 || pollBusy.phase === 'busy'} onClick={() => pollRepos(events.repos.map((r) => r.repo))}>{busyLabel(pollBusy, 'Saving…', `Poll the ${plural(events.repos.length, 'tracked repo', 'tracked repos')}`)}</button>{events.repos.length === 0 ? <span className="v2s-muted" style={st('font-size: 12px')}>Track a repo in the Repos step first.</span> : null}</div>
          </div>
        </div>
        <BusyError phase={pollBusy.phase} error={pollBusy.error} />
        <Problem text={problem} />
      </>
    )
  }

  // The relay sign-in and the repo install are separate: the relay is up once the sign-in ends or any repo has events live; each repo then needs the App installed on it.
  const relayDone = relayUp || events.live > 0
  const notLive = events.repos.filter((r) => r.tier !== 1)
  return (
    <>
      <div style={st('display: flex; flex-direction: column')}>
        {sample?.app === undefined ? null : (
          <div className="v2s-sub"><span className="v2s-dot" style={st('background: var(--v2-text)')}>{SMALL_CHECK}</span><span><b>Register the App.</b> <span className="v2s-mono">{sample.app.name}</span>{` is registered on ${sample.app.account}.${SAMPLE}`}</span><span className="v2s-tag" style={st('color: var(--v2-green-text)')}>DONE</span></div>
        )}
        <div className="v2s-sub">
          {relayDone ? <span className="v2s-dot" style={st('background: var(--v2-text)')}>{SMALL_CHECK}</span> : <span className="v2s-dot" style={st('border: 1.5px solid var(--v2-text)')} />}
          {relayDone ? (
            <span><b>Sign the hub in to the relay.</b>{events.live > 0 ? ` Relay up; it carries events for ${plural(events.live, 'repo', 'repos')}.` : ' Signed in. The relay carries events for a repo once the App is installed on it.'}</span>
          ) : (
            <span style={st('display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 8px 0')}>
              <span><b>Sign the hub in to the relay.</b> The relay passes GitHub&apos;s events to the hub.</span>
              <button type="button" className="v2s-pill" disabled={signInBusy.phase === 'busy'} onClick={signIn}>{busyLabel(signInBusy, 'Signing in…', 'Sign in')}</button>
              {code === null ? null : <span>Open <a href={code.verificationUri} target="_blank" rel="noreferrer">{code.verificationUri}</a> and enter <code className="v2s-mono">{code.userCode}</code></span>}
              {expired ? <span aria-live="polite" className="v2s-muted">The code expired. Press Sign in for a new one.</span> : null}
              <BusyError phase={signInBusy.phase} error={signInBusy.error} />
            </span>
          )}
          <span className="v2s-tag" data-testid="v2-setup-relay-state" style={st(`color: ${relayDone ? 'var(--v2-green-text)' : 'var(--v2-text)'}`)}>{relayDone ? 'UP' : 'TO DO'}</span>
        </div>
        <div className="v2s-sub" style={st('align-items: start; padding-top: 12px; padding-bottom: 12px')}>
          <span className="v2s-dot" style={st('border: 1.5px solid var(--v2-text); margin-top: 1px')} />
          <div style={st('display: flex; flex-direction: column; gap: 8px; min-width: 0')}>
            <span><b>Install it on the tracked repos.</b> GitHub&apos;s install page asks which repos; pick <b>Only select repositories</b> and check the tracked ones. An org repo needs the org&apos;s install.</span>
            <div style={st('display: flex; flex-direction: column; border-bottom: 1px solid var(--v2-hairline)')}>
              {events.repos.map((r) => (
                <div key={r.repo} style={st('display: grid; grid-template-columns: 300px minmax(0, 1fr) auto; column-gap: 12px; align-items: center; min-height: 40px; border-top: 1px solid var(--v2-hairline)')}>
                  <span className="v2s-mono">{r.repo}</span>
                  {r.tier === 1 ? <span style={st('color: var(--v2-green-text); font-weight: 600; font-size: 12px')}>App installed · events live</span> : (
                    <span className="v2s-muted" style={st('font-size: 12px')}>{`Polling every 15 minutes${r.reason === undefined ? '' : ` · ${r.reason}`} · `}<a href={installHref(r.repo, login)} target="_blank" rel="noreferrer" aria-label={`Install the App for ${r.repo}`}>Install on GitHub</a></span>
                  )}
                  {r.tier === 1 ? <span /> : <KeepPolling repo={r.repo} steps={steps} reload={reload} />}
                </div>
              ))}
            </div>
            <div style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
              <button type="button" className="v2s-ghost" onClick={reload}>Re-check</button>
              <button type="button" className="v2s-ghost" disabled={notLive.length === 0 || pollBusy.phase === 'busy'} onClick={() => pollRepos(notLive.map((r) => r.repo))}>{busyLabel(pollBusy, 'Saving…', 'Switch to Polling')}</button>
              <span className="v2s-muted" style={st('font-size: 12px')}>Switch to Polling gives up on the App for the repos without events and reads them every 15 minutes.</span>
            </div>
          </div>
          <span className="v2s-tag" data-testid="v2-setup-events-count" style={st('color: var(--v2-text)')}>{`${events.live} OF ${events.total}`}</span>
        </div>
      </div>
      <span className="v2s-cap">THIS STEP TURNS DONE WHEN EACH TRACKED REPO HAS EVENTS LIVE OR IS SET TO KEEP POLLING · RE-CHECK RUNS ON RETURN FROM GITHUB</span>
      <BusyError phase={pollBusy.phase} error={pollBusy.error} />
      <Problem text={problem} />
    </>
  )
}

// ── 8 First view ────────────────────────────────────────────────────────────────────────────────────────

function FirstViewBody({ m, loaded, steps, navigate }: { m: SetupV2Model; loaded: Loaded; steps: SetupApi; navigate: (url: string) => void }): JSX.Element {
  const openBusy = useBusy()
  const open = (): void => { void openBusy.run(async () => { navigate((await steps.openFirstView()).url) }) }
  if (m.firstView.kind === 'waiting') {
    const missing = m.sections.filter((s) => m.firstView.missing.includes(s.id))
    return (
      <div style={st('display: flex; gap: 14px; align-items: center; flex-wrap: wrap')}>
        <button type="button" className="v2s-pill" disabled>Open Needs me →</button>
        <span className="v2s-muted">{'Opens once '}{missing.map((s, i) => <span key={s.id}>{i === 0 ? '' : i === missing.length - 1 ? ' and ' : ', '}<a href={`#step-${s.n}`}>{s.title}</a></span>)}{missing.length === 1 ? ' is done.' : ' are done.'}</span>
      </div>
    )
  }
  const tiers = loaded.steps?.tiers ?? {}
  const tracked = Object.keys(tiers)
  const live = tracked.filter((r) => tiers[r] === 1)
  const polling = tracked.filter((r) => tiers[r] !== 1)
  const preset = PRESETS.find((p) => p.id === m.limits.preset)
  const machines = m.machine.rows.filter((r) => r.connected).map((r) => capital(r.label)).join(', ')
  const events = [live.length > 0 ? `App events on ${live.join(', ')}` : null, polling.length > 0 ? `polling ${polling.join(', ')}` : null].filter((x) => x !== null).join(', ')
  return (
    <>
      <div style={st('display: flex; flex-direction: column; max-width: 720px; border-bottom: 1px solid var(--v2-hairline)')}>
        <div className="v2s-sum"><span className="v2s-cap">ACCOUNT</span><span>{m.who.kind === 'not-signed-in' ? 'GitHub is not signed in' : m.who.kind === 'missing-scope' ? `${m.who.login}, the token lacks the ${m.who.scope} scope` : `${m.who.login}, GitHub signed in`}</span></div>
        <div className="v2s-sum"><span className="v2s-cap">MACHINES</span><span>{`${machines}, ${preset?.label ?? 'Custom'}: ${m.limits.values.threads} stories at once, ${m.limits.values.perHour} starts an hour`}</span></div>
        <div className="v2s-sum"><span className="v2s-cap">MODELS</span><span>{`${plural(m.models.rows.length, 'tier', 'tiers')} on ${m.models.claudeProvider} and ${m.models.openrouterProvider}, the OpenRouter lane opens at ${m.models.threshold}%`}</span></div>
        <div className="v2s-sum"><span className="v2s-cap">TRACKING</span><span>{`${plural(tracked.length, 'repo', 'repos')}: `}<span className="v2s-mono">{tracked.join(' · ')}</span></span></div>
        <div className="v2s-sum"><span className="v2s-cap">EVENTS</span><span>{events === '' ? 'none yet' : capital(events)}</span></div>
      </div>
      <div style={st('display: flex; gap: 14px; align-items: center; flex-wrap: wrap')}>
        <button type="button" className="v2s-pill" disabled={openBusy.phase === 'busy'} onClick={open}>{busyLabel(openBusy, 'Opening…', 'Open Needs me →')}</button>
        <span className="v2s-muted">Needs me lists what waits on you first.</span>
      </div>
      <BusyError phase={openBusy.phase} error={openBusy.error} />
    </>
  )
}

// ── Page ────────────────────────────────────────────────────────────────────────────────────────────────

const defaultCopy = (text: string): Promise<void> => {
  const clipboard = globalThis.navigator?.clipboard
  if (clipboard === undefined) return Promise.reject(new Error('This browser does not let the page use the clipboard. Select the command and copy it by hand.'))
  return clipboard.writeText(text)
}

export function SetupV2({ hub, steps, navigate, copy = defaultCopy, hubUrl = globalThis.location?.origin ?? '', hubOnly, sample, storage }: SetupV2Props): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  // docketship#5464: each read settles on its own. The hub's `setup` read is the page's base (every step draws from it), so its failure keeps the page-level error.
  // A failure of detection, limits or models reaches only the steps that read it, each with its own error and Retry.
  const readAll = useCallback(async (): Promise<void> => {
    const settle = <T,>(read: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> => read.then((value) => ({ ok: true as const, value }), (e: unknown) => ({ ok: false as const, error: errorText(e) }))
    const [setup, detected, limits, budget, models] = await Promise.all([settle(hub.setup()), settle(steps.load()), settle(hub.limits()), settle(hub.storyBudget()), settle(hub.modelSelect())])
    if (!setup.ok) { setError(setup.error); return }
    setError(null)
    const limitsProblem = !limits.ok ? limits.error : !budget.ok ? budget.error : null
    setLoaded({
      hub: setup.value,
      steps: detected.ok ? detected.value : null,
      limits: limits.ok && budget.ok ? limits.value : null,
      budget: limits.ok && budget.ok ? budget.value.limits : null,
      models: models.ok ? { threshold: models.value.threshold, overridden: models.value.overridden, providers: models.value.providers } : null,
      problems: { steps: detected.ok ? null : detected.error, limits: limitsProblem, models: models.ok ? null : models.error },
    })
  }, [hub, steps])
  const reload = useCallback((): void => { void readAll() }, [readAll])
  useEffect(reload, [reload])
  // A first read with no answer for 20 s says so; Retry setup read starts the 20 s again.
  const [attempt, setAttempt] = useState(0)
  const [silent, setSilent] = useState(false)
  const waiting = loaded === null && error === null
  useEffect(() => {
    setSilent(false)
    if (!waiting) return undefined
    const timer = setTimeout(() => setSilent(true), 20_000)
    return () => clearTimeout(timer)
  }, [waiting, attempt])
  const retryRead = (): void => {
    setError(null)
    setAttempt((n) => n + 1)
    reload()
  }

  const model = useMemo(() => {
    if (loaded === null) return null
    const machine = loaded.limits?.limits.machine
    const defaults = loaded.hub.defaults
    return setupV2Model({
      hub: loaded.hub,
      steps: loaded.steps,
      limits: {
        hubMachine: loaded.limits?.forMachine ?? 'this machine',
        saved: machine?.maxThreads !== undefined || machine?.autostartsPerHour !== undefined,
        // An unread limits step shows its error in place of these values; the hub's defaults keep the model whole.
        values: loaded.limits === null || loaded.budget === null
          ? { threads: defaults.machineMaxThreads, perHour: defaults.machineAutostartsPerHour, ...defaults.storyBudget }
          : { threads: loaded.limits.effective.machineMaxThreads, perHour: loaded.limits.effective.machineAutostartsPerHour ?? defaults.machineAutostartsPerHour, ...loaded.budget },
      },
      models: loaded.models ?? { threshold: 0, overridden: false, providers: [] },
      unread: [...(loaded.limits === null ? ['limits' as const] : []), ...(loaded.models === null ? ['models' as const] : [])],
      // docketship#5197: the hub reports `hubOnly` from its config (`setup --hub-only`); the prop overrides it for fixtures.
      hubOnly: hubOnly ?? loaded.hub.hubOnly,
      ...(sample === undefined ? {} : { sample }),
    })
  }, [loaded, hubOnly, sample])

  const login = loaded?.hub.github.login ?? null
  const body = (s: Section): JSX.Element | null => {
    if (model === null || loaded === null) return null
    const tracked = Object.keys(loaded.steps?.tiers ?? {}).length
    const noDetection = loaded.problems.steps === null ? null : <Unread text={`Could not read setup detection: ${loaded.problems.steps}`} retry={readAll} label="Retry detection" />
    switch (s.id) {
      case 'who': return <WhoBody m={model} sample={sample} reload={reload} copy={copy} />
      case 'machine': return <MachineBody m={model} hub={hub} hubUrl={hubUrl} sample={sample} reload={reload} copy={copy} />
      case 'limits': return loaded.limits === null ? <Unread text={`Could not read limits: ${loaded.problems.limits ?? 'no answer'}`} retry={readAll} label="Retry limits read" /> : <LimitsBody m={model} view={loaded.limits} hub={hub} reload={reload} />
      case 'models': return loaded.models === null ? <Unread text={`Could not read models: ${loaded.problems.models ?? 'no answer'}`} retry={readAll} label="Retry models read" /> : <ModelsBody m={model} table={loaded.hub.models.table} providers={loaded.models.providers} hub={hub} reload={reload} />
      case 'repos': return noDetection ?? <ReposBody m={model} login={login} tracked={tracked} hub={hub} steps={steps} sample={sample} reload={reload} />
      case 'repo-setup': return noDetection ?? <RepoSetupBody m={model} tracked={tracked} steps={steps} reload={reload} />
      case 'events': return noDetection ?? <EventsBody m={model} login={login} steps={steps} sample={sample} reload={reload} />
      case 'first-view': return <FirstViewBody m={model} loaded={loaded} steps={steps} navigate={navigate} />
    }
  }
  const GAP: Partial<Record<Section['id'], number>> = { limits: 12, models: 12, repos: 12, events: 12 }

  return (
    <div className="v2-root v2s" data-testid="v2-root" data-v2-theme={choice} data-v2-variant="sub" style={st("width: 100%; min-height: 100vh; box-sizing: border-box; background: var(--v2-ground); color: var(--v2-text); font-family: 'Space Grotesk', system-ui, sans-serif; font-size: 13px; line-height: 18px; display: flex; flex-direction: column")}>
      <style>{v2ThemeCss()}</style>
      <div role="banner" className="v2s-head" style={st('display: flex; align-items: baseline; gap: 28px')}>
        <span style={st('font-size: 26px; font-weight: 500')}>docketship</span>
        <span className="v2s-cap" style={st('letter-spacing: 0.06em; font-size: 12px; color: var(--v2-muted)')}>FIRST-RUN SETUP</span>
        <span style={st('flex-grow: 1')} />
        <a href={navHref('home')} style={st('align-self: center')}>Home</a>
        <a href={navHref('settings')} style={st('align-self: center')}>Settings</a>
        <span className="v2s-theme" role="group" aria-label="Theme">
          {V2_CHOICES.map((c) => <button key={c} type="button" aria-pressed={choice === c} onClick={() => pick(c)}>{THEME_LABEL[c]}</button>)}
        </span>
      </div>
      <main style={st('display: flex; flex-direction: column; gap: inherit')}>
      <StatusLine state={model?.status.ready === true ? 'READY' : 'SETTING UP'} red={false} lead={model?.status.ready === true ? 'READY' : 'SETTING UP'}>
        {model === null ? (error ?? 'Detecting…') : model.status.ready ? statusText(model.status) : (
          <>
            {`${model.status.done} of 8 steps done · `}
            <span style={st('font-weight: 600; color: var(--v2-text)')}>{`${model.status.todo} to do`}</span>
            {' · '}
            <span style={st(model.status.blocked > 0 ? 'color: var(--v2-amber-text); font-weight: 600' : '')}>{`${model.status.blocked} blocked`}</span>
            {` · ${model.status.waiting} waiting`}
          </>
        )}
      </StatusLine>
      {error !== null && model !== null ? <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{error}</p> : null}
      <section aria-label="Setup steps" style={st('border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 18px; padding: 24px 30px 8px; max-width: 1100px; position: relative')}>
        <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
          <span style={st('flex-grow: 1')}>SETUP STEPS</span>
          <span data-testid="v2-setup-count" style={st(`font-family: ${MONO}; font-size: 18px; font-weight: 400; letter-spacing: 0`)}>{model === null ? '–' : model.status.done}<small style={st('font-size: 11px; color: var(--v2-faint)')}>{' / 8 DONE'}</small></span>
        </div>
        <div style={st('display: flex; gap: 4px; margin: 14px 0 8px')}>
          {(model?.bar ?? Array.from({ length: 8 }, () => 'off' as const)).map((b, i) => <span key={i} data-testid="v2-setup-bar-seg" style={st(`flex: 1; height: 6px; border-radius: 2px; background: ${b === 'done' ? 'var(--v2-text)' : b === 'todo' ? 'var(--v2-amber-fill)' : 'var(--v2-track)'}`)} />)}
        </div>
        {model === null ? (
          <div style={st('padding: 16px 0')}>
            <p className="v2s-muted" style={st('margin: 0 0 8px')}>{error ?? (silent ? 'The hub has not answered the setup read in 20 s.' : 'Detecting…')}</p>
            {error !== null || silent ? (
              <div style={st('display: flex; gap: 16px; align-items: baseline')}>
                <button type="button" className="v2s-pill" onClick={retryRead}>Retry setup read</button>
                <a href={navHref('home')}>Home</a>
              </div>
            ) : null}
          </div>
        ) : model.sections.map((s, i) => <Step key={s.id} s={s} first={i === 0} gap={GAP[s.id] ?? 10}>{body(s)}</Step>)}
      </section>
      </main>
    </div>
  )
}
