// #1133: the pure `pull_request`/`check_run`/`check_suite` reducers. Same contract as `reduce.ts`: input is the
// mirror's open PRs and one event, output is the next list and what changed. No I/O, no clock, no picker types.
import { z } from 'zod'
import { isFailedConclusion } from '../core/checks.js'
import type { MirrorPr, WebhookEvent } from './types.js'

const LabelSchema = z.object({ name: z.string(), color: z.string().optional() })

const PullRequestSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean().nullish(),
  merged: z.boolean().nullish(),
  head: z.object({ sha: z.string(), ref: z.string() }),
  base: z.object({ ref: z.string() }),
  updated_at: z.string(),
  labels: z.array(LabelSchema).nullish(),
  body: z.string().nullish(),
})
const PullRequestPayloadSchema = z.object({ action: z.string().optional(), pull_request: PullRequestSchema })

// A check run and a check suite carry the same three fields the mirror needs, so one schema serves both.
const CheckSchema = z.object({
  head_sha: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  completed_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  pull_requests: z.array(z.object({ number: z.number().int() })).nullish(),
})
const CheckPayloadSchema = z.object({
  action: z.string().optional(),
  check_run: CheckSchema.optional(),
  check_suite: CheckSchema.optional(),
})

// #2200: a commit status carries the SHA it ran on and one of four states; it names no PR.
const StatusPayloadSchema = z.object({
  sha: z.string(),
  context: z.string().optional(),
  state: z.enum(['pending', 'success', 'failure', 'error']),
  updated_at: z.string().nullish(),
  created_at: z.string().nullish(),
})

/** The fields of one `check_run`/`check_suite`/`status` delivery that settle a branch head: the SHA it ran on and its run state. */
interface CheckDelivery {
  headSha: string
  status: string | null | undefined
  conclusion: string | null | undefined
  /** docketship#3477: when GitHub says the delivery's check or status last changed; absent when the payload carries no time. */
  at?: string
}

/** The check a `check_run`/`check_suite`/`status` event names, or null for another event or a malformed patch. */
function checkDeliveryOf(event: WebhookEvent): CheckDelivery | null {
  if (event.event === 'status') {
    // #2200: a pending status is a running check; `failure` and `error` are failed runs; `success` is a finished one that did not fail.
    const status = StatusPayloadSchema.safeParse(event.payload)
    if (!status.success) return null
    const { sha, state } = status.data
    const at = status.data.updated_at ?? status.data.created_at
    const time = at == null ? {} : { at }
    return state === 'pending' ? { headSha: sha, status: 'in_progress', conclusion: null, ...time } : { headSha: sha, status: 'completed', conclusion: state, ...time }
  }
  if (event.event !== 'check_run' && event.event !== 'check_suite') return null
  const parsed = CheckPayloadSchema.safeParse(event.payload)
  if (!parsed.success) return null
  const check = parsed.data.check_run ?? parsed.data.check_suite
  if (check === undefined) return null
  const at = ('completed_at' in check ? check.completed_at : undefined) ?? check.updated_at
  return { headSha: check.head_sha, status: check.status, conclusion: check.conclusion, ...(at == null ? {} : { at }) }
}

/** docketship#3477: `pr` with `ext.checksAt` moved to the delivery's time when that is newer. A PR with no `ext` has no full read to amend, so it stays as is. */
function withChecksAt(pr: MirrorPr, check: CheckDelivery): MirrorPr {
  if (pr.ext === undefined || check.at === undefined || Number.isNaN(Date.parse(check.at))) return pr
  const held = typeof pr.ext.checksAt === 'string' ? Date.parse(pr.ext.checksAt) : Number.NaN
  return Number.isNaN(held) || Date.parse(check.at) > held ? { ...pr, ext: { ...pr.ext, checksAt: check.at } } : pr
}

/**
 * #1993: a branch head's checks after one run's delivery. One run cannot prove the head's other runs passed, so a
 * finished run that did not fail keeps the held value; a failed run or a running one is certain.
 */
function branchChecksAfter<T extends string>(held: T, check: CheckDelivery): T | 'failure' | 'pending' {
  if (check.status === 'queued' || check.status === 'in_progress' || check.conclusion === null || check.conclusion === undefined) return 'pending'
  return isFailedConclusion(check.conclusion) ? 'failure' : held
}

/**
 * docketship#4935: how the reducers below find the held PR an event changes: the number the payload names first, then the head SHA. The caller loads that one PR
 * in place of the repo's whole set. Both are absent for a malformed payload, which the reducer answers with null.
 */
