// The PR machine as one ordered row list (docs/architecture/state-machines.md section 3; reqts/inbox-6-pr-states.md; src/core/facts.ts prFacts).
// A PR's state is derived from its facts each time, so a row is a guard over the facts plus the state it declares. prState walks the rows in order and the
// first match wins. The Mermaid diagram renders from these same rows. Pure: no I/O, `now` is an argument, and the only import from src/ is a type.
import type { IssueFacts, MergeRefusalStamp, PrFacts, PrSnapshot, RepoPolicy } from '../../../src/core/model.ts'
import { evaluateApprovals } from '../../../src/core/approvals.ts'
import { draftFacts } from '../../../src/core/draft-pr.ts'
import type { TriggerKind } from './story-rows.ts'

export const PR_STATES = ['ClosingClosed', 'Draft', 'Red', 'Checking', 'Mergeable', 'NeedsReview', 'Auto'] as const

export type PrStateName = (typeof PR_STATES)[number]

/** docketship#1459: how long a commit status may stay PENDING, with no check run beside it, before the PR reads red instead of `checking`. packages/core keeps its own copy. */
export const STALE_PENDING_STATUS_MS = 60 * 60 * 1000

export interface PrFactsInput {
  pr: PrSnapshot;
  /** The issues this PR closes, as the read returned them; a closing issue missing from the snapshot is absent. */
  closedIssues: IssueFacts[];
  policy: RepoPolicy;
  /** docketship#1146: the reason a terminal merge refusal recorded for this head sha; reads as one more hold. */
  mergeRefusal?: string | null;
  /** docketship#3490: the head sha and the merge attempts behind `mergeRefusal`; carried on a `needs-review` PR. */
  refusal?: MergeRefusalStamp | null;
  /** docketship#1605: the number of the open PR whose head branch is this PR's base, carried on a red PR. */
  stackedOn?: number | null;
  /** docketship#3983: a `heal:queue-ejected` record names this head sha; the PR reads red. */
  queueEjected?: boolean;
  /** docketship#4085: a `heal:batch-failed` record names this head sha; the PR reads red. */
  batchFailed?: boolean;
  /** docketship#4082: why the merge lane lands nothing in this repo now (`laneHoldOf`); an `auto` PR carries it as `held`. */
  laneHold?: string | null;
}

export interface PrRow {
  /** Stable name; the diagram and the tests refer to it. */
  id: string;
  trigger: TriggerKind;
  /** The event that usually makes the guard true, in the architecture doc's words. */
  event: string;
  /** The condition on the facts, as the diagram edge label. No colon, semicolon, quote or brace: Mermaid reads them. */
  guard: string;
  /** The state the row declares; the facts `when` returns are the ones `prStateName` maps to it. */
  to: PrStateName;
  when: (facts: PrFactsInput, now: Date) => PrFacts | null;
}

// A body's hygiene summary and URLs are not the author's words (docketship#1685). Private copy of src/core/hold-text.ts.
const SUMMARY_HEADER = /==\s*summary/i
const SUMMARY_RESULT = /^\s*(?:pass|fail|skip|ok)\b/i
const URL = /https?:\/\/[^\s)>"]+/gi

export function holdMatchText(body: string): string {
  const kept: string[] = []
  let inSummary = false
  for (const line of body.split('\n')) {
    if (SUMMARY_HEADER.test(line)) inSummary = true
    else if (inSummary && SUMMARY_RESULT.test(line)) continue
    else {
      inSummary = false
      kept.push(line)
    }
  }
  return kept.join('\n').replace(URL, ' ')
}

// Private copy of the Python `fnmatch` port in src/core/facts.ts.
function fnmatchRegex(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i)
    // docketship#4282: a whole `**/` segment covers zero or more directories.
    if (pattern.startsWith('**/', i) && (i === 0 || pattern.charAt(i - 1) === '/')) {
      out += '(?:[\\s\\S]*/)?'
      i += 2
    } else if (c === '*') out += '[\\s\\S]*'
    else if (c === '?') out += '[\\s\\S]'
    else if (c === '[') {
      let j = i + 1
      if (pattern.charAt(j) === '!') j++
      if (pattern.charAt(j) === ']') j++
      while (j < pattern.length && pattern.charAt(j) !== ']') j++
      if (j >= pattern.length) {
        out += '\\['
      } else {
        let body = pattern.slice(i + 1, j).replace(/\\/g, '\\\\')
        if (body.startsWith('!')) body = `^${body.slice(1)}`
        out += `[${body}]`
        i = j
      }
    } else out += c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

