// docketship#3214: a red PR row's Fix note says why its Fix is not running; this file reads that note into the one question and the one action that unblocks the row.
// Pure: strings in, plain values out. `fixNote` is the note `fixSkipNotes` (src/launch/autostart.ts) and `fixEndingNotes` (src/launch/fix-ending.ts) write.
import { fixNoteText, payloadFromFixNote, type FixFaultCause, type FixNotePayload } from '../../packages/contracts/src/index.ts'
import type { ActionOp, Decision, Presentation, RowState } from './model.js'
import { BUDGET_PARK, legacyFixNoteOf } from './legacy-fix-note.js'
import { processSteps } from './process-checks.js'
import { withoutRefs } from './card-refs.js'

/** What a red PR row's Fix note says: the payload it carries or the old prose reads as (packages/contracts/src/fix-note.ts), or `other` for a note that names no cause of its own (`Fix already launched on this head sha`). */
export type FixNoteClass = FixNotePayload | { kind: 'other'; note: string | null }

// `needs <owner>` is `stateNotes` in src/launch/autostart.ts: the story reads needs-owner.

/** docketship#3865: whether the Fix note says automation has no Fix left for the PR (`spent`, `attempts-spent`, `no-push`); a note of any other class, or no note, leaves a Fix that never ran or still can. */
export function fixCapSpent(note: string | null | undefined): boolean {
  const kind = classifyFixNote(note).kind
  return kind === 'spent' || kind === 'attempts-spent' || kind === 'no-push' || kind === 'hygiene-one-fix'
}

/** The class of a red PR row's Fix note. REGEX-262: the payload the note carries decides; a note with none reads through src/core/legacy-fix-note.ts. `decisionFor` and the page rows both call this. */
export function classifyFixNote(note: string | null | undefined): FixNoteClass {
  if (note === null || note === undefined) return { kind: 'other', note: null }
  const marked = note.trim()
  const text = fixNoteText(marked).trim()
  if (text === '') return { kind: 'other', note: null }
  return payloadFromFixNote(marked) ?? legacyFixNoteOf(text) ?? { kind: 'other', note: text }
}

/** The `its hour budget ran out (196.5 of 72 hours)` clause of a story's `**Parked:**` comment (`parkComment` in src/budget/story-budget.ts); null when the parked text is not a budget park. */
export function budgetParkReason(parked: string): string | null {
  return BUDGET_PARK.exec(parked)?.[1] ?? null
}

/** The merge hold the Fix asked the owner to press while the PR is red (`WAITING ON james: press Merge on PR #40 (merge hold: ...)`). */
const MERGE_ASK = /\bmerge\b/i

const RED_OPTIONS: Partial<Record<ActionOp, { label: string; outcome: string }>> = {
  'open-pr': { label: 'Open PR', outcome: 'open the PR on GitHub, where its label can be cleared' },
  fix: { label: 'Fix again', outcome: 'a new Fix thread works on what blocks this PR' },
  'close-pr': { label: 'Close PR', outcome: 'the PR closes unmerged, and its change does not land' },
  'open-issue': { label: 'Open story', outcome: 'open the story this PR closes on GitHub' },
}

const FAULT_CAUSES: Readonly<Record<FixFaultCause, string>> = {
  'rerun-not-started': "the rerun of the PR's checks did not start",
  'not-listed': 'T3 does not list the Fix thread',
  'workspace-gone': "the thread's workspace folder is gone",
  auth: 'Claude could not sign in',
  unknown: 'the Fix thread failed to launch for a reason the hub does not know',
}

const reasonsOf = (label: string): string => label.replace(/^Red[^:]*:\s*/, '')

/** A story-wait state the owner clears on the story's own row (a decision, a needs-owner card) or that waits on another issue (`blocked`): the PR's Fix button cannot move it. */
const decisionWait = (state: string): boolean => state === 'needs-decision' || state.startsWith('needs ')
const storyHoldsPr = (state: string): boolean => decisionWait(state) || state === 'blocked'

