import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type JSX } from 'react'
import { ACTION_SPEC } from '../../core/action-spec.js'
import { ACTION_GROUPS, type Action, type ActionOp, type ReviewItem } from '../../core/model.js'
import type { VerifyFailure } from '../../core/verify-gate.js'
import type { PageRow } from '../../core/page-rows-types.js'
import { whenOf } from '../carried-lessons.js'
import { StoryPathPanel } from '../components/story-path.js'
import { loadStoryLifecycle } from '../story-lifecycle-api.js'

/** The Path toggle's lifecycle read; /v2/rows can hand in another (a test's fake), since a module mock does not hold when test files share a worker. */
export const StoryPathLoad = createContext<typeof loadStoryLifecycle>(loadStoryLifecycle)
import { LessonCounts } from '../lesson-counts.js'
import type { PageCarriedLessons } from '../../core/page-rows-types.js'
import { fetchRowFiles, fetchRowLog } from '../api.js'
import { GROUP_HEADINGS } from '../row-actions.js'
import { rowLogFileName } from '../row-log-file-name.js'
import { onRowActionSettled } from '../row-log-signal.js'
import { isWebUrl, refLabel, stateDetail, stateWord } from '../row-format.js'
import { actionFor, formatLocalTime } from '../rows-model.js'
import type { ActArgs } from '../page-state.js'
import type { ActResult, UsePickerPage } from '../use-picker-page.js'
import { errorMessage } from '../../util/errors.js'
import { BusyError, BusyLabel, useBusy, type Busy } from './busy.js'
import { NEEDS_TEXT_OPS, buttonLabel } from './rows-v2-model.js'
import { st } from './frame.js'
import { Skeleton } from './skeleton.js'
import './rows-v2-expand.css'

// The /v2 Rows expand panel (mockups reqts/mockups/v2-subpages/rows-expand.html, -dark and -390, 2026-12-02; the mockup wins). A row click opens it in place under the row: the main column holds the
// boxes of the row's ops (the current page's `RowExpand`, same ops and same hook calls), and the Actions column lists the row's actions in the four groups of the current page's ⋯ menu.

/** Which rows' panels are open. The mockup lets several stay open and closes them all on Escape. */
export interface RowExpandState {
  isOpen: (key: string) => boolean
  toggle: (key: string) => void
  open: (key: string) => void
}

export function useRowExpand(initial: readonly string[] = []): RowExpandState {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set(initial))
  const any = keys.size > 0
  useEffect(() => {
    if (!any) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // A text box owns its Escape, so a typed answer survives a stray key.
      if (event.target instanceof Element && event.target.closest('input, textarea, select') !== null) return
      setKeys(new Set())
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [any])
  const isOpen = useCallback((key: string) => keys.has(key), [keys])
  const toggle = useCallback((key: string) => setKeys((k) => { const next = new Set(k); if (!next.delete(key)) next.add(key); return next }), [])
  const open = useCallback((key: string) => setKeys((k) => (k.has(key) ? k : new Set(k).add(key))), [])
  return { isOpen, toggle, open }
}

/** A boolean press (Snooze goes through the page's boolean handler, whose banner holds the reason) in the shape `useBusy` reads. */
const snoozeAnswer = (sent: boolean): ActResult => (sent ? { ok: true } : { ok: false, message: 'Snooze did not go through; the notice at the foot of the page says why.' })

const SEND_ICON = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" /></svg>

const isSend = (e: { key: string; metaKey: boolean; ctrlKey: boolean }): boolean => e.key === 'Enter' && (e.metaKey || e.ctrlKey)

function Label({ children }: { children: string }): JSX.Element {
  return <span className="v2-ex-lbl">{children}</span>
}

function SendCircle({ label, busy, enabled, onSend }: { label: string; busy: Busy; enabled: boolean; onSend: () => void }): JSX.Element {
  return (
    <span className="v2-ex-foot-end">
      {busy.phase === 'done' ? <span className="v2-cap">Done ✓</span> : null}
      <button type="button" className="v2-send" aria-label={label} title={label} aria-busy={busy.phase === 'busy' ? 'true' : undefined} disabled={!enabled || busy.phase === 'busy'} onClick={onSend}>
        {busy.phase === 'busy' ? <span className="v2-spin" aria-hidden="true" style={st('margin: 0')} /> : SEND_ICON}
      </button>
    </span>
  )
}