/**
 * docketship#197: each merge-hold glob and `hold` pattern, compiled once. The rows compute matches every glob against every changed file of every PR it scans; compiling one per file spent
 * 678 ms of a 15 s `hub-resource` profile. A pattern that does not compile holds null. Private copy of the one in src/core/facts.ts.
 */
const compiled = new Map<string, RegExp | null>()
function compiledOnce(key: string, build: () => RegExp): RegExp | null {
  let re = compiled.get(key)
  if (re === undefined) {
    try {
      re = build()
    } catch {
      re = null
    }
    compiled.set(key, re)
  }
  return re
}
const holdRegex = (pattern: string): RegExp | null => compiledOnce(`hold\0${pattern}`, () => new RegExp(pattern, 'i'))

function matchesHoldGlob(path: string, pattern: string): boolean {
  return compiledOnce(`glob\0${pattern}`, () => fnmatchRegex(pattern))?.test(path) === true
}

/** docketship#2349: the hold an `ai-review` repo puts on a PR until its findings block clears the repo's standard at the head sha. packages/core keeps its own copy of `reviewOf` (src/core/review-standard.ts). */
function aiReviewHold(pr: PrSnapshot, policy: RepoPolicy): string | null {
  if (policy.afterPr !== 'ai-review') return null
  const block = pr.review ?? null
  if (block === null || pr.headSha === null || block.sha !== pr.headSha || block.procedure.toLowerCase() !== policy.reviewStandard.procedure.toLowerCase()) return 'ai review pending'
  const required = new Set(policy.reviewStandard.required.map((level) => level.toLowerCase()))
  const open = block.findings.filter((finding) => required.has(finding.level.toLowerCase()) && finding.disposition === undefined)
  if (open.length === 0) return null
  return `ai review: ${open.length} finding${open.length === 1 ? '' : 's'} open (${policy.reviewStandard.required.join(', ')})`
}

/**
 * docketship#4081: a PR head's checks under the repo's `checks` tiers. packages/core keeps its own copy of `readyChecks` (src/core/checks.ts): with `ready` set and the head's contexts read, only
 * the contexts named in `ready` count (a failing one reads `failure`, a missing or unfinished one `pending`, else `success`); without `ready`, the contexts, or with an empty rollup, the verdict stands.
 */
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ERROR', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'STALE'])

function readyChecks(pr: PrSnapshot, tiers: RepoPolicy['checks']): PrSnapshot['checks'] {
  const ready = tiers?.ready
  if (ready === undefined || ready.length === 0 || pr.checkContexts === undefined || pr.checks === 'none') return pr.checks // tiered: inside this copy of readyChecks
  const named = new Set(ready)
  const counted = pr.checkContexts.filter((c) => named.has(c.name))
  const failed = counted.some((c) => FAILED_CONCLUSIONS.has((c.state ?? c.conclusion ?? '').toUpperCase()))
  if (failed) return 'failure'
  const unfinished = counted.some((c) => (c.state === null ? c.conclusion === null : c.state === 'PENDING' || c.state === 'EXPECTED'))
  const reported = new Set(counted.map((c) => c.name))
  return unfinished || ready.some((name) => !reported.has(name)) ? 'pending' : 'success'
}

