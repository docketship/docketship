// docketship#4856 (reqts/stuck-automation.md): the hub's picks for a status pending for a day and a used-up red PR on a quiet base, and the comment that closes such a PR. The rules they read are
// in src/core/stuck-automation.ts, which the derive reads too. The hub's launch class sends them (packages/hub/src/automation-launch-rules.ts).
import { fixNoteText } from '../../packages/contracts/src/index.ts'
import { attemptHoldOf } from '../core/attempt-launch.js'
import { mergeHoldListHolds } from '../core/facts.js'
import { storyMarkerOf } from '../producer/common/status-comment.js'
import { parkedQuestions } from '../producer/issue-graph/classify.js'
import {
  baseShaOf, closeBar, EXHAUSTED_CLOSE_AFTER_MS, exhaustedStateOf, hasPendingQuestion, isDoneWhenStatus, staleStatusOnly, statusRerunBar, statusRerunStateOf,
} from '../core/stuck-automation.js'
import { bind } from '../core/work.js'
import type { AutomationRecord, IssueFacts, LaunchRecord, LedgerSnapshot, PrSnapshot, RepoPolicy, Row, SubjectKey, ThreadFacts, EnvSnapshot } from '../core/model.js'
import { fixEndingNotes } from './fix-ending.js'

export interface StuckPickInput {
  /** The rows a launch may read: a repo Settings turned off is left out. */
  rows: readonly Row[]
  /** One row by key, including rows the launch picks leave out; a closing story's live thread holds the pick. */
  rowOf: (key: SubjectKey) => Row | undefined
  prs: readonly PrSnapshot[]
  issues: readonly IssueFacts[]
  envs: readonly EnvSnapshot[]
  threads: readonly ThreadFacts[]
  ledger: LedgerSnapshot
  launches: readonly LaunchRecord[]
  /** The repo's policy with the autostart gate applied (`gatedPolicy`); undefined for a repo with no policy. */
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart' | 'mergeHold' | 'fixSkipChecks'> | undefined
  queued: (key: SubjectKey) => boolean
  now: Date
}

/** A thread is live on the row: starting, running, waiting on subagents, asking, quiet past its limit, or still draining. */
export function isLiveRow(row: Row | undefined): boolean {
  if (row === undefined || row.state.kind !== 'busy') return false
  const work = row.state.work
  if (work.kind === 'failed') return false
  return work.kind !== 'ended' || work.draining
}

interface Candidate {
  row: Row
  facts: Extract<Row['state']['facts'], { kind: 'red' }>
  pr: PrSnapshot
  headSha: string
  closing: IssueFacts[]
  policy: Pick<RepoPolicy, 'autostart' | 'mergeHold' | 'fixSkipChecks'>
  records: AutomationRecord[]
  prThreads: readonly ThreadFacts[]
}

/** The idle red PR rows of autostart repos with no pending question and no live thread on a closing story. */
function* candidates(input: StuckPickInput, wanted: (facts: Candidate['facts'], records: () => AutomationRecord[]) => boolean): Generator<Candidate> {
  let prOf: Map<SubjectKey, PrSnapshot> | undefined
  let issueOf: Map<SubjectKey, IssueFacts> | undefined
  let bound: ReturnType<typeof bind> | undefined
  // The ledger is walked once per call, and only when a red row asks for its records.
  let byRow: Map<string, AutomationRecord[]> | undefined
  const recordsOf = (key: SubjectKey): AutomationRecord[] => {
    if (byRow === undefined) {
      byRow = new Map()
      for (const record of input.ledger.automation) {
        if (!record.threadId.startsWith('pr:')) continue
        const list = byRow.get(record.threadId)
        if (list === undefined) byRow.set(record.threadId, [record])
        else list.push(record)
      }
    }
    return byRow.get(key) ?? []
  }
  for (const row of input.rows) {
    if (row.kind !== 'pr' || row.state.kind !== 'idle' || row.state.t3 !== 'ok' || input.queued(row.key)) continue
    const facts = row.state.facts
    if (facts.kind !== 'red' || facts.stackedOn !== undefined || !wanted(facts, () => recordsOf(row.key))) continue
    const pr = (prOf ??= new Map(input.prs.map((p) => [p.key, p]))).get(row.key)
    const policy = input.policyOf(row.repo.toLowerCase())
    if (pr === undefined || pr.headSha === null || policy === undefined || policy.autostart === null) continue
    const issues = (issueOf ??= new Map(input.issues.map((i) => [i.key, i])))
    const closing = pr.closes.flatMap((key) => issues.get(key) ?? [])
    bound ??= bind(input.threads, input.ledger)
    const held = bound
    const prThreads = bound.get(row.key) ?? []
    if (hasPendingQuestion({ pr, closing, threads: [prThreads, ...pr.closes.map((key) => held.get(key) ?? [])] })) continue
    if (pr.closes.some((key) => isLiveRow(input.rowOf(key)))) continue
    yield { row, facts, pr, headSha: pr.headSha, closing, policy, records: recordsOf(row.key), prThreads }
  }
}