interface TextBoxProps {
  label: string
  boxLabel: string
  sendLabel: string
  placeholder?: string
  rows: number
  disabled: string | undefined
  onSend: (text: string) => Promise<ActResult>
}

/** The reason a control is off, as text a touch screen shows too (a `title` tooltip does not). */
function WhyOff({ reason }: { reason: string | undefined }): JSX.Element | null {
  return reason === undefined ? null : <div style={st('font-size: 11px; line-height: 16px; color: var(--v2-muted); margin-top: 4px')}>{reason}</div>
}

/** A labeled box with a ⌘↵ hint and a round Send, for the ops that take text (Reply, Answer with text). It clears after a send the hub accepted and keeps the text after a refusal. */
function TextBox({ label, boxLabel, sendLabel, placeholder, rows, disabled, onSend }: TextBoxProps): JSX.Element {
  const [text, setText] = useState('')
  const busy = useBusy()
  const enabled = disabled === undefined && text.trim() !== ''
  const send = (): void => {
    if (!enabled) return
    void busy.run(() => onSend(text.trim())).then((ok) => { if (ok) setText('') })
  }
  return (
    <div>
      <Label>{label}</Label>
      <div className="v2-ex-box">
        <textarea aria-label={boxLabel} placeholder={placeholder} rows={rows} value={text} disabled={disabled !== undefined} title={disabled} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (isSend(e)) { e.preventDefault(); send() } }} />
        <div className="v2-ex-foot">
          <span className="v2-ex-hint">⌘↵ to send</span>
          <SendCircle label={sendLabel} busy={busy} enabled={enabled} onSend={send} />
        </div>
      </div>
      <WhyOff reason={disabled} />
      <BusyError phase={busy.phase} error={busy.error} />
    </div>
  )
}

interface LineComment {
  path: string
  line: number
  side: 'LEFT' | 'RIGHT'
  text: string
}

/** A comment on one diff line of a PR row (the current page's `LineCommentBox`): file, line, side and a note; the file field suggests the PR's changed files. A send the hub accepts clears the note and keeps the file, line and side. */
function LineCommentBox({ rowKey, disabled, onSend }: { rowKey: string; disabled: string | undefined; onSend: (comment: LineComment) => Promise<ActResult> }): JSX.Element {
  const [path, setPath] = useState('')
  const [lineText, setLineText] = useState('')
  const [side, setSide] = useState<'LEFT' | 'RIGHT'>('RIGHT')
  const [text, setText] = useState('')
  const [files, setFiles] = useState<readonly string[]>([])
  const busy = useBusy()
  const listId = useId()
  useEffect(() => {
    let current = true
    fetchRowFiles(rowKey).then((names) => current && setFiles(names), () => undefined)
    return () => { current = false }
  }, [rowKey])
  const line = /^\d+$/.test(lineText.trim()) ? Number(lineText.trim()) : 0
  const enabled = disabled === undefined && path.trim() !== '' && line >= 1 && text.trim() !== ''
  const send = (): void => {
    if (!enabled) return
    void busy.run(() => onSend({ path: path.trim(), line, side, text: text.trim() })).then((ok) => { if (ok) setText('') })
  }
  const off = disabled !== undefined
  return (
    <div>
      <Label>Comment on a line</Label>
      <div className="v2-ex-fields">
        <input type="text" list={listId} aria-label="File" placeholder="path/to/file.ts" className="v2-ex-fld v2-ex-grow" value={path} disabled={off} title={disabled} onChange={(e) => setPath(e.target.value)} />
        <datalist id={listId}>{files.map((name) => <option key={name} value={name} />)}</datalist>
        <input type="number" aria-label="Line" placeholder="line" min={1} step={1} className="v2-ex-fld" style={st('width: 84px')} value={lineText} disabled={off} title={disabled} onChange={(e) => setLineText(e.target.value)} />
        <select aria-label="Side" className="v2-ex-fld" value={side} disabled={off} title={disabled} onChange={(e) => setSide(e.target.value === 'LEFT' ? 'LEFT' : 'RIGHT')}>
          <option value="RIGHT">New line</option>
          <option value="LEFT">Old line</option>
        </select>
      </div>
      <div className="v2-ex-box">
        <textarea aria-label="Comment on a line" placeholder="Comment on this line; it goes to the PR's thread, not to GitHub" rows={2} value={text} disabled={off} title={disabled} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (isSend(e)) { e.preventDefault(); send() } }} />
        <div className="v2-ex-foot">
          <span className="v2-ex-hint">⌘↵ to send</span>
          <SendCircle label="Send line comment" busy={busy} enabled={enabled} onSend={send} />
        </div>
      </div>
      <WhyOff reason={disabled} />
      <BusyError phase={busy.phase} error={busy.error} />
    </div>
  )
}

