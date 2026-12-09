// docketship#3214: a red PR row's Fix note says why its Fix is not running; this file reads that note into the one question and the one action that unblocks the row.
// Pure: strings in, plain values out. `fixNote` is the note `fixSkipNotes` (src/launch/autostart.ts) and `fixEndingNotes` (src/launch/fix-ending.ts) write.
import type { ActionOp, Decision, Presentation, RowState } from './model.js'
import { AUTH_END_NOTE, MERGE_HELD, QUOTA_END, RELAUNCH_LOST_NOTE, RETRY_CLAUSE, REVIEW_RELAUNCH_LOST_NOTE } from './fix-skip-note.js'
import { HYGIENE_FIX_NOTE, processSteps } from './process-checks.js'
import { BLOCKING_LABELS } from './retry.js'
import { withoutRefs } from './card-refs.js'

/** What a red PR row's Fix note says. */
export type FixNoteClass =
  /** The closing story waits on a person (`story #652 held`, `story #959 needs-decision`, `story #12 blocked`): its PR's Fix waits on it. */
  | { kind: 'story-wait'; story: string; state: string; /** Why the story is parked, from its `**Parked:**` comment (`its hour budget ran out (196.5 of 72 hours)`); absent when the note names none. */ reason?: string }
  /** The Fix ran its cap (`3 Fix launches spent`, `3 conflict-only Fix launches in a row`) and the PR is still red. */
  | { kind: 'spent'; runs: number; /** docketship#4679: one more Fix starts on its own once `branch` moves past the commit `base`. */ retry?: { branch: string; base: string } }
  /** The last automatic Fix attempt ended with no push (`Fix settled with no push`, `Fix retried on new base, no push`, `checks rerun once, still red`): automation starts no more on its own. */
  | { kind: 'no-push'; note: string }
  /** docketship#3835: the first, retry and escalated Fix all ended with no push (`Fix attempts: <first>; <retry>; <escalated>`); no Fix launches again on that head sha. */
  | { kind: 'attempts-spent'; note: string }
  /** The Fix never started: `Fix thread failed: ...`, `Fix thread is not listed in T3`, `checks rerun failed to start`. */
  | { kind: 'launch-fault'; note: string }
  /** docketship#4808: the Fix and its one relaunch both read `not-listed` ({@link RELAUNCH_LOST_NOTE}): automation launches no more on that head sha. docketship#4984: the same for a Review launch ({@link REVIEW_RELAUNCH_LOST_NOTE}). */
  | { kind: 'relaunch-lost'; note: string }
  /** docketship#5439: the row's last thread ended `errored` on a provider quota message ({@link QUOTA_END}); a Fix thread cannot clear the PR until that quota resets. `resetAt` is absent when the message named none. */
  | { kind: 'quota'; provider: string; resetAt?: string }
  /** docketship#5521: the row's last thread ended `errored` on a Claude authentication error ({@link AUTH_END_NOTE}); a Fix thread cannot clear the PR until the owner runs `claude auth login`. */
  | { kind: 'auth' }
  /** The Fix ended `WAITING ON james`: it asked for a merge, or asked something else. */
  | { kind: 'asked-james'; text: string }
  /** docketship#4983: the Fix ended `WAITING ON person`: another person must answer or act before the PR can pass. `text` is the step the Fix named, empty when it named none. */
  | { kind: 'asked-person'; text: string }
  /** Another PR must merge first: `stacked on an open PR` or `Fix ended WAITING ON merge: <ref>`. */
  | { kind: 'waits-on-pr'; ref: string | null }
  /** The PR's own blocking label holds its Fix (`PR #9 needs-decision`, written by `fixSkipNotes` for a PR that closes no story): clearing the label is the owner's step. */
  | { kind: 'pr-label'; pr: string; label: string }
  /** docketship#3217: the Fix waits only on the bridge's own caps (`bridge full 3 of 3`, `autostart hourly budget spent`, `waiting on an overlapping auto-merge`); it starts without a person. */
  | { kind: 'bridge-wait'; wait: string }
  /** reqts/fix-skips-process-checks.md: every failing check waits on a person (`process checks wait on kiya-Rah: hygiene, moscow-review`); a Fix cannot clear them, so none runs. */
  | { kind: 'process-wait'; who: string; checks: string[] }
  /** docketship#4328: the only failing check is a `docketship/done-when` whose items are all unrunnable (`story #2261's Done-when has only unrunnable items: it needs the rewrite`); a Fix cannot rewrite the Done-when, so none runs. `subject` is `story #N` or, for a PR that closes no story, `PR #N`. */
  | { kind: 'done-when-rewrite'; subject: string }
  /** docketship#4915: the one automatic Fix of a head red on `hygiene` alone ended and the head is still red ({@link HYGIENE_FIX_NOTE}): automation launches no more Fixes on that head sha. */
  | { kind: 'hygiene-one-fix' }
  /** docketship#4832: a merge hold keeps the PR for its owner, so the escalated Fix and its relaunch wait until the hold lifts. `holds` is the hold list as the note words it. */
  | { kind: 'merge-held'; holds: string }
  /** No note, or a note that names no cause of its own (`Fix settled with no push`). */
  | { kind: 'other'; note: string | null }