export function prLookupOfEvent(event: WebhookEvent): { number?: number; headSha?: string } {
  if (event.event === 'pull_request') {
    const parsed = PullRequestPayloadSchema.safeParse(event.payload)
    return parsed.success ? { number: parsed.data.pull_request.number } : {}
  }
  const delivery = checkDeliveryOf(event)
  if (delivery === null) return {}
  const parsed = CheckPayloadSchema.safeParse(event.payload)
  const number = event.event === 'status' || !parsed.success ? undefined : (parsed.data.check_run ?? parsed.data.check_suite)?.pull_requests?.[0]?.number
  return { headSha: delivery.headSha, ...(number === undefined ? {} : { number }) }
}

export interface PrReduction {
  prs: MirrorPr[]
  changed: number[]
  removed: number[]
  /** True when the payload cannot settle the mirror on its own, so the consumer should read GitHub once. */
  needsBackfill: boolean
}

/** The actions that only rewrite the held PR in place; `synchronize` and `opened`/`closed` have their own rules. */
const UPDATE_ACTIONS = new Set(['edited', 'reopened', 'ready_for_review', 'labeled', 'unlabeled'])

const byNumber = (a: MirrorPr, b: MirrorPr): number => a.number - b.number

/** The reduction that writes nothing, for an event that applies but settles nothing (or one the mirror cannot place). */
function noChange(prs: readonly MirrorPr[], needsBackfill: boolean): PrReduction {
  return { prs: [...prs], changed: [], removed: [], needsBackfill }
}

/**
 * The aggregate the picker shows for one check. `status` wins while a check is still running (or has no conclusion
 * yet); otherwise the conclusion maps onto the one field the mirror holds. A conclusion GitHub adds later
 * cannot be trusted as a pass, so it holds as pending.
 */
function checksFrom(status: string | null | undefined, conclusion: string | null | undefined): MirrorPr['checks'] {
  if (status === 'queued' || status === 'in_progress' || conclusion === null || conclusion === undefined) return 'pending'
  if (isFailedConclusion(conclusion)) return 'failure'
  switch (conclusion) {
    case 'success':
      return 'success'
    case 'neutral':
    case 'skipped':
      return 'neutral'
    default:
      return 'pending'
  }
}

/** The mirror PR one payload describes. `checks` is supplied because an edit keeps the held aggregate while a new
 *  head SHA invalidates it. */
function fromPullRequest(raw: z.infer<typeof PullRequestSchema>, checks: MirrorPr['checks']): MirrorPr {
  return {
    number: raw.number,
    title: raw.title,
    state: raw.merged === true ? 'merged' : raw.state,
    draft: raw.draft ?? false,
    headSha: raw.head.sha,
    headRef: raw.head.ref,
    baseRef: raw.base.ref,
    updatedAt: raw.updated_at,
    labels: raw.labels ?? [],
    checks,
    ...(raw.body == null ? {} : { body: raw.body }),
  }
}

/** docketship#426: `pr` with `ext.lastPushAt` set to the delivery's `updated_at`, which a push moves. A PR with no `ext` has no full read to amend, so it stays as is. */
function withLastPushAt(pr: MirrorPr, at: string): MirrorPr {
  return pr.ext === undefined || Number.isNaN(Date.parse(at)) ? pr : { ...pr, ext: { ...pr.ext, lastPushAt: at } }
}

/** #1180: the rebuilt PR keeps the consumer's own fields from the held one. */
const withExt = (pr: MirrorPr, held: MirrorPr): MirrorPr => (held.ext === undefined ? pr : { ...pr, ext: held.ext })

/**
 * Applies one `pull_request` event to `prs`, which needs to hold only the PR `prLookupOfEvent` names. Null means the reducer cannot settle it from this payload alone (a malformed
 * patch, an action it does not model, or an update to a PR the mirror does not hold), and the caller should read.
 */
