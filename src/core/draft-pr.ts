// docketship#426: what a draft PR row says about its author and age, and when it asks the owner. Pure: `now` is an argument and the owner comes from `currentOwner`.
import type { PrFacts, PrSnapshot, RepoPolicy } from './model.ts'
import { currentOwner } from './owner.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/** A draft a reviewer or other non-owner opened moves to Needs you once its last push is this old. A starting value the owner can change at approval. */
const STALE_DRAFT_MS = 7 * DAY_MS

type DraftFacts = Extract<PrFacts, { kind: 'draft' }>

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** The last push. Null when the read carried none: the PR's opening is no stand-in, since a push after it would read as idle time that did not pass. */
function idleSince(pr: Pick<PrSnapshot, 'lastPushAt'>): number | null {
  const ms = pr.lastPushAt === undefined ? Number.NaN : Date.parse(pr.lastPushAt)
  return Number.isFinite(ms) ? ms : null
}

/**
 * A draft's author and whole idle days, and `stale` when someone other than the owner or the App opened it and its last push is 7 days old or older.
 * A login in an `approvals` gate's `reviewers` counts as foreign; the owner never does, and an App author (a bot outside `reviewers`) never does.
 */
export function draftFacts(pr: Pick<PrSnapshot, 'author' | 'authorIsBot' | 'lastPushAt'>, policy: Pick<RepoPolicy, 'approvals'>, now: Date): DraftFacts {
  const by = typeof pr.author === 'string' && pr.author !== '' ? pr.author : undefined
  const since = idleSince(pr)
  const idleMs = since === null ? null : Math.max(0, now.getTime() - since)
  const reviewer = by !== undefined && (policy.approvals ?? []).some((gate) => gate.reviewers.some((login) => sameLogin(login, by)))
  const foreign = by !== undefined && !sameLogin(by, currentOwner().login) && (reviewer || pr.authorIsBot !== true)
  return {
    kind: 'draft',
    ...(by === undefined ? {} : { by }),
    ...(idleMs === null ? {} : { days: Math.floor(idleMs / DAY_MS) }),
    ...(foreign && idleMs !== null && idleMs >= STALE_DRAFT_MS ? { stale: true as const } : {}),
  }
}

/** The instant a draft row's whole-day count next changes, which is also when a foreign draft crosses 7 days. Null for a draft with no readable idle time. */
export function draftNextDayAt(pr: Pick<PrSnapshot, 'lastPushAt'>, now: Date): number | null {
  const since = idleSince(pr)
  if (since === null) return null
  return since + (Math.floor(Math.max(0, now.getTime() - since) / DAY_MS) + 1) * DAY_MS
}
