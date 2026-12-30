import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type JSX, type KeyboardEvent as ReactKeyEvent, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import { needsYouLabel, needsYouTotal, ownerQueue, type AttentionRow } from '../../core/attention.js'
import { isPick, withoutRunOption, type BriefQuestion } from '../../core/brief-options.js'
import { secondPersonDecision } from '../../core/card-lint.js'
import { copyForT3Prompt } from '../../core/card-t3-prompt.js'
import { checkedAgo, clearedLines } from '../../core/card-text.js'
import { afterRepeats, doThisCaption, repeatsWords, sameSentence } from '../../core/card-headline.js'
import { cardQuestions, cardRecommendation, choicesPicked, type CardRec } from '../../core/card-contract.js'
import { needsCounts, needsSelect } from '../../core/needs-counts.js'
import { blocksFromOrders } from '../../core/needs-matrix.js'
import { bindOption, verbNote, type OfferedVerb, type OptionBinding } from '../../core/option-binding.js'
import { lessonExplainText } from '../../core/lesson-explain.js'
import { repoPathHref } from '../../core/message-steps.js'
import { DONE_LABEL, SEND_VIA_T3_LABEL } from '../../core/decision.js'
import { isSecretOwnerInput, ownerInputName } from '../../core/owner-inputs.js'
import { runOutputText } from '../../core/run-step.js'
import type { ActionOp, Decision } from '../../core/model.js'
import { doneText, updatingText } from '../action-feedback.js'
import { loadAttention as loadAttentionRows, loadCleared as loadClearedRows, loadRow as loadRowApi } from '../attention-api.js'
import { BugSection } from '../components/bug-section.js'
import type { BugApi } from '../bug-api.js'
import type { BugList } from '../../core/bug-budget.js'
import { errorText } from '../error-text.js'
import {
  alsoLabel, BUCKETS, capital, CI_WORDS, cleanAsk, decisionOf, fileParts, firstSentence, GONE_TEXT, headlineOf, HEADLINE_MAX, offeredVerbs, OP_LABEL, openThreadLink, repoShort, Rich, rowButtons, rowGone, sentencesOf, shortRef, shortSha, sleepMs, stripLinks,
  type NeedsPageApis,
} from '../needs-helpers.js'
import type { OrderView } from '../priority-types.js'
import type { Storage } from '../project-select.js'
import { knownRepoNames } from '../repo-filter.js'
import { UNDO_MS, UNDO_OPS, useUndoable } from '../use-undoable.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { BusyError, BusyLabel, failureOf, startThread, useBusy, type AskWhy } from './busy.js'
import { FRAME, hiddenNeedsOf, MONO, MoreLinks, Panel, st, StatusLine, useV2Theme, V2Frame } from './frame.js'
import { Skeleton } from './skeleton.js'
import { AGE_LABELS } from '../../core/needs-board.js'
import { contextOf, goalOf, storyKeyOf, storyRefOf, type ContextRead } from './needs-v2-context.js'
import { actionOpOf, ageDays, evidenceSources, applyNeedsUrl, flaggedIssueOf, keyNumber, keyTail, landOn, linkedIndexes, linkedLabel, needsStatus, nextInBucket, parseNeedsUrl, positionInBucket, withSubject, type QueueItem } from './needs-v2-model.js'
import { FRESH_MS, markReadsStale, readEntry, writeEntry } from './read-cache.js'
import { startVisiblePoll } from './visible-poll.js'
import { RememberOpenProvider, useRememberedOpen } from './remembered-open.js'
import './rows-v2.css'
import './needs-v2.css'

// docketship#5082 (reqts/v2-subpages.md, Needs): the redesigned Needs page at `/needs` (the former current page is retired). The layout is the approved mockups' (`reqts/mockups/v2-subpages/needs*.html`).
// It reads and writes what `/needs` does (`NeedsPageApis`). Controls the mockup does not draw (the reply box, owner inputs, Run steps, the Flag note, the thread's own words) sit inside the card in the mockup's styles (the owner, 2026-12-02);
// Done when, Held paths, History, Bugs past budget and Cleared since your last visit are collapsibles like the mockup's EVIDENCE line.

export interface NeedsV2Props extends NeedsPageApis {
  askWhy: AskWhy
  /** The prefs storage for the theme choice. Default: the browser's. */
  storage?: Storage
}

interface ActionLock { locked: boolean; track: <T>(task: Promise<T>) => Promise<T> }
const LockContext = createContext<ActionLock>({ locked: false, track: (task) => task })

type PressProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'type' | 'children'> & { kind: 'pill' | 'ghost'; busyText?: string; onPress: () => Promise<unknown>; children: string }

/** A button that calls the hub: a spinner and `busyText` while it runs, "Done ✓" after, the error beside it after a failure. While any press of the card runs, the others are disabled. */
function Press({ kind, busyText = 'Sending…', onPress, disabled = false, children, className, ...rest }: PressProps): JSX.Element {
  const busy = useBusy()
  const { locked, track } = useContext(LockContext)
  const working = busy.phase === 'busy'
  return (
    <>
      <button {...rest} type="button" className={`v2-${kind}${className === undefined ? '' : ` ${className}`}`} disabled={disabled || locked || working} aria-busy={working ? true : undefined} onClick={() => void busy.run(() => track(onPress()))}>
        <BusyLabel phase={busy.phase} busyText={busyText}>{children}</BusyLabel>
      </button>
      <BusyError phase={busy.phase} error={busy.error} />
    </>
  )
}

/** A caption row that opens and closes its body, like the mockup's `▸ EVIDENCE` line. */
function Fold({ id, label, side, children }: { id: string; label: string; side?: string; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useRememberedOpen(`needs.${id}`)
  return (
    <div data-fold={id} style={st('border-top: 1px solid var(--v2-hairline); padding-top: 10px')}>
      <button type="button" aria-expanded={open} className="v2-nd-fold v2-cap" onClick={() => setOpen(!open)}>
        <span className="v2-cap" style={st('letter-spacing: 0.05em')}>{`${open ? '▾' : '▸'} ${label}`}</span>
        {side === undefined ? null : <span className="v2-cap v2-nd-fold-side">{side}</span>}
      </button>
      {open ? <div style={st('padding: 8px 0 2px; display: flex; flex-direction: column; gap: 6px')}>{children}</div> : null}
    </div>
  )
}

const Cap = ({ children }: { children: ReactNode }): JSX.Element => <div className="v2-cap" style={st('letter-spacing: 0.05em; margin-bottom: 3px')}>{children}</div>
/**
 * docketship#53: where the card belongs (repo, epic, story, PR) and the epic's goal and the story's reason, one sentence each. A story card reads both from its own row. A PR card reads the story row it names
 * (`closes`, else "refs #N"), and a story or PR card reads its epic row for the goal. The reads sit in this child so their answers re-render this line, not the page; a failed read leaves its sentence out.
 * docketship#183: the crumb is one line of links joined by " · "; `children` (the card's question) sit between it and the sentences, in the mockup's order.
 */
function CardWhere({ row, num, loadRow, changes, children }: { row: AttentionRow; num: string | null; loadRow: NonNullable<NeedsV2Props['loadRow']>; changes?: string | undefined; children?: ReactNode }): JSX.Element {
  const [read, setRead] = useState<{ key: string; story: ContextRead | null; epic: ContextRead | null } | null>(null)
  const rowKey = row.key ?? ''
  useEffect(() => {
    const readRow = (key: string): Promise<ContextRead | null> => loadRow(key).catch(() => null)
    const ref = storyRefOf(row)
    let stale = false
    void (async () => {
      const story = row.kind === 'pr' && ref !== null ? await readRow(storyKeyOf(ref)) : null
      const epicRef = contextOf(row, story).epic
      const epic = row.kind === 'epic' || epicRef === null || epicRef === undefined ? null : await readRow(epicRef.key)
      if (!stale) setRead({ key: rowKey, story, epic })
    })()
    return () => { stale = true }
  }, [rowKey, row.kind, loadRow])
  const loaded = read !== null && read.key === rowKey ? read : null
  const cx = contextOf(row, row.kind === 'pr' ? (loaded === null ? undefined : loaded.story) : null)
  const epicGoal = goalOf(row.kind === 'epic' ? row : loaded?.epic)
  const parts: JSX.Element[] = [<span key="repo">{row.repo}</span>]
  if (cx.epic === null) parts.push(<span key="epic">No epic linked</span>)
  else if (cx.epic !== undefined) parts.push(<a key="epic" data-crumb="epic" href={cx.epic.url} target="_blank" rel="noreferrer">{cx.epic.title}</a>)
  if (cx.storyRef !== null && cx.storyUrl !== null) parts.push(<a key="story" data-crumb="story" href={cx.storyUrl} target="_blank" rel="noreferrer">{cx.storyRef.startsWith(`${row.repo}#`) ? cx.storyRef.slice(row.repo.length) : cx.storyRef}</a>)
  if (row.kind === 'pr' && num !== null && row.url) parts.push(<a key="pr" data-crumb="pr" href={row.url} target="_blank" rel="noreferrer">{`#${num}`}</a>)
  return (
    <>
      <div data-testid="v2-needs-crumb" className="v2-muted v2-nd-crumb">
        {parts.flatMap((part, i) => (i === 0 ? [part] : [<span key={`sep${i}`} aria-hidden="true">{' · '}</span>, part]))}
      </div>
      {children}
      {epicGoal === '' && (cx.reason === '' || (changes !== undefined && sameSentence(cx.reason, changes))) ? null : (
        <div data-ctx-sentences style={st('display: flex; flex-direction: column; gap: 4px; font-size: 13px')}>
          {epicGoal === '' ? null : <div data-epic-goal><span className="v2-cap">EPIC GOAL</span>{` ${epicGoal}`}</div>}
          {cx.reason === '' || (changes !== undefined && sameSentence(cx.reason, changes)) ? null : <div data-story-reason><span className="v2-cap">STORY REASON</span>{` ${cx.reason}`}</div>}
        </div>
      )}
    </>
  )
}

const mono12 =`font-family: ${MONO}; font-size: 12px`
const CHIP = 'font-size: 11px; border: 1px solid var(--v2-hairline); border-radius: 999px; padding: 3px 10px; white-space: nowrap; display: inline-flex; gap: 6px; align-items: baseline'
const PICK_TAG = 'border: 1px solid var(--v2-amber-text); color: var(--v2-amber-text); border-radius: 999px; padding: 1px 8px'
/** How long a Copy button reads "Copied" before it reads "Copy" again. */
const COPIED_MS = 1500
/** docketship#58: what each stale hub fault is called on the Restart bar, and the reply that restarts a thread it stopped. */
const STALE_REPLY = 'The hub fault that stopped this thread is fixed. Continue the story from where you stopped.'
const STALE_FAULTS: Record<string, { what: string; reply: string }> = {
  'hub-403': { what: 'the hub 403 on GitHub writes', reply: 'The hub fault that stopped this thread is fixed: GitHub writes returned 403 because the credential did not reach the token route (PRs #28 and #49). Run your GitHub write again and continue the story from where you stopped.' },
}
const TAB = 'font: inherit; font-size: 12px; letter-spacing: 0.05em; padding: 6px 14px; border-radius: 999px; white-space: nowrap'

type Rec = CardRec | null
type Choose = (text: string) => Promise<unknown>
type PressVerb = (op: OptionBinding & { kind: 'verb' }) => Promise<unknown>
interface ChoiceProps { afterRun?: boolean; choose?: Choose; offered?: readonly OfferedVerb[]; press?: PressVerb }

/** docketship#272: a radio card's own wiring: whether it is the group's selected choice, and the handlers that select it. */
interface RadioWiring { checked: boolean; tabIndex: number; disabled: boolean; onSelect: () => void; onKeys: (e: ReactKeyEvent<HTMLDivElement>) => void; cardRef: (el: HTMLDivElement | null) => void }

/**
 * One option as the mockup draws it: the pick has a CLAUDE'S PICK tag; its Send sits top right (under the text on a phone). docketship#183: Claude's reason prints once, in the recommendation box, not again under the pick.
 * docketship#272: with `radio`, the card is one `role="radio"` of a group; the selected one has the 1.5px ink border, and the group's one confirm button carries it out, so the card has no Send of its own.
 * docketship#274: a radio card's circle is its first child, in a left column of its own.
 */
function OptionCard({ label, pick, outcome, send, extra, radio }: { label: ReactNode; pick: boolean; outcome?: string | undefined; send?: ReactNode; extra?: ReactNode; radio?: RadioWiring }): JSX.Element {
  const emphasised = radio === undefined ? pick : radio.checked
  const hasOutcome = outcome !== undefined && outcome !== ''
  const hasExtra = extra !== undefined && extra !== null && extra !== false
  const aria = radio === undefined ? {} : { role: 'radio', 'aria-checked': radio.checked, 'aria-disabled': radio.disabled || undefined, tabIndex: radio.tabIndex, ref: radio.cardRef, onClick: radio.disabled ? undefined : radio.onSelect, onKeyDown: radio.onKeys }
  return (
    <div data-v2-choice {...aria} className="v2-nd-opt" style={st(`border: 1px solid ${emphasised ? 'var(--v2-text)' : 'var(--v2-hairline)'}; ${emphasised ? 'box-shadow: inset 0 0 0 0.5px var(--v2-text); ' : ''}border-radius: 12px; padding: 11px 14px; ${radio === undefined ? '' : `min-height: 44px; cursor: ${radio.disabled ? 'not-allowed' : 'pointer'}`}`)}>
      {radio === undefined ? null : <span aria-hidden="true" className="v2-nd-radio-dot" data-on={String(radio.checked)} />}
      <span className="v2-nd-opt-label"><span style={st('font-weight: 600; font-size: 14px')}>{label}</span>{pick ? <span className="v2-tag" data-pick style={st(PICK_TAG)}>CLAUDE'S PICK</span> : null}</span>
      {radio === undefined ? <span className="v2-nd-opt-send">{send}</span> : null}
      {hasOutcome || hasExtra ? (
        <span className="v2-nd-opt-body">
          {hasOutcome ? <span className="v2-muted" style={st('font-size: 12px')}>{<Rich text={outcome} />}</span> : null}
          {extra}
        </span>
      ) : null}
    </div>
  )
}

/** docketship#272: one choice of a radio group. `confirm` labels the group's one button when this choice is selected; `run` is what that button does. */
interface RadioChoice { key: string; label: ReactNode; /** The choice's label as plain text; a group of one prints it once, on its direct button. */ plain?: string; outcome?: string | undefined; pick: boolean; confirm: string; run: () => Promise<unknown>; /** A press that waits for an Undo is not a hub call, so the confirm is a plain button. */ held?: boolean; binds?: string; /** Why the choice cannot be sent; the card stays visible and unselectable. */ disabled?: string | undefined; extra?: ReactNode }

/**
 * docketship#272: every multi-option decision is one mutually exclusive group of radio cards and one confirm button that names the selected action. Claude's pick starts selected when it can be sent.
 * A group of one choice has nothing to choose between, so it keeps a direct button labelled with its own action.
 */
function RadioChoices({ label, choices, attrs }: { label: string; choices: RadioChoice[]; attrs: Record<string, string> }): JSX.Element {
  const { locked } = useContext(LockContext)
  const startAt = choices.findIndex((c) => c.pick && c.disabled === undefined)
  const [on, setOn] = useState<number | null>(startAt < 0 ? null : startAt)
  const cards = useRef<Array<HTMLDivElement | null>>([])
  const enabled = (i: number): boolean => choices[i]?.disabled === undefined
  const move = (from: number, step: number): void => {
    for (let k = 1; k <= choices.length; k++) {
      const next = (from + step * k + choices.length * k) % choices.length
      if (enabled(next)) { setOn(next); cards.current[next]?.focus(); return }
    }
  }
  const selected = on === null ? undefined : choices[on]
  if (choices.length === 1) {
    const only = choices[0]!
    // docketship#274: a text choice's direct button carries the choice's own label, so the label prints once and no `Send answer` stands beside it.
    const direct = only.confirm === 'Send answer' && only.plain !== undefined ? { ...only, confirm: only.plain } : only
    return <div {...attrs} style={st('display: flex; flex-direction: column; gap: 10px')}><OptionCard label={direct.confirm === 'Send answer' ? only.label : null} pick={only.pick} outcome={only.outcome} extra={only.extra} send={<ConfirmButton choice={direct} pill={only.pick} />} /></div>
  }
  const firstTab = on ?? Math.max(0, choices.findIndex((_, i) => enabled(i)))
  return (
    <div {...attrs} style={st('display: flex; flex-direction: column; gap: 10px')}>
      <div role="radiogroup" aria-label={label} style={st('display: flex; flex-direction: column; gap: 10px')}>
        {choices.map((c, i) => (
          <OptionCard key={c.key} label={c.label} pick={c.pick} outcome={c.outcome} extra={c.extra !== undefined || c.disabled !== undefined ? <>{c.extra}{c.disabled === undefined ? null : <span data-held className="v2-muted" style={st('font-size: 12px')}>{c.disabled}</span>}</> : undefined}
            radio={{ checked: on === i, tabIndex: i === firstTab ? 0 : -1, disabled: c.disabled !== undefined, onSelect: () => setOn(i), cardRef: (el) => { cards.current[i] = el },
              onKeys: (e) => {
                if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (enabled(i)) setOn(i) }
                else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); move(i, 1) }
                else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); move(i, -1) }
              } }} />
        ))}
      </div>
      <div className="v2-nd-confirm" style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
        {selected === undefined ? <button type="button" className="v2-pill v2-hit" disabled title="Pick one choice to send">Send answer</button> : <ConfirmButton key={selected.key} choice={selected} pill locked={locked} />}
      </div>
    </div>
  )
}