/** Bind: the id of the T3 thread that already works on the row's subject, sent as `{ threadId }`. */
function BindBox({ disabled, onBind }: { disabled: string | undefined; onBind: (threadId: string) => Promise<ActResult> }): JSX.Element {
  const [threadId, setThreadId] = useState('')
  const busy = useBusy()
  const enabled = disabled === undefined && threadId.trim() !== ''
  const send = (): void => {
    if (!enabled) return
    void busy.run(() => onBind(threadId.trim())).then((ok) => { if (ok) setThreadId('') })
  }
  return (
    <div>
      <Label>T3 thread id</Label>
      <div className="v2-ex-fields" style={st('margin: 0; align-items: center')}>
        <input type="text" aria-label="T3 thread id" placeholder="e.g. 819a69de-5c2b-4f0e-9a41-0d7e3b6c11aa" className="v2-ex-fld v2-ex-grow mono" value={threadId} disabled={disabled !== undefined} title={disabled} onChange={(e) => setThreadId(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') send() }} />
        <button type="button" className="v2-ghost" disabled={!enabled || busy.phase === 'busy'} aria-busy={busy.phase === 'busy' ? 'true' : undefined} onClick={send}><BusyLabel phase={busy.phase} busyText="Binding…">Bind thread</BusyLabel></button>
      </div>
      <WhyOff reason={disabled} />
      <BusyError phase={busy.phase} error={busy.error} />
    </div>
  )
}

interface ItemProps {
  item: ReviewItem
  disabled: boolean
  /** Why the follow-up box is off (the row offers no `file-follow-up`), shown as text under the box; undefined while it is on. */
  followUpOff: string | undefined
  onAccept: (itemText: string) => Promise<ActResult>
  onFollowup: (itemText: string, text: string) => Promise<ActResult>
}

/** One review item: its text and reference link, its own Accept, and its own follow-up box, so a story with several items never mixes up which one a follow-up is about. */
function ReviewItemBox({ item, disabled, followUpOff, onAccept, onFollowup }: ItemProps): JSX.Element {
  const [text, setText] = useState('')
  const accepting = useBusy()
  const following = useBusy()
  const followDisabled = disabled || followUpOff !== undefined
  const enabled = !followDisabled && text.trim() !== ''
  const follow = (): void => {
    if (!enabled) return
    void following.run(() => onFollowup(item.text, text.trim())).then((ok) => { if (ok) setText('') })
  }
  return (
    <div className="v2-ex-item">
      <div className="v2-ex-item-top">
        <span>
          {item.text}
          {item.referencePath === null ? null : <> {isWebUrl(item.referencePath) ? <a href={item.referencePath} className="mono" style={st('font-size: 11px; color: var(--v2-muted)')}>{item.referencePath}</a> : <code className="mono" style={st('font-size: 11px; color: var(--v2-muted)')}>{item.referencePath}</code>}</>}
        </span>
        <button type="button" className="v2-pill" disabled={disabled || accepting.phase === 'busy'} aria-busy={accepting.phase === 'busy' ? 'true' : undefined} onClick={() => void accepting.run(() => onAccept(item.text))}><BusyLabel phase={accepting.phase} busyText="Accepting…">Accept</BusyLabel></button>
      </div>
      <BusyError phase={accepting.phase} error={accepting.error} />
      <div className="v2-ex-box" style={st('border-color: var(--v2-hairline)')}>
        <textarea aria-label="Follow-up" placeholder="Follow-up for this item" rows={1} value={text} disabled={followDisabled} title={followUpOff} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (isSend(e)) { e.preventDefault(); follow() } }} />
        <div className="v2-ex-foot">
          <span className="v2-ex-hint">⌘↵ to send</span>
          <button type="button" className="v2-ghost" style={st('font-size: 11px; padding: 2px 10px')} disabled={!enabled || following.phase === 'busy'} aria-busy={following.phase === 'busy' ? 'true' : undefined} onClick={follow}><BusyLabel phase={following.phase} busyText="Sending…">Send follow-up</BusyLabel></button>
        </div>
      </div>
      <WhyOff reason={followUpOff} />
      <BusyError phase={following.phase} error={following.error} />
    </div>
  )
}

