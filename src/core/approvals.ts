// reqts/approvals-policy.md: which approval gates a story or PR is waiting on. Pure: the caller passes the clock and the path matcher.

/** A gate from the repo's `approvals:` policy, defaults filled in (`approvalGatesOf`, src/policy/approvals.ts). */
export interface ApprovalGate {
  id: string
  whenHint?: string
  stage: 'story' | 'pr' | 'both'
  /** Changed-file globs; a story carries no changed files, so a gate with only paths never matches a story. */
  paths: string[]
  /** Exact labels, or a prefix ending in `/*`; matched in any case. */
  labels: string[]
  reviewers: string[]
  /** reqts/approvals-reviewer-reply.md: the label of `labels` that waits on each reviewer. Absent: the gate maps no reviewer to a label. */
  reviewerLabels?: ReadonlyArray<{ login: string; label: string }>
  clearedBy: 'approval' | `label:${string}`
  nudgeAfterMs: number | null
  blocksStart: boolean
  blocksMerge: boolean
}

/** What the evaluator reads of a story or PR. `approved`: a PR's review decision is APPROVED, or a story carries `approved`. `waitingSince`: when the wait began (ISO). */
export interface ApprovalSubject {
  stage: 'story' | 'pr'
  labels: readonly string[]
  paths: readonly string[]
  approved: boolean
  waitingSince?: string | null
}

interface ActiveApproval {
  id: string
  waitingOn: string
  reviewers: string[]
  blocksStart: boolean
  blocksMerge: boolean
  nudgeDue: boolean
  nudgeText: string | null
}

export interface ApprovalVerdict {
  active: ActiveApproval[]
  blocksStart: boolean
  blocksMerge: boolean
  /** Group ids of the active gates, deduped, in config order. */
  waitingOn: string[]
  /** Reviewer handles of the active gates, deduped, in config order. */
  reviewersToTag: string[]
}

const HOUR_MS = 3_600_000
const lower = (text: string): string => text.toLowerCase()
const unique = <T>(items: readonly T[]): T[] => [...new Set(items)]

function labelMatches(labels: readonly string[], entry: string): boolean {
  const want = lower(entry)
  const have = labels.map(lower)
  return want.endsWith('/*') ? have.some((label) => label.startsWith(want.slice(0, -1))) : have.includes(want)
}

function matches(gate: ApprovalGate, subject: ApprovalSubject, matchPath: (path: string, glob: string) => boolean): boolean {
  if (gate.stage !== 'both' && gate.stage !== subject.stage) return false
  return gate.labels.some((entry) => labelMatches(subject.labels, entry)) || gate.paths.some((glob) => subject.paths.some((path) => matchPath(path, glob)))
}

const cleared = (gate: ApprovalGate, subject: ApprovalSubject): boolean =>
  gate.clearedBy === 'approval' ? subject.approved : subject.labels.some((label) => lower(label) === lower(gate.clearedBy.slice('label:'.length)))

const handle = (reviewer: string): string => (reviewer.startsWith('@') ? reviewer : `@${reviewer}`)

function nudgeOf(gate: ApprovalGate, subject: ApprovalSubject, now: Date): { due: boolean; text: string | null } {
  if (gate.nudgeAfterMs === null || subject.waitingSince == null) return { due: false, text: null }
  const waited = now.getTime() - Date.parse(subject.waitingSince)
  if (!(waited >= gate.nudgeAfterMs)) return { due: false, text: null }
  const who = gate.reviewers.length === 0 ? '' : `: ${gate.reviewers.map(handle).join(' ')}`
  return { due: true, text: `Waiting ${Math.floor(waited / HOUR_MS)}h on ${gate.id} approval${who}` }
}

/** The gates `subject` matches and has not cleared, with what each blocks and who to tag. `matchPath` is the repo's glob matcher (`matchesHoldGlob`, src/core/facts.ts). */
export function evaluateApprovals(gates: readonly ApprovalGate[], subject: ApprovalSubject, now: Date, matchPath: (path: string, glob: string) => boolean): ApprovalVerdict {
  const live = gates.filter((gate) => matches(gate, subject, matchPath) && !cleared(gate, subject))
  const active = live.map((gate): ActiveApproval => {
    const nudge = nudgeOf(gate, subject, now)
    return { id: gate.id, waitingOn: gate.id, reviewers: [...gate.reviewers], blocksStart: gate.blocksStart, blocksMerge: gate.blocksMerge, nudgeDue: nudge.due, nudgeText: nudge.text }
  })
  return {
    active,
    blocksStart: active.some((a) => a.blocksStart),
    blocksMerge: active.some((a) => a.blocksMerge),
    waitingOn: unique(active.map((a) => a.waitingOn)),
    reviewersToTag: unique(active.flatMap((a) => a.reviewers)),
  }
}