/** The button that carries out one choice: a hub press with the busy label, or a plain button when the press waits for an Undo. */
function ConfirmButton({ choice, pill, locked = false }: { choice: RadioChoice; pill: boolean; locked?: boolean }): JSX.Element {
  const kind = pill ? 'pill' : 'ghost'
  if (choice.held === true) return <button type="button" className={`v2-${kind} v2-hit`} aria-label={choice.confirm} disabled={locked || choice.disabled !== undefined} title={choice.disabled} onClick={() => void choice.run()}>{choice.confirm}</button>
  return <Press kind={kind} className="v2-hit" {...(choice.binds === undefined ? {} : { 'data-binds': choice.binds })} aria-label={choice.confirm} disabled={choice.disabled !== undefined} title={choice.disabled ?? `Sends ${choice.confirm.toLowerCase()}`} onPress={choice.run}>{choice.confirm}</Press>
}

/** docketship#207: the decision with the owner written as "you"; null stays null. */
const youDecision = (d: Decision | null): Decision | null => (d === null ? null : secondPersonDecision(d))

/**
 * docketship#183: Claude's recommendation as the mockup's green box, directly under the question and above the options. It prints once per card, whether or not an option carries the pick.
 * docketship#25: a card with no recommendation prints nothing in its place. docketship#55: a recommendation the hub wrote says so, in the label.
 * `named` is false when the recommendation matches no option; the box then says so (and carries `data-no-pick`).
 */
function RecBox({ rec, named, choices }: { rec: Rec; named: boolean; choices: boolean }): JSX.Element | null {
  if (rec === null) return null
  const label = rec.drafted !== undefined ? `Claude recommends (${rec.drafted}): ` : choices && !named ? 'Claude’s recommendation names no option: ' : 'Claude recommends: '
  return <p data-rec-box {...(named ? {} : { 'data-no-pick': '' })} {...(rec.drafted === undefined ? {} : { 'data-drafted-rec': '' })} className="v2-nd-rec" style={st('margin: 0; font-size: 13px')}>{label}<strong><Rich text={rec.lead} />{rec.rest !== '' && !/[.?!:]$/.test(rec.lead) ? '.' : ''}</strong>{rec.rest === '' ? null : <> <Rich text={rec.rest} /></>}</p>
}

/** The options with the one Claude picked first, the others in their own order. */
const pickFirst = <T,>(items: readonly T[], isPicked: (item: T) => boolean): T[] => [...items.filter(isPicked), ...items.filter((item) => !isPicked(item))]

/** One question's options as one radio group (docketship#272): picking selects, and the one confirm button sends the selected choice to the thread or presses the verb it names. */
function ChoiceList({ question, rec, choose, offered = [], press, afterRun = false }: ChoiceProps & { question: BriefQuestion; rec: Rec }): JSX.Element {
  const marked = question.choices.some((c) => c.recommended === true)
  const isCardPick = (o: BriefQuestion['choices'][number]): boolean => (marked ? o.recommended === true : !afterRun && rec !== null && isPick(o.label, rec.lead))
  const ordered = pickFirst(question.choices, isCardPick)
  // docketship#272: the recommendation box already prints the reason of the pick, so the picked card does not print it again.
  const outcomeOf = (o: BriefQuestion['choices'][number]): string => (rec !== null && rec.rest !== '' && isCardPick(o) && sameSentence(o.outcome, rec.rest) ? '' : o.outcome)
  if (choose === undefined) {
    return <div data-brief-options style={st('display: flex; flex-direction: column; gap: 10px')}>{ordered.map((o, i) => <OptionCard key={i} label={<Rich text={o.label} />} pick={isCardPick(o)} outcome={outcomeOf(o)} />)}</div>
  }
  const choices: RadioChoice[] = ordered.map((o, i) => {
    const bound = bindOption(o, offered)
    const base = { key: `${i}:${o.label}`, label: <Rich text={o.label} />, outcome: outcomeOf(o), pick: isCardPick(o) }
    if (bound.kind === 'verb') return { ...base, confirm: OP_LABEL[bound.op] ?? o.label, binds: bound.op, disabled: bound.disabled, run: () => (press === undefined ? Promise.resolve({ ok: true }) : press(bound)) }
    return { ...base, confirm: 'Send answer', plain: o.label, run: () => choose(o.label) }
  })
  return <RadioChoices label={question.question ?? question.header ?? 'Choices'} choices={choices} attrs={{ 'data-brief-options': '' }} />
}

/** Several questions (or one that takes any number of answers): the owner picks in each, then sends every answer in one press. */
function QuestionGroups({ questions, rec, choose, offered = [], press, afterRun = false }: ChoiceProps & { questions: BriefQuestion[]; rec: Rec }): JSX.Element {
  // docketship#5469: a question whose every choice presses a verb takes no pick, so it neither holds Send answers back nor goes into the answer.
  const pickable = questions.map((q) => choose !== undefined && q.choices.some((c) => bindOption(c, offered).kind !== 'verb'))
  // docketship#274: a single-select question whose one `(Recommended)` choice can be sent starts with that choice picked, as a radio group does.
  const [picked, setPicked] = useState<Record<number, string[]>>(() => Object.fromEntries(questions.flatMap((q, qi) => {
    const marked = q.choices.filter((c) => c.recommended === true)
    return pickable[qi] === true && q.multi !== true && marked.length === 1 && bindOption(marked[0]!, offered).kind !== 'verb' ? [[qi, [marked[0]!.label]]] : []
  })))
  const left = questions.filter((_, i) => pickable[i] === true && (picked[i] ?? []).length === 0).length
  const answer = questions.flatMap((q, i) => (pickable[i] === true ? [`${q.header ?? `Question ${i + 1}`}: ${(picked[i] ?? []).join(', ')}`] : [])).join('\n')
  const toggle = (qi: number, label: string, multi: boolean): void => setPicked((p) => {
    const now = p[qi] ?? []
    return { ...p, [qi]: multi ? (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]) : [label] }
  })
  return (
    <div data-brief-options style={st('display: flex; flex-direction: column; gap: 14px')}>
      {questions.map((q, qi) => (
        <div key={qi} role={q.multi !== true && pickable[qi] === true ? 'radiogroup' : 'group'} aria-label={q.question ?? q.header ?? `Question ${qi + 1}`} style={st('display: flex; flex-direction: column; gap: 8px')}>
          <div style={st('font-weight: 600; font-size: 13px')}>{`${qi + 1}  ${q.question ?? q.header ?? ''}`}{q.multi === true ? <span className="v2-cap" style={st('margin-left: 8px; font-weight: 400')}>PICK ANY</span> : null}</div>
          {q.choices.map((o, oi) => {
            const on = (picked[qi] ?? []).includes(o.label)
            const body = <><span style={st('font-weight: 600; font-size: 14px')}><Rich text={o.label} />{o.recommended === true ? <span className="v2-tag" data-pick style={st(`${PICK_TAG}; margin-left: 8px`)}>CLAUDE'S PICK</span> : null}</span>{o.outcome === '' ? null : <span className="v2-muted" style={st('font-size: 12px; display: block')}><Rich text={o.outcome} /></span>}</>
            if (choose === undefined) return <div key={oi} className="v2-nd-toggle">{body}</div>
            const bound = bindOption(o, offered)
            if (bound.kind === 'verb') {
              return <div key={oi} className="v2-nd-toggle">{body}<Press kind="ghost" data-binds={bound.op} disabled={bound.disabled !== undefined} title={bound.disabled ?? `Presses ${bound.op}`} onPress={() => (press === undefined ? Promise.resolve({ ok: true }) : press(bound))}>{o.label}</Press></div>
            }
            if (q.multi !== true) {
              // docketship#274: a single-select question is a radio group: the circle sits on the left, the arrow keys move the pick, and the one Send answers button sends every pick.
              const first = q.choices.findIndex((c) => bindOption(c, offered).kind !== 'verb')
              const keys = (e: ReactKeyEvent<HTMLDivElement>): void => {
                const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
                if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(qi, o.label, false) }
                else if (step !== 0) {
                  e.preventDefault()
                  const radios = [...(e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])]
                  const next = radios[(radios.indexOf(e.currentTarget) + step + radios.length) % radios.length]
                  next?.focus()
                  next?.click()
                }
              }
              return (
                <div key={oi} role="radio" aria-checked={on} tabIndex={on || ((picked[qi] ?? []).length === 0 && oi === first) ? 0 : -1} className="v2-nd-toggle" style={st('min-height: 44px; cursor: pointer; flex-direction: row; align-items: flex-start; gap: 10px')} onClick={() => toggle(qi, o.label, false)} onKeyDown={keys}>
                  <span aria-hidden="true" className="v2-nd-radio-dot" data-on={String(on)} />
                  <span style={st('display: flex; flex-direction: column; gap: 3px; min-width: 0')}>{body}</span>
                </div>
              )
            }
            return <button key={oi} type="button" aria-pressed={on} className="v2-nd-toggle" onClick={() => toggle(qi, o.label, true)}>{body}</button>
          })}
        </div>
      ))}
      {choose === undefined || !pickable.some(Boolean) ? null : (
        <div style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
          <Press kind="pill" className="v2-hit" disabled={left > 0} title={left > 0 ? 'Pick one choice in each question' : answer} onPress={() => choose(answer)}>Send answers</Press>
          {left > 0 ? <span className="v2-cap">{`PICK ${left} MORE TO SEND`}</span> : null}
        </div>
      )}
    </div>
  )
}