/** The command of a stopped verify gate, its head and send-back when the hub holds them, and the output tail (mockup "Verify failure"). */
function VerifyFailureBlock({ verify }: { verify: VerifyFailure }): JSX.Element {
  return (
    <div className="v2-ex-vf" data-testid="verify-failure">
      <p>
        Command: <code>{verify.cmd}</code>. {verify.why === 'failed' ? 'Verify failed' : `Verify did not run (${verify.why})`}
        {verify.headSha === undefined ? '.' : ` at head ${verify.headSha.slice(0, 7)}.`}
        {verify.sentAt === undefined ? null : ` Output sent to the thread once at ${formatLocalTime(verify.sentAt)}. Its next done claim did not pass either.`}
      </p>
      {verify.tail === '' ? null : <pre>{verify.tail}</pre>}
      <p>The thread did not settle.</p>
    </div>
  )
}

type LogState = { kind: 'loading' } | { kind: 'text'; text: string } | { kind: 'error'; message: string }

/** The row's status log (`GET /api/rows/:id/log`), read when the panel opens and again when the row's section or actions change or an action on it settles. */
function RowLog({ row }: { row: PageRow }): JSX.Element {
  const [log, setLog] = useState<LogState>({ kind: 'loading' })
  const [copyNote, setCopyNote] = useState<string | null>(null)
  const [settled, setSettled] = useState(0)
  useEffect(() => onRowActionSettled((key) => key === row.key && setSettled((n) => n + 1)), [row.key])
  const served = `${row.presentation.section}|${row.presentation.actions.map((a) => a.op).join(',')}`
  useEffect(() => {
    let current = true
    fetchRowLog(row.key).then(
      (text) => current && setLog({ kind: 'text', text }),
      (err: unknown) => current && setLog({ kind: 'error', message: errorMessage(err) }),
    )
    return () => { current = false }
  }, [row.key, served, settled])
  const copy = (text: string): void => {
    // `navigator.clipboard` is absent outside a secure context, where the call itself throws.
    void Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => setCopyNote('Copied'), () => setCopyNote('Copy failed'))
  }
  const download = (text: string): void => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = rowLogFileName(row.key)
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }
  return (
    <div className="v2-ex-log">
      <span className="v2-ex-logt">Row log</span>
      {log.kind === 'loading' ? <Skeleton label="row log" rows={3} rowHeight={14} gap={6} /> : null}
      {log.kind === 'error' ? <span className="v2-err">{`Row log unavailable: ${log.message}`}</span> : log.kind === 'text' ? (
        <>
          <pre data-testid="v2-row-log">{log.text}</pre>
          <div style={st('display: flex; gap: 8px; margin-top: 8px; align-items: center')}>
            <button type="button" className="v2-ghost" onClick={() => copy(log.text)}>Copy row log</button>
            <button type="button" className="v2-ghost" onClick={() => download(log.text)}>Download row log</button>
            {copyNote === null ? null : <span role="status" className="v2-cap">{copyNote}</span>}
          </div>
        </>
      ) : null}
    </div>
  )
}

