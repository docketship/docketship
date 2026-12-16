import { z } from 'zod'

// REGEX-243: what a thread waits for, as a typed payload. A thread ends its message with the marker on its own line:
// <!-- docketship:waiting-on {"kind":"person","login":"ana","text":"review the diff"} -->
// The classifier reads the marker first and the legacy `WAITING ON <KIND>` lines (src/core/legacy-waiting-on.ts) only when the last such line is no marker.

const PrSchema = z.object({ repo: z.string(), number: z.number().int().min(1), url: z.string() })

export const WaitingOnPayloadSchema = z.discriminatedUnion('kind', [
  /** The thread waits for the checks of a PR; `pr` is the PR `what` names, with an empty repo when `what` names only a number. */
  z.object({ kind: z.literal('checks'), what: z.string().min(1), pr: PrSchema.nullable() }),
  /** The thread waits for an issue or PR (`owner/repo#12` or `#12`) to close or merge. */
  z.object({ kind: z.literal('merge'), ref: z.string().min(1), text: z.string() }),
  /** The thread waits for the owner to answer `question`. */
  z.object({ kind: z.literal('owner'), question: z.string().min(1) }),
  /** The thread waits for the GitHub login `login`. */
  z.object({ kind: z.literal('person'), login: z.string().min(1), text: z.string().min(1) }),
  /** The thread waits until `date` (an ISO date or date-time). */
  z.object({ kind: z.literal('until'), date: z.union([z.iso.date(), z.iso.datetime({ offset: true, local: true })]), text: z.string().min(1) }),
  /** The thread waits for the stories of its epic. */
  z.object({ kind: z.literal('children') }),
])
export type WaitingOnPayload = z.infer<typeof WaitingOnPayloadSchema>

const TAG = 'docketship:waiting-on'

/** The marker line a thread ends its message with for `payload`. */
export const waitingOnMarker = (payload: WaitingOnPayload): string => `<!-- ${TAG} ${JSON.stringify(payload)} -->`

/** Whether the line starts as a waiting-on marker, valid or not. A marker that fails its schema is a wait of nothing; the legacy reader never sees it. */
export function isWaitingOnMarker(line: string): boolean {
  const text = line.trim()
  return text.startsWith('<!--') && text.slice(4).trimStart().startsWith(TAG)
}

/** The payload a marker line carries; null for a line that is no marker, has no JSON, or fails the schema. */
export function payloadFromMarker(line: string): WaitingOnPayload | null {
  const text = line.trim()
  if (!isWaitingOnMarker(text) || !text.endsWith('-->')) return null
  const body = text.slice(4, -3).trim().slice(TAG.length)
  try {
    const parsed = WaitingOnPayloadSchema.safeParse(JSON.parse(body))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
