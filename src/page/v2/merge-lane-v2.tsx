import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode, type Ref } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { LaneBatch, LanePr, LaneView } from '../../core/merge-lane-card.js'
import type { AttentionRow } from '../../core/attention.js'
import { loadAttention as loadAttentionRows, loadLiveBuild } from '../attention-api.js'
import { errorText } from '../error-text.js'
import type { MergeLaneApi } from '../merge-lane-api.js'
import type { Storage } from '../project-select.js'
import { ALL_REPOS, includesRepo } from '../repo-filter.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { BusyError, BusyLabel, startThread, useBusy, type AskWhy } from './busy.js'
import { DASH, FRAME, MONO, MoreLinks, Panel, st, StatusLine, useHiddenNeeds, useV2Theme, V2Frame } from './frame.js'
import { candidateUrl, checkProgress, deadlineText, laneSummary, plural, STATE_TONE, stateTitle, type CheckSegment, type StateTone } from './merge-lane-v2-model.js'
import { markReadsStale, useCachedRead } from './read-cache.js'
import { Skeleton } from './skeleton.js'
import './rows-v2.css'
import './merge-lane-v2.css'

// docketship#5082 (reqts/v2-subpages.md, Merge lane): the redesigned Merge lane page at `/merge-lane` (the former current page is retired). The markup and styles are the approved mockups'
// (`reqts/mockups/v2-subpages/merge-lane.html`, `-768`, `-390`, `-dark`). It reads and writes through the current page's `MergeLaneApi`. The pause reason form, Resume every repo, the fold toggle on
// each batch, the 15 second poll and the read-error notice are the current page's functions, which the mockups do not draw; they use the mockup's pill, ghost and amber styles.

const POLL_MS = 15_000

const TONE_COLOR: Record<StateTone, string> = { amber: 'var(--v2-amber-text)', red: 'var(--v2-red-text)', green: 'var(--v2-green-text)', faint: 'var(--v2-faint)' }
const SEGMENT_COLOR: Record<CheckSegment, string> = { passed: 'var(--v2-text)', running: 'var(--v2-amber-fill)', queued: 'var(--v2-track)', failed: 'var(--v2-red-fill)' }
const PR_TONE_COLOR: Record<LanePr['tone'], string> = { green: 'var(--v2-green-text)', red: 'var(--v2-red-text)', amber: 'var(--v2-amber-text)', blue: 'var(--v2-muted)', gray: 'var(--v2-faint)' }
const STEP_COLOR = { ok: 'var(--v2-green-text)', bad: 'var(--v2-red-text)', now: 'var(--v2-amber-text)' } as const

const HAIR = 'border-top: 1px solid var(--v2-hairline)'
const BUTTON_RESET = 'font: inherit; background: none; border: 0; padding: 0'

const clockIn = (timeZone: string | undefined) => (iso: string): string =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, ...(timeZone === undefined ? {} : { timeZone }) }).format(new Date(iso))

type Clock = ReturnType<typeof clockIn>

/**
 * The pause control of the mockup: PAUSE and an off track, or PAUSED (amber) and an on track. An unpaused lane's control opens the reason form, so it is a disclosure button
 * (`aria-expanded`, `aria-controls`); a paused lane's control is a switch that is on.
 */
function Switch({ paused, busy, expanded, controls, buttonRef, onPress }: { paused: boolean; busy: boolean; expanded: boolean; controls: string; buttonRef: Ref<HTMLButtonElement>; onPress: () => void }): JSX.Element {
  const semantics = paused ? { role: 'switch', 'aria-checked': true, 'aria-label': 'Resume the lane' } : { 'aria-expanded': expanded, 'aria-controls': controls, 'aria-label': 'Pause the lane' }
  return (
    <button ref={buttonRef} type="button" {...semantics} disabled={busy} className="v2-cap v2-ml-switch v2-hit" title="Stop every merge this lane would make. A batch already testing keeps running." onClick={onPress}
      style={st(`${BUTTON_RESET}; display: inline-flex; align-items: center; gap: 10px; font-size: 11px; letter-spacing: 0.05em; white-space: nowrap; color: ${paused ? 'var(--v2-amber-text); font-weight: 700' : 'var(--v2-muted)'}`)}>
      {paused ? 'PAUSED' : 'PAUSE'}
      <span aria-hidden="true" style={st(`display: inline-block; flex: none; width: 36px; height: 20px; border-radius: 10px; position: relative; vertical-align: middle; background: ${paused ? 'var(--v2-text)' : 'var(--v2-track)'}`)}>
        <span style={st(`position: absolute; top: 3px; ${paused ? 'right' : 'left'}: 3px; width: 14px; height: 14px; border-radius: 7px; background: ${paused ? 'var(--v2-on-fill)' : 'var(--v2-ground)'}`)} />
      </span>
    </button>
  )
}