/** docketship#4563: as src/core/checks.ts `withReadyChecks`: with `ready` set and the contexts read, `failingChecks` lists only the failing contexts named in `ready`. */
export function withReadyChecks(pr: PrSnapshot, tiers: RepoPolicy['checks']): PrSnapshot {
  const checks = readyChecks(pr, tiers)
  const ready = tiers?.ready
  if (ready === undefined || ready.length === 0 || pr.checkContexts === undefined || pr.checks === 'none') return checks === pr.checks ? pr : { ...pr, checks } // tiered: inside withReadyChecks
  const named = new Set(ready)
  const failingChecks = pr.failingChecks?.filter((c) => named.has(c.name))
  return checks === pr.checks && failingChecks?.length === pr.failingChecks?.length ? pr : { ...pr, checks, ...(failingChecks === undefined ? {} : { failingChecks }) }
}

/** docketship#4773: as src/core/facts.ts `blockerHolds`. packages/core keeps its own copy, with the hold text of src/core/blocker-hold.ts. */
function blockerHolds(closedIssues: readonly IssueFacts[]): string[] {
  const closes = new Set(closedIssues.map((issue) => `${issue.repo}#${issue.number}`.toLowerCase()))
  const open = closedIssues.flatMap((issue) => issue.blockedBy.filter((b) => b.state === 'open' || b.state === 'unread').map((b) => b.ref))
  const listed = [...new Set(open)].filter((ref) => !closes.has(ref.toLowerCase()))
  const unlisted = closedIssues.filter((issue) => (issue.unlistedBlockers ?? 0) > 0).map((issue) => `an issue GitHub does not list (it blocks ${issue.repo}#${issue.number})`)
  return [...listed, ...unlisted].map((ref) => `blocked by ${ref}`)
}

/** reqts/approvals-policy.md: one hold for each `approvals` gate a PR matches, has not cleared and that blocks the merge. As src/core/facts.ts `approvalMergeHolds`; a repo with no `approvals` never reaches the evaluator. */
function approvalHolds(pr: PrSnapshot, policy: RepoPolicy): string[] {
  const gates = policy.approvals
  if (gates === undefined || gates.length === 0) return []
  // No `waitingSince`, so no nudge is due and the clock argument is not read.
  const verdict = evaluateApprovals(gates, { stage: 'pr', labels: pr.labels, paths: pr.files, approved: pr.reviewDecision === 'APPROVED' }, new Date(0), matchesHoldGlob)
  const holds = verdict.active.filter((a) => a.blocksMerge).map((a) => `awaiting ${a.waitingOn} approval`)
  // A file list GitHub did not finish cannot clear a path gate, as for `merge_hold.hold_paths`.
  if (pr.filesTruncated && gates.some((gate) => gate.paths.length > 0 && gate.blocksMerge)) holds.push('approval gates: file list truncated')
  return holds
}

/** The reasons this PR is held, in the order `prFacts` lists them: the repo's merge policy, then an open blocker of a closing issue. */
function holdsOf(pr: PrSnapshot, policy: RepoPolicy, closedIssues: readonly IssueFacts[]): string[] {
  const holds: string[] = []
  if (pr.labels.includes('needs-review')) holds.push('needs-review label')
  const { hold, holdPaths } = policy.mergeHold
  // Only the first 100 changed files are fetched, so a longer list cannot clear a path hold.
  if (holdPaths.length > 0 && pr.filesTruncated) holds.push('file list truncated')
  for (const glob of holdPaths) {
    if (pr.files.some((file) => matchesHoldGlob(file, glob))) holds.push(`touches ${glob}`)
  }
  const text = [pr.title, holdMatchText(pr.body), pr.headRef].join('\n')
  for (const pattern of hold) {
    const re = holdRegex(pattern)
    // A malformed pattern fails closed; the registry owner fixes the pattern.
    if (re === null) holds.push(`invalid hold pattern: ${pattern}`)
    else if (re.test(text)) holds.push(`hold: ${pattern}`)
  }
  for (const label of policy.mergeHold.labels) {
    if (closedIssues.some((issue) => issue.labels.includes(label))) holds.push(`story label ${label}`)
  }
  holds.push(...approvalHolds(pr, policy))
  if (policy.risk !== 'low') holds.push(`risk ${policy.risk}`)
  // docketship#2349: only a repo that sets a promotion branch holds a promotion. Pipecraft opens its promotion PR from `pipecraft-promote/develop-to-main-<version>`, so the head is not always `develop`.
  if (policy.promotionBranch !== null && pr.baseRef === policy.promotionBranch && (pr.headRef === 'develop' || pr.headRef.startsWith('pipecraft-promote/'))) holds.push(`develop -> ${policy.promotionBranch}`)
  if (pr.checks === 'none' && policy.afterPr !== 'none') holds.push('no CI') // tiered: `pr` came through withReadyChecks
  const review = aiReviewHold(pr, policy)
  if (review !== null) holds.push(review)
  holds.push(...blockerHolds(closedIssues))
  return holds
}

