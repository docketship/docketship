// docketship#3461: a brief option that means a picker action presses that action. Pure: an option and the verbs its row offers in, its binding out.
/** The verbs a brief option can press, with the label `decision.ts` shows for each and the note a press leaves. */
const VERBS = {
  'mark-reviewed': { label: 'Mark reviewed', note: 'Marked reviewed' },
  merge: { label: 'Merge', note: 'Merged' },
  'close-pr': { label: 'Close PR', note: 'Closed the PR' },
  close: { label: 'Close', note: 'Closed' },
  approve: { label: 'Approve', note: 'Approved' },
  activate: { label: 'Activate', note: 'Activated' },
  resume: { label: 'Resume', note: 'Resumed' },
} as const satisfies Record<string, { label: string; note: string }>
type BindableVerb = keyof typeof VERBS
const isVerb = (op: string): op is BindableVerb => Object.hasOwn(VERBS, op)

/** The verbs a card of each row kind can press, as the brief contract lists them to the thread. */
export const BINDABLE_VERBS_BY_KIND: Record<'pr' | 'issue', BindableVerb[]> = {
  pr: ['mark-reviewed', 'merge', 'close-pr'],
  issue: ['close', 'approve'],
}
/** `on a PR card `a`, `b` or `c`; on an issue card `d` or `e``, for the contract's Options line. */
export const bindableVerbsLine = (): string => {
  const list = (verbs: BindableVerb[]): string => verbs.map((v) => `\`${v}\``).join(', ').replace(/, ([^,]*)$/, ' or $1')
  return `on a PR card ${list(BINDABLE_VERBS_BY_KIND.pr)}; on an issue card ${list(BINDABLE_VERBS_BY_KIND.issue)}`
}
/** The values an option's `op` takes in a brief: a bindable verb, or `reply` (send the text to the thread, the default). */
export const OPTION_OPS = [...Object.keys(VERBS), 'reply'] as [BindableVerb, ...BindableVerb[], 'reply']

/** The note a press of `op` leaves on the card, or null for an op that is not a bindable verb. */
export const verbNote = (op: string): string | null => (isVerb(op) ? VERBS[op].note : null)

export type OptionBinding = { kind: 'text' } | { kind: 'verb'; op: BindableVerb; note: string; disabled?: string }
/** A verb the row offers now, with the reason its own check disables it (CI not green at the head). */
export interface OfferedVerb { op: string; disabled?: string }

/** Lowercase words, without the brief contract's `(Recommended)` suffix. */
const norm = (t: string): string => t.replace(/\(recommended\)\s*$/i, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
const verbNamedBy = (label: string): BindableVerb | null => (Object.keys(VERBS) as BindableVerb[]).find((v) => norm(VERBS[v].label) === norm(label)) ?? null

/** Owner-step phrases a brief option or a reply says for a verb only the owner can press. Exact phrases after `norm`, so "Ready, mark reviewed" stays free text. */
const OWNER_STEP_PHRASES: Readonly<Record<string, BindableVerb>> = {
  ready: 'mark-reviewed', 'ready for review': 'mark-reviewed', 'mark reviewed': 'mark-reviewed', 'mark as reviewed': 'mark-reviewed', reviewed: 'mark-reviewed',
  approve: 'approve', approved: 'approve', 'approve it': 'approve',
  activate: 'activate', 'activate it': 'activate',
  resume: 'resume',
  merge: 'merge', 'merge it': 'merge',
  'close pr': 'close-pr', 'close the pr': 'close-pr', 'close it': 'close',
}
/** docketship#208: "Close the story as done by the merged PR" and its shorter forms name the issue; the closing clause is `as done`/`as completed`, optionally `by the merged PR`. Anything longer ("Close after fixing...") stays text. */
const CLOSE_STORY = /^close (?:the )?(?:story|issue)(?: \d+)?(?: as (?:done|completed)(?: by (?:the )?merged pr(?: \d+)?)?)?$/
const APPROVE_STORY = /^approve (?:the )?(?:story|issue)(?: \d+)?$/
/** The verb an owner-step phrase names (docketship: 114 of 122 options sent such a phrase to a thread that cannot press it), or null for any other text. */
export const ownerStepVerb = (text: string): BindableVerb | null => {
  const phrase = norm(text)
  return OWNER_STEP_PHRASES[phrase] ?? (CLOSE_STORY.test(phrase) ? 'close' : APPROVE_STORY.test(phrase) ? 'approve' : null)
}

/**
 * acme/widgets#1186: a PR row offers Merge and no Mark reviewed once the review is recorded at its head (or no hold needs one). A mark-reviewed option there is
 * done: it shows disabled and points at Merge. As text it reached a thread that cannot merge, which ended waiting on the owner again, and the card came back.
 */
function reviewedAlready(op: BindableVerb, offered: readonly OfferedVerb[]): OptionBinding | null {
  if (op !== 'mark-reviewed' || !offered.some((o) => o.op === 'merge')) return null
  return { kind: 'verb', op, note: VERBS[op].note, disabled: 'Already reviewed at this head; press Merge' }
}

/**
 * An explicit `op` binds to that verb when the row offers it, disabled with the verb's own reason when its check fails. A verb the row does not offer now sends the text, so the
 * thread can act on it (owner, 2026-11-14: a disabled "Close the epic" on a row with no close did nothing when pressed).
 * With no `op`, a label that names a verb's label word for word, or an owner-step phrase (`ownerStepVerb`), binds only when the row offers the verb. `reply`, no `op` and every other label send the text.
 */
export function bindOption(option: { label: string; op?: string | undefined }, offered: readonly OfferedVerb[]): OptionBinding {
  if (option.op !== undefined) {
    if (!isVerb(option.op)) return { kind: 'text' }
    const found = offered.find((o) => o.op === option.op)
    if (found === undefined) return reviewedAlready(option.op, offered) ?? { kind: 'text' }
    return { kind: 'verb', op: option.op, note: VERBS[option.op].note, ...(found.disabled === undefined ? {} : { disabled: found.disabled }) }
  }
  const named = verbNamedBy(option.label) ?? ownerStepVerb(option.label)
  const found = named === null ? undefined : offered.find((o) => o.op === named)
  if (named !== null && found === undefined) return reviewedAlready(named, offered) ?? { kind: 'text' }
  if (named === null || found === undefined) return { kind: 'text' }
  return { kind: 'verb', op: named, note: VERBS[named].note, ...(found.disabled === undefined ? {} : { disabled: found.disabled }) }
}
