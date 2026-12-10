import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { AttentionRow } from '../../core/attention.js'
import { loadAttention as loadAttentionRows, loadLiveBuild } from '../attention-api.js'
import { errorText } from '../error-text.js'
import { clearCachedPayload } from '../payload-cache.js'
import type { LessonsApi, PageLesson } from '../lessons-api.js'
import type { Storage } from '../project-select.js'
import { UNDO_MS, useUndoable } from '../use-undoable.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { useV2Band, type V2Band } from './bands.js'
import { DASH, FRAME, MONO, MoreLinks, navHref, Panel, st, StatusLine, useHiddenNeeds, useV2Theme, V2Frame } from './frame.js'
import { Skeleton } from './skeleton.js'
import { BusyLabel, startThread, type AskWhy, type BusyPhase } from './busy.js'
import { LESSON_GROUPS, lessonsV2Model, type LessonGroupId, type LessonLine } from './lessons-v2-model.js'
import { markReadsStale, useCachedRead } from './read-cache.js'
import './lessons-v2.css'

// docketship#5082 (reqts/v2-subpages.md, Lessons): the redesigned Lessons page at `/lessons` (the former current page is retired). The markup and styles are the approved mockups'
// (`reqts/mockups/v2-subpages/lessons*.html`). It reads and presses the same hub routes as the current page (`LessonsApi`): Accept on a proposed lesson, Retire on an active one.

/** Lessons a group lists before "SHOW N MORE" (spec decision S7: 8 on a phone). */
const FIRST_PAGE = 12
const FIRST_PAGE_PHONE = 8

/** The hub's repo for a lesson that applies to every repo. */
const CROSS_REPO = '*'
/** The page's saved storage, or none when the browser refuses it. */
const browserStorage = (): { removeItem(key: string): void } => (typeof localStorage === 'undefined' ? { removeItem: () => undefined } : localStorage)

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
const PROMOTABLE_TIP = 'Enough supporting evidence to promote this lesson to a rule. Needs you shows a Promote to rule card for it, and the hub also opens rule PRs on its own.'

/** docketship#5470: how long a press's "Saved ✓" stays on its button. */
const HITSTOP_MS = 200

/** A press: resolves once the hub has answered it and the lessons were read again. */
type Press = (verb: 'accept' | 'retire', id: string) => void
/** What the rows know about presses: each lesson's own phase, and the one lesson whose Retire waits for an Undo. */
interface Pressing {
  press: Press
  phases: Readonly<Record<string, BusyPhase>>
  holding: string | null
}

/** A proposed lesson's counts stay uncolored, as on the current page; a zero count is neutral (docketship#5470). */
const helpedColor = (line: LessonLine): string => (line.helped === 0 ? 'var(--v2-faint)' : line.state === 'proposed' ? 'var(--v2-muted)' : 'var(--v2-green-text)')
/** Harm is amber, since red is only for what the owner must act on now. */
const harmedColor = (line: LessonLine): string | null => (line.state === 'proposed' || line.harmed === 0 ? null : 'var(--v2-amber-text)')

function Evidence({ line }: { line: LessonLine }): JSX.Element {
  return (
    <>
      <span style={st(`color: ${helpedColor(line)}`)}>{`+${line.helped}`}</span>
      <span style={st(`color: ${harmedColor(line) ?? 'var(--v2-faint)'}`)}>{` / -${line.harmed}`}</span>
    </>
  )
}

/** The caption's `RULE PR #N` words as a link to the PR; every other caption is its text. */
function Caption({ line }: { line: LessonLine }): JSX.Element {
  const { pr, caption } = line
  const words = pr === null ? '' : `RULE PR #${pr.number}`
  const at = pr === null ? -1 : caption.indexOf(words)
  if (pr === null || at < 0) return <>{caption}</>
  return <>{caption.slice(0, at)}<a href={pr.url} target="_blank" rel="noreferrer" style={st('color: inherit; text-decoration: underline')}>{words}</a>{caption.slice(at + words.length)}</>
}