/** `a`, `a and b`, `a, b and c`, then `and N more` past three names. */
function nameList(names: readonly string[]): string {
  const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : [...names]
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
}

/** What still fails: the failing checks by name when the PR snapshot read them, else the red reasons of the label. */
const stillRed = (failing: ReadonlyArray<{ name: string }>, reasons: string): string =>
  failing.length === 0 ? `the PR is still red: ${reasons}` : `${nameList(failing.map((f) => f.name))} still ${failing.length === 1 ? 'fails' : 'fail'}`

const issueRef = (ref: string): string => ref.slice(ref.lastIndexOf('#'))

/** The card of a red PR row: the question, why it is the owner's, and the options that unblock it. Never an empty option list. */
export function redDecision(p: Presentation, fixNote: string | null | undefined, failing: ReadonlyArray<{ name: string }> = []): Pick<Decision, 'question' | 'why' | 'options' | 'pick'> {
  const cls = classifyFixNote(fixNote)
  const reasons = reasonsOf(p.label)
  const fixOp = p.actions.find((a) => a.op === 'fix')
  const option = (op: 'fix' | 'close-pr' | 'open-issue' | 'open-pr'): Decision['options'] => {
    const o = RED_OPTIONS[op]!
    // docketship#3791: an option appears only when the row carries its action, so a press never binds as text.
    if (!p.actions.some((a) => a.op === op)) return []
    return [{ op, ...o, ...(op === 'fix' && fixOp?.disabled !== undefined ? { disabled: fixOp.disabled } : {}) }]
  }
  const fixThenClose = [...option('fix'), ...option('close-pr')]
  switch (cls.kind) {
    case 'story-wait': {
      const story = issueRef(cls.story)
      const budget = cls.reason !== undefined && cls.reason.includes('budget')
      const state = cls.reason === undefined ? cls.state : 'parked'
      const startFix: Decision['options'] = fixOp === undefined ? [] : [{ op: 'fix', label: budget ? 'Grant a new budget and start the Fix' : 'Start the Fix', outcome: budget ? 'the story gets a new budget window and a Fix thread starts on this PR' : 'a Fix thread starts on this PR', ...(fixOp.disabled === undefined ? {} : { disabled: fixOp.disabled }) }]
      const openStory: Decision['options'] = option('open-issue').map((o) => ({ ...o, outcome: `opens story ${story} on GitHub` }))
      return {
        question: `Story ${story} is ${state}, so this PR's Fix waits`,
        why: `Story ${story} is ${cls.reason === undefined ? `${cls.state}, so the Fix on this PR does not start until that moves` : `parked: ${cls.reason}`}. The PR is red: ${reasons}.`,
        options: [...startFix, ...openStory, ...option('close-pr')],
        // A decision or a blocker on the story is not cleared by a Fix on this PR, so Fix is never the pick there.
        ...(fixOp === undefined || fixOp.disabled !== undefined || storyHoldsPr(cls.state) ? {} : { pick: 'fix' as const }),
      }
    }
    case 'pr-label':
      return {
        question: `Clear the ${cls.label} label on PR ${cls.pr} first; its Fix waits on it`,
        why: `PR ${cls.pr} carries ${cls.label}, so its Fix does not start until the label comes off. The PR is red: ${reasons}.`,
        options: option('open-pr'),
      }
    case 'spent':
    case 'attempts-spent':
    case 'no-push': {
      // The automatic Fix runs are over: the card names what fails and offers a manual run without picking it.
      const lead = cls.kind === 'spent' ? `Fix ran ${cls.runs} times` : cls.kind === 'attempts-spent' ? 'Three Fix attempts ended with no push' : cls.note
      const retry = cls.kind === 'spent' ? cls.retry : undefined
      const byHand = retry === undefined ? 'automation starts no more on its own' : `without waiting for ${retry.branch} to move`
      const manual: Decision['options'] = option('fix').map((o) => ({ ...o, label: 'Run Fix by hand', outcome: `one more Fix thread starts on this PR now${retry === undefined ? '; ' : ', '}${byHand}` }))
      // docketship#4679: the card names the commit the base must move past, so the owner knows the PR retries without a press.
      const next = retry === undefined
        ? 'Automation launches no more Fixes for this PR on its own. Run Fix by hand starts one more'
        : `One more Fix starts on its own once ${retry.branch} moves past commit ${retry.base}. Run Fix by hand starts one now`
      return {
        question: `${lead}, and ${stillRed(failing, reasons)}. Run a Fix by hand, or close the PR?`,
        why: `${next}; Close PR drops the change; Discuss in T3 talks it through first.`,
        options: [...manual, ...option('close-pr')],
      }
    }
    case 'hygiene-one-fix':
      return {
        question: `The one automatic Fix for hygiene ended, and ${stillRed(failing, reasons)}. Run a Fix by hand, or close the PR?`,
        why: `Automation launches one Fix on a PR whose only red check is hygiene, and hygiene is red again on the same head, so no more start on their own. Run Fix by hand starts one more; Close PR drops the change.`,
        options: [...option('fix').map((o) => ({ ...o, label: 'Run Fix by hand', outcome: 'one more Fix thread starts on this PR now; automation starts no more on its own' })), ...option('close-pr')],
      }
    case 'merge-held':
      return {
        question: `A merge hold stops the escalated Fix, and ${stillRed(failing, reasons)}. Run a Fix by hand, or close the PR?`,
        why: `The merge hold (${cls.holds}) keeps this PR for you, so the escalated Fix goes out only once the hold lifts. Run Fix by hand starts a Fix now; Close PR drops the change.`,
        options: [...option('fix').map((o) => ({ ...o, label: 'Run Fix by hand', outcome: 'one Fix thread starts on this PR now, while the merge hold stays in force' })), ...option('close-pr')],
      }
    case 'quota':
      return {
        question: `The ${cls.provider} quota ran out under the last thread, and ${stillRed(failing, reasons)}. Run a Fix by hand, or close the PR?`,
        why: `Automation starts no Fix while the ${cls.provider} quota is out (${cls.resetAt === undefined ? 'the message names no reset time' : `it resets ${cls.resetAt}`}). Run Fix by hand starts a Fix now, which picks a model again; Close PR drops the change.`,
        options: fixThenClose,
      }
    case 'auth':
      return {
        question: `Claude could not sign in under the last thread, and ${stillRed(failing, reasons)}. Run a Fix by hand, or close the PR?`,
        why: "Automation starts no Fix until Claude is signed in again: run `claude auth login` on the thread's machine, then Run Fix by hand starts a Fix. Close PR drops the change.",
        options: fixThenClose,
      }
    case 'launch-fault':
    case 'relaunch-lost':
      return {
        question: `Fix could not start: ${FAULT_CAUSES[cls.cause]}`,
        why: `No Fix ran on this PR, which is red: ${reasons}. Fix again tries the launch once more.`,
        options: fixThenClose,
        ...(fixOp === undefined || fixOp.disabled !== undefined ? {} : { pick: 'fix' as const }),
      }
    case 'asked-james':
      return MERGE_ASK.test(cls.text)
        ? {
            question: 'The Fix asked for a merge but the PR is red',
            why: `The Fix ended asking you to merge (${cls.text}), but the PR is red now: ${reasons}. Fix again repairs it first.`,
            options: fixThenClose,
            ...(fixOp === undefined || fixOp.disabled !== undefined ? {} : { pick: 'fix' as const }),
          }
        : { question: `The Fix asked you: ${cls.text === '' ? 'it ended waiting on you' : cls.text}`, why: `The PR is red: ${reasons}. Fix again lets a new Fix thread carry on.`, options: fixThenClose }
    // docketship#4983: the question leaves the step's refs out, since `staleReason` moves a card whose question names a red PR or a number with no open row; the why quotes the step whole.
    case 'asked-person':
      return {
        question: `Waits on a person: ${cls.text === '' ? 'the Fix named no step' : withoutRefs(cls.text)}`,
        why: `The Fix ended waiting on a person, and a Fix thread cannot take that step.${cls.text === '' ? '' : ` The step it named: ${cls.text}`}`,
        options: fixThenClose,
      }
    case 'waits-on-pr':
      return { question: `Red: ${reasons}`, why: 'The Fix waits for another PR to merge first.', options: fixThenClose }
    case 'process-wait':
      return {
        question: `Waiting on ${cls.who}: ${processSteps(cls.checks).join('; ')}`,
        why: `${nameList(cls.checks)} ${cls.checks.length === 1 ? 'waits' : 'wait'} on a person, and a Fix thread cannot clear ${cls.checks.length === 1 ? 'it' : 'them'}, so no Fix runs on this PR.`,
        options: option('open-pr'),
      }
    case 'done-when-rewrite': {
      const story = cls.subject.startsWith('story ')
      const openIt: Decision['options'] = story ? option('open-issue').map((o) => ({ ...o, outcome: `opens ${cls.subject} on GitHub, where its Done-when can be rewritten` })) : option('open-pr')
      return {
        question: `Rewrite the Done-when of ${cls.subject}: its unrunnable items keep the check red`,
        why: `${cls.subject}'s Done-when has items that cannot run (no command, a value that exists only after the merge, a timeout, a checkout with nothing installed, or a journey that did not run), and a Fix thread cannot rewrite it, so no Fix runs on this PR. The PR is red: ${reasons}.`,
        options: [...openIt, ...option('close-pr')],
      }
    }
    case 'new-pr-wait':
      return {
        question: `Red: ${reasons}. Fix again?`,
        why: 'The Fix note reads: this PR opened minutes ago; its author thread may not have linked it yet.',
        options: fixThenClose,
      }
    case 'bridge-wait':
    case 'other':
      return {
        question: `Red: ${reasons}. Fix again?`,
        why: cls.kind === 'other' && cls.note !== null ? `The Fix note reads: ${cls.note}.` : 'No Fix is running on this PR.',
        options: fixThenClose,
      }
  }
}