export function applyPullRequestEvent(prs: readonly MirrorPr[], event: WebhookEvent): PrReduction | null {
  if (event.event !== 'pull_request') return null
  const parsed = PullRequestPayloadSchema.safeParse(event.payload)
  if (!parsed.success) return null
  const { action, pull_request: raw } = parsed.data
  const existing = prs.find((pr) => pr.number === raw.number)

  if (action === 'opened') {
    // A duplicate races the open; let the caller read once rather than guess.
    if (existing !== undefined) return null
    // #2201: the payload settles every field `MirrorPr` holds (checks start `unknown`, as for a read of a fresh head), so a new PR
    // needs no backfill. The consumer's own fields (files, mergeable, review) come from its adapter, not from a read.
    const pr = fromPullRequest(raw, 'unknown')
    return { prs: [...prs, pr].sort(byNumber), changed: [pr.number], removed: [], needsBackfill: false }
  }
  if (action === 'closed') {
    // The mirror holds open PRs only, so a merge and a plain close both drop it.
    if (existing === undefined) return noChange(prs, false)
    return { prs: prs.filter((pr) => pr.number !== raw.number), changed: [], removed: [raw.number], needsBackfill: false }
  }
  if (action === 'synchronize') {
    if (existing === undefined) return null
    // The old results belong to the old SHA, so the new one starts unknown-until-pending rather than a stale pass.
    const pr = withLastPushAt(withExt(fromPullRequest(raw, 'pending'), existing), raw.updated_at)
    return {
      prs: prs.map((held) => (held.number === pr.number ? pr : held)),
      changed: [pr.number],
      removed: [],
      needsBackfill: false,
    }
  }
  if (action === undefined || !UPDATE_ACTIONS.has(action)) return null
  // An update to a PR the mirror does not hold cannot be applied in place.
  if (existing === undefined) return null
  const next = withExt(fromPullRequest(raw, existing.checks), existing)
  const pr: MirrorPr = action === 'ready_for_review' ? { ...next, draft: false } : next
  return {
    prs: prs.map((held) => (held.number === pr.number ? pr : held)),
    changed: [pr.number],
    removed: [],
    needsBackfill: false,
  }
}

/**
 * Applies one `check_run`/`check_suite`/`status` event. The check names its PR by number when GitHub supplies it, otherwise by
 * head SHA. A check the mirror cannot place writes nothing and asks the caller to read.
 */
export function applyCheckEvent(prs: readonly MirrorPr[], event: WebhookEvent): PrReduction | null {
  if (event.event === 'status') {
    // #2200: a status names a SHA only. One context cannot prove the head's other checks passed, so a green one keeps the held value.
    const check = checkDeliveryOf(event)
    if (check === null) return null
    const match = prs.find((pr) => pr.headSha === check.headSha)
    if (match === undefined) return noChange(prs, true)
    const pr: MirrorPr = withChecksAt({ ...match, checks: branchChecksAfter(match.checks, check) }, check)
    // docketship#4559: a finished status that did not fail leaves a PR held pending as it was, and no later delivery is owed, so the consumer reads the PR.
    return { prs: prs.map((held) => (held.number === pr.number ? pr : held)), changed: [pr.number], removed: [], needsBackfill: check.status === 'completed' && pr.checks === 'pending' } // mirror reducer on webhook state, not a head read
  }
  if (event.event !== 'check_run' && event.event !== 'check_suite') return null
  const parsed = CheckPayloadSchema.safeParse(event.payload)
  if (!parsed.success) return null
  const check = parsed.data.check_run ?? parsed.data.check_suite
  if (check === undefined) return null

  const number = check.pull_requests?.[0]?.number
  const match =
    (number === undefined ? undefined : prs.find((pr) => pr.number === number)) ??
    prs.find((pr) => pr.headSha === check.head_sha)
  // An unknown PR or SHA: the mirror cannot tell whether a held PR is affected, so it lets the caller read.
  if (match === undefined) return noChange(prs, true)

  const next = checksFrom(check.status, check.conclusion)
  // docketship#4552: a finished run that did not fail ('success', 'neutral' or 'skipped') cannot prove the head's other runs passed: a short workflow that each edit or label reruns finishes green while
  // `test-app` still runs. The held value stays and the consumer reads the PR once, which counts every run. A held `success` stays `success`: a run that finishes without failing cannot undo it.
  const unproven = next === 'success' || next === 'neutral'
  const patched: MirrorPr = unproven ? match : { ...match, checks: next }
  const delivery = checkDeliveryOf(event)
  const pr = delivery === null ? patched : withChecksAt(patched, delivery)
  return {
    prs: prs.map((held) => (held.number === pr.number ? pr : held)),
    changed: [pr.number],
    removed: [],
    // docketship#4280: a cancelled run is what a newer run of the same check leaves behind, and its delivery can land after that run's success. One delivery cannot tell, so the consumer reads
    // the PR, and the read keeps only the newest run of each check name (`collapseContexts`).
    needsBackfill: check.conclusion === 'cancelled' || (unproven && match.checks !== 'success'), // mirror reducer on webhook state, not a head read
  }
}