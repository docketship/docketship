// docketship#3490: the words a hold and a spent merge use for who set them, when, and how many tries the hub spent. Pure.
import type { MergeRefusalStamp } from './model.js'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/** `2026-11-13T03:00:00Z` reads `13 Nov` (the UTC day). An unparseable instant reads as itself. */
function dayOf(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  const month = m === null ? undefined : MONTHS[Number(m[2]) - 1]
  return m === null || month === undefined ? iso : `${Number(m[3])} ${month}`
}

/** `by james since 13 Nov`; `since 13 Nov` when the actor is a deleted account; empty when the read carried no label event. */
export function heldSince(by: string | null | undefined, at: string | undefined): string {
  if (at === undefined) return ''
  return by === null || by === undefined ? `since ${dayOf(at)}` : `by ${by} since ${dayOf(at)}`
}

/** docketship#424: `Reply from @reviewer-a on 1 Dec`, the label of a held row whose gate reviewer has commented since the hold. */
export function replyFrom(by: string, at: string): string {
  return `Reply from @${by} on ${dayOf(at)}`
}

/** `3 tries at 2d0155c`: the attempts the hub spent and the short head sha they ran at. */
export function triesAt(refusal: MergeRefusalStamp): string {
  return `${refusal.tries} ${refusal.tries === 1 ? 'try' : 'tries'} at ${refusal.sha.slice(0, 7)}`
}