/** The row of a red PR whose note says another PR must merge first: it leaves needs-you for `waiting` and its label names what it waits on. Null for any other row. */
export function waitingOnPr(p: Presentation, state: RowState, fixNote: string | null | undefined): Presentation | null {
  if (state.facts.kind !== 'red') return null
  const cls = classifyFixNote(fixNote)
  if (cls.kind !== 'waits-on-pr') return null
  const ref = cls.ref ?? (state.facts.stackedOn === undefined ? null : `#${state.facts.stackedOn}`)
  const reasons = reasonsOf(p.label)
  return leaveNeedsYou(p, `Red, waits on ${ref === null ? 'the open PR it is stacked on' : `PR ${ref}`} to merge: ${reasons}`)
}

/** Whether a Fix note says the PR's Fix waits on its closing story's decision or blocker (`story #959 needs-decision`, `story #959 needs James`, `story #12 blocked`), which the story's own row carries. */
export function fixWaitsOnStory(fixNote: string | null | undefined): boolean {
  const cls = classifyFixNote(fixNote)
  return cls.kind === 'story-wait' && storyHoldsPr(cls.state)
}

/** The row of a red PR whose Fix waits on its closing story's decision or blocker: it leaves needs-you for `waiting`, since the story's own row carries the step. Null for any other row, including a held story, whose card offers the owner's step (a new budget, the Fix). */
export function waitingOnStory(p: Presentation, state: RowState, fixNote: string | null | undefined): Presentation | null {
  if (state.facts.kind !== 'red' || !fixWaitsOnStory(fixNote)) return null
  const cls = classifyFixNote(fixNote)
  if (cls.kind !== 'story-wait') return null
  const story = issueRef(cls.story)
  return leaveNeedsYou(p, `Red, waits on story ${story}${decisionWait(cls.state) ? '' : ` (${cls.state})`}: ${reasonsOf(p.label)}`)
}