function PrRow({ pr, clock }: { pr: LanePr; clock: Clock }): JSX.Element {
  const linked = pr.actions.some((action) => action.op === 'open-pr')
  return (
    <div data-testid="v2-ml-pr" className="v2-ml-pr" style={st(`${HAIR}`)}>
      <span style={st(`grid-area: n; font-family: ${MONO}; font-size: 12px; color: var(--v2-muted)`)}>{`#${pr.number}`}</span>
      <span className="v2-ell" style={st('grid-area: t')}>{linked ? <a href={pr.url}>{pr.title}</a> : pr.title}</span>
      <span style={st(`grid-area: g; font-family: ${MONO}; font-size: 10px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; text-align: right; color: ${PR_TONE_COLOR[pr.tone]}`)}>{`${pr.tag.toUpperCase()}${pr.tagAt === undefined ? '' : ` ${clock(pr.tagAt)}`}`}</span>
    </div>
  )
}

/** One open batch: its heading (the fold toggle and state), the candidate and deadline, the checks and the PRs, and the line with Discuss and Open candidate. */
function BatchBlock({ batch, lane, now, clock, discuss }: { batch: LaneBatch; lane: LaneView; now: Date; clock: Clock; discuss: (brief: string) => Promise<unknown> }): JSX.Element {
  const [open, setOpen] = useState(true)
  const talk = useBusy()
  const tone = STATE_TONE[batch.state]
  const forming = batch.state === 'forming'
  const progress = batch.checks.length === 0 ? null : checkProgress(batch.checks)
  const brief = `${lane.repo} merge lane, batch ${batch.id}: ${batch.state}, PRs ${batch.prs.map((p) => `#${p.number}`).join(', ')}`
  return (
    <div data-testid={`v2-ml-batch-${batch.id}`} data-state={batch.state}>
      <div className="v2-ml-batch" style={st(`${HAIR}; margin-top: 14px; padding-top: 16px`)}>
        <div style={st('display: flex; flex-direction: column; gap: 12px')}>
          <div style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
            <button type="button" className="v2-cap" aria-expanded={open} title={open ? 'Fold this batch' : 'Unfold this batch'} onClick={() => setOpen((o) => !o)} style={st(`${BUTTON_RESET}; font-family: ${MONO}; font-size: 18px; letter-spacing: 0; color: var(--v2-text); text-align: left`)}>
              {forming ? 'Waiting to form' : batch.id}<span aria-hidden="true" style={st('font-family: inherit; font-size: 11px; color: var(--v2-faint); margin-left: 8px')}>{open ? '▾' : '▸'}</span>
            </button>
            <span title={stateTitle(batch, lane.formWindowMs)} style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; border: 1px solid ${TONE_COLOR[tone]}; border-radius: 999px; padding: 1px 9px; color: ${TONE_COLOR[tone]}`)}>{batch.state.toUpperCase()}</span>
          </div>
          {open && batch.branch !== undefined ? (
            <div><div className="v2-cap" style={st('letter-spacing: 0.05em')}>CANDIDATE BRANCH</div><div className="v2-ell" style={st(`font-family: ${MONO}; font-size: 12px`)}>{batch.branch}</div></div>
          ) : null}
          {open && batch.deadline !== undefined ? (
            <div>
              <div className="v2-cap" style={st('letter-spacing: 0.05em')}>{forming ? 'FORMS BY' : 'DEADLINE'}</div>
              <div>
                <span className="v2-dotted" title={forming ? `The forming window of ${Math.round(lane.formWindowMs / 60_000)} min ends then.` : 'If the checks have not finished by then, the lane bisects the batch.'} style={st(`font-family: ${MONO}`)}>{clock(batch.deadline)}</span>{' '}
                <span style={st('color: var(--v2-muted)')}>{deadlineText(batch.deadline, now)}</span>
              </div>
            </div>
          ) : null}
        </div>
        {open ? (
          <div style={st('display: flex; flex-direction: column; gap: 14px; min-width: 0')}>
            {progress === null ? null : (
              <div>
                <div style={st('display: flex; justify-content: space-between; margin-bottom: 6px; gap: 8px')}>
                  <span className="v2-cap" style={st('letter-spacing: 0.05em')}>CHECKS ON THE CANDIDATE</span>
                  <span style={st(`font-family: ${MONO}; font-size: 12px; white-space: nowrap`)}>
                    <span className="v2-dotted" title={progress.detail}>{`${progress.passed} OF ${progress.total}`}</span>
                    {progress.running === null ? null : <>{' '}<span className="v2-ml-run" style={st('color: var(--v2-faint)')}>{`· ${progress.running} running`}</span></>}
                    {progress.failed === 0 ? null : <>{' '}<span style={st('color: var(--v2-red-text); font-weight: 700')}>{`· ${progress.failed} failed`}</span></>}
                  </span>
                </div>
                <div role="progressbar" aria-label="Checks on the candidate" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.passed} aria-valuetext={progress.valueText} style={st('display: flex; gap: 3px')}>
                  {progress.segments.map((segment, i) => <span key={`${i}-${segment}`} data-segment={segment} style={st(`height: 8px; flex: 1; border-radius: 2px; background: ${SEGMENT_COLOR[segment]}`)} />)}
                </div>
              </div>
            )}
            {batch.bisect === undefined ? null : (
              <div>
                <div style={st('color: var(--v2-muted)')}>{`Red at ${clock(batch.bisect.redAt)}. The first red PR is found in at most ${batch.bisect.rounds} more ${batch.bisect.rounds === 1 ? 'round' : 'rounds'}.`}</div>
                <div style={st('display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px')}>
                  {batch.bisect.steps.map((step) => <span key={step.label} data-testid="v2-ml-step" style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; border: 1px solid var(--v2-hairline); border-radius: 999px; padding: 1px 9px; color: ${STEP_COLOR[step.kind]}`)}>{step.label}</span>)}
                </div>
              </div>
            )}
            <div>
              <div className="v2-cap" style={st('letter-spacing: 0.05em; margin-bottom: 2px')}>{`${forming ? 'PRS WAITING TO FORM' : 'PRS IN THE BATCH'} · ${batch.prs.length}`}</div>
              {batch.prs.map((pr) => <PrRow key={pr.number} pr={pr} clock={clock} />)}
            </div>
          </div>
        ) : null}
      </div>
      {open ? (
        <div className="v2-ml-foot" style={st(`${HAIR}; margin-top: 14px; padding-top: 12px`)}>
          {batch.outcome === undefined ? null : <span className="v2-dotted" title="The lane merges them one at a time, in this order, only if the candidate's checks all pass.">{batch.outcome}</span>}
          <span className="v2-ml-foot-btns">
            <button type="button" className="v2-ghost" disabled={talk.phase === 'busy'} onClick={() => void talk.run(() => discuss(brief))}><BusyLabel phase={talk.phase} busyText="Starting…" doneText="Started">Discuss</BusyLabel></button>
            {batch.branch === undefined ? null : <a className="v2-ghost" href={candidateUrl(lane.repo, batch.branch)} target="_blank" rel="noreferrer">Open candidate ↗</a>}
            <BusyError phase={talk.phase} error={talk.error} />
          </span>
        </div>
      ) : null}
    </div>
  )
}