// `needs <owner>` is `stateNotes` in src/launch/autostart.ts: the story reads needs-owner.
const STORY_WAIT = /^story (\S+) (needs-decision|held|blocked|needs [^:]+|deferred)(?:: (.+))?$/
const NO_PUSH = /^(?:Fix settled with no push|Fix retried on new base, no push|checks rerun once, still red)$/
const SPENT = new RegExp(`^(\\d+) (?:conflict-only )?Fix launches?(?: spent| in a row)${RETRY_CLAUSE}$`)
const ATTEMPTS_SPENT = /^Fix attempts: .+/
const LAUNCH_FAULT = /^(?:Fix thread failed\b|Fix thread is not listed in T3$|checks rerun failed to start$)/
const ASKED_JAMES = /^Fix ended WAITING ON james\b:?\s*(.*)$/i
const ASKED_PERSON = /^Fix ended WAITING ON person\b:?\s*(.*)$/i
const WAITS_ON_MERGE = /^Fix ended WAITING ON merge\b:?\s*(.*)$/i
const STACKED = /^stacked on an open PR$/
const PR_LABEL = /^PR (#\d+) (\S+)$/
const PROCESS_WAIT = /^process checks wait on (a reviewer|\S+): (.+)$/
const DONE_WHEN_REWRITE = /^(story [^\s']+|PR #\d+)'s Done-when has only unrunnable items: it needs the rewrite$/
const BRIDGE_WAIT = /^(?:bridge full \d+ of \d+|autostart hourly budget spent|Starts wait: .+|waiting on an overlapping auto-merge|cancelled run awaits a rerun: .+)$/

/** docketship#3865: whether the Fix note says automation has no Fix left for the PR (`spent`, `attempts-spent`, `no-push`); a note of any other class, or no note, leaves a Fix that never ran or still can. */
export function fixCapSpent(note: string | null | undefined): boolean {
  const kind = classifyFixNote(note).kind
  return kind === 'spent' || kind === 'attempts-spent' || kind === 'no-push' || kind === 'hygiene-one-fix'
}

/** The class of a red PR row's Fix note. One place matches note text; `decisionFor` and the page rows both call it. */
export function classifyFixNote(note: string | null | undefined): FixNoteClass {
  if (note === null || note === undefined || note.trim() === '') return { kind: 'other', note: null }
  const text = note.trim()
  const story = STORY_WAIT.exec(text)
  if (story !== null) return { kind: 'story-wait', story: story[1]!, state: story[2]!, ...(story[3] === undefined ? {} : { reason: story[3] }) }
  const spent = SPENT.exec(text)
  if (spent !== null) return { kind: 'spent', runs: Number(spent[1]), ...(spent[2] === undefined || spent[3] === undefined ? {} : { retry: { branch: spent[2], base: spent[3] } }) }
  if (NO_PUSH.test(text)) return { kind: 'no-push', note: text }
  if (ATTEMPTS_SPENT.test(text)) return { kind: 'attempts-spent', note: text }
  if (LAUNCH_FAULT.test(text)) return { kind: 'launch-fault', note: text }
  if (text === RELAUNCH_LOST_NOTE || text === REVIEW_RELAUNCH_LOST_NOTE) return { kind: 'relaunch-lost', note: text }
  if (text === AUTH_END_NOTE) return { kind: 'auth' }
  const quota = QUOTA_END.exec(text)
  if (quota !== null) return { kind: 'quota', provider: quota[1]!, ...(quota[2] === undefined ? {} : { resetAt: quota[2] }) }
  if (text === HYGIENE_FIX_NOTE) return { kind: 'hygiene-one-fix' }
  const james = ASKED_JAMES.exec(text)
  if (james !== null) return { kind: 'asked-james', text: james[1]! }
  const person = ASKED_PERSON.exec(text)
  if (person !== null) return { kind: 'asked-person', text: person[1]! }
  const merge = WAITS_ON_MERGE.exec(text)
  if (merge !== null) return { kind: 'waits-on-pr', ref: /#\d+/.exec(merge[1]!)?.[0] ?? null }
  if (STACKED.test(text)) return { kind: 'waits-on-pr', ref: null }
  const prLabel = PR_LABEL.exec(text)
  if (prLabel !== null && BLOCKING_LABELS.includes(prLabel[2]!)) return { kind: 'pr-label', pr: prLabel[1]!, label: prLabel[2]! }
  const rewrite = DONE_WHEN_REWRITE.exec(text)
  if (rewrite !== null) return { kind: 'done-when-rewrite', subject: rewrite[1]! }
  const held = MERGE_HELD.exec(text)
  if (held !== null) return { kind: 'merge-held', holds: held[1]! }
  if (BRIDGE_WAIT.test(text)) return { kind: 'bridge-wait', wait: text }
  const process = PROCESS_WAIT.exec(text)
  if (process !== null) return { kind: 'process-wait', who: process[1]!, checks: process[2]!.split(', ') }
  return { kind: 'other', note: text }
}

/** The `its hour budget ran out (196.5 of 72 hours)` clause of a story's `**Parked:**` comment (`parkComment` in src/budget/story-budget.ts); null when the parked text is not a budget park. */
export function budgetParkReason(parked: string): string | null {
  return /stopped spending on this story: (its \w+ budget ran out \([^)]*\))/.exec(parked)?.[1] ?? null
}

/** The merge hold the Fix asked the owner to press while the PR is red (`WAITING ON james: press Merge on PR #40 (merge hold: ...)`). */
const MERGE_ASK = /\bmerge\b/i

const RED_OPTIONS: Partial<Record<ActionOp, { label: string; outcome: string }>> = {
  'open-pr': { label: 'Open PR', outcome: 'open the PR on GitHub, where its label can be cleared' },
  fix: { label: 'Fix again', outcome: 'a new Fix thread works on what blocks this PR' },
  'close-pr': { label: 'Close PR', outcome: 'the PR closes unmerged, and its change does not land' },
  'open-issue': { label: 'Open story', outcome: 'open the story this PR closes on GitHub' },
}

/** docketship#3791: a plain sentence for why the Fix did not start. The raw note carries paths and error text, so an unknown note gets the generic sentence. */
function launchFaultCause(note: string): string {
  if (/^checks rerun failed to start/.test(note)) return "the rerun of the PR's checks did not start"
  if (/^Fix thread is not listed in T3/.test(note)) return 'T3 does not list the Fix thread'
  if (/workspace folder no longer exists/.test(note)) return "the thread's workspace folder is gone"
  if (/could not authenticate/i.test(note)) return 'Claude could not sign in'
  return 'the Fix thread failed to launch for a reason the hub does not know'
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
      const budget = cls.reason !== undefined && /budget/.test(cls.reason)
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
        question: `Fix could not start: ${launchFaultCause(cls.note)}`,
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