/** docketship#4983: the row of a red PR whose Fix ended waiting on a person stays where it is, and its label names that step in place of the red reasons. It still opens with `Red`, which `staleReason` and `redFixExhausted` read. Any other row is returned as it came. */
export function namingPersonStep(p: Presentation, fixNote: string): Presentation {
  const cls = classifyFixNote(fixNote)
  if (cls.kind !== 'asked-person' || !p.label.startsWith('Red: ')) return p
  return { ...p, label: `Red, Fix waits on a person: ${cls.text === '' ? 'the Fix named no step' : cls.text}` }
}

/** The row of a red PR moved to `waiting`: it drops its need and card and keeps its other actions, with `open-pr` primary. */
export function leaveNeedsYou(p: Presentation, label: string): Presentation {
  const { need: _need, decision: _decision, ...rest } = p
  return { ...rest, section: 'waiting', primary: 'open-pr', label }
}

/** reqts/fix-skips-process-checks.md: the row of a red PR whose failing checks all wait on a person leaves needs-you for `waiting`, labeled with the reviewer and the step. Its `Waiting on <name>` label reads as an `external-reviewer` touchpoint. Null for any other row. */
export function waitingOnProcess(p: Presentation, state: RowState, fixNote: string | null | undefined): Presentation | null {
  if (state.facts.kind !== 'red') return null
  const cls = classifyFixNote(fixNote)
  if (cls.kind !== 'process-wait') return null
  const left = leaveNeedsYou(p, `Waiting on ${cls.who}: ${processSteps(cls.checks).join('; ')}`)
  // docketship#4303: the hub starts a MoSCoW review thread for a head that fails `moscow-review`, and admission refuses a press the row does not list.
  const reviewable = cls.checks.some((name) => name.toLowerCase() === 'moscow-review') && !left.actions.some((a) => a.op === 'review')
  return reviewable ? { ...left, actions: [...left.actions, { op: 'review' }] } : left
}