interface LaneProps {
  lane: LaneView
  now: Date
  clock: Clock
  discuss: (brief: string) => Promise<unknown>
  /** Posts the pause. `written` is called once the hub confirmed it, before the lanes are read again. */
  onPause: (repo: string, reason: string, written: () => void) => Promise<void>
  /** Posts the resume (the whole workspace's for a workspace pause). `written` is called once the hub confirmed it, before the lanes are read again. */
  onResume: (lane: LaneView, written: () => void) => Promise<void>
}

const formIdOf = (repo: string): string => `v2-ml-form-${repo.replace(/[^a-zA-Z0-9]/g, '-')}`

/** One repo's lane: the head with its pause control, the pause and freeze notes or the reason form, and the open batches. */
function LanePanel({ lane, now, clock, discuss, onPause, onResume }: LaneProps): JSX.Element {
  const [asking, setAsking] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [reason, setReason] = useState('')
  const resume = useBusy()
  const pause = useBusy()
  const toggle = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const paused = lane.paused
  const workspace = paused?.scope === 'workspace'
  const formId = formIdOf(lane.repo)
  useEffect(() => {
    if (asking) input.current?.focus()
  }, [asking])
  const closeForm = (): void => {
    setAsking(false)
    setReason('')
  }
  const submit = (): void => {
    const text = reason.trim()
    if (text === '') return
    void pause.run(() => onPause(lane.repo, text, closeForm))
  }
  const liftPause = (): void => {
    if (workspace) setConfirming(true)
    else void resume.run(() => onResume(lane, () => undefined))
  }
  const press = (): void => {
    if (paused === null) setAsking((was) => !was)
    else if (confirming) setConfirming(false)
    else liftPause()
  }
  const freezeNote = lane.frozen === null ? null : <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`Frozen: ${lane.frozen.reason}, until ${clock(lane.frozen.until)}`}</span>
  const waitingNote = lane.waiting === undefined || lane.waiting === 0 ? null : <span style={st('color: var(--v2-muted)')}>{`${plural(lane.waiting, 'PR', 'PRs')} waiting to land`}</span>
  const pausedNote = paused === null ? null : (
    <div style={st('display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px')}>
      <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`Paused${workspace ? ' (every repo)' : ''}: ${paused.reason}, since ${clock(paused.at)}`}</span>
      <span style={st('color: var(--v2-muted)')}>While paused, no batch forms or lands. Batches already testing keep running and wait in green.</span>
      <button type="button" className="v2-ghost" aria-expanded={workspace ? confirming : undefined} disabled={resume.phase === 'busy'} onClick={liftPause}><BusyLabel phase={resume.phase} busyText="Resuming…" doneText="Resumed">{workspace ? 'Resume every repo' : 'Resume'}</BusyLabel></button>
      <BusyError phase={resume.phase} error={resume.error} />
    </div>
  )
  const notes = pausedNote === null && freezeNote === null && waitingNote === null ? null : <div style={st('display: flex; flex-direction: column; gap: 6px')}>{pausedNote}{freezeNote}{waitingNote}</div>
  return (
    <Panel id={`lane-${lane.repo}`} label={`${lane.repo} lane`} title={`${lane.repo} merge lane`} className="v2-ml-panel" style={`${FRAME} position: relative`} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <div style={st('display: flex; align-items: center; gap: 14px')}>
            <span style={st('font-weight: 600; letter-spacing: 0.04em; flex-grow: 1; min-width: 0')}>{lane.repo.toUpperCase()}<span className="v2-ml-lane-word">{' LANE'}</span>{bubble}</span>
            <Switch paused={paused !== null} busy={resume.phase === 'busy' || pause.phase === 'busy'} expanded={asking} controls={formId} buttonRef={toggle} onPress={press} />
          </div>
          {paused !== null && workspace && confirming ? (
            <div role="group" aria-label="Confirm resuming every repo" className="v2-ml-confirm" style={st(`${HAIR}; margin-top: 14px; padding-top: 12px; display: flex; align-items: center; flex-wrap: wrap; gap: 10px 12px`)}>
              <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`This pause covers every repo in the workspace, not only ${lane.repo}. Resuming lifts it for all of them.`}</span>
              <span style={st('display: inline-flex; align-items: center; gap: 10px')}>
                <button type="button" className="v2-pill" disabled={resume.phase === 'busy'} onClick={() => void resume.run(() => onResume(lane, () => setConfirming(false)))}>Yes, resume every repo</button>
                <button type="button" className="v2-ghost" disabled={resume.phase === 'busy'} onClick={() => setConfirming(false)}>Keep paused</button>
              </span>
            </div>
          ) : null}
          {notes === null || lane.batches.length === 0 ? null : (
            <div className="v2-ml-note" style={st(`${HAIR}; margin-top: 14px; padding-top: 12px`)}>{notes}</div>
          )}
          {paused !== null || !asking ? null : (
            <form id={formId} className="v2-ml-form" onSubmit={(event) => { event.preventDefault(); submit() }}
              onKeyDown={(event) => { if (event.key === 'Escape') { closeForm(); toggle.current?.focus() } }}
              style={st(`${HAIR}; margin-top: 14px; padding-top: 12px; display: flex; align-items: center; flex-wrap: wrap; gap: 10px`)}>
              <input ref={input} type="text" className="v2-filter" aria-label="Reason for pausing" placeholder="Why is the lane paused?" value={reason} onChange={(event) => setReason(event.target.value)} />
              <button type="submit" className="v2-pill" disabled={pause.phase === 'busy' || reason.trim() === ''}><BusyLabel phase={pause.phase} busyText="Pausing…" doneText="Paused">Pause lane</BusyLabel></button>
              <button type="button" className="v2-ghost" onClick={closeForm}>Cancel</button>
              <BusyError phase={pause.phase} error={pause.error} />
            </form>
          )}
          {paused === null && !asking ? <BusyError phase={pause.phase} error={pause.error} /> : null}
          {paused === null ? <BusyError phase={resume.phase} error={resume.error} /> : null}
          {lane.batches.length === 0 ? (
            <div className="v2-ml-empty" style={st(`${HAIR}; margin-top: 14px; padding: 14px 0 2px; display: flex; gap: 28px; align-items: baseline`)}>
              <span style={st(`font-family: ${MONO}; font-size: 26px; line-height: 30px`)}>0</span>{' '}
              <div style={st('display: flex; flex-direction: column; gap: 6px; min-width: 0')}>
                <span style={st('color: var(--v2-muted)')}>{notes === null ? 'batches open. No PR is waiting to land.' : 'batches open.'}</span>
                {notes}
              </div>
            </div>
          ) : lane.batches.map((batch) => <BatchBlock key={batch.id} batch={batch} lane={lane} now={now} clock={clock} discuss={discuss} />)}
        </>
      )}
    </Panel>
  )
}