const SNOOZE_CHOICES = [[1, 'Until tomorrow'], [2, 'Until next Monday'], [3, 'For 2 weeks']] as const

/** Snooze in the column: the button opens the three quick dates the ⋯ menu offers. */
function SnoozeItem({ row, action, inFlight, onSnooze }: { row: PageRow; action: Action; inFlight: boolean; onSnooze: UsePickerPage['snoozeChoice'] }): JSX.Element {
  const [choosing, setChoosing] = useState(false)
  const busy = useBusy()
  return (
    <>
      <button type="button" className="v2-ghost" data-op="snooze" disabled={action.disabled !== undefined || inFlight} title={action.disabled} aria-expanded={choosing} onClick={() => setChoosing((c) => !c)}>{buttonLabel(row, 'snooze')}</button>
      {choosing ? SNOOZE_CHOICES.map(([n, label]) => (
        <button key={n} type="button" className="v2-ghost v2-ex-sub" disabled={inFlight || busy.phase === 'busy'} onClick={() => void busy.run(() => onSnooze(row, n).then(snoozeAnswer)).then((ok) => { if (ok) setChoosing(false) })}><BusyLabel phase={busy.phase} busyText="Saving…">{label}</BusyLabel></button>
      )) : null}
      <BusyError phase={busy.phase} error={busy.error} />
    </>
  )
}

export interface RowPanelProps {
  row: PageRow
  page: UsePickerPage
  /** The id the row's disclosure button names in `aria-controls`. */
  panelId: string
  /** Bumps when the row's menu opens a text op: the panel then moves focus to its text input (docketship#5474). */
  focusTick: number
  inFlight: boolean
  /** The MORE menu's Row log preference: the panel shows the row's log while it is on. */
  rowLog: boolean
  /** The page's clock, for the time a lesson was fetched. */
  now: string
  /** The row's own action button (`RowAction` in `rows-v2.tsx`), so the column presses, asks and confirms exactly as the row's cell does. */
  renderAction: (action: Action, pill: boolean, confirming: boolean, onConfirming: (on: boolean) => void) => JSX.Element
}

/** The Actions column: every action that has no box of its own, in the four groups of the ⋯ menu. */
function ActionsColumn({ row, page, inFlight, renderAction }: Pick<RowPanelProps, 'row' | 'page' | 'inFlight' | 'renderAction'>): JSX.Element | null {
  const [confirming, setConfirming] = useState<ActionOp | null>(null)
  const groups = ACTION_GROUPS.map((group) => ({ group, items: row.presentation.actions.filter((a) => ACTION_SPEC[a.op].group === group && !NEEDS_TEXT_OPS.has(a.op)) })).filter((g) => g.items.length > 0)
  if (groups.length === 0) return null
  return (
    <div className="v2-ex-side" role="group" aria-label="Actions">
      <span className="v2-ex-lbl">Actions</span>
      {groups.map(({ group, items }) => (
        <div key={group} className="v2-ex-g" data-group={group}>
          <span className="v2-ex-lbl" style={st('margin-bottom: 2px')}>{GROUP_HEADINGS[group]}</span>
          {items.map((action) => {
            if (action.op === 'snooze') return <SnoozeItem key={action.op} row={row} action={action} inFlight={inFlight} onSnooze={page.snoozeChoice} />
            const quiet = action.confirm !== undefined
            return (
              <span key={action.op} className={quiet ? 'v2-ex-quiet' : undefined} style={st('display: contents')}>
                {renderAction(action, action.op === row.presentation.primary, confirming === action.op, (on) => setConfirming(on ? action.op : null))}
                {confirming === action.op ? <button type="button" className="v2-ghost" onClick={() => setConfirming(null)}>Cancel</button> : null}
              </span>
            )
          })}
        </div>
      ))}
    </div>
  )
}