export interface StatusRerunPick {
  key: SubjectKey
  repo: string
  number: number
  headSha: string
  /** The pending status names, as the `status-rerun` record keys them. */
  status: string
  since: string
  /** `done-check`: done-check runs again at the same head. `runs`: the workflow run that posted the status runs again. */
  how: 'done-check' | 'runs'
}

/** The PR rows whose status has been pending for 24 hours and whose one rerun is due. */
export function pickStatusReruns(input: StuckPickInput): StatusRerunPick[] {
  const picks: StatusRerunPick[] = []
  for (const { row, facts, pr, headSha, policy, records } of candidates(input, (facts) => staleStatusOnly(facts) !== null)) {
    const status = staleStatusOnly(facts)
    if (status === null || statusRerunBar(pr, status, policy, records) !== null || statusRerunStateOf(records, row.key, status, input.now.getTime()).kind !== 'due') continue
    picks.push({ key: row.key, repo: pr.repo, number: pr.number, headSha, status: status.name, since: status.since, how: isDoneWhenStatus(status.name) ? 'done-check' : 'runs' })
  }
  return picks
}

export interface StuckClosePick {
  key: SubjectKey
  repo: string
  number: number
  headSha: string
  baseRef: string
  /** The base head that has stayed still; the live read before the close must find it. */
  baseTip: string
  /** What the closing comment says. */
  comment: string
  /** The PR, its closing issues and the repo's hold lists as the pick read them, which the live read before the close is checked against. */
  pr: PrSnapshot
  closing: IssueFacts[]
  mergeHold: RepoPolicy['mergeHold']
  /** The open stories the close reopens for the next build. */
  stories: Array<{ key: SubjectKey; repo: string; number: number }>
}

const FIX_RUN_RULES: ReadonlySet<string> = new Set(['fix', 'fix-escalated', 'fix-base-retry'])
const minute = (iso: string): string => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')}Z`
const code = (text: string): string => `\`${text.replaceAll('`', "'")}\``

/** The newest Fix the hub sent on the PR: when, on which head, how it ended and its newest thread. */
function lastFixLine(candidate: Candidate, input: StuckPickInput): string {
  const sent = candidate.records.filter((r) => FIX_RUN_RULES.has(r.rule) && r.value?.startsWith('failed') !== true)
  const newest = sent.reduce<AutomationRecord | null>((found, r) => (found === null || Date.parse(r.at) > Date.parse(found.at) ? r : found), null)
  if (newest === null || newest.key === null) return 'none recorded'
  const ending = fixEndingNotes(input.threads, input.ledger.automation)(candidate.row.key, newest.key)
  const thread = candidate.prThreads.reduce<ThreadFacts | null>((found, t) => (found === null || Date.parse(t.createdAt) > Date.parse(found.createdAt) ? t : found), null)
  return `${minute(newest.at)} on head ${code(newest.key.slice(0, 12))}${thread === null ? '' : `, thread ${code(thread.threadId)}`}${ending === null ? '' : `: ${fixNoteText(ending)}`}`
}

/** The failing checks, the pending status and the conflict, as the comment names them. */
function failingLine({ facts, pr }: Candidate): string {
  const names = (pr.failingChecks ?? []).map((check) => code(check.name))
  const parts = [
    ...(facts.why.includes('checks') ? (names.length > 0 ? names : ['a check whose name was not read']) : []),
    ...(facts.staleStatus === undefined ? [] : [`${code(facts.staleStatus.name)} (pending since ${minute(facts.staleStatus.since)})`]),
    ...(facts.why.includes('conflict') ? [`a merge conflict with ${code(pr.baseRef)}`] : []),
  ]
  return parts.length > 0 ? parts.join(', ') : facts.why.join(', ')
}