function Tag({ line, boxed }: { line: LessonLine; boxed: boolean }): JSX.Element {
  const promotable = line.state === 'promotable'
  const word = line.state.toUpperCase()
  return (
    <span className={boxed ? `v2-les-tag${promotable ? ' v2-dotted' : ''}` : undefined} title={promotable ? PROMOTABLE_TIP : undefined} style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; color: var(--v2-faint)`)}>
      {promotable && boxed ? <a href={navHref('needs')} style={st('color: inherit; text-decoration: none')}>{word}</a> : word}
    </span>
  )
}

function Verb({ line, pressing, wide = false }: { line: LessonLine; pressing: Pressing; wide?: boolean }): JSX.Element | null {
  const { verb } = line
  if (verb === null) return null
  const label = verb === 'accept' ? 'Accept' : 'Retire'
  const phase = pressing.phases[line.id] ?? 'idle'
  const working = phase === 'busy'
  return (
    <button type="button" className={verb === 'accept' ? 'v2-les-pill' : 'v2-les-ghost'} disabled={working || pressing.holding === line.id} aria-busy={working ? 'true' : undefined} aria-label={`${label} ${line.id}`} onClick={() => pressing.press(verb, line.id)} style={wide ? st('padding: 9px 14px; width: 100%') : undefined}>
      <BusyLabel phase={phase} busyText="Saving…" doneText="Saved">{label}</BusyLabel>
    </button>
  )
}

/** The link a promotable lesson offers: its Promote to rule card is on the Needs page. */
function PromoteLink({ line }: { line: LessonLine }): JSX.Element | null {
  return line.state === 'promotable' ? <a href={navHref('needs')} title={PROMOTABLE_TIP}>Promote to rule ›</a> : null
}

/** One lesson as a table row, at 720px and up; a click on its title shows the rule text and the rule PR below it. */
function Row({ line, pressing }: { line: LessonLine; pressing: Pressing }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div data-testid="v2-lesson" data-id={line.id}>
      <div className="v2-les-grid v2-les-row">
        <span style={st(`font-family: ${MONO}; font-size: 12px; color: var(--v2-muted)`)}>{line.id}</span>
        <div className="v2-les-open" style={st('min-width: 0')}>
          <button type="button" aria-expanded={open} title={open ? 'Hide the rule text' : 'Show the rule text'} onClick={() => setOpen((o) => !o)} style={st('display: block; width: 100%; min-width: 0; font: inherit; color: inherit; text-align: left; background: none; border: 0; padding: 0; cursor: pointer')}>
            <span className="v2-ell" title={line.title} style={st('display: block; font-weight: 600')}>{line.title}</span>
          </button>
          <span className="v2-cap v2-ell v2-les-caption" title={line.caption} style={st('display: block')}><Caption line={line} /></span>
        </div>
        <span title="Evidence for (+) and against (-) this lesson." style={st(`font-family: ${MONO}; font-size: 12px; text-align: right; white-space: nowrap`)}><Evidence line={line} /></span>
        <span><Tag line={line} boxed /></span>
        <span style={st('text-align: right')}><Verb line={line} pressing={pressing} /></span>
      </div>
      {open ? (
        <div style={st('padding: 4px 0 12px 70px; font-size: 13px; overflow-wrap: anywhere')}>
          {line.text}
          {line.prUrl === null ? null : <>{' · '}<a href={line.prUrl} target="_blank" rel="noreferrer">Rule PR</a></>}
          {line.state === 'promotable' ? <>{' · '}<PromoteLink line={line} /></> : null}
        </div>
      ) : null}
    </div>
  )
}

/** One lesson as a card that a tap opens, below 720px. */
function Card({ line, pressing }: { line: LessonLine; pressing: Pressing }): JSX.Element {
  const [open, setOpen] = useState(false)
  // The caption of an active or promotable lesson repeats the repo above it, unless it names the file a backfill read the lesson from.
  const showCaption = !(line.state === 'active' || line.state === 'promotable') || line.backfill !== null
  return (
    <div data-testid="v2-lesson" data-id={line.id} style={st('border-top: 1px solid var(--v2-hairline)')}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="v2-les-top">
        <span style={st('min-width: 0')}>
          <span className="v2-ell" style={st('display: block; font-weight: 600')}>{line.title}</span>
          <span style={st('display: block; font-size: 12px')}>
            <span style={st(`font-family: ${MONO}; color: var(--v2-muted)`)}>{line.id}</span>{' · '}
            <span style={st(`font-family: ${MONO}; font-size: 12px`)}><Evidence line={line} /></span>{' \u00a0·\u00a0 '}
            <Tag line={line} boxed={false} />
          </span>
        </span>
        <span aria-hidden="true" style={st('color: var(--v2-muted); text-align: right; font-size: 12px')}>{open ? '⌄' : '›'}</span>
      </button>
      {open ? (
        <div style={st('display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; padding: 2px 0 14px; font-size: 12px')}>
          <div style={st('grid-column: 1 / -1; color: var(--v2-muted); overflow-wrap: anywhere')}>{line.title}</div>
          <div><div className="v2-les-lbl">REPO</div><div style={st('overflow-wrap: anywhere')}>{line.repo === '*' ? 'all repos' : line.repo}</div></div>
          <div><div className="v2-les-lbl">EVIDENCE</div><div><span style={st(`font-family: ${MONO}; color: ${helpedColor(line)}`)}>{`+${line.helped}`}</span><span style={harmedColor(line) === null ? undefined : st(`color: ${harmedColor(line)}`)}>{` / -${line.harmed}`}</span></div></div>
          {showCaption ? <div style={st('grid-column: 1 / -1; color: var(--v2-faint); overflow-wrap: anywhere')}><Caption line={line} /></div> : null}
          {line.state === 'promotable' ? <div style={st('grid-column: 1 / -1')}><PromoteLink line={line} /></div> : null}
          <div style={st('grid-column: 1 / -1')}><Verb line={line} pressing={pressing} wide /></div>
        </div>
      ) : null}
    </div>
  )
}

/** One group's lessons: the first page, then SHOW N MORE. */
function Lines({ lines, band, pressing }: { lines: LessonLine[]; band: V2Band; pressing: Pressing }): JSX.Element {
  const [all, setAll] = useState(false)
  const phone = band === 'phone'
  const first = phone ? FIRST_PAGE_PHONE : FIRST_PAGE
  const shown = all ? lines : lines.slice(0, first)
  const hidden = lines.length - first
  return (
    <>
      {phone ? (
        <div style={st('margin-top: 8px')}>{shown.map((line) => <Card key={line.id} line={line} pressing={pressing} />)}</div>
      ) : (
        <>
          <div className="v2-les-grid v2-les-head"><span>ID</span><span>LESSON</span><span style={st('text-align: right')}>EVIDENCE</span><span /><span /></div>
          {shown.map((line) => <Row key={line.id} line={line} pressing={pressing} />)}
        </>
      )}
      {hidden > 0 ? (
        <div style={st('display: flex; justify-content: space-between; border-top: 1px solid var(--v2-hairline); padding-top: 12px')}>
          <button type="button" className="v2-cap v2-les-link" onClick={() => setAll((a) => !a)}>{all ? 'SHOW FEWER ‹' : `SHOW ${hidden} MORE ›`}</button>
          <span className="v2-cap">{`${shown.length} OF ${lines.length}`}</span>
        </div>
      ) : null}
    </>
  )
}

function Chip({ on, faint = false, tip, onClick, children }: { on: boolean; faint?: boolean; tip?: string; onClick: () => void; children: ReactNode }): JSX.Element {
  return <button type="button" className="v2-les-chip" aria-pressed={on} data-faint={faint ? true : undefined} title={tip} onClick={onClick}>{children}</button>
}

/** One clock for every render, so no effect sees a new function each time. */
const browserClock = (): number => browserNow()

export interface LessonsV2Props {
  api: LessonsApi
  askWhy: AskWhy
  /** Repos the header's filter lists besides the ones the lessons name. Default: none. */
  repos?: () => Promise<string[]>
  /** The prefs storage for the theme choice. Default: the browser's. */
  storage?: Storage
  now?: () => number
  /** `GET /api/build` for the MORE menu foot. Default: the hub's. */
  loadBuild?: () => Promise<string | null>
  /** The rows that wait on the owner, for the repo filter's hidden-needs count. Default: the hub's. */
  loadAttention?: () => Promise<AttentionRow[]>
  /** How long a Retire waits for an Undo before it is sent. Default: 5 s (`UNDO_MS`). */
  undoMs?: number
}

export function LessonsV2({ api, askWhy, repos, storage, now = browserClock, loadBuild = loadLiveBuild, loadAttention = loadAttentionRows, undoMs = UNDO_MS }: LessonsV2Props): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const hiddenNeeds = useHiddenNeeds(loadAttention, repoFilter.includes)
  const band = useV2Band()
  const [stateFilter, setStateFilter] = useState<LessonGroupId | null>(null)
  const [repoChip, setRepoChip] = useState<string | null>(null)
  const [toggled, setToggled] = useState<ReadonlySet<LessonGroupId>>(new Set())
  const [query, setQuery] = useState('')
  // docketship#5470: each lesson has its own press phase, so one press dims one button, not the page.
  const [phases, setPhases] = useState<Record<string, BusyPhase>>({})
  const [pressError, setPressError] = useState<string | null>(null)
  const [refreshFailed, setRefreshFailed] = useState(false)
  // A press the hub took but whose re-read failed: the lesson draws in the state the press gave it until a read answers.
  const [moved, setMoved] = useState<Readonly<Record<string, PageLesson['state']>>>({})
  const [note, setNote] = useState<ReactNode>(null)
  const [listed, setListed] = useState<string[]>([])
  const undo = useUndoable(undoMs)

  // reqts/page-read-cache.md: the last list draws at once; a press clears it and reads again. Each read gets a number, and only the newest read's outcome counts (`lastRead`).
  const readSeq = useRef(0)
  const lastRead = useRef<boolean | null>(null)
  const loadLessons = useCallback(async (): Promise<PageLesson[]> => {
    const seq = ++readSeq.current
    lastRead.current = null
    try {
      const list = await api.list()
      if (seq === readSeq.current) lastRead.current = true
      return list
    } catch (error) {
      if (seq === readSeq.current) lastRead.current = false
      throw error
    }
  }, [api])
  const lessonsRead = useCachedRead<PageLesson[]>('lessons', loadLessons, { pollMs: 0 })
  const lessons = lessonsRead.data
  const readError = lessonsRead.failed ? errorText(lessonsRead.error) : null
  // An answer from the hub is the truth again: what a press drew meanwhile, and its refresh warning, go.
  useEffect(() => {
    setMoved({})
    setRefreshFailed(false)
  }, [lessons])
  useEffect(() => {
    if (repos === undefined) return undefined
    let live = true
    void repos().then((list) => live && setListed(list), () => undefined)
    return () => {
      live = false
    }
  }, [repos])

  const setPhase = (id: string, phase: BusyPhase): void => setPhases((held) => ({ ...held, [id]: phase }))
  const send = async (verb: 'accept' | 'retire', id: string): Promise<void> => {
    setPhase(id, 'busy')
    setPressError(null)
    let saved = true
    try {
      await api[verb](id)
    } catch (err) {
      saved = false
      setPressError(errorText(err))
    }
    // The saved rows (Rows and Needs) draw a Promote card for the lesson's old state, so they go with the read cache. The lessons are read again after a refusal too: the hub refuses a press when this page is behind it.
    if (saved) clearCachedPayload(browserStorage())
    markReadsStale()
    await lessonsRead.reload()
    if (!saved) return setPhase(id, 'idle')
    if (lastRead.current === false) {
      setMoved((held) => ({ ...held, [id]: verb === 'accept' ? 'active' : 'retired' }))
      setRefreshFailed(true)
      return setPhase(id, 'idle')
    }
    setPhase(id, 'done')
    window.setTimeout(() => setPhase(id, 'idle'), HITSTOP_MS)
  }
  const retryRefresh = (): void => void lessonsRead.reload()
  // Retire cannot be taken back on the hub, so it waits out an Undo window; Accept sends at once.
  const press: Press = (verb, id) => {
    if (verb === 'retire') undo.start({ id, label: `Retiring ${id}`, restored: `Restored ${id}`, commit: () => void send('retire', id) })
    else void send('accept', id)
  }
  const pressing: Pressing = { press, phases, holding: undo.pending?.id ?? null }
  // The panel's Discuss button waits on this promise, so it stays busy until the hub answers and shows a refusal.
  const discuss = useCallback((brief: string) => startThread(askWhy, brief, setNote), [askWhy])

  const current = (lessons ?? []).map((lesson) => (moved[lesson.id] === undefined ? lesson : { ...lesson, state: moved[lesson.id]! }))
  const named = current.map((lesson) => lesson.repo).filter((repo) => repo !== CROSS_REPO)
  const knownRepos = [...new Set([...listed, ...named])].sort()
  // The header's filter narrows to the repos in view; a cross-repo lesson belongs to every one of them.
  const inView = current.filter((lesson) => lesson.repo === CROSS_REPO || repoFilter.includes(lesson.repo))
  const hiddenLessons = current.length - inView.length
  const chips = [...new Set(inView.map((lesson) => lesson.repo).filter((repo) => repo !== CROSS_REPO))].sort()
  const hasCross = inView.some((lesson) => lesson.repo === CROSS_REPO)
  const repo = repoChip !== null && (chips.includes(repoChip) || (repoChip === CROSS_REPO && hasCross)) ? repoChip : null
  const needle = query.trim().toLowerCase()
  const matchesSearch = (lesson: PageLesson): boolean => needle === '' || [lesson.id, lesson.title, lesson.text, lesson.repo === CROSS_REPO ? 'cross-repo all repos' : lesson.repo].some((field) => field.toLowerCase().includes(needle))
  const model = lessonsV2Model(inView.filter((lesson) => (repo === null || lesson.repo === repo) && matchesSearch(lesson)), now())

  const groups = LESSON_GROUPS.filter((id) => (stateFilter === null ? model.counts[id] > 0 : id === stateFilter && model.counts[id] > 0))
  // Proposed and active lessons wait on a press, so they list at once; the first group lists at once whatever it is.
  const openByDefault = (id: LessonGroupId, index: number): boolean => stateFilter !== null || index === 0 || id === 'proposed' || id === 'active'
  const toggle = (id: LessonGroupId): void => setToggled((held) => new Set(held.has(id) ? [...held].filter((one) => one !== id) : [...held, id]))
  // A state chip starts its list afresh: what SHOW or HIDE did under another chip does not carry over.
  const filterState = (id: LessonGroupId | null): void => {
    setStateFilter(id)
    setToggled(new Set())
  }
  const quiet = stateFilter === null && repo === null && needle === ''
  const clearFilters = (): void => {
    filterState(null)
    setRepoChip(null)
    setQuery('')
  }
  const clearButton = <button type="button" className="v2-cap v2-les-link" onClick={clearFilters}>Clear filters</button>
  const titleOf = groups[0] ?? stateFilter ?? 'active'

  return (
    <V2Frame
      active="lessons"
      variant="sub"
      choice={choice}
      onPick={pick}
      knownRepos={knownRepos}
      repoFilter={repoFilter}
      loadBuild={loadBuild}
      hiddenNeeds={hiddenNeeds}
      moreMenu={<MoreLinks active="lessons" />}
    >
      <StatusLine state="LESSONS" red={false} lead={lessons === null ? 'LESSONS' : plural(model.total, 'LESSON', 'LESSONS')}>
        {lessons === null ? DASH : (
          <>
            {`${model.counts.active} active (`}
            <span className="v2-dotted" title="Enough supporting evidence to promote the lesson to a rule.">{`${model.promotable} promotable`}</span>
            {`) · ${model.counts.promoted} promoted · ${model.counts.proposed} proposed · ${model.counts.superseded} superseded · ${model.counts.retired} retired`}
          </>
        )}
      </StatusLine>
      {undo.pending !== null || undo.cancelled ? (
        <p role="status" data-testid="v2-undo" data-state={undo.pending !== null ? 'undo' : 'cancelled'} style={st('margin: 0; font-size: 12px; color: var(--v2-muted)')}>
          {undo.pending !== null ? (
            <>{`${undo.pending.label} in ${undo.seconds}s · `}<button type="button" className="v2-cap v2-les-link" style={st('text-decoration: underline; color: var(--v2-text)')} onClick={undo.undo}>Undo</button></>
          ) : undo.cancelledNote}
        </p>
      ) : null}
      {refreshFailed ? (
        <p role="status" data-testid="v2-refresh-failed" style={st('margin: 0; font-size: 12px; color: var(--v2-amber-text)')}>
          Saved, refresh failed —{' '}
          <button type="button" className="v2-cap v2-les-link" style={st('text-decoration: underline')} onClick={retryRefresh}>Retry</button>
        </p>
      ) : null}
      {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}
      {readError === null ? null : <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{`The lessons were not read: ${readError}`}</p>}
      {pressError === null ? null : (
        <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>
          {pressError}{' '}
          <button type="button" className="v2-cap v2-les-link" aria-label="Dismiss" onClick={() => setPressError(null)}>DISMISS ×</button>
        </p>
      )}
      {lessons === null ? (
        readError === null ? (
          // docketship#5472: the filter bar's chips over the list panel's first rows, at their final heights.
          <>
            <Skeleton label="lesson filters" rows={1} rowHeight={30} gap={0} />
            <Panel id="lessons-loading" label="Lessons (reading)" title="Lessons" style={`${FRAME} position: relative`} className="v2-les-panel" loading onDiscuss={discuss}>
              {() => (
                <>
                  <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{'LESSONS'}</div>
                  <Skeleton label="lessons" rows={5} rowHeight={40} gap={16} style={st('margin-top: 14px')} />
                </>
              )}
            </Panel>
          </>
        ) : null
      ) : (
        <>
          <div role="group" aria-label="Filters" className="v2-les-filters">
            <div className="v2-les-chips">
              <Chip on={stateFilter === null} onClick={() => filterState(null)}>ALL <span style={st(`font-family: ${MONO}`)}>{model.total}</span></Chip>
              {LESSON_GROUPS.map((id) => (
                <Chip key={id} on={stateFilter === id} faint={model.counts[id] === 0} onClick={() => filterState(id)}>{id.toUpperCase()} <span style={st(`font-family: ${MONO}`)}>{model.counts[id]}</span></Chip>
              ))}
            </div>
            <div className="v2-les-chips">
              <span className="v2-cap" style={st('letter-spacing: 0.05em')}>REPO</span>
              {chips.map((one) => <Chip key={one} on={repo === one} tip={one} onClick={() => setRepoChip(one)}>{one.toUpperCase()}</Chip>)}
              {hasCross ? <Chip on={repo === CROSS_REPO} tip="Lessons that apply to every repo" onClick={() => setRepoChip(CROSS_REPO)}>Cross-repo (*)</Chip> : null}
              <Chip on={repo === null} onClick={() => setRepoChip(null)}>ALL</Chip>
              <input type="search" className="v2-filter v2-les-search" aria-label="Search lessons" placeholder="Search lessons" value={query} onChange={(e) => setQuery(e.target.value)} />
              {quiet ? null : clearButton}
            </div>
          </div>
          <Panel id="lessons" label="Lessons" title={`${titleOf} lessons`} style={`${FRAME} position: relative`} className="v2-les-panel" onDiscuss={discuss}>
            {(bubble) => (
              <>
                {groups.length === 0 ? (
                  <>
                    <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{titleOf.toUpperCase()}{bubble}</div>
                    <p style={st('margin: 12px 0 8px; font-size: 12px; color: var(--v2-faint)')}>{quiet && model.total === 0 ? (hiddenLessons > 0 ? `${plural(hiddenLessons, 'lesson', 'lessons')} hidden by the repo filter` : 'No lesson is stored yet.') : <>No lesson matches these filters. {clearButton}</>}</p>
                  </>
                ) : null}
                {groups.map((id, index) => {
                  const open = openByDefault(id, index) !== toggled.has(id)
                  return (
                    <div key={id} data-state={id}>
                      <div style={st(`display: flex; align-items: baseline${index === 0 ? '' : band === 'wide' || band === 'desktop' ? '; margin: 22px 0 4px' : '; margin: 20px 0 2px'}`)}>
                        <span style={st('flex-grow: 1; font-weight: 600; letter-spacing: 0.04em')}>
                          {id.toUpperCase()}
                          {index === 0 ? bubble : <span style={st(`font-family: ${MONO}; font-weight: 400; margin-left: 10px`)}>{model.counts[id]}</span>}
                        </span>
                        {index === 0 ? <span style={st(`font-family: ${MONO}; font-size: 18px; font-weight: 400; margin-right: 16px`)}>{model.counts[id]}</span> : null}
                        {/* docketship#5470: every group has its toggle, the first one too: a group HIDDEN while below another and then moved to the top would otherwise stay closed with no control. */}
                        <button type="button" className="v2-cap v2-les-link" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} ${id} lessons`} style={index === 0 ? st('line-height: 12px') : undefined} onClick={() => toggle(id)}>{open ? 'HIDE ‹' : 'SHOW ›'}</button>
                      </div>
                      {open ? <Lines key={`${stateFilter}-${repo}`} lines={model.groups[id]} band={band} pressing={pressing} /> : null}
                    </div>
                  )
                })}
              </>
            )}
          </Panel>
        </>
      )}
    </V2Frame>
  )
}