/** An ask line as one block per non-empty line, so a multi-line question keeps its line breaks. */
function AskText({ text }: { text: string }): JSX.Element {
  return <span>{text.split('\n').filter((line) => line.trim() !== '').map((line, i) => <span key={i} style={st('display: block')}>{line}</span>)}</span>
}

/** The lessons the row's brief carried, in the panel's style: id, title, counters and state per line, then what the brief's thread fetched. */
function CarriedLessonsBlock({ brief, now }: { brief: PageCarriedLessons; now: string }): JSX.Element {
  return (
    <section className="v2-ex-lessons" data-testid="v2-ex-lessons">
      <Label>{`Lessons carried by this brief (${brief.lessons.length})`}</Label>
      <ul>
        {brief.lessons.map((lesson) => (
          <li key={lesson.id} className="v2-ex-lesson">
            <span className="v2-ex-lesson-id">{lesson.id}</span>
            <span className="v2-ex-lesson-title">{lesson.title}</span>
            <LessonCounts helped={lesson.helped} harmed={lesson.harmed} plain={lesson.state === 'proposed'} />
            <span className="v2-ex-lesson-tag">{lesson.state}</span>
          </li>
        ))}
      </ul>
      {brief.lessons.map((lesson) =>
        lesson.fetchedAt === null ? null : (
          <p key={lesson.id} className="v2-ex-lesson-fetch">
            {brief.thisThread ? 'This thread' : "The brief's thread"} fetched {lesson.id} (<code>docketship lesson {lesson.id}</code>) {whenOf(lesson.fetchedAt, now)}.
          </p>
        ),
      )}
    </section>
  )
}

/** A story's or epic's lifecycle swimlane behind a Show lifecycle path button, read only once it opens. */
function PathDisclosure({ row }: { row: PageRow }): JSX.Element {
  const [open, setOpen] = useState(false)
  const pathLoad = useContext(StoryPathLoad)
  return (
    <div className="v2-ex-path">
      <button type="button" className="v2-ghost" aria-expanded={open} onClick={() => setOpen((o) => !o)}>Show lifecycle path</button>
      {open ? <div className="v2-ex-path-body" data-testid="v2-ex-path-body"><StoryPathPanel row={row} load={pathLoad} /></div> : null}
    </div>
  )
}

/** One key per review item: its text, and `#n` for the nth item that repeats that text. */
function keysOfItems(items: readonly ReviewItem[]): string[] {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const n = seen.get(item.text) ?? 0
    seen.set(item.text, n + 1)
    return `${item.text}#${n}`
  })
}