function Options({ questions, rec, ...rest }: ChoiceProps & { questions: BriefQuestion[]; rec: Rec }): JSX.Element {
  return questions.length === 1 && questions[0]!.multi !== true ? <ChoiceList question={questions[0]!} rec={rec} {...rest} /> : <QuestionGroups questions={questions} rec={rec} {...rest} />
}

/** docketship#419: one click copies a prompt a new T3 thread can act on with no other context (question, reasons, the owner's step, commands, link). It reads "Copied" for a moment. */
function CopyForT3({ row }: { row: AttentionRow }): JSX.Element {
  const [note, setNote] = useState('Copy for T3')
  const resetTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(resetTimer.current), [])
  const flash = (text: string): void => { setNote(text); window.clearTimeout(resetTimer.current); resetTimer.current = window.setTimeout(() => setNote('Copy for T3'), COPIED_MS) }
  const copy = (): void => {
    void Promise.resolve().then(() => navigator.clipboard.writeText(copyForT3Prompt(row))).then(() => flash('Copied'), () => flash('Copy failed'))
  }
  return <button type="button" className="v2-ghost" title="Copy this card as a prompt for a new T3 thread with no other context" onClick={copy}>{note}</button>
}

/** The block of commands the owner runs: gate and place, the block with Copy, what it changes, and a box that sends the pasted output back. */
function RunBlock({ heading, pick, gate, where, text, changes, placeholder, outputLabel, sendLabel, owner, send, copyOpen = true, copyTitle }: {
  heading: string | null; pick?: string | null; gate: { text: string; open: boolean } | null; where: string | null; text: string; changes: string | null; placeholder: string; outputLabel: string; sendLabel: string; owner: boolean
  send: ((output: string) => Promise<unknown>) | null; copyOpen?: boolean; copyTitle?: string
}): JSX.Element {
  const [output, setOutput] = useState('')
  const [note, setNote] = useState('Copy')
  const block = useRef<HTMLPreElement>(null)
  // docketship#5469: "Copied" reads as the button's label for good unless it goes back to "Copy".
  const resetTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(resetTimer.current), [])
  const flash = (text: string): void => { setNote(text); window.clearTimeout(resetTimer.current); resetTimer.current = window.setTimeout(() => setNote('Copy'), COPIED_MS) }
  const select = (): void => {
    const el = block.current
    if (el === null) return
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }
  // `navigator.clipboard` is absent outside a secure context; the fallback selects the block so the owner copies it by hand.
  const copy = (): void => {
    void Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => flash('Copied'), () => { select(); flash('Selected: copy it by hand') })
  }
  return (
    <section data-run style={st('display: flex; flex-direction: column; gap: 8px')}>
      {heading === null ? null : <div style={st('font-weight: 600; font-size: 14px')}>{heading}{pick === undefined || pick === null ? null : <span className="v2-tag" data-run-pick style={st(`${PICK_TAG}; margin-left: 8px`)}>CLAUDE'S PICK</span>}</div>}
      {gate === null ? null : <p data-run-gate data-open={String(gate.open)} className="v2-muted" style={st(`margin: 0; font-size: 12px${gate.open ? '' : '; color: var(--v2-amber-text)'}`)}>{gate.text}</p>}
      {where === null ? null : <p data-run-where className="v2-muted" style={st('margin: 0; font-size: 12px')}>{where}</p>}
      <pre ref={block} tabIndex={0} data-run-block style={st(`${mono12}; margin: 0; padding: 10px 12px; border: 1px solid var(--v2-hairline); border-radius: 10px; white-space: pre-wrap; overflow-wrap: anywhere`)}>{text}</pre>
      <div><button type="button" className="v2-ghost v2-hit" disabled={!copyOpen} title={copyOpen ? 'Copies the block' : copyTitle} onClick={copy}>{note}</button></div>
      {changes === null ? null : <p data-run-changes className="v2-muted" style={st('margin: 0; font-size: 12px')}>{`Changes: ${changes}`}</p>}
      {send === null ? null : (
        <div style={st('display: flex; flex-direction: column; gap: 8px')}>
          {heading === null ? null : <div style={st('font-weight: 600; font-size: 14px')}>Then paste what it printed</div>}
          <textarea className="v2-nd-text" value={output} rows={4} placeholder={placeholder} aria-label={outputLabel} onChange={(e) => setOutput(e.target.value)} />
          <div><Press kind="pill" className="v2-hit" {...(owner ? { 'data-owner-run-send': '' } : { 'data-run-ran': '' })} disabled={output.trim() === '' || !copyOpen} title={copyOpen ? 'Sends the output to the thread' : copyTitle} onPress={() => send(output)}>{sendLabel}</Press></div>
        </div>
      )}
    </section>
  )
}

/** docketship#24, #233: a card with no brief shows what the thread's last message carried: each fenced command in a copyable block, then the file paths (a repo-relative one links to its doc) and links. */
function LastMessageBlock({ steps, repo }: { steps: NonNullable<Decision['lastMessage']>; repo: string }): JSX.Element {
  return (
    <section data-last-message style={st('display: flex; flex-direction: column; gap: 8px')}>
      <div style={st('font-weight: 600; font-size: 14px')}>From the thread&apos;s last message</div>
      {steps.commands.map((text, i) => <RunBlock key={`${i}:${text}`} heading={null} gate={null} where={null} text={text} changes={null} placeholder="" outputLabel="" sendLabel="" owner={false} send={null} />)}
      {steps.paths.length === 0 ? null : <ul data-last-message-paths style={st(`${mono12}; margin: 0; padding-left: 18px; overflow-wrap: anywhere`)}>{steps.paths.map((path) => { const href = repoPathHref(repo, path); return <li key={path}>{href === null ? path : <a href={href} target="_blank" rel="noreferrer" style={st('color: inherit; text-decoration: underline')}>{path}</a>}</li> })}</ul>}
      {steps.links.length === 0 ? null : <ul data-last-message-links style={st('margin: 0; padding-left: 18px; font-size: 12px; overflow-wrap: anywhere')}>{steps.links.map((href) => <li key={href}><a href={href} target="_blank" rel="noreferrer" style={st('color: inherit; text-decoration: underline')}>{href}</a></li>)}</ul>}
    </section>
  )
}

/** `Rich` text whose bare http(s) URLs open in a new tab; the punctuation after a URL stays outside its link. */
const LinkedText = ({ text }: { text: string }): JSX.Element => <>{text.split(/(https?:\/\/[^\s`<>()]*[^\s`<>().,;:!?])/g).map((part, i) => (i % 2 === 1 ? <a key={i} href={part} target="_blank" rel="noreferrer" style={st('color: inherit; text-decoration: underline')}>{part}</a> : <Rich key={i} text={part} />))}</>

/** docketship#5555: a step with no command, such as a form in a browser: its numbered steps, then what comes back. A secret goes through the secret card, so it gets a line and no box. */
function StepsBlock({ run, steps, pick, send }: { run: NonNullable<Decision['ownerRun']>; steps: string[]; pick: string | null; send: ((text: string) => Promise<unknown>) | null }): JSX.Element {
  const [result, setResult] = useState('')
  const back = run.pasteBack
  const secret = back !== null && isSecretOwnerInput(back)
  const boxed = back !== null && !secret
  const done = `Done:\n${steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}`
  const small = st('margin: 0; font-size: 12px; overflow-wrap: anywhere')
  return (
    <section data-run style={st('display: flex; flex-direction: column; gap: 8px')}>
      <div style={st('font-weight: 600; font-size: 14px')}>Steps{pick === null ? null : <span className="v2-tag" data-run-pick style={st(`${PICK_TAG}; margin-left: 8px`)}>CLAUDE'S PICK</span>}</div>
      {run.when === null ? null : <p data-run-gate data-open="true" className="v2-muted" style={small}>{`When: ${run.when}`}</p>}
      {run.where === null ? null : <p data-run-where className="v2-muted" style={small}><LinkedText text={`Where: ${run.where}`} /></p>}
      <ol data-run-steps style={st('margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; font-size: 13px; overflow-wrap: anywhere')}>{steps.map((step, i) => <li key={i}><LinkedText text={step} /></li>)}</ol>
      {/* docketship#279: a how-to with both numbered steps and shell commands shows the commands in a copyable block under the steps. */}
      {run.commands.length === 0 ? null : <RunBlock heading={null} gate={null} where={null} text={run.commands.join('\n')} changes={null} placeholder="" outputLabel="" sendLabel="" owner={false} send={null} />}
      {run.changes === null ? null : <p data-run-changes className="v2-muted" style={small}>{`Changes: ${run.changes}`}</p>}
      {secret ? <p className="v2-muted" style={small}>{`The thread needs: ${back.replace(/\.+$/, '')}`}</p> : null}
      {secret ? <p data-run-secret style={small}>That value is a secret. Press I did this, and the thread asks for it in a secret card.</p> : null}
      {send === null ? null : (
        <div style={st('display: flex; flex-direction: column; gap: 8px')}>
          {boxed ? <textarea className="v2-nd-text" value={result} rows={3} placeholder={`Paste back: ${back}`} aria-label="Result of the steps" onChange={(e) => setResult(e.target.value)} /> : null}
          <div><Press kind="pill" className="v2-hit" data-owner-run-send="" disabled={boxed && result.trim() === ''} title="Tells the thread you did these steps" onPress={() => send(boxed ? `${done}\n\nResult:\n\n${result.trim()}` : secret ? `${done}\n\nAsk for this through a secret card: ${back}` : done)}>{boxed ? 'Send result' : 'I did this'}</Press></div>
        </div>
      )}
    </section>
  )
}

/** One owner input of an approve card: a secret shows a pointer, an input with a command shows a Run block, any other shows a text box. */
function OwnerInput({ input, answer }: { input: { text: string; command?: string }; answer: (name: string, text: string) => Promise<unknown> }): JSX.Element {
  const [value, setValue] = useState('')
  const name = ownerInputName(input.text)
  const fence = '```'
  return (
    <li data-owner-input style={st('display: flex; flex-direction: column; gap: 8px')}>
      <p data-owner-input-text style={st('margin: 0; font-size: 13px')}>{input.text}</p>
      {isSecretOwnerInput(input.text) ? (
        <p data-owner-input-secret className="v2-muted" style={st('margin: 0; font-size: 12px')}>This one is a secret. Supply it through the secret card; it never goes in an answer box.</p>
      ) : input.command !== undefined ? (
        <RunBlock heading={null} gate={null} where={null} text={input.command} changes={null} placeholder="Paste the output here" outputLabel="Output of the commands" sendLabel="Send" owner
          send={(output) => answer(name, `Ran:\n\n${fence}\n${input.command}\n${fence}\n\nOutput:\n\n${fence}\n${output.trim()}\n${fence}`)} />
      ) : (
        <div style={st('display: flex; flex-direction: column; gap: 8px')}>
          <textarea className="v2-nd-text" data-owner-input-box value={value} rows={2} placeholder="Your answer" aria-label={`Answer to ${name}`} onChange={(e) => setValue(e.target.value)} />
          <div><Press kind="pill" data-owner-input-send={name} disabled={value.trim() === ''} onPress={async () => { const result = await answer(name, value.trim()); if (failureOf(result) === null) setValue(''); return result }}>Send</Press></div>
        </div>
      )}
    </li>
  )
}

const ciColor = (state: string): string => (state === 'success' ? 'color: var(--v2-green-text); border-color: var(--v2-green-text); font-weight: 600' : state === 'failure' ? 'color: var(--v2-red-text); border-color: var(--v2-red-text); font-weight: 600' : 'color: var(--v2-amber-text); font-weight: 600')

/** What the page reads for the Cleared collapsible: the strip's lines, grouped as `/needs` groups them. */
/** docketship#5472: the decision card's frame (head row, the question, three option rows) and the Next list's frame, as skeleton blocks until the first rows read answers. */
function LoadingCards({ discuss }: { discuss: (brief: string) => unknown }): JSX.Element {
  return (
    <>
      <Panel id="decision-card-loading" label="Decision card (reading)" title="Decision card" style={`${FRAME} padding: 22px 26px; position: relative`} loading onDiscuss={discuss}>
        {() => (
          <>
            <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{'DECISION CARD'}</div>
            <Skeleton label="decision card" rows={6} rowHeight={22} gap={14} style={st('margin-top: 16px')} />
          </>
        )}
      </Panel>
      <Panel id="next-loading" label="Next (reading)" title="Next" style={`${FRAME} padding: 18px 26px 10px; position: relative`} loading onDiscuss={discuss}>
        {() => (
          <>
            <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{'NEXT'}</div>
            <Skeleton label="next cards" rows={3} rowHeight={18} gap={16} style={st('margin-top: 10px')} />
          </>
        )}
      </Panel>
    </>
  )
}

function ClearedFold({ rows }: { rows: AttentionRow[] }): JSX.Element | null {
  if (rows.length === 0) return null
  const lines = clearedLines(rows.flatMap((r) => (r.presentation.cleared === undefined ? [] : [r.presentation.cleared])))
  return <Fold id="cleared" label={`CLEARED SINCE YOUR LAST VISIT · ${rows.length}`}>{lines.map((line) => <div key={line} style={st('font-size: 12px')}>{line}</div>)}</Fold>
}

const MORE_MENU = <MoreLinks active="needs" />

/** The card head with each `PR #N` linked to the PR and each `story #N` or bare `#N` linked to the issue, in the row's repo. */
function HeadLinks({ text, repo }: { text: string; repo: string }): JSX.Element {
  return (
    <>
      {text.split(/((?:PR |story |epic )?#\d+)/i).map((part, i) => {
        const m = /^(PR |story |epic )?#(\d+)$/i.exec(part)
        if (m === null) return <Fragment key={i}>{part.toUpperCase()}</Fragment>
        const path = m[1]?.toLowerCase() === 'pr ' ? 'pull' : 'issues'
        return <a key={i} data-head-link href={`https://github.com/${repo}/${path}/${m[2]}`} target="_blank" rel="noreferrer" style={st('color: inherit')}>{part.toUpperCase()}</a>
      })}
    </>
  )
}

const textOpOf = (rowOps: readonly string[]): ActionOp | null => (['answer-with-text', 'reply', 'thread-on-this'] as const).find((op) => rowOps.includes(op)) ?? null
/** The send button's words: the op it presses, as verb and object. */
const SEND_LABEL: Partial<Record<ActionOp, string>> = { reply: 'Send reply', 'answer-with-text': 'Send answer', 'thread-on-this': 'Start thread' }
const placeholderFor = (d: Decision | null, textOp: ActionOp | null): string => (d?.task !== undefined ? 'Or tell the thread what happened' : textOp === 'answer-with-text' ? 'Or answer in your own words' : textOp === 'thread-on-this' ? 'Or tell a new thread what to do' : 'Reply to the thread')

/** One repo's bug section; it reports how many of its listed bugs are past budget, so the fold's label counts bugs. */
function BugRepo({ repo, api, onCount }: { repo: string; api: BugApi; onCount: (repo: string, n: number) => void }): JSX.Element {
  const onList = useCallback((list: BugList): void => onCount(repo, list.listed.filter((b) => b.view.used !== null && b.view.used >= 1).length), [repo, onCount])
  return <BugSection repo={repo} api={api} onList={onList} />
}

export function NeedsV2({ loadAttention = loadAttentionRows, loadCleared = loadClearedRows, priority, act: press, loadRow = loadRowApi, open = openThreadLink, pollMs = 1000, timeoutMs = 60_000, undoMs = UNDO_MS, refreshMs = 15_000, bugs, askWhy, storage }: NeedsV2Props): JSX.Element {
  const { store, choice, pick } = useV2Theme(storage)
  // reqts/page-read-cache.md: the rows of the last read draw at once (the home reads the same key); a press clears them.
  const [rows, setRows] = useState<AttentionRow[] | null>(() => readEntry<AttentionRow[]>('attention')?.data ?? null)
  const act = useCallback<NeedsV2Props['act']>(async (...args) => {
    const result = await press(...args)
    markReadsStale()
    return result
  }, [press])
  const [clearedRows, setClearedRows] = useState<AttentionRow[]>([])
  const [orders, setOrders] = useState<Array<{ repo: string; view: OrderView }>>([])
  const [repoList, setRepoList] = useState<string[]>([])
  const [index, setIndex] = useState(0)
  const [reply, setReply] = useState('')
  const [note, setNote] = useState<ReactNode>(null)
  // docketship#5469: a card the owner answered stays hidden until its row changes again: `done` holds each key with the `updatedAt` it had then, so a card the thread re-opens (a newer `updatedAt`) comes back.
  const [done, setDone] = useState<ReadonlyMap<string, string>>(new Map())
  const isDone = (row: AttentionRow): boolean => { const at = done.get(row.key ?? ''); return at !== undefined && (row.updatedAt ?? '') <= at }
  const [discussSent, setDiscussSent] = useState<Set<string>>(new Set())
  const [threadFound, setThreadFound] = useState<Record<string, string>>({})
  const [flag, setFlag] = useState<{ text: string; note: string } | null>(null)
  const [flagNote, setFlagNote] = useState<{ kind: 'filed'; issue: { number: number; url: string } } | null>(null)
  // docketship: a press locks only the card it was pressed on, so a slow hub call never holds the next card.
  const [pending, setPending] = useState<Record<string, number>>({})
  const [discussNotes, setDiscussNotes] = useState<Record<string, string>>({})
  const discussing = useRef(new Set<string>())
  const [discussBusy, setDiscussBusy] = useState<ReadonlySet<string>>(new Set())
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const [bugCounts, setBugCounts] = useState<Record<string, number>>({})
  const onBugCount = useCallback((repo: string, n: number): void => setBugCounts((c) => (c[repo] === n ? c : { ...c, [repo]: n })), [])
  // The key whose Close the Undo bar is holding; the bar sits on the page, not in a card, so a card that leaves the queue does not take it away.
  const [heldKey, setHeldKey] = useState<string | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const undo = useUndoable(undoMs)
  // A Close that waited out its Undo: one failure text per card, so a failed Close of one card never shows on another.
  const [closeFailures, setCloseFailures] = useState<Record<string, string>>({})
  // A `bucket=` landing waits for the orders: a row's tab (Do now among them) reads how many stories it blocks.
  const [ordersRead, setOrdersRead] = useState(false)
  // docketship#5472: the skeleton stands in until the first rows read answers or fails.
  const [rowsFailed, setRowsFailed] = useState(false)
  const keepRows = useCallback((next: AttentionRow[]): void => {
    writeEntry('attention', next, browserNow())
    setRows(next)
    setRowsFailed(false)
  }, [])
  // docketship#5469: a read that answers after a newer one already landed is dropped, so a slow poll never puts older rows back.
  const readStarted = useRef(0)
  const readApplied = useRef(0)
  const readRows = useCallback((onError: (e: unknown) => void = () => undefined): Promise<void> => {
    const n = ++readStarted.current
    return loadAttention().then((next) => { if (n > readApplied.current) { readApplied.current = n; keepRows(next) } }, onError)
  }, [loadAttention, keepRows])
  useEffect(() => {
    const cached = readEntry<AttentionRow[]>('attention')
    if (cached === undefined || browserNow() - cached.asOf >= FRESH_MS) void readRows((e: unknown) => { setRowsFailed(true); setNote(`Couldn't load what needs you: ${errorText(e)}`) })
    void loadCleared().then(setClearedRows, () => undefined)
    void priority.repos().then((repos) => { setRepoList(repos); return Promise.all(repos.map(async (repo) => ({ repo, view: await priority.load(repo).catch(() => null) }))) }).then((loaded) => setOrders(loaded.flatMap(({ repo, view }) => (view === null ? [] : [{ repo, view }]))), () => undefined).then(() => setOrdersRead(true), () => setOrdersRead(true))
  }, [readRows, loadCleared, priority])
  // A row can leave needs-you while its card is on screen; a failed re-read keeps the rows shown.
  useEffect(() => {
    return startVisiblePoll(() => { void readRows() }, refreshMs)
  }, [readRows, refreshMs])
  const repoFilter = useRepoFilter()
  const knownRepos = useMemo(() => knownRepoNames([...orders.map((o) => o.repo), ...(rows ?? []).map((r) => r.repo)]), [orders, rows])
  const hiddenRows = rows === null ? null : rows.filter((r) => !repoFilter.includes(r.repo) && !isDone(r))
  const hiddenNeeds = hiddenRows === null ? 0 : hiddenNeedsOf(ownerQueue(hiddenRows), needsYouTotal(hiddenRows))
  const now = browserNow()
  // The link's own scope (`?repo=`, `?bucket=`, `?age=`, `?key=`), read once when the page opens.
  const urlFilter = useMemo(() => parseNeedsUrl(typeof location === 'undefined' ? '' : location.search), [])
  const scoped = useMemo(() => (rows === null ? null : applyNeedsUrl(rows, urlFilter, now)), [rows])
  const landed = useRef(false)
  // docketship#5469: the queue and every count on the page come from one selector (the one Home reads), folded before the filters, so a card and its twins leave together.
  const selected: QueueItem[] = useMemo(() => {
    const blocks = blocksFromOrders(orders.filter((o) => repoFilter.includes(o.repo)).flatMap((o) => Object.values(o.view.stories)))
    const picked = needsSelect(scoped ?? [], blocks, now, (r) => !repoFilter.includes(r.repo) || isDone(r))
    // The card a link named stays first in its tab for as long as it is in the queue.
    return urlFilter.key === undefined ? picked.queue : landOn(picked.queue, { key: urlFilter.key }).queue
  }, [scoped, orders, done, repoFilter.key])
  const queue: QueueItem[] = selected
  const tally = needsCounts(queue, now)
  // The card on screen follows its row key through a re-read that reorders the queue, so its local state (picked choices, typed text) is not remounted by a refresh.
  const shownKey = useRef<string | null>(null)
  if (!landed.current && scoped !== null && (urlFilter.bucket === undefined || ordersRead)) {
    // First paint of the rows: open on the link's card or tab.
    landed.current = true
    shownKey.current = queue[landOn(queue, urlFilter).index]?.row.key ?? null
  }
  // A `key=` link whose card is not in the queue says so, rather than opening an unrelated card in silence.
  const missingKey = urlFilter.key !== undefined && scoped !== null && !queue.some((q) => (q.row.key ?? '').toLowerCase() === urlFilter.key)
  const held = shownKey.current === null ? -1 : queue.findIndex((q) => q.row.key === shownKey.current)
  const at = held >= 0 ? held : Math.min(index, Math.max(0, queue.length - 1))
  const item = queue[at]
  useEffect(() => {
    const key = shownKey.current
    if (key === null || rows === null) return
    const found = queue.findIndex((q) => q.row.key === key)
    if (found >= 0) { if (found !== index) setIndex(found); return }
    if (done.has(key)) return
    // A row the hub still lists but the repo filter or the link's scope hides has not left the page.
    if (rows.some((r) => r.key === key)) return
    setNote(`${keyTail(key)} left the needs page: its thread or the hub moved it on`)
    setReply('')
    setFlag(null)
    setFlagNote(null)
  }, [queue])
  useEffect(() => { shownKey.current = item?.row.key ?? null })
  // docketship#5474: a card that leaves the queue takes the pressed button with it, and focus falls to the page. The next card's container takes it instead,
  // unless the owner has moved to a control outside the card in the meantime.
  const focusNext = useRef(false)
  const shownRowKey = item?.row.key
  useEffect(() => {
    if (!focusNext.current) return
    focusNext.current = false
    const active = document.activeElement
    const free = active === null || active === document.body || (cardRef.current?.contains(active) ?? false) || (active instanceof Element && active.closest('[data-testid="v2-nd-next"]') !== null)
    if (free) cardRef.current?.focus()
  }, [shownRowKey])
  // A tab counts the cards that wait on the owner; fix cards (the hub runs those) sit last in their tab and the status line counts them on their own, as Home does.
  const counts = tally.buckets
  const go = (i: number): void => { undo.flush(); const to = Math.max(0, Math.min(queue.length - 1, i)); shownKey.current = queue[to]?.row.key ?? null; setIndex(to); setReply(''); setNote(null); setFlag(null); setFlagNote(null) }
  function trackFor<T>(key: string, task: Promise<T>): Promise<T> {
    const bump = (by: number): void => setPending((p) => ({ ...p, [key]: (p[key] ?? 0) + by }))
    bump(1)
    return task.finally(() => bump(-1))
  }
  const lock: ActionLock = { locked: (pending[item?.row.key ?? ''] ?? 0) > 0 || (undo.pending !== null && heldKey === (item?.row.key ?? null)), track: (task) => trackFor(item?.row.key ?? '', task) }

  /** Hides the card and the twins it folded, until a row changes again (see `done`). */
  const markDone = (key: string): void => {
    const stamp = (k: string): string => rows?.find((r) => r.key === k)?.updatedAt ?? ''
    const keys = [key, ...(queue.find((q) => q.row.key === key)?.row.also ?? [])]
    setDone((d) => { const next = new Map(d); for (const k of keys) next.set(k, stamp(k)); return next })
  }
  /** Posts one op for the card; a row the hub no longer lists leaves the queue, and a success hides the card and says what it did. */
  const runOp = async (key: string, op: ActionOp, args?: { text?: string; input?: string; itemText?: string }): Promise<unknown> => {
    const result = await act(key, op, args)
    if (rowGone(result)) {
      markDone(key)
      if (shownKey.current === key) { setReply(''); focusNext.current = true }
      setNote(GONE_TEXT)
      return { ok: true }
    }
    if (failureOf(result) === null) {
      markDone(key)
      if (shownKey.current === key) { setReply(''); focusNext.current = true }
      setNote(updatingText(result) ?? verbNote(op) ?? doneText(op, OP_LABEL[op]))
    }
    return result
  }
  const send = (op: ActionOp, args?: { text?: string; itemText?: string }): Promise<unknown> => {
    const key = item?.row.key
    if (key === undefined) return Promise.resolve({ ok: true })
    setNote(null)
    return runOp(key, op, args)
  }
  /** docketship#58: the stale cards of each fault, in queue order. One Restart replies to every thread of one fault. */
  const staleByFault = new Map<string, QueueItem[]>()
  for (const q of queue) {
    const fault = q.row.presentation.staleFault
    if (fault !== undefined && q.row.key !== undefined) staleByFault.set(fault.id, [...(staleByFault.get(fault.id) ?? []), q])
  }
  const restartFault = async (id: string, items: QueueItem[]): Promise<unknown> => {
    setNote(null)
    let failed: unknown = null
    for (const q of items) {
      const result = await runOp(q.row.key ?? '', 'reply', { text: STALE_FAULTS[id]?.reply ?? STALE_REPLY })
      if (failed === null && failureOf(result) !== null) failed = result
    }
    if (failed === null) setNote(`Restarted ${items.length} ${items.length === 1 ? 'thread' : 'threads'}`)
    return failed ?? { ok: true }
  }
  const closeCard = (key: string, op: ActionOp): void => {
    setCloseFailures((f) => { const next = { ...f }; delete next[key]; return next })
    void trackFor(key, runOp(key, op)).then(failureOf, errorText).then((failed) => { if (failed !== null) setCloseFailures((f) => ({ ...f, [key]: failed })) })
  }
  /** Close and Close PR wait here for an Undo; leaving the card or the page sends the held press at once. */
  const hold = (op: ActionOp): void => {
    const key = item?.row.key
    if (key === undefined || undo.pending !== null) return
    setNote(null)
    setHeldKey(key)
    undo.start({ id: op, label: `Closing ${key.slice(key.indexOf(':') + 1)}`, commit: () => closeCard(key, op) })
  }
  const answerInput = async (input: string, text: string): Promise<unknown> => {
    const key = item?.row.key
    if (key === undefined) return { ok: true }
    const result = await act(key, 'answer-input', { input, text })
    if (rowGone(result)) { markDone(key); setNote(GONE_TEXT); return { ok: true } }
    if (failureOf(result) === null) {
      setNote(`Answer saved for ${input}`)
      void readRows()
    }
    return result
  }
  const sendFlag = async (): Promise<unknown> => {
    const key = item?.row.key
    if (key === undefined || flag === null || item === undefined) return { ok: true }
    setFlagNote(null)
    const result = await act(key, 'flag', { cardText: flag.text, note: flag.note.trim(), bucket: item.bucket })
    const refused = failureOf(result)
    if (refused !== null) return { ok: false, message: `Couldn't flag: ${refused}` }
    const issue = flaggedIssueOf(result)
    markDone(key)
    if (shownKey.current === key) setFlag(null)
    // The card leaves with the flag, and its Send flag button with it, so the page's own note carries the missing-issue text.
    if (issue === null) { setNote('Flagged, but the hub named no issue'); return result }
    setFlagNote({ kind: 'filed', issue })
    return result
  }
  /** The hub starts the discussion thread and the page opens it once the row carries its `threadUrl`, in the background: the press returns at once, and every outcome lands in that card's own note. */
  const startDiscussion = async (key: string): Promise<void> => {
    const say = (text: string): void => setDiscussNotes((n) => ({ ...n, [key]: text }))
    try {
      if (!discussSent.has(key)) {
        const refused = failureOf(await act(key, 'discuss'))
        if (!alive.current) return
        if (refused !== null) { say(`Couldn't start the discussion thread: ${refused}`); return }
        setDiscussSent((s) => new Set(s).add(key))
      }
      // docketship#5469: the poll ends with the page, so an unmounted page never reads the row for the rest of the timeout.
      for (let waited = 0; alive.current; waited += pollMs) {
        const url = (await loadRow(key))?.threadUrl ?? null
        if (!alive.current) return
        if (url !== null && url !== '') {
          setThreadFound((f) => ({ ...f, [key]: url }))
          open(url)
          say('Opened the thread')
          return
        }
        if (waited >= timeoutMs) break
        await sleepMs(pollMs)
      }
      say('The thread is starting; press Discuss in T3 again to open it')
    } catch (error) {
      say(`Couldn't start the discussion thread: ${errorText(error)}`)
    } finally {
      discussing.current.delete(key)
      if (alive.current) setDiscussBusy((b) => { const next = new Set(b); next.delete(key); return next })
    }
  }
  /** A card with a thread opens it; a card with none starts one in the background (`startDiscussion`) and leaves the button free. The card stays in the queue. */
  const discuss = (): void => {
    const key = item?.row.key
    if (key === undefined) return
    const known = threadFound[key] ?? item?.row.threadUrl ?? null
    if (known !== null) { open(known); return }
    if (discussing.current.has(key)) return
    discussing.current.add(key)
    setDiscussBusy((b) => new Set(b).add(key))
    setDiscussNotes((n) => ({ ...n, [key]: 'Starting the thread…' }))
    void startDiscussion(key)
  }
  /** An Open ... option is a link: it opens in a new tab and sends nothing. */
  const openOrSend = (op: ActionOp): Promise<unknown> => {
    const own = item?.row.presentation.actions?.find((a) => a.op === op) ?? null
    const url = own !== null && 'href' in own && typeof own.href === 'string' ? own.href : op.startsWith('open') ? item?.row.url ?? null : null
    if (url === null || url === undefined) return send(op)
    window.open(url, '_blank', 'noreferrer')
    return Promise.resolve({ ok: true })
  }
  // docketship#5469: one listener for the page's life, reading the latest card position; a chord (Cmd+Left, Ctrl+k) is the browser's or the OS's, and a press at either end of the queue moves nothing, so it never flushes the Undo or wipes a draft.
  const nav = useRef({ at, last: queue.length - 1, go })
  nav.current = { at, last: queue.length - 1, go }
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target instanceof HTMLElement ? e.target : null
      if (target !== null && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.isContentEditable)) return
      const { at: here, last, go: to } = nav.current
      if ((e.key === 'j' || e.key === 'ArrowRight') && here < last) to(here + 1)
      if ((e.key === 'k' || e.key === 'ArrowLeft') && here > 0) to(here - 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // The fold's label counts bugs while the fold is closed, so each repo's list is read here too; an open fold's BugRepo keeps the count current after a re-tier.
  useEffect(() => {
    if (bugs === undefined) return
    for (const repo of repoList) void bugs.load(repo).then((list) => { if (alive.current) onBugCount(repo, list.listed.filter((b) => b.view.used !== null && b.view.used >= 1).length) }, () => undefined)
  }, [bugs, repoList, onBugCount])
  // docketship#5469: the fold counts bugs past budget (the repos' listed bugs at 100% of budget or more), not repos.
  const shownBugRepos = repoList.filter(repoFilter.includes).filter((repo) => bugCounts[repo] !== undefined)
  const bugTotal = shownBugRepos.reduce((sum, repo) => sum + (bugCounts[repo] ?? 0), 0)
  const bugsLabel = shownBugRepos.length === 0 ? 'BUGS PAST BUDGET' : `BUGS PAST BUDGET · ${bugTotal} BUG${bugTotal === 1 ? '' : 'S'}`
  const discussPanel = (brief: string): Promise<unknown> => startThread(askWhy, brief, setNote)
  const total = scoped === null ? 0 : tally.total
  const status = needsStatus(queue, now)
  const place = positionInBucket(queue, at)
  const next = nextInBucket(queue, at, 3)
  const bucketName = item === undefined ? '' : BUCKETS.find((b) => b.bucket === item.bucket)?.name ?? ''
  const rowOps = (item?.row.presentation.actions ?? []).flatMap((a) => { const op = actionOpOf(a.op); return op === null ? [] : [op] })
  const textOp = textOpOf(rowOps)
  // docketship#207: the card's own text is written to its reader, so the owner reads as "you".
  const d = item === undefined ? null : youDecision(decisionOf(item.row))
  const checked = item === undefined ? null : checkedAgo(item.row.checkedAt, now)

  const renderCard = (it: QueueItem): JSX.Element => {
    const row = it.row
    const num = keyNumber(row.key)
    const approved = d?.approved
    const lesson = d?.lesson
    const hasRun = d?.run !== undefined || d?.ownerRun !== undefined
    // docketship#279: a task card with a how-to (an owner run) draws like any card with a Run block; one with no how-to keeps its bare Done button.
    const taskOnly = d?.task !== undefined && !hasRun
    const questions = d === null || taskOnly ? [] : cardQuestions(d)
    // docketship#272: a task card's explicit `Claude recommends:` line and an approve card's recommendation print in the box too.
    const rec = d === null ? null : cardRecommendation(d)
    const instead = hasRun ? (questions.length === 1 ? withoutRunOption(questions) : questions) : []
    // A run with no question beside it is the step Claude's recommendation names, so it carries the pick tag.
    const runIsPick = hasRun && (instead !== questions || (questions.length === 0 && rec !== null))
    const runPick = runIsPick ? '' : null
    const offered = d === null ? [] : offeredVerbs(rowOps, d.options)
    const choose: Choose | undefined = textOp === null ? undefined : (text) => send(textOp, { text })
    const pressVerb: PressVerb = (bound) => send(bound.op)
    const { hasChoices, rest } = d === null ? { hasChoices: false, rest: [] } : d.task !== undefined ? { hasChoices: false, rest: d.options.filter((o) => o.label !== DONE_LABEL && (o.op !== 'reply' || o.label === SEND_VIA_T3_LABEL)) } : rowButtons(d, questions, textOp)
    const rawHeadline = d === null ? cleanAsk(row) : d.task !== undefined ? `Do: ${headlineOf(d.task.step)}` : approved !== undefined || lesson !== undefined || d.ownerRun?.gate?.open === true ? d.question : headlineOf(d.question, d.brief?.what)
    const headline = withSubject(rawHeadline, row)
    const brief = d?.brief
    const whatLead = brief === undefined ? '' : capital(firstSentence(stripLinks(brief.what)))
    const whatRest = brief === undefined ? '' : rawHeadline === whatLead ? brief.what.trim().slice(firstSentence(brief.what).length).trim() : brief.what.trim()
    const why = brief === undefined ? [] : sentencesOf(brief.why.replace(/^Owner-only:\s*[\w-]+\.\s+/i, ''))
    const evidence = brief === undefined ? [] : sentencesOf(brief.evidence)
    const evidenceTags = evidenceSources(d, row, rowOps)
    // docketship#5473: the label names the buttons under it, so a card with none prints no label.
    const hasActButtons = d?.task !== undefined || (hasChoices && rest.length > 0) || (hasRun && rest.length > 0) || (d === null && rowOps.some((op) => OP_LABEL[op] !== undefined)) || rowOps.includes('discuss') || Boolean(row.url)
    const facts = d?.facts
    // docketship#183: a question that repeats the card's title word for word is not printed again under it.
    // docketship#207: a lowercase question whose headline has the same words is the same sentence, and a row with no thread (idle, no thread link, no thread ask) has no thread's question to print.
    // docketship#235: a start that failed has no thread to ask anything, so its card prints no THE THREAD’S QUESTION.
    const failedStart = row.state?.kind === 'busy' && row.state.work.kind === 'failed' && /^The start failed\b/.test(d?.question ?? '')
    const noThread = failedStart || (row.threadUrl == null && row.state?.kind === 'idle' && d?.threadAsk === undefined)
    const askShown = d !== null && !noThread && approved === undefined && lesson === undefined && (brief !== undefined ? d.question.length > HEADLINE_MAX : !sameSentence(stripLinks(d.question), headlineOf(d.question))) && !(row.title !== undefined && sameSentence(d.question, row.title))
    // docketship#5555: a pick under TypeSafe's thresholds leaves the thread's words as the question, so the card neither credits TypeSafe nor prints those words twice.
    // docketship#25: `threadAsk` equal to `question` means the hub kept the thread's own sentence, so the card prints it once and draws no THREAD’S OWN WORDS region. `threadWords` is the first paragraph as written (case, ending, links and backticks differ), so a card without `threadAsk` compares the two in plain form.
    const rewritten = d?.askRewrite !== undefined && !sameSentence(d.threadAsk ?? d.askRewrite.threadWords, d.question)
    const pickOp = d === null || rec === null || choicesPicked(questions, rec) ? null : (rest.find((o) => o.op === d.pick) ?? rest.find((o) => isPick(o.label, rec.lead)))?.op ?? null
    // docketship#183: the box prints under the ask of every card with a recommendation; a lesson card has none. docketship#272: an approve card and a task card print theirs here too.
    const recShown = d !== null && lesson === undefined && rec !== null
    // docketship#274: a task or an approved card prints no question choices, so its recommendation has no option to name.
    const recNamed = d?.task !== undefined || approved !== undefined || choicesPicked(questions, rec) || pickOp !== null || runIsPick
    const headCap = approved !== undefined ? [approved.meta, checked ?? ''] : [repoShort(row.repo), it.held > 0 ? `blocks ${it.held}` : '', ageDays(row, now) === null ? '' : `${ageDays(row, now)! < 1 ? `${Math.max(1, Math.round(ageDays(row, now)! * 24))} h` : `${Math.round(ageDays(row, now)!)} d`} old`]
    // docketship#25: a region with no fact is not drawn. Why it's yours and Story each draw only when something fills them.
    const hasWhy = (d !== null && d.why !== '') || why.length > 0 || (approved !== undefined && (approved.chips.length > 0 || approved.steps.length > 0)) || d?.noBrief !== undefined || evidence.length > 0 || (facts !== undefined && (facts.heldFiles.length > 0 || (facts.holds?.length ?? 0) > 0 || (facts.releases?.length ?? 0) > 0))
    // A title that What it changes restates draws once, as What it changes. A card with a Run block keeps it: the title names the thread its output goes to (audit V9).
    const storyTitle = row.title !== undefined && !(d !== null && (d.question.includes(row.title) || (!hasRun && d.changes !== undefined && repeatsWords(d.changes, row.title))))
    // After this that restates an option's outcome or the recommendation draws nothing.
    const afterShown = d?.after !== undefined && !afterRepeats(d.after, [...d.options, ...questions.flatMap((q) => q.choices)], rec === null ? '' : `${rec.lead} ${rec.rest}`)
    // docketship#26: the hub's story progress (each Done-when line met or unmet, each linked PR with its state) replaces the bare Done-when list when the card carries it.
    const progressed = d?.progress !== undefined && d.progress.doneWhen.length > 0
    const doneItems: Array<{ tag: string; text: string; kind: 'build' | 'owner'; met?: boolean }> = progressed ? d.progress!.doneWhen : d?.story?.doneWhen ?? []
    const linkedPrs = d?.progress?.prs ?? []
    const hasStory = storyTitle || doneItems.length > 0 || linkedPrs.length > 0 || (d?.story !== undefined && d.story.outcome !== '') || whatRest !== '' || lesson !== undefined || d?.threadQuestion !== undefined || (d?.history !== undefined && d.history.length > 0)
    return (
      <Panel id="decision-card" label="Decision card" title="Decision card" style={`${FRAME} padding: 0; position: relative`} onDiscuss={discussPanel}>
        {(bubble) => (
          <div ref={cardRef} tabIndex={-1} data-testid="v2-needs-card" data-row-key={row.key ?? ''}>
            <div className="v2-nd-grid">
              <section data-region="ask" className="v2-nd-left v2-nd-ask">
                <Cap>ASK</Cap>
                <div style={st('display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap')}>
                  <span style={st('font-weight: 600; letter-spacing: 0.04em')}>{approved !== undefined ? <HeadLinks text={approved.head} repo={row.repo} /> : (lesson?.id ?? bucketName).toUpperCase()}</span>
                  {num === null ? null : <span style={st(mono12)}>{`#${num}`}</span>}
                  {d?.tag === undefined ? null : <span className="v2-cap" data-class-tag>{d.tag.toUpperCase()}</span>}
                  <span className="v2-cap" style={st('letter-spacing: 0.04em')}>{headCap.filter(Boolean).join(' · ').toUpperCase()}</span>
                  <span>{bubble}</span>
                </div>
                <CardWhere row={row} num={num} loadRow={loadRow} changes={d?.changes}><div className="v2-nd-headline">{headline}</div></CardWhere>
                {linkedIndexes(queue, at).length === 0 ? null : (
                  <div data-linked-card className="v2-muted">
                    {'Linked card: '}
                    {linkedIndexes(queue, at).map((i) => <button key={queue[i]!.row.key ?? i} type="button" className="v2-nd-linked" onClick={() => go(i)}>{linkedLabel(queue[i]!.row)}</button>)}
                  </div>
                )}
                {row.also === undefined || row.also.length === 0 ? null : <div data-also className="v2-muted">{`Also: ${row.also.map(alsoLabel).join(', ')}`}</div>}
                {!taskOnly ? null : <div data-task-note className="v2-muted">Press “Done, continue the thread” after you have done this step yourself. The thread is told it is done and carries on.</div>}
                {facts?.summary === undefined ? null : <div data-pr-summary>{facts.summary}</div>}
                {facts === undefined ? null : (
                  <div data-facts style={st('display: flex; gap: 6px; flex-wrap: wrap')}>
                    <span style={st(`${CHIP}; ${ciColor(facts.ci.state)}`)}>{`CI ${(CI_WORDS[facts.ci.state] ?? facts.ci.state).toUpperCase()}`}<span style={st(`${mono12}; font-weight: 400`)}>{shortSha(facts.ci.sha)}</span></span>
                    <span style={st(CHIP)}><span style={st(mono12)}>{`${facts.size.files}${facts.size.truncated ? '+' : ''} file${facts.size.files === 1 ? '' : 's'}`}</span>{facts.size.added === null || facts.size.removed === null ? null : <><span style={st(`${mono12}; color: var(--v2-green-text)`)}>{`+${facts.size.added}`}</span><span style={st(`${mono12}; color: var(--v2-red-text)`)}>{`−${facts.size.removed}`}</span></>}</span>
                    {facts.checks === undefined ? null : <span data-check-counts style={st(CHIP)}><span className="v2-cap">CHECKS</span><span style={st(`${mono12}; color: var(--v2-green-text)`)}>{`${facts.checks.passing} pass`}</span>{facts.checks.failing === 0 ? null : <span style={st(`${mono12}; color: var(--v2-red-text)`)}>{`${facts.checks.failing} fail`}</span>}{facts.checks.pending === 0 ? null : <span style={st(mono12)}>{`${facts.checks.pending} pending`}</span>}</span>}
                    {facts.closes.length === 0 ? null : <span style={st(CHIP)}><span className="v2-cap">CLOSES</span>{facts.closes.map((ref) => <span key={ref} style={st(mono12)}>{shortRef(ref)}</span>)}</span>}
                  </div>
                )}
                {d === null || (d.changes === undefined && d.risk === undefined && !afterShown) ? null : (
                  <div data-insights style={st('border-top: 1px solid var(--v2-hairline); padding-top: 12px; display: flex; flex-direction: column; gap: 10px')}>
                    {d.changes === undefined ? null : <div data-insight="changes"><Cap>What it changes</Cap><div><Rich text={d.changes} /></div></div>}
                    {d.risk === undefined ? null : <div data-insight="risk"><Cap>Risk</Cap><div><strong>{`${d.risk.level} · ${d.risk.reversible ? 'reversible' : 'not reversible'}`}</strong>{' '}<Rich text={d.risk.reason} /></div></div>}
                    {!afterShown || d.after === undefined ? null : <div data-insight="after"><Cap>After this</Cap><div><Rich text={d.after} /></div></div>}
                  </div>
                )}
                {askShown && d !== null ? <div data-thread-question style={st('border-top: 1px solid var(--v2-hairline); padding-top: 12px')}><Cap>THE THREAD’S QUESTION</Cap><div><Rich text={stripLinks(d.question)} /></div></div> : null}
                {recShown ? <RecBox rec={rec} named={recNamed} choices={questions.length > 0 && d?.task === undefined && approved === undefined} /> : null}
                {d?.askRewrite === undefined || (!rewritten && d.askRewrite.escalation === undefined && d.askRewrite.pending) ? null : (
                  <div data-thread-words style={st('border-top: 1px solid var(--v2-hairline); padding-top: 12px; display: flex; flex-direction: column; gap: 6px')}>
                    <Cap>{rewritten ? 'THREAD’S OWN WORDS' : 'ABOUT THIS ASK'}</Cap>
                    {rewritten ? <div data-ask-rewrite className="v2-muted" style={st('font-size: 12px')}>Question picked from the versions the page built out of the thread’s ask.</div> : null}
                    <div data-ask-chips style={st('display: flex; gap: 6px; flex-wrap: wrap')}>
                      {d.askRewrite.escalation === undefined ? null : <span style={st(`${CHIP}; color: var(--v2-amber-text)`)}>{`Escalation: ${d.askRewrite.escalation}`}</span>}
                      <span style={st(CHIP)}>{d.askRewrite.pending ? 'Still pending' : 'May be answered'}</span>
                    </div>
                    {rewritten ? <div>{d.askRewrite.threadWords}</div> : null}
                  </div>
                )}
              </section>
              {hasWhy ? (
                <section data-region="why" className="v2-nd-left v2-nd-why">
                <Cap>WHY IT’S YOURS</Cap>
                {d === null || d.why === '' ? null : <div className="v2-muted">{d.why}</div>}
                {why.length === 0 ? null : <div data-part="why"><ul style={st('margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px')}>{why.map((t, i) => <li key={i}><Rich text={t} /></li>)}</ul></div>}
                {approved === undefined ? null : (
                  <>
                    {approved.chips.length === 0 ? null : <div data-ac-chips style={st('display: flex; gap: 6px; flex-wrap: wrap')}>{approved.chips.map((c) => <span key={c.text} style={st(CHIP)}><Rich text={c.text.replace(/<\/?code>/g, '`')} /></span>)}</div>}
                    {approved.steps.length === 0 ? null : <ol data-ac-steps style={st('margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px')}>{approved.steps.map((s) => <li key={s}><Rich text={s.replace(/<\/?code>/g, '`')} /></li>)}</ol>}
                  </>
                )}
                {d?.noBrief === undefined ? null : <div data-no-brief className="v2-muted">{d.noBrief}</div>}
                {evidence.length === 0 ? null : (
                  <Fold id="evidence" label={`EVIDENCE · ${evidence.length} POINT${evidence.length === 1 ? '' : 'S'}`} {...(evidenceTags.length === 0 ? {} : { side: evidenceTags.join(' · ') })}>
                    <ul style={st('margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px')}>{evidence.map((t, i) => <li key={i} {...(/^Not verified/i.test(t) ? { 'data-unverified': '' } : {})} style={st(/^Not verified/i.test(t) ? 'color: var(--v2-amber-text)' : '')}><Rich text={t} /></li>)}</ul>
                  </Fold>
                )}
                {facts?.holds === undefined ? null : (
                  <ul data-hold-rules style={st('margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px')}>
                    {facts.holds.map((h) => <li key={h.rule}><span style={st(mono12)}>{h.rule}</span>{`: ${h.reason}`}</li>)}
                  </ul>
                )}
                {facts?.releases === undefined || facts.releases.length === 0 ? null : (
                  <div data-releases style={st('border-top: 1px solid var(--v2-hairline); padding-top: 10px')}>
                    <Cap>{`PUBLISHES ${facts.releases.length} CHANGE${facts.releases.length === 1 ? '' : 'S'}`}</Cap>
                    <ul data-release-prs style={st('margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px')}>{facts.releases.map((t, i) => <li key={i}>{t}</li>)}</ul>
                  </div>
                )}
                {facts === undefined || facts.heldFiles.length === 0 ? null : (
                  <Fold id="held-paths" label={`HELD PATHS · ${facts.heldFiles.length} FILE${facts.heldFiles.length === 1 ? '' : 'S'}`}>
                    {facts.heldFiles.map((f) => {
                      const { dir, name } = fileParts(f.path)
                      return <div key={f.path} style={st(`${mono12}; overflow-wrap: anywhere`)}><span className="v2-muted"><span>{dir}</span></span>{name}{f.added === null || f.removed === null ? null : <> <span style={st('color: var(--v2-green-text)')}>{`+${f.added}`}</span> <span style={st('color: var(--v2-red-text)')}>{`−${f.removed}`}</span></>}</div>
                    })}
                  </Fold>
                )}
                </section>
              ) : null}
              <section data-region="do" className="v2-nd-right v2-nd-do">
                <div style={st('display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px')}><span className="v2-cap" style={st('font-weight: 600; letter-spacing: 0.05em; flex-grow: 1')}>DO THIS</span><span className="v2-cap">{doThisCaption({ d, questions, instead, hasRun, hasChoices, rest, textOp })}</span></div>
                {d?.inputs === undefined || d.inputs.length === 0 ? null : (
                  <section data-owner-inputs style={st('display: flex; flex-direction: column; gap: 8px')}>
                    <div style={st('font-weight: 600; font-size: 14px')}>{d.inputs.length === 1 ? 'The input waiting on you' : 'Inputs waiting on you'}</div>
                    <ol style={st('margin: 0; padding-left: 0; list-style: none; display: flex; flex-direction: column; gap: 14px')}>{d.inputs.map((input) => <OwnerInput key={`${row.key}:${input.text}`} input={input} answer={answerInput} />)}</ol>
                  </section>
                )}
                {d?.run === undefined ? null : (() => {
                  const { step, gate, block } = d.run
                  return <RunBlock key={row.key} heading="Run this" pick={runPick} gate={{ text: gate.label, open: gate.open }} where={`Run on ${step.where.machine}, in ${step.where.repo} at ${step.where.ref}${step.where.dir === '.' ? '' : `, in ${step.where.dir}`}${step.where.awsProfile === undefined ? '' : `, as AWS profile ${step.where.awsProfile}`}`} text={block} changes={step.changes} placeholder="Paste the output here" outputLabel="Output of the step" sendLabel="Send output" owner={false} copyOpen={gate.open} copyTitle={gate.label}
                    send={textOp === null ? null : (output) => send(textOp, { text: runOutputText(step, output) })} />
                })()}
                {d?.ownerRun === undefined ? null : (() => {
                  const run = d.ownerRun
                  if (run.steps !== undefined) return <StepsBlock key={`${row.key}:owner-run`} run={run} steps={run.steps} pick={runPick} send={textOp === null ? null : (text) => send(textOp, { text })} />
                  const text = run.commands.join('\n')
                  const fence = '```'
                  return <RunBlock key={`${row.key}:owner-run`} heading="Run this" pick={runPick} gate={run.gate ?? (run.when === null ? null : { text: `When: ${run.when}`, open: true })} where={run.where === null ? null : `Where: ${run.where}`} text={text} changes={run.changes} placeholder={run.pasteBack === null ? 'Paste the output here' : `Paste back: ${run.pasteBack}`} outputLabel="Output of the commands" sendLabel="Send output" owner copyOpen={run.gate?.open ?? true} {...(run.gate === undefined ? {} : { copyTitle: run.gate.text })}
                    send={textOp === null ? null : (output) => send(textOp, { text: `Ran:\n\n${fence}\n${text}\n${fence}\n\nOutput:\n\n${fence}\n${output.trim()}\n${fence}` })} />
                })()}
                {d?.lastMessage === undefined ? null : <LastMessageBlock key={`${row.key}:last-message`} steps={d.lastMessage} repo={row.repo} />}
                {d === null || d.task !== undefined || approved !== undefined || lesson !== undefined || hasRun || questions.length === 0 ? null : (
                  <section data-part="options"><Options key={`${row.key}:questions`} questions={questions} rec={rec} offered={offered} {...(choose === undefined ? {} : { choose })} press={pressVerb} /></section>
                )}
                {d === null || instead.length === 0 ? null : (
                  <section data-part="options" data-after-run style={st('display: flex; flex-direction: column; gap: 8px')}>
                    <div className="v2-cap" style={st('letter-spacing: 0.05em')}>OR, INSTEAD</div>
                    <Options key={`${row.key}:instead`} questions={instead} rec={rec} afterRun={runIsPick} offered={offered} {...(choose === undefined ? {} : { choose })} press={pressVerb} />
                  </section>
                )}
                {approved === undefined || approved.options.length === 0 ? null : (
                  <RadioChoices key={`${row.key}:approved`} label="Answer" attrs={{ 'data-ac-opts': '' }} choices={approved.options.map((o, i): RadioChoice => {
                    const outcome = o.op === undefined ? undefined : d?.options.find((x) => x.op === o.op)?.outcome
                    const named = o.op === undefined ? null : actionOpOf(o.op)
                    const op = named !== null && rowOps.includes(named) ? named : null
                    const pressable = op !== null || textOp !== null
                    return { key: o.label, label: o.label, plain: o.label, outcome, pick: i === 0, confirm: op !== null ? o.label : 'Send answer', disabled: pressable ? undefined : 'This card takes no reply', run: () => (op !== null ? send(op) : textOp === null ? Promise.resolve({ ok: true }) : send(textOp, { text: o.label })) }
                  })} />
                )}
                {lesson === undefined ? null : (
                  <div data-lesson-actions style={st('display: flex; gap: 8px; flex-wrap: wrap')}>
                    {(row.presentation.actions ?? []).map((a) => {
                      const op = actionOpOf(a.op)
                      const href = 'href' in a && typeof a.href === 'string' ? a.href : undefined
                      if (href !== undefined) return <a key={a.op} data-op={a.op} className="v2-ghost" href={href} target="_blank" rel="noreferrer">{OP_LABEL[a.op] ?? a.op}</a>
                      return op === null ? null : <Press key={a.op} kind={op === 'promote' ? 'pill' : 'ghost'} onPress={() => send(op)}>{OP_LABEL[a.op] ?? a.op}</Press>
                    })}
                  </div>
                )}
                {d === null || !taskOnly ? null : (
                  <div data-task-actions style={st('display: flex; gap: 8px; flex-wrap: wrap')}>
                    <Press kind="pill" className="v2-hit" data-task-done="" disabled={textOp === null} title={textOp === null ? 'This row takes no text, so “I did this” cannot report back' : 'Tell the thread you did this step'} onPress={() => (textOp === null ? Promise.resolve({ ok: true }) : send(textOp, { text: `Done: ${d.task!.step}` }))}>{d.options.find((o) => o.label === DONE_LABEL)?.label ?? 'I did this'}</Press>
                    {rest.filter((o) => o.op !== 'settle').map((o) => (UNDO_OPS.has(o.op)
                      ? <button key={o.label} type="button" className="v2-ghost v2-hit" disabled={lock.locked || o.disabled !== undefined} title={o.disabled ?? o.outcome} onClick={() => hold(o.op)}>{o.label}</button>
                      : <Press key={o.label} kind="ghost" className="v2-hit" disabled={o.disabled !== undefined} title={o.disabled ?? o.outcome} onPress={() => (o.text === undefined ? openOrSend(o.op) : send(o.op, o.op === 'accept-item' ? { itemText: o.text } : { text: o.text }))}>{o.label}</Press>))}
                  </div>
                )}
                {d === null || d.task !== undefined || hasRun || approved !== undefined || lesson !== undefined || hasChoices ? null : (
                  rest.length === 0 ? null : (
                    <div data-options style={st('display: flex; flex-direction: column; gap: 10px')}>
                      {(() => {
                        const choiceOf = (o: (typeof rest)[number]): RadioChoice => {
                          const held = UNDO_OPS.has(o.op)
                          return { key: `${o.op}:${o.label}`, label: o.label, outcome: o.outcome, pick: pickOp === o.op, confirm: o.label, held, disabled: o.disabled, binds: o.op,
                            run: held ? () => { hold(o.op); return Promise.resolve({ ok: true }) } : () => (o.text === undefined ? openOrSend(o.op) : send(o.op, o.op === 'accept-item' ? { itemText: o.text } : { text: o.text })) }
                        }
                        // docketship#272: each accept-item is its own sign-off, not a choice between them, so its Accept stays a direct button. The other options are one radio group.
                        const items = rest.filter((o) => o.op === 'accept-item')
                        const others = pickFirst(rest.filter((o) => o.op !== 'accept-item'), (o) => pickOp === o.op)
                        return (
                          <>
                            {items.map((o) => <RadioChoices key={`${o.op}:${o.label}:${o.text}`} label={o.label} attrs={{ 'data-accept-item': '' }} choices={[choiceOf(o)]} />)}
                            {others.length === 0 ? null : <RadioChoices key={`${row.key}:options`} label="Options" attrs={{}} choices={others.map(choiceOf)} />}
                          </>
                        )
                      })()}
                    </div>
                  )
                )}
                {textOp === null ? null : (
                  <div style={st('display: flex; flex-direction: column; gap: 8px')}>
                    <textarea className="v2-nd-text" value={reply} placeholder={placeholderFor(d, textOp)} aria-label={placeholderFor(d, textOp)} rows={3} onChange={(e) => setReply(e.target.value)} />
                    <div><Press kind="pill" className="v2-hit" disabled={reply.trim() === ''} onPress={() => send(textOp, { text: reply.trim() })}>{textOp === 'answer-with-text' && (hasChoices || (approved?.options.length ?? 0) > 1) ? 'Send written answer' : SEND_LABEL[textOp] ?? 'Send reply'}</Press></div>
                  </div>
                )}
              </section>
              {hasStory ? (
                <section data-region="story" className="v2-nd-left v2-nd-story">
                <Cap>STORY</Cap>
                {storyTitle ? <div data-story className="v2-muted">{row.title}</div> : null}
                {d?.story === undefined ? null : (
                  <>
                    {d.story.outcome === '' ? null : <div data-part="story-what" style={st('border-top: 1px solid var(--v2-hairline); padding-top: 12px')}><Cap>WHAT IT DOES</Cap><div><Rich text={d.story.outcome} /></div></div>}
                  </>
                )}
                {doneItems.length === 0 ? null : (
                  <Fold id="done-when" label={progressed ? `DONE WHEN · ${doneItems.filter((line) => line.met === true).length} OF ${doneItems.length} MET` : `DONE WHEN · ${doneItems.length} ITEM${doneItems.length === 1 ? '' : 'S'}`}>
                    <ul style={st('margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px')}>{doneItems.map((line, i) => <li key={i} {...(progressed ? { 'data-met': String(line.met === true) } : {})} {...(line.kind === 'owner' ? { 'data-owner': '' } : {})}><span className="v2-cap">{line.tag}</span> <Rich text={line.text} />{line.kind === 'owner' ? ' (yours to record)' : ''}{progressed ? <span className="v2-muted">{line.met === true ? ' · met' : ' · unmet'}</span> : null}</li>)}</ul>
                  </Fold>
                )}
                {linkedPrs.length === 0 ? null : (
                  <Fold id="story-prs" label={`LINKED PRS · ${linkedPrs.length}`}>
                    <ul style={st('margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px')}>{linkedPrs.map((pr) => <li key={pr.number} data-pr-state={pr.state}><HeadLinks text={`PR #${pr.number}`} repo={row.repo} /> <span className="v2-muted">{pr.state}</span></li>)}</ul>
                  </Fold>
                )}
                {whatRest === '' ? null : <div data-part="what" style={st('border-top: 1px solid var(--v2-hairline); padding-top: 12px')}><Cap>WHAT IT DOES</Cap><div><Rich text={whatRest} /></div></div>}
                {lesson === undefined ? null : (
                  <>
                    <div data-lesson-meta className="v2-muted">{`repo ${lesson.repo} · paths ${lesson.paths.length === 0 ? 'any' : lesson.paths.join(', ')} · first seen ${lesson.firstSeen.on} from ${lesson.firstSeen.from}`}</div>
                    <div style={st('display: flex; gap: 6px; flex-wrap: wrap')}>{[[lesson.helped, 'helped'], [lesson.harmed, 'harmed'], [lesson.stories, 'stories']].map(([n, w]) => <span key={w} data-lesson-stat style={st(CHIP)}><span style={st(mono12)}>{n}</span><span className="v2-cap">{String(w).toUpperCase()}</span></span>)}</div>
                    <div data-lesson-rule><b>The rule:</b> {lesson.text}</div>
                    <div data-lesson-explain>{lessonExplainText(lesson)}</div>
                    <div data-lesson-callout className="v2-muted">{lesson.stalePr !== undefined ? `Rule PR #${lesson.stalePr.number} has been open for 14 days. Promote keeps it for 14 more; Retire closes it.` : `The rule PR adds ${lesson.rulePath}. Briefs stop carrying ${lesson.id} once it merges.`}</div>
                  </>
                )}
                {d?.threadQuestion === undefined ? null : (
                  <Fold id="thread-words" label="THE THREAD’S WORDS"><div data-thread-question-words><Rich text={d.threadQuestion} /></div></Fold>
                )}
                {d?.history === undefined || d.history.length === 0 ? null : (
                  <Fold id="history" label={`HISTORY · ${d.history.length}`}>{d.history.map((line) => <div key={line} style={st('font-size: 12px')}>{line}</div>)}</Fold>
                )}
                </section>
              ) : null}
            </div>
            <div className="v2-nd-act">
              {hasActButtons ? <span className="v2-cap v2-nd-act-label" style={st('letter-spacing: 0.05em')}>OR ACT NOW</span> : null}
              <div className="v2-nd-act-buttons">
                {hasChoices || d?.task !== undefined || hasRun ? (taskOnly ? rest.filter((o) => o.op === 'settle') : rest).map((o) => (UNDO_OPS.has(o.op)
                  ? <button key={o.label} type="button" className="v2-ghost" disabled={lock.locked || o.disabled !== undefined} title={o.disabled ?? o.outcome} onClick={() => hold(o.op)}>{o.label}</button>
                  : <Press key={o.label} kind="ghost" disabled={o.disabled !== undefined} title={o.disabled ?? o.outcome} onPress={() => (o.text === undefined ? openOrSend(o.op) : send(o.op, o.op === 'accept-item' ? { itemText: o.text } : { text: o.text }))}>{o.label}</Press>)) : null}
                {d === null ? rowOps.filter((op) => OP_LABEL[op] !== undefined).map((op) => (UNDO_OPS.has(op)
                  ? <button key={op} type="button" className="v2-ghost" disabled={lock.locked} onClick={() => hold(op)}>{OP_LABEL[op]}</button>
                  : <Press key={op} kind="ghost" onPress={() => send(op)}>{OP_LABEL[op] ?? op}</Press>)) : null}
                {rowOps.includes('discuss') ? <button type="button" className="v2-ghost" disabled={lock.locked} title="Open this card's thread, or start a discussion thread with the card's context" onClick={discuss}>Discuss in T3</button> : null}
                <CopyForT3 row={row} />
                {row.url ? <a className="v2-ghost v2-nd-open" href={row.url} target="_blank" rel="noreferrer" title={row.kind === 'pr' ? 'Open the PR on GitHub in a new tab' : 'Open the issue on GitHub in a new tab'}>{row.kind === 'pr' ? 'Open PR ↗' : 'Open issue ↗'}</a> : null}
              </div>
              <button type="button" className="v2-cap v2-nd-flag" title="Flag this card as wrong, so it is re-checked" disabled={flag !== null || lock.locked} onClick={() => setFlag({ text: cardRef.current?.innerText ?? cardRef.current?.textContent ?? '', note: '' })}>⚑ FLAG</button>
            </div>
            {closeFailures[row.key ?? ''] === undefined ? null : (
              <div className="v2-nd-note" role="status" data-state="failed"><BusyError phase="failed" error={closeFailures[row.key ?? ''] ?? null} /></div>
            )}
            {flag === null ? null : (
              <div className="v2-nd-flag-box">
                <input type="text" className="v2-filter v2-nd-flag-note" placeholder="What's wrong? (optional)" aria-label="What's wrong? (optional)" value={flag.note} autoFocus onChange={(e) => setFlag({ ...flag, note: e.target.value })} onKeyDown={(e) => { if (e.key === 'Escape') setFlag(null) }} />
                <Press kind="pill" busyText="Sending…" onPress={sendFlag}>Send flag</Press>
                <button type="button" className="v2-ghost" onClick={() => setFlag(null)}>Cancel</button>
              </div>
            )}
          </div>
        )}
      </Panel>
    )
  }

  const nextRow = (i: number): JSX.Element => {
    const q = queue[i]!
    const dec = youDecision(decisionOf(q.row))
    const text = withSubject(dec === null ? cleanAsk(q.row) : dec.task !== undefined ? `Do: ${headlineOf(dec.task.step)}` : headlineOf(dec.question, dec.brief?.what), q.row)
    const word = q.row.kind === 'pr' ? `PR${dec?.facts === undefined ? '' : ` · ${(CI_WORDS[dec.facts.ci.state] ?? dec.facts.ci.state).toUpperCase()}`}` : 'DECISION'
    return (
      <button key={q.row.key ?? i} type="button" className="v2-nd-next" data-testid="v2-nd-next" onClick={() => { focusNext.current = true; go(i) }}>
        <span style={st(`${mono12}; color: var(--v2-muted)`)}>{keyNumber(q.row.key) === null ? '' : `#${keyNumber(q.row.key)}`}</span>
        <span className="v2-ell">{text}</span>
        <span className="v2-cap" style={st('text-align: right')}>{word}</span>
      </button>
    )
  }

  return (
    <LockContext.Provider value={lock}>
      <RememberOpenProvider store={store}>
      <V2Frame active="needs" variant="sub" choice={choice} onPick={pick} knownRepos={knownRepos} hiddenNeeds={hiddenNeeds} moreMenu={MORE_MENU}>
        <StatusLine state={rows === null ? 'LOADING' : status.doNow > 0 ? 'DO-NOW' : 'NEEDS'} red={status.doNow > 0} lead={rows === null ? 'LOADING' : needsYouLabel(total).toUpperCase()}>
          {rows === null ? '…' : queue.length === 0 ? <>{`Nothing waits on you${urlFilter.repo !== undefined ? ` in ${urlFilter.repo}` : !repoFilter.filter.all && repoFilter.filter.repos.size === 0 ? ': every repo is off' : ''}`}</> : (
            <>
              {status.doNow > 0 ? <span style={st('color: var(--v2-red-text); font-weight: 600')}>{`${status.doNow} do now`}</span> : '0 do now'}
              {` · ${status.overWeek} over a week · ${status.notYours} not yours${status.fixes === 0 ? '' : ` · ${status.fixes} ${status.fixes === 1 ? 'fix' : 'fixes'} the hub runs, listed last`}${checked === null ? '' : ` · this card was ${checked}`}`}
            </>
          )}
          {urlFilter.repo === undefined ? null : <>{` · only ${urlFilter.repo} · `}<a href="/needs" data-clear-repo>Clear repo</a></>}
          {urlFilter.age === undefined ? null : <>{` · only waiting ${AGE_LABELS[urlFilter.age] ?? ''} · `}<a href={urlFilter.repo === undefined ? '/needs' : `/needs?repo=${encodeURIComponent(urlFilter.repo)}`} data-show-all>Show all</a></>}
          {missingKey ? <span data-testid="v2-needs-missing-key">{` · ${urlFilter.key} has no card waiting on you`}</span> : null}
        </StatusLine>
        <div className="v2-nd-bar">
          <div className="v2-nd-tabs" role="group" aria-label="Buckets">
            {BUCKETS.map((b) => (
              <button key={b.bucket} type="button" className="v2-nd-tab" aria-pressed={item?.bucket === b.bucket} disabled={counts[b.bucket] === 0} onClick={() => go(queue.findIndex((q) => q.bucket === b.bucket))}
                style={st(`${TAB}; ${item?.bucket === b.bucket ? 'background: var(--v2-text); color: var(--v2-on-fill); font-weight: 600; border: 1px solid var(--v2-text)' : 'color: var(--v2-muted); border: 1px solid var(--v2-hairline); background: none'}`)}>
                {`${b.name.toUpperCase()} `}<span style={st(`font-family: ${MONO}${item?.bucket === b.bucket ? '' : '; color: var(--v2-text)'}`)}>{counts[b.bucket] ?? 0}</span>
              </button>
            ))}
          </div>
          <span className="v2-nd-spacer" />
          <div className="v2-nd-pager">
            <button type="button" className="v2-ghost" aria-label="Previous card" title="Previous card (←); the first card of a tab steps back into the tab before it" disabled={at === 0} onClick={() => go(at - 1)} style={st('padding: 5px 12px')}>‹</button>
            <span style={st(mono12)} title="Position in the active tab">{place.pos} <span style={st('color: var(--v2-faint)')}>{`of ${place.of}${bucketName === '' ? '' : ` in ${bucketName}`}`}</span></span>
            <button type="button" className="v2-ghost" aria-label="Next card" title="Next card (→); the last card of a tab steps on into the tab after it" disabled={at >= queue.length - 1} onClick={() => go(at + 1)} style={st('padding: 5px 12px')}>›</button>
          </div>
        </div>
        {[...staleByFault].map(([id, items]) => (
          <div key={id} className="v2-nd-note" data-page data-testid="v2-restart-stale" data-fault={id}>
            <span>{`${items.length} ${items.length === 1 ? 'card' : 'cards'} stopped by ${STALE_FAULTS[id]?.what ?? 'a hub fault'}, since fixed · `}</span>
            <Press kind="pill" busyText="Restarting…" title="Sends each of these threads a reply that tells it the fault is fixed" onPress={() => restartFault(id, items)}>{`Restart ${items.length} ${items.length === 1 ? 'thread' : 'threads'}`}</Press>
          </div>
        ))}
        {rows === null && !rowsFailed ? <LoadingCards discuss={discussPanel} /> : null}
        {item === undefined ? null : <Fragment key={item.row.key}>{renderCard(item)}</Fragment>}
        {/* docketship#5469: the Undo bar belongs to the held press, not to a card: filtering or emptying the queue leaves it up until the Close is sent or undone. */}
        {undo.pending === null && !undo.cancelled ? null : (
          <div className="v2-nd-note" data-page role="status" data-testid="v2-undo-bar" data-state={undo.pending !== null ? 'undo' : 'cancelled'} {...(heldKey === null ? {} : { 'data-undo-key': heldKey })}>
            {undo.pending !== null ? <><span>{`${undo.pending.label} in ${undo.seconds}s ·`}</span><button type="button" className="v2-nd-link" onClick={undo.undo}>Undo</button></> : 'Close cancelled'}
          </div>
        )}
        {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: 0; font-size: 12px; color: var(--v2-muted)')}>{note}</p>}
        {item?.row.key === undefined || discussNotes[item.row.key] === undefined ? null : (
          <p aria-live="polite" data-testid="v2-discuss-note" {...(discussBusy.has(item.row.key) ? { 'aria-busy': true } : {})} style={st('margin: 0; font-size: 12px; color: var(--v2-muted)')}>
            {discussBusy.has(item.row.key) ? <span className="v2-spin" aria-hidden="true" /> : null}{discussNotes[item.row.key]}
            {threadFound[item.row.key] === undefined ? null : <>{' · '}<a data-testid="v2-discuss-link" href={threadFound[item.row.key]} target="_blank" rel="noreferrer">Open the thread ↗</a></>}
          </p>
        )}
        {flagNote === null ? null : <p role="status" data-testid="v2-flagged" style={st('margin: 0; font-size: 12px')}>Flagged · <a href={flagNote.issue.url} target="_blank" rel="noreferrer">{`#${flagNote.issue.number}`}</a></p>}
        {item === undefined || next.indexes.length === 0 ? null : (
          <Panel id="next" label={`Next in ${bucketName}`} title={`Next in ${bucketName}`} style={`${FRAME} padding: 18px 26px 10px; position: relative`} onDiscuss={discussPanel}>
            {(bubble) => (
              <>
                <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
                  <span style={st('flex-grow: 1')}>{`NEXT IN ${bucketName.toUpperCase()}`}{bubble}</span>
                  <span className="v2-cap" style={st('font-weight: 400')}>{`${next.more} MORE`}<span className="v2-nd-skip">{' · USE → TO SKIP AHEAD'}</span></span>
                </div>
                <div style={st('margin-top: 6px')}>{next.indexes.map(nextRow)}</div>
              </>
            )}
          </Panel>
        )}
        {clearedRows.length === 0 ? null : <div className="v2-nd-folds"><ClearedFold rows={clearedRows} /></div>}
        {bugs === undefined ? null : (
          <div className="v2-nd-folds">
            <Fold id="bugs" label={bugsLabel}>
              <section data-testid="needs-bugs" aria-label="Bugs past budget">{repoList.filter(repoFilter.includes).map((repo) => <BugRepo key={repo} repo={repo} api={bugs} onCount={onBugCount} />)}</section>
            </Fold>
          </div>
        )}
      </V2Frame>
      </RememberOpenProvider>
    </LockContext.Provider>
  )
}