/**
 * The pending commit status that has outlived {@link STALE_PENDING_STATUS_MS}, for a PR whose rollup is pending on it; null otherwise (an unparseable `since` reads as not stale).
 * docketship#393: a `docketship/done-when` status whose description starts `untrusted body` is a done-check refusal, pending on purpose so no Fix thread starts; it never reads stale.
 */
function staleStatusOf(pr: PrSnapshot, now: Date): { name: string; since: string; description?: string } | null {
  if (pr.checks !== 'pending' || pr.pendingStatus === undefined) return null // tiered: `pr` came through withReadyChecks
  if (pr.pendingStatus.name === 'docketship/done-when' && pr.pendingStatus.description?.startsWith('untrusted body') === true) return null
  const since = Date.parse(pr.pendingStatus.since)
  return Number.isNaN(since) || now.getTime() - since <= STALE_PENDING_STATUS_MS ? null : pr.pendingStatus
}

const reviewedHead = ({ pr }: PrFactsInput): boolean => pr.reviewedSha !== null && pr.reviewedSha === pr.headSha

const holdsWithRefusal = ({ pr, policy, closedIssues, mergeRefusal }: PrFactsInput): string[] => {
  const own = holdsOf(pr, policy, closedIssues)
  return mergeRefusal === undefined || mergeRefusal === null ? own : [...own, mergeRefusal]
}