const bridgeWaitName = (wait: string): string =>
  wait === 'autostart hourly budget spent' ? 'the hourly autostart budget' : wait.startsWith('Starts wait: ') ? 'autostart to resume' : wait === 'waiting on an overlapping auto-merge' ? 'an overlapping auto-merge' : wait.startsWith('cancelled run awaits a rerun') ? 'the hub to rerun a cancelled check' : `a free bridge slot (${wait})`

/** docketship#3217: the row of a red PR whose Fix waits only on the bridge's caps leaves needs-you for `waiting`, since the Fix starts without a person. `autostart off for this repo` is not one of these: it needs a person. Null for any other row. */
export function waitingOnBridge(p: Presentation, state: RowState, fixNote: string | null | undefined): Presentation | null {
  if (state.facts.kind !== 'red') return null
  const cls = classifyFixNote(fixNote)
  if (cls.kind !== 'bridge-wait') return null
  return leaveNeedsYou(p, `Red, Fix waits for ${bridgeWaitName(cls.wait)}: ${reasonsOf(p.label)}`)
}

/** Idle red PRs untouched for 7 days leave needs-you for waiting so abandoned PRs do not bury current work. */
const STALE_RED_AFTER_MS = 7 * 24 * 60 * 60_000
const DAY_MS = 24 * 60 * 60_000

/** Whole quiet days for an idle red PR past the 7-day threshold, or null when active, not red or newer than 7 days. */
export function staleRedDaysOf(state: RowState, updatedAt: string | null | undefined, nowMs: number): number | null {
  if (state.kind !== 'idle' || state.facts.kind !== 'red' || updatedAt == null) return null
  const at = Date.parse(updatedAt)
  if (!Number.isFinite(at)) return null
  const ageMs = nowMs - at
  return ageMs >= STALE_RED_AFTER_MS ? Math.floor(ageMs / DAY_MS) : null
}

/** Moves an idle red PR quiet for 7 or more days out of needs-you into waiting, keeping Fix, Close PR and Open PR available. Null for any other row. */
export function waitingOnStaleRed(p: Presentation, state: RowState, staleDays: number | null): Presentation | null {
  if (staleDays === null || state.kind !== 'idle' || state.facts.kind !== 'red' || p.section !== 'needs-you') return null
  return leaveNeedsYou(p, `Stale red (${staleDays}d quiet): ${reasonsOf(p.label)}`)
}