const HOW = [
  'The lane lands green pull requests for a repo that has no GitHub merge queue.',
  'It tests several together on one candidate branch first, so a failing combination is caught before it reaches the base branch.',
  'When the combined checks fail, the lane bisects: it tests the first half of the batch, then halves again, until it finds the PR that broke them.',
  'PRs before that one land. The one that broke the batch gets a Fix thread.',
  'Pause stops every merge the lane would make. A batch already testing keeps running.',
]

/** One clock for every render. */
const browserClock = (): Date => new Date(browserNow())

export interface MergeLaneV2Props {
  api: MergeLaneApi
  askWhy: AskWhy
  /** The repos the header's filter lists. Default: none. */
  repos?: () => Promise<string[]>
  /** The prefs storage for the theme choice. Default: the browser's. */
  storage?: Storage
  now?: () => Date
  /** IANA zone the instants print in. Default: the viewer's. */
  timeZone?: string
  pollMs?: number
  /** `GET /api/build` for the MORE menu foot. Default: the hub's. */
  loadBuild?: () => Promise<string | null>
  /** The rows that wait on the owner, for the repo filter's hidden-needs count. Default: the hub's. */
  loadAttention?: () => Promise<AttentionRow[]>
}

export function MergeLaneV2({ api, askWhy, repos, storage, now = browserClock, timeZone, pollMs = POLL_MS, loadBuild = loadLiveBuild, loadAttention = loadAttentionRows }: MergeLaneV2Props): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const hiddenNeeds = useHiddenNeeds(loadAttention, repoFilter.includes)
  const [note, setNote] = useState<ReactNode>(null)
  const [knownRepos, setKnownRepos] = useState<string[]>([])
  const clock = useMemo(() => clockIn(timeZone), [timeZone])
  const discuss = useCallback((brief: string) => startThread(askWhy, brief, setNote), [askWhy])

  useEffect(() => {
    if (repos === undefined) return undefined
    let live = true
    void repos().then((list) => live && setKnownRepos(list), () => undefined)
    return () => {
      live = false
    }
  }, [repos])

  // reqts/page-read-cache.md: the lanes of the last read draw at once (the home reads the same key); a press clears them and reads again.
  const loadError = useRef<unknown>(null)
  const loadLanes = useCallback(async (): Promise<LaneView[]> => {
    try {
      const answer = await api.load()
      loadError.current = null
      return answer
    } catch (error) {
      loadError.current = error
      throw error
    }
  }, [api])
  const laneRead = useCachedRead<LaneView[]>('merge-lane', loadLanes, { pollMs })
  const lanes = laneRead.data
  const readError = laneRead.failed ? errorText(laneRead.error) : null
  const laneReload = laneRead.reload
  const read = useCallback(async (): Promise<void> => {
    markReadsStale()
    loadError.current = null
    await laneReload()
  }, [laneReload])
  // `useCachedRead` keeps only the newest read's answer (a slow poll that started before a write is dropped when the read after it starts) but its `reload` never rejects, so a
  // write handler learns that its read failed from `loadError`, and fails its button instead of flashing "Resumed ✓" beside lanes it could not refresh.
  const refreshAfterWrite = useCallback(async (): Promise<void> => {
    await read()
    if (loadError.current !== null) throw new Error(`The change went through, but the lanes were not refreshed: ${errorText(loadError.current)}`)
  }, [read])
  const retry = useCallback((): void => void read(), [read])

  const shown = useMemo(() => (lanes === null ? null : lanes.filter((lane) => includesRepo(repoFilter.filter, lane.repo))), [lanes, repoFilter.filter])
  const summary = shown === null ? null : laneSummary(shown)
  const hiddenLanes = lanes === null || shown === null ? 0 : lanes.length - shown.length
  const hiddenText = `${plural(hiddenLanes, 'lane', 'lanes')} hidden by the repo filter`
  const filtered = !repoFilter.filter.all
  const filterNames = repoFilter.filter.all ? [] : [...repoFilter.filter.repos].sort()
  const showAll = (
    <div data-testid="v2-ml-filter-empty" style={st('display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 12px; font-size: 12px; color: var(--v2-muted)')}>
      <p style={st('margin: 0')}>{hiddenLanes > 0 ? hiddenText : 'No merge lane for the repos in the filter'}</p>
      <span>{`Filter: ${filterNames.length === 0 ? 'no repo' : filterNames.join(', ')}.`}</span>
      <button type="button" className="v2-ghost" onClick={() => repoFilter.setFilter(ALL_REPOS)}>Show all repos</button>
    </div>
  )
  // A repo in view with no lane: the hub makes a lane per repo that sets `merge_batch` and names a `checks.batch` check (src/core/batch-lane.ts `batchSettingsOf`).
  const noLane = useMemo(() => (lanes === null ? [] : knownRepos.filter((r) => repoFilter.includes(r) && !lanes.some((lane) => lane.repo.toLowerCase() === r.toLowerCase()))), [lanes, knownRepos, repoFilter.includes])
  const at = now()

  return (
    <V2Frame
      active="merge-lane"
      variant="sub"
      choice={choice}
      onPick={pick}
      knownRepos={knownRepos}
      repoFilter={repoFilter}
      loadBuild={loadBuild}
      hiddenNeeds={hiddenNeeds}
      moreMenu={<MoreLinks active="merge-lane" />}
    >
      <StatusLine state="MERGE LANE" red={false} lead="MERGE LANE">
        {summary === null ? DASH : summary.lanes === 0 ? (hiddenLanes > 0 ? hiddenText : filtered ? 'No lane in the repo filter' : 'No repo uses merge batches yet') : (
          <>
            {`${summary.testingBatches === 0 ? 'no batch testing' : `${plural(summary.testingPrs, 'PR', 'PRs')} testing in ${plural(summary.testingBatches, 'batch', 'batches')}`} · ${summary.formingBatches === 0 ? '' : `${plural(summary.formingPrs, 'PR', 'PRs')} forming in ${plural(summary.formingBatches, 'batch', 'batches')} · `}${plural(summary.lanes, 'lane', 'lanes')} · `}
            {summary.pausedLanes === 0 ? 'none paused' : <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`${summary.pausedLanes} paused with ${plural(summary.waitingPrs, 'PR', 'PRs')} waiting`}</span>}
          </>
        )}
      </StatusLine>
      {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}
      {readError === null ? null : (
        <div style={st('display: flex; align-items: baseline; gap: 12px')}>
          <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{`The merge lane was not read: ${readError}`}</p>
          {lanes === null || laneRead.asOf === null ? null : <span data-testid="v2-ml-asof" style={st('font-size: 12px; color: var(--v2-muted)')}>{`Showing the read of ${clock(laneRead.asOf.toISOString())}.`}</span>}
          <button type="button" className="v2-ghost" disabled={laneRead.updating} onClick={retry}>Retry reading lanes</button>
        </div>
      )}
      {noLane.length === 0 ? null : <p data-testid="v2-ml-no-lane" style={st('margin: 0; font-size: 12px; color: var(--v2-muted)')}>{`No lane for ${noLane.join(', ')}. A repo gets a lane when its .github/docketship.yml sets merge_batch and names at least one checks.batch check. Any other repo merges one PR at a time, or through GitHub's merge queue.`}</p>}

      <div className="v2-ml-main" style={st('display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 24px 28px; align-items: start')}>
        <div style={st('display: flex; flex-direction: column; gap: 24px; min-width: 0')}>
          {shown === null ? (
            readError === null ? (
              // docketship#5472: a lane panel's head, state line and first batch row, at their final heights.
              <Panel id="lane-loading" label="Merge lane" title="Merge lane" className="v2-ml-panel" style={`${FRAME} position: relative`} loading onDiscuss={discuss}>
                {() => (
                  <>
                    <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{'MERGE LANE'}</div>
                    <Skeleton label="merge lane" rows={4} rowHeight={20} gap={16} style={st('margin-top: 16px')} />
                  </>
                )}
              </Panel>
            ) : null
          ) : shown.length === 0 && (hiddenLanes > 0 || filtered) ? (
            showAll
          ) : shown.length === 0 ? (
            <p style={st('font-size: 12px; color: var(--v2-muted)')}>No repo uses merge batches yet. A repo opts in with merge_batch in its .github/docketship.yml.</p>
          ) : shown.map((lane) => (
            <LanePanel
              key={lane.repo}
              lane={lane}
              now={at}
              clock={clock}
              discuss={discuss}
              onPause={async (repo, reason, written) => { await api.pause(repo, reason); written(); await refreshAfterWrite() }}
              onResume={async (target, written) => { await api.resume(target.paused?.scope === 'workspace' ? undefined : target.repo); written(); await refreshAfterWrite() }}
            />
          ))}
        </div>
        <Panel id="how" label="How the lane works" title="How the lane works" className="v2-ml-how" style={`${FRAME} position: relative`} onDiscuss={discuss}>
          {(bubble) => (
            <>
              <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}><span style={st('flex-grow: 1')}>{'HOW THE LANE WORKS'}{bubble}</span></div>
              <ol style={st('margin: 10px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 10px; color: var(--v2-muted); font-size: 12px; line-height: 17px')}>
                {HOW.map((line) => <li key={line}>{line}</li>)}
              </ol>
            </>
          )}
        </Panel>
      </div>
    </V2Frame>
  )
}