/** The rows in evaluation order. The earlier rows leave only an auto-merging PR with a parseable createdAt, so the last row matches whatever they leave. */
export const PR_ROWS: readonly PrRow[] = [
  {
    id: 'closing-closed', to: 'ClosingClosed', trigger: 'webhook',
    event: 'The last open issue the PR closes is closed',
    guard: 'closes is not empty and the read returned every closing issue and all are closed',
    // docketship#1937: a closing issue missing from the snapshot reads as unknown, so the PR keeps its state.
    when: ({ pr, closedIssues }) => (pr.closes.length > 0 && closedIssues.length === pr.closes.length && closedIssues.every((issue) => issue.state === 'closed') ? { kind: 'closing-closed', closed: closedIssues.map((issue) => ({ ref: `${issue.repo}#${issue.number}`, reason: issue.stateReason, at: issue.closedAt })) } : null),
  },
  {
    id: 'draft', to: 'Draft', trigger: 'webhook',
    event: 'A draft PR opens, or a PR returns to draft',
    guard: 'the PR is a draft',
    when: ({ pr, policy }, now) => (pr.isDraft ? draftFacts(pr, policy, now) : null),
  },
  {
    id: 'red', to: 'Red', trigger: 'webhook',
    event: 'A required check fails, a status stays pending over an hour, the PR conflicts, changes are requested, the merge queue removes the PR, or a bisect of a failed merge batch blames it',
    guard: 'checks failed, or a pending status is over an hour old, or mergeable is CONFLICTING, or the review decision is CHANGES_REQUESTED, or a queue-ejected or batch-failed record names the head sha',
    when: ({ pr, policy, stackedOn, queueEjected, batchFailed }, now) => {
      const why: Array<'checks' | 'stale-status' | 'conflict' | 'changes-requested' | 'queue-ejected' | 'batch-failed'> = []
      // docketship#2349: `afterPr: none` does not wait for CI.
      const waitsForChecks = policy.afterPr !== 'none'
      if (waitsForChecks && pr.checks === 'failure') why.push('checks') // tiered: `pr` came through withReadyChecks
      const staleStatus = waitsForChecks ? staleStatusOf(pr, now) : null
      if (staleStatus !== null) why.push('stale-status')
      if (pr.mergeable === 'CONFLICTING') why.push('conflict')
      if (pr.reviewDecision === 'CHANGES_REQUESTED') why.push('changes-requested')
      // docketship#3983: a `heal:queue-ejected` record at this head sha; a PR holding a queue entry now is not red for it.
      if (queueEjected === true && pr.inMergeQueue !== true) why.push('queue-ejected')
      // docketship#4085: a `heal:batch-failed` record at this head sha.
      if (batchFailed === true) why.push('batch-failed')
      if (why.length === 0) return null
      // docketship#3488: the failing checks with their first output line, and the base a conflict names. src/core/facts.ts keeps its own copy.
      const failing = (pr.failingChecks ?? []).map((c) => ({ name: c.name, line: c.name === 'docketship/done-when' ? (pr.doneWhenLine ?? null) : null }))
      return {
        kind: 'red', why, ...(staleStatus === null ? {} : { staleStatus }), ...(stackedOn === undefined || stackedOn === null ? {} : { stackedOn }),
        ...(why.includes('checks') && failing.length > 0 ? { failing } : {}), ...(why.includes('conflict') ? { base: pr.baseRef } : {}),
      }
    },
  },
  {
    id: 'checking', to: 'Checking', trigger: 'webhook',
    event: 'A ready PR opens, a push gives a new head sha, or GitHub has not computed mergeability',
    guard: 'checks are pending or mergeable is UNKNOWN',
    // UNKNOWN means GitHub has not computed mergeability yet, so the PR cannot read auto.
    when: ({ pr, policy }) => (policy.afterPr !== 'none' && pr.checks === 'pending' ? { kind: 'checking' } : pr.mergeable === 'UNKNOWN' ? { kind: 'checking', uncomputed: true } : null), // tiered: `pr` came through withReadyChecks
  },
  {
    id: 'reviewed', to: 'Mergeable', trigger: 'op',
    event: 'The owner marks the head reviewed',
    guard: 'the reviewed sha equals the head sha',
    when: (f) => (reviewedHead(f) ? { kind: 'mergeable' } : null),
  },
  {
    id: 'needs-review', to: 'NeedsReview', trigger: 'webhook',
    event: 'Checks pass and a hold applies, or a terminal merge refusal is recorded for the head sha',
    guard: 'a hold applies or a merge refusal is recorded',
    when: (f) => {
      const holds = holdsWithRefusal(f)
      return holds.length > 0 ? { kind: 'needs-review', holds, ...(f.mergeRefusal == null || f.refusal == null ? {} : { refusal: f.refusal }) } : null
    },
  },
  {
    id: 'no-auto-merge', to: 'Mergeable', trigger: 'webhook',
    event: 'Checks pass, no hold applies, and the policy does not auto-merge',
    guard: 'policy autoMerge is false',
    when: ({ policy }) => (policy.autoMerge ? null : { kind: 'mergeable' }),
  },
  {
    id: 'bad-created-at', to: 'Mergeable', trigger: 'webhook',
    event: 'Checks pass, no hold applies, and the PR has an unparseable createdAt',
    guard: 'createdAt does not parse',
    when: ({ pr }) => (Number.isNaN(Date.parse(pr.createdAt)) ? { kind: 'mergeable' } : null),
  },
  {
    id: 'auto', to: 'Auto', trigger: 'webhook',
    event: 'Checks pass, no hold applies, and the policy auto-merges',
    guard: 'policy autoMerge is true and createdAt parses',
    // The row stays `auto` after `mergesAt`: the auto-merge rule (core/automation.ts) fires on `auto` once the instant passes.
    when: ({ pr, policy, laneHold }) => {
      const opened = Date.parse(pr.createdAt)
      return policy.autoMerge && !Number.isNaN(opened) ? { kind: 'auto', mergesAt: new Date(opened + policy.autoMergeWindowMs).toISOString(), ...(laneHold == null ? {} : { held: laneHold }) } : null
    },
  },
]