/** The panel under an open row. */
export function RowPanel({ row, page, panelId, focusTick, inFlight, rowLog, now, renderAction }: RowPanelProps): JSX.Element {
  const { presentation, state } = row
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusTick === 0) return
    root.current?.querySelector<HTMLElement>('textarea:not(:disabled)')?.focus()
  }, [focusTick])
  const { actions } = presentation
  // docketship#5458: a box shows its own refusal, so a panel press raises no banner and leaves no failed note on the row.
  const send = (op: ActionOp, data: ActArgs): Promise<ActResult> => page.actWithResult(row, op, data, { inline: true })
  const textAction = actions.find((a) => a.op === 'answer-with-text' || a.op === 'reply')
  // A PR row that can be replied to has a thread, so it can take a comment on one diff line.
  // The hub's `comment-line` carries the same thread as `reply`, but presentation lists only `reply`: `comment-line` decides when the row offers it, else `reply`.
  const lineComment = row.kind === 'pr' || row.key.startsWith('pr:') ? (actions.find((a) => a.op === 'comment-line') ?? actions.find((a) => a.op === 'reply')) : undefined
  const bind = actionFor(row, 'bind')
  const accept = actionFor(row, 'accept-item')
  const followUp = actionFor(row, 'file-follow-up')
  const reviewItems = state.facts.kind === 'closed' && 'reviewItems' in state.facts ? state.facts.reviewItems : []
  // A stable key per item (its text and which repeat of that text it is), so a draft stays with its item when another item leaves the list.
  const itemKeys = keysOfItems(reviewItems)
  const verify = state.facts.kind === 'needs-owner' ? state.facts.verify : undefined
  const busyText = inFlight ? 'Working…' : undefined
  // Why and About repeat nothing the ask line, the questions or the title already say.
  const shown = [presentation.label, presentation.expect ?? '', stateDetail(presentation), ...row.questions]
  const why = row.why !== null && !shown.some((text) => text.includes(row.why ?? '')) ? row.why : null
  const about = row.about !== null && row.about !== row.title ? row.about : null
  const hasContext = row.labels.length > 0 || row.blockedBy.length > 0 || why !== null || row.goal !== null || about !== null
  const context: Array<[string, JSX.Element | string]> = []
  if (why !== null) context.push(['Why', why])
  if (row.goal !== null) context.push(['Goal', row.goal])
  if (about !== null) context.push(['About', about])
  if (row.labels.length > 0) context.push(['Labels', <>{row.labels.map((label) => <span key={label} className="v2-ex-lc">{label}</span>)}</>])
  if (row.blockedBy.length > 0) context.push(['After', <>{row.blockedBy.map((a) => <span key={a.ref} className="v2-chip">{refLabel(a.ref, row.repo)}</span>)}</>])
  return (
    <div ref={root} id={panelId} className="v2-ex" data-testid="v2-expand" data-key={row.key}>
      <div className="v2-ex-main">
        {presentation.need === undefined ? null : (
          <p className="v2-ex-ask">
            <span className="v2-ex-askk">{stateWord(presentation).toUpperCase()}</span>
            <AskText text={presentation.label} />
          </p>
        )}
        {presentation.expect === undefined ? null : <p className="v2-ex-ask"><AskText text={presentation.expect} /></p>}
        {verify === undefined ? null : <VerifyFailureBlock verify={verify} />}
        {row.questions.length > 0 ? <ol className="v2-ex-qs">{row.questions.map((q, i) => <li key={i}>{q}</li>)}</ol> : null}
        {textAction === undefined ? null : (
          <TextBox label={textAction.op === 'reply' ? 'Your reply' : 'Your answer'} boxLabel={textAction.op === 'reply' ? 'Your reply' : 'Your answer'} sendLabel="Send" rows={3} disabled={busyText ?? textAction.disabled} onSend={(text) => send(textAction.op, { text })} />
        )}
        {lineComment === undefined ? null : <LineCommentBox rowKey={row.key} disabled={busyText ?? lineComment.disabled} onSend={(comment) => send('comment-line', comment)} />}
        {bind === undefined ? null : <BindBox disabled={busyText ?? bind.disabled} onBind={(threadId) => send('bind', { threadId })} />}
        {accept !== undefined && reviewItems.length > 0 ? (
          <div className="v2-ex-items">
            {reviewItems.map((item, i) => (
              <ReviewItemBox key={itemKeys[i]} item={item} disabled={inFlight} followUpOff={followUp === undefined ? 'This row does not offer a follow-up.' : undefined} onAccept={(itemText) => send('accept-item', { itemText })} onFollowup={(itemText, text) => send('file-follow-up', { itemText, text })} />
            ))}
          </div>
        ) : null}
        {hasContext ? (
          <dl className="v2-ex-ctx">
            {context.map(([term, value]) => (
              <div key={term} style={st('display: contents')}>
                <dt>{term}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {row.carriedLessons === undefined ? null : <CarriedLessonsBlock brief={row.carriedLessons} now={now} />}
        {row.kind === 'story' || row.kind === 'epic' ? <PathDisclosure row={row} /> : null}
        {row.reviewScreenshotUrl === null ? null : (
          <div>
            <Label>Review screenshot</Label>
            <a href={row.reviewScreenshotUrl} target="_blank" rel="noreferrer" className="v2-ex-shot"><img src={row.reviewScreenshotUrl} alt="review screenshot" /></a>
          </div>
        )}
        {rowLog ? <RowLog row={row} /> : null}
      </div>
      <ActionsColumn row={row} page={page} inFlight={inFlight} renderAction={renderAction} />
    </div>
  )
}
