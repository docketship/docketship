import { z } from 'zod'
import { FIX_NOTE_CLOSE, FIX_NOTE_OPEN } from './fix-note-text.ts'

// REGEX-262: why a red PR row's Fix is not running, as a typed payload. The writers (`fixSkipNotes` in src/launch/autostart.ts, `fixEndings` in src/launch/fix-ending.ts) end the note's display text with the marker:
// story #652 held <!-- docketship:fix-note {"kind":"story-wait","story":"#652","state":"held"} -->
// `classifyFixNote` (src/core/red-card.ts) reads the marker first and the old prose notes (src/core/legacy-fix-note.ts) only when the note carries none.

/** Why a Fix launch did not start: the `checks rerun failed to start` note, T3 not listing the thread, a gone workspace folder, a Claude sign-in error, or a fault the hub does not name. */
export const FixFaultCauseSchema = z.enum(['rerun-not-started', 'not-listed', 'workspace-gone', 'auth', 'unknown'])
export type FixFaultCause = z.infer<typeof FixFaultCauseSchema>

export const FixNotePayloadSchema = z.discriminatedUnion('kind', [
  /** The closing story waits on a person or a blocker (`story #652 held`); `reason` is why it is parked, from its `**Parked:**` comment. */
  z.object({ kind: z.literal('story-wait'), story: z.string().min(1), state: z.string().min(1), reason: z.string().min(1).optional() }),
  /** The Fix ran its cap; `retry` names the base branch that must move past `base` for one more Fix. */
  z.object({ kind: z.literal('spent'), runs: z.number().int().min(0), retry: z.object({ branch: z.string().min(1), base: z.string().min(1) }).optional() }),
  /** The last automatic Fix attempt ended with no push. */
  z.object({ kind: z.literal('no-push'), note: z.string() }),
  /** The first, retry and escalated Fix all ended with no push. */
  z.object({ kind: z.literal('attempts-spent'), note: z.string() }),
  /** The Fix never started. */
  z.object({ kind: z.literal('launch-fault'), note: z.string(), cause: FixFaultCauseSchema }),
  /** The Fix (or a Review launch) and its one relaunch both read not-listed. */
  z.object({ kind: z.literal('relaunch-lost'), note: z.string(), cause: FixFaultCauseSchema }),
  /** The row's last thread ended `errored` on a provider quota message. */
  z.object({ kind: z.literal('quota'), provider: z.string().min(1), resetAt: z.string().min(1).optional() }),
  /** The row's last thread ended `errored` on a Claude authentication error. */
  z.object({ kind: z.literal('auth') }),
  /** The Fix ended `WAITING ON james`. */
  z.object({ kind: z.literal('asked-james'), text: z.string() }),
  /** The Fix ended `WAITING ON person`. */
  z.object({ kind: z.literal('asked-person'), text: z.string() }),
  /** Another PR must merge first; `ref` is `#N`, or null when the note names none. */
  z.object({ kind: z.literal('waits-on-pr'), ref: z.string().min(1).nullable() }),
  /** The PR's own blocking label holds its Fix. */
  z.object({ kind: z.literal('pr-label'), pr: z.string().min(1), label: z.string().min(1) }),
  /** The Fix waits only on the bridge's caps; `wait` is the wording the card shows. */
  z.object({ kind: z.literal('bridge-wait'), wait: z.string().min(1) }),
  /** Every failing check waits on `who`. */
  z.object({ kind: z.literal('process-wait'), who: z.string().min(1), checks: z.array(z.string().min(1)).min(1) }),
  /** The only failing check is a `docketship/done-when` whose items are all unrunnable; `subject` is `story #N` or `PR #N`. */
  z.object({ kind: z.literal('done-when-rewrite'), subject: z.string().min(1) }),
  /** The one automatic Fix of a head red on `hygiene` alone ended with the head still red. */
  z.object({ kind: z.literal('hygiene-one-fix') }),
  /** A merge hold keeps the PR for its owner; `holds` is the hold list as the note words it. */
  z.object({ kind: z.literal('merge-held'), holds: z.string().min(1) }),
  /** docketship#342: the PR opened less than FIX_NEW_PR_WAIT_MS ago, so the hub launches no Fix on it yet. */
  z.object({ kind: z.literal('new-pr-wait') }),
])
export type FixNotePayload = z.infer<typeof FixNotePayloadSchema>

/** The note for `text` (what a person reads) that carries `payload`. */
export const fixNote = (text: string, payload: FixNotePayload): string => `${text}${FIX_NOTE_OPEN}${JSON.stringify(payload)}${FIX_NOTE_CLOSE}`

/** The payload a note carries; null for a note with no marker, no JSON, or a payload that fails the schema. */
export function payloadFromFixNote(note: string): FixNotePayload | null {
  const at = note.lastIndexOf(FIX_NOTE_OPEN)
  if (at < 0 || !note.endsWith(FIX_NOTE_CLOSE)) return null
  try {
    const parsed = FixNotePayloadSchema.safeParse(JSON.parse(note.slice(at + FIX_NOTE_OPEN.length, -FIX_NOTE_CLOSE.length)))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