/** The used-up red PRs whose base has stayed still for 14 days and that nothing bars from closing. */
export function pickStuckCloses(input: StuckPickInput): StuckClosePick[] {
  const picks: StuckClosePick[] = []
  for (const candidate of candidates(input, (_facts, records) => records().some((r) => r.rule === 'fix-exhausted'))) {
    const { row, pr, headSha, closing, policy, records, prThreads } = candidate
    const baseTip = baseShaOf(pr, input.envs)
    const state = exhaustedStateOf(records, row.key, headSha, baseTip, prThreads)
    if (baseTip === null || state === null || state.kind !== 'quiet' || input.now.getTime() < state.since + EXHAUSTED_CLOSE_AFTER_MS) continue
    if (closeBar(pr, closing, policy, attemptHoldOf(pr, input.launches), records) !== null) continue
    const stories = closing.filter((issue) => issue.kind === 'story' && issue.state === 'open').map((issue) => ({ key: issue.key, repo: issue.repo, number: issue.number }))
    const comment = [
      `Closed as not planned: this PR has no automatic Fix run left, and ${code(pr.baseRef)} has stayed at ${code(baseTip.slice(0, 7))} since ${new Date(state.since).toISOString().slice(0, 10)}.`,
      '',
      `- Failing: ${failingLine(candidate)}`,
      `- Last Fix run: ${lastFixLine(candidate, input)}`,
      `- Reopened for the next build: ${stories.map((story) => `${story.repo}#${story.number}`).join(', ')}`,
      '',
      'Reopen this PR to keep its change. docketship does not close it a second time.',
    ].join('\n')
    picks.push({ key: row.key, repo: pr.repo, number: pr.number, headSha, baseRef: pr.baseRef, baseTip, comment, stories, pr, closing, mergeHold: policy.mergeHold })
  }
  return picks
}

/** A closing issue as GitHub holds it now. */
export interface LiveIssue {
  title: string
  labels: string[]
  body: string
  comments: string[]
}

/** A PR and its closing issues as GitHub holds them now. */
export interface LiveClose {
  /** `closes`: the issues GitHub says the PR closes, as `owner/repo#N`. */
  pr: { open: boolean; headSha: string; isDraft: boolean; labels: string[]; title: string; body: string; headRef: string; files: string[]; filesTruncated: boolean; closes: string[] }
  branchTip: string
  /** Each closing issue the pick read, by subject key. */
  issues: ReadonlyMap<SubjectKey, LiveIssue>
}

/** The issue's facts with what the live read says of its title, labels, parked questions and status marker. */
function liveFacts(issue: IssueFacts, live: LiveIssue | undefined): IssueFacts {
  if (live === undefined) return issue
  const parked = parkedQuestions({ body: live.body, comments: live.comments })
  const marker = storyMarkerOf(live.body, live.comments)
  return {
    ...issue,
    title: live.title,
    labels: live.labels,
    // A park comment with no text still parks the story.
    parked: parked === null ? [] : parked.length > 0 ? parked : ['parked'],
    marker: marker.kind === 'valid' ? { status: marker.status, rawStatus: marker.rawStatus, reason: marker.reason, until: marker.until, confirmedAt: null, ...(marker.thread === undefined ? {} : { thread: marker.thread }) } : null,
  }
}

/**
 * Why the live read no longer lets the hub close the PR, or null. The mirror can lag GitHub (and holds no files or body for a PR it has only listed), so the head, the base, the issues the PR closes,
 * each one's pending question and the `merge_hold` lists are all read again.
 */
export function liveCloseBar(pick: Pick<StuckClosePick, 'headSha' | 'baseTip' | 'pr' | 'closing' | 'mergeHold'>, live: LiveClose): string | null {
  if (!live.pr.open) return 'the PR is not open'
  if (live.pr.headSha !== pick.headSha) return 'its head moved'
  if (live.pr.isDraft) return 'it is a draft'
  if (live.branchTip !== pick.baseTip) return 'its base moved'
  const read = new Set(pick.pr.closes.map((key) => key.slice(key.indexOf(':') + 1).toLowerCase()))
  if (live.pr.closes.some((ref) => !read.has(ref.toLowerCase()))) return 'it now closes an issue the pick did not read'
  const issues = pick.closing.map((issue) => liveFacts(issue, live.issues.get(issue.key)))
  if (hasPendingQuestion({ pr: live.pr, closing: issues, threads: [] })) return 'it or its story has a pending question'
  const { title, body, headRef, files, filesTruncated, labels } = live.pr
  const holds = mergeHoldListHolds({ ...pick.pr, title, body, headRef, files, filesTruncated, labels }, pick.mergeHold, issues)
  return holds.length === 0 ? null : `merge hold: ${holds.join('; ')}`
}
