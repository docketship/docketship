// #315 stage 3: what an action performer (start, answer, review, fix, merge, close, ...) reads about the row it acts on. The core row says what the row
// is; the snapshots the core read hold the rest (a PR's branches, a story's epic and blockers); the registry says which project it belongs to. Nothing
// here comes from a stored option, so any row the runtime derives can be started, fixed or merged.
import { mergeVerdictIn, mergeVerdictText } from '../../../../src/core/facts.js'
import type { AutomationRecord, Checks, Decision, Facts, GithubSnapshot, IssueFacts, LaunchRecord, OutsideText, PolicySnapshot, PrSnapshot, ReviewDecision, Row, SubjectKey } from '../../../../src/core/model.js'
import type { BriefLesson } from '../../../../src/core/lesson-index.js'
import { DEFAULT_FIX_SKIP_CHECKS, failsMoscowReview, processWaitOf } from '../../../../src/core/process-checks.js'
import { reviewOf } from '../../../../src/core/review-standard.js'
import { trustedAuthorsOf, untrustedTextOf } from '../../../../src/core/trust.js'
import type { RowStatus } from '../../../../src/producer/common/option-status.js'

/** A PR row's state, as the review and merge messages name it. */
type PrState = 'draft' | 'checks' | 'fix' | 'review' | 'auto' | 'merge'

/** #538: an open PR near a story: it names the story, closes a story the story waits on (`after` relation), or closes a story of the same epic (`sibling`). */
export interface NearbyPr {
  id: string
  title: string
  baseRef: string
  headRef: string
  draft: boolean
  conflicting: boolean
  relation: 'names-story' | 'after' | 'sibling'
  /** The stories the PR closes, as `owner/repo#n`. */
  closes: string[]
}

export interface ActionTarget {
  /** docketship#4101: set on each launch of an attempt group, which gets the attempt Start brief. */
  attempt?: { index: number; count: number; branch: string }
  /** A story or epic: `owner/repo#n`. A PR or env row: its subject key. */
  id: string
  /** The registry project path that tracks the row's repo, or the repo itself when none does. */
  project: string
  rung: 'vision' | 'epic' | 'story' | 'task'
  title: string
  status: RowStatus
  /** The row's epic as `owner/repo#n`; null for an epic, a PR, an env and a story with no epic. */
  parentId: string | null
  /** The open `blocked_by` blockers, as `owner/repo#n`. */
  blockedBy: string[]
  /** Absent reads as a story. */
  kind?: 'story' | 'pr' | 'env' | 'error'
  url?: string
  /** Names the worktree and branch (`story/<ladderId>-<title>`). Set for a story or an epic; never for a PR or an env. */
  ladderId?: string
  epicUrl?: string
  questions?: string[]
  /** docketship#4073: the story's Done-when lines as plain text (`IssueFacts.askFacts`); the launch matches lessons on them and the title. Absent: the snapshot read none. */
  doneWhen?: string[]
  /** docketship#4073: the lessons the hub matched for this Start launch, best first; the Start brief carries one line for each. Absent: no lesson matched, or the launch is not a Start. */
  lessons?: BriefLesson[]
  /** docketship#730: the story's GitHub labels; the brief's Policy line reads them against `merge_hold.labels`. */
  labels?: string[]
  /** docketship#1515: a `**Repro:**` comment is on the issue (`IssueFacts.reproPosted`), so a defect's Start brief tells the fix thread to turn that check green. Absent: none posted. */
  reproPosted?: true
  /** docketship#3289: the issue body and comments written by logins the repo's policy does not trust; the Start brief quotes each inside a fenced block. Absent: none. */
  untrusted?: OutsideText[]
  blockedReason?: string
  /** Story #718: the issue's drafting problems (`IssueFacts.lint`); the approval walkthrough brief lists them. */
  lint?: string[]
  prNumber?: number
  prUrl?: string
  headRef?: string
  baseRef?: string
  /** #363: a PR row's head commit at the poll that built it; Merge sends the head the page showed, and falls back to this. */
  headSha?: string
  checks?: Checks
  isDraft?: boolean
  reviewDecision?: ReviewDecision | null
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  prState?: PrState
  holdReason?: string
  /** docketship#3983: GitHub's merge queue removed the PR (a `heal:queue-ejected` record at its head sha); the Fix brief points the thread at the failed `merge_group` run. */
  queueEjected?: true
  /** docketship#4085: a bisect of a failed merge batch blamed the PR (a `heal:batch-failed` record at its head sha); the Fix brief points the thread at the failed batch run. */
  batchFailed?: true
  /** docketship#5151: the candidate sha whose local batch check log holds the failure (the `batch-candidate` record at this head sha). Absent: the hub did not learn it. */
  batchCandidateSha?: string
  /** docketship#2349: a PR in a repo whose `afterPr` is `ai-review`: the review procedure and the finding levels that must be resolved. Absent for any other PR. */
  aiReview?: { procedure: string; levels: string[] }
  /** docketship#4303: a red PR whose failing checks are process checks that include `moscow-review`; the Review brief asks for the repo's MoSCoW comment over the head sha. Absent for any other PR. */
  moscowReview?: true
  /** docketship#2433: a PR in an `ai-review` repo whose review at the head sha has required findings open: the procedure, the required levels and each open finding. Absent for any other PR. */
  aiFindings?: { procedure: string; levels: string[]; open: Array<{ id: string; level: string; title: string }> }
  /** #538: open PRs around a story, strongest relation first. Absent: the snapshot was not read; empty: nothing is open near the story. */
  nearbyPrs?: NearbyPr[]
  /** The stories a PR closes. */
  closes?: Array<{ id: string; title: string }>
  /** #818: the text after `Merge: ` in the brief: `allowed`, or `held (<reasons>)`, for this PR row or the one PR that names this story. Absent when the row has no single PR or the bridge read no policy. */
  mergeVerdict?: string
  /** An env row's red head. */
  branch?: string
  sha?: string
  /** docketship#1375: a page error toast's text and detail. Set for `kind: 'error'` only; no row stands behind such a target. */
  errorText?: string
  errorDetail?: string
  /** A Pace chip's Investigate (the owner, 2026-11-11): the thread reports what changed instead of fixing an error. */
  errorInvestigate?: boolean
  /** Only an option from the old store carries a goal; a row never does. */
  goal?: string | null
  /** docketship#3266: the row's needs-you decision (question, brief parts, hub facts), which a discussion thread's first message carries. Absent on a row that is not in needs-you. */
  decision?: Decision
}

export interface ActionTargetContext {
  /** The registry project path for the row's repo, `''` when none tracks it. */
  project: string
  github: GithubSnapshot
  /** #818: the policy the same derive read, which turns a PR into its merge verdict. Absent: no row carries a verdict. */
  policy?: PolicySnapshot
  /** docketship#4101: the ledger's launch records, which hold the merge of an attempt PR in the verdict. Absent: no attempt hold. */
  launches?: readonly LaunchRecord[]
  /** docketship#5151: the ledger's automation records, which name the candidate sha a batch-blamed PR failed on. Absent: no candidate sha. */
  automation?: readonly AutomationRecord[]
  /** The ladder id of an issue (`E1-7`), or null when its epic is not known. Absent reads as null. */
  ladderIdOf?: (repo: string, number: number) => string | null
}

/** `story:owner/repo#5` to `owner/repo#5`; `env:owner/repo@develop` to `owner/repo@develop`. */
const bareOf = (key: SubjectKey): string => key.slice(key.indexOf(':') + 1)

/** The issue or PR number in a subject key; 0 for an `env` key. */
function numberOf(key: SubjectKey): number {
  const at = key.lastIndexOf('#')
  const n = at < 0 ? 0 : Number(key.slice(at + 1))
  return Number.isInteger(n) ? n : 0
}

/** The status the old option rows read, from the row's disposition. `stale` is an annotation, not a disposition. */
function statusOf(row: Row): RowStatus {
  if (row.annotations.stale !== null) return 'stale'
  const facts = row.state.facts
  switch (facts.kind) {
    case 'needs-owner':
      if (facts.need === 'activate') return 'proposed'
      if (facts.need === 'verify') return 'verify'
      return facts.need === 'stopped' ? 'active' : 'needs-input'
    case 'blocked':
    case 'held':
      return 'blocked'
    case 'deferred':
      return 'deferred'
    case 'in-review':
      return 'active'
    case 'closed':
      return facts.how === 'done' ? 'done' : 'dropped'
    default:
      return 'ready'
  }
}

/** Why a row waits, as the context bundle prints it. */
function blockedReasonOf(facts: Facts, issue: IssueFacts | undefined): string | undefined {
  switch (facts.kind) {
    case 'needs-owner':
      return facts.detail
    case 'blocked':
      return issue?.marker?.reason ?? `after ${facts.refs.length === 0 ? 'an issue GitHub does not list' : facts.refs.join(', ')}`
    case 'held':
      if (facts.why.code === 'marker') return facts.why.text === '' ? undefined : facts.why.text
      if (facts.why.code === 'external') return `waiting on ${facts.why.text}`
      if (facts.why.code === 'untrusted-author') return `filed by ${facts.why.login === null ? 'a deleted account' : `@${facts.why.login}`}, who is not a trusted author; waiting for a trusted login to add approved`
      return facts.why.code === 'data' ? facts.why.finding.text : 'on hold'
    default:
      return undefined
  }
}

/** The open questions: the answer the row asks for first, then the parked ones, then the rest, each once. */
function questionsOf(facts: Facts, issue: IssueFacts | undefined): string[] {
  const asked = facts.kind === 'needs-owner' && facts.need === 'answer' ? [facts.detail] : []
  return [...new Set([...asked, ...(issue?.parked ?? []), ...(issue?.questions ?? [])])]
}

/** The open `blocked_by` blockers and the open refs of a `blocked` marker (docketship#1943), each as `owner/repo#n` in the casing of the issue the snapshot holds. */
function afterOf(issue: IssueFacts | undefined, github: GithubSnapshot): string[] {
  if (issue === undefined) return []
  const byRef = new Map(github.issues.map((i) => [`${i.repo}#${i.number}`.toLowerCase(), `${i.repo}#${i.number}`]))
  const seen = new Set<string>()
  const ids: string[] = []
  for (const dep of [...issue.blockedBy, ...issue.markerRefs]) {
    if (dep.state !== 'open' && dep.state !== 'unread') continue
    const id = byRef.get(dep.ref.toLowerCase()) ?? dep.ref
    if (seen.has(id.toLowerCase())) continue
    seen.add(id.toLowerCase())
    ids.push(id)
  }
  return ids
}

const RELATION_ORDER: Record<NearbyPr['relation'], number> = { 'names-story': 0, after: 1, sibling: 2 }

/** `#5` in a title or body, not `#55` or `#50`. */
function namesIssue(text: string, repo: string, number: number): boolean {
  return new RegExp(`(?:^|[^\\w/])(?:${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})?#${number}(?!\\d)`, 'i').test(text)
}

/** #538: the open PRs that name the story, close a story it waits on, or close a story of its epic; each PR once, under its strongest relation. */
function nearbyPrsOf(issue: IssueFacts, github: GithubSnapshot): NearbyPr[] {
  const waitingOn = new Set(afterOf(issue, github).map((id) => id.toLowerCase()))
  const siblings = new Set(
    issue.epic === null ? [] : github.issues.filter((i) => i.epic === issue.epic && i.key !== issue.key).map((i) => `${i.repo}#${i.number}`.toLowerCase()),
  )
  const found: NearbyPr[] = []
  for (const pr of github.prs) {
    const closes = pr.closes.map(bareOf)
    const lower = closes.map((id) => id.toLowerCase())
    const named = pr.closes.includes(issue.key) || (pr.repo.toLowerCase() === issue.repo.toLowerCase() && namesIssue(`${pr.title}\n${pr.body}`, issue.repo, issue.number))
    const relation = named ? 'names-story' : lower.some((id) => waitingOn.has(id)) ? 'after' : lower.some((id) => siblings.has(id)) ? 'sibling' : null
    if (relation === null) continue
    found.push({ id: bareOf(pr.key), title: pr.title, baseRef: pr.baseRef, headRef: pr.headRef, draft: pr.isDraft, conflicting: pr.mergeable === 'CONFLICTING', relation, closes })
  }
  return found.sort((a, b) => RELATION_ORDER[a.relation] - RELATION_ORDER[b.relation])
}

/** #818: the merge verdict of the one open PR that names the story; none when no PR or several name it, since the brief cannot say which is the thread's own. */
function ownPrVerdict(nearby: readonly NearbyPr[] | undefined, github: GithubSnapshot, policy: PolicySnapshot | undefined, launches: readonly LaunchRecord[]): string | undefined {
  if (policy === undefined) return undefined
  const named = (nearby ?? []).filter((p) => p.relation === 'names-story')
  const only = named.length === 1 ? named[0] : undefined
  const snap = only === undefined ? undefined : github.prs.find((p) => bareOf(p.key) === only.id)
  return snap === undefined ? undefined : mergeVerdictText(mergeVerdictIn(snap, github, policy, launches))
}

const PR_STATE: Partial<Record<Facts['kind'], PrState>> = { draft: 'draft', checking: 'checks', red: 'fix', 'needs-review': 'review', auto: 'auto', mergeable: 'merge' }

/** docketship#2349: the review standard a PR in an `ai-review` repo is held to, for the review thread's brief. */
function aiReviewOf(pr: PrSnapshot | undefined, context: ActionTargetContext): { aiReview: { procedure: string; levels: string[] } } | Record<string, never> {
  const policy = pr === undefined ? undefined : context.policy?.repos[pr.repo.toLowerCase()]
  if (policy === undefined || policy.afterPr !== 'ai-review') return {}
  return { aiReview: { procedure: policy.reviewStandard.procedure, levels: [...policy.reviewStandard.required] } }
}

/** docketship#4303: a red PR the hub (or the owner's Review press) reviews for `moscow-review`: the same test `pickMoscowReviews` applies, without the autostart gate. */
function moscowReviewOf(pr: PrSnapshot | undefined, facts: Facts, context: ActionTargetContext): { moscowReview: true } | Record<string, never> {
  if (pr === undefined || facts.kind !== 'red') return {}
  const skip = context.policy?.repos[pr.repo.toLowerCase()]?.fixSkipChecks ?? DEFAULT_FIX_SKIP_CHECKS
  return failsMoscowReview(pr) && processWaitOf(pr, facts.why, skip) !== null ? { moscowReview: true } : {}
}

/** docketship#2433: the required findings still open at a PR's head sha in an `ai-review` repo, for the Fix thread's brief. Absent when none are open. */
function aiFindingsOf(pr: PrSnapshot | undefined, context: ActionTargetContext): { aiFindings: NonNullable<ActionTarget['aiFindings']> } | Record<string, never> {
  const policy = pr === undefined ? undefined : context.policy?.repos[pr.repo.toLowerCase()]
  if (pr === undefined || policy === undefined || policy.afterPr !== 'ai-review') return {}
  const outcome = reviewOf(pr.review ?? null, policy.reviewStandard, pr.headSha)
  if (outcome.kind !== 'open') return {}
  return { aiFindings: { procedure: policy.reviewStandard.procedure, levels: [...policy.reviewStandard.required], open: outcome.open.map((f) => ({ id: f.id, level: f.level, title: f.title })) } }
}

/** docketship#5151: the newest `batch-candidate` record of the PR row at its head sha, as `{ batchCandidateSha }`; empty when none is recorded. */
function batchCandidateOf(key: SubjectKey, headSha: string | null, automation: readonly AutomationRecord[] | undefined): { batchCandidateSha?: string } {
  if (headSha === null || automation === undefined) return {}
  const records = automation.filter((r) => r.rule === 'batch-candidate' && r.threadId === key && r.key === headSha && r.value !== null)
  const sha = records.at(-1)?.value
  return sha == null ? {} : { batchCandidateSha: sha }
}

export function actionTargetOfRow(row: Row, context: ActionTargetContext): ActionTarget {
  const { github } = context
  const base = { project: context.project === '' ? row.repo : context.project, title: row.title, url: row.url, status: statusOf(row), ...(row.presentation.decision === undefined ? {} : { decision: row.presentation.decision }) }

  if (row.kind === 'pr') {
    const pr = github.prs.find((p) => p.key === row.key)
    const facts = row.state.facts
    const prState = PR_STATE[facts.kind]
    const closes = (pr?.closes ?? []).map((key) => ({ id: bareOf(key), title: github.issues.find((i) => i.key === key)?.title ?? bareOf(key) }))
    return {
      ...base,
      id: row.key,
      rung: 'story',
      kind: 'pr',
      parentId: null,
      blockedBy: [],
      prNumber: pr?.number ?? numberOf(row.key),
      ...(pr === undefined
        ? {}
        : { prUrl: pr.url, headRef: pr.headRef, baseRef: pr.baseRef, ...(pr.headSha === null ? {} : { headSha: pr.headSha }), checks: pr.checks, isDraft: pr.isDraft, reviewDecision: pr.reviewDecision, mergeable: pr.mergeable, closes }),
      ...(prState === undefined ? {} : { prState }),
      ...(facts.kind === 'needs-review' ? { holdReason: facts.holds.join('; ') } : {}),
      ...(facts.kind === 'red' && facts.why.includes('queue-ejected') ? { queueEjected: true as const } : {}),
      ...(facts.kind === 'red' && facts.why.includes('batch-failed') ? { batchFailed: true as const, ...batchCandidateOf(row.key, pr?.headSha ?? null, context.automation) } : {}),
      ...aiReviewOf(pr, context),
      ...moscowReviewOf(pr, facts, context),
      ...aiFindingsOf(pr, context),
      ...(pr === undefined || context.policy === undefined ? {} : { mergeVerdict: mergeVerdictText(mergeVerdictIn(pr, github, context.policy, context.launches ?? [])) }),
    }
  }

  if (row.kind === 'env') {
    const env = github.envs.find((e) => e.key === row.key)
    const facts = row.state.facts
    const head = facts.kind === 'env-red' ? { branch: facts.branch, sha: facts.sha } : env === undefined ? {} : { branch: env.branch, sha: env.sha }
    return { ...base, id: row.key, rung: 'story', kind: 'env', parentId: null, blockedBy: [], ...head, ...(env === undefined ? {} : { checks: env.checks }) }
  }

  // docketship#425: a pushed branch with no PR is a branch's own row, like an env's: no issue, epic or ladder id, and the row offers no launch action.
  if (row.kind === 'branch') {
    const branch = (github.branches ?? []).find((b) => b.key === row.key)
    return { ...base, id: row.key, rung: 'story', kind: 'env', parentId: null, blockedBy: [], ...(branch === undefined ? {} : { branch: branch.branch, sha: branch.sha }) }
  }

  const issue = github.issues.find((i) => i.key === row.key)
  const epicKey = issue?.epic ?? null
  const epic = epicKey === null ? undefined : github.issues.find((i) => i.key === epicKey)
  const number = numberOf(row.key)
  const questions = questionsOf(row.state.facts, issue)
  const blockedReason = blockedReasonOf(row.state.facts, issue)
  const closing = issue?.closingPrs[0]
  const untrusted = issue === undefined ? [] : untrustedTextOf(issue, trustedAuthorsOf(context.policy?.repos[issue.repo.toLowerCase()]))
  const nearbyPrs = issue === undefined || row.kind === 'epic' ? undefined : nearbyPrsOf(issue, github)
  const mergeVerdict = ownPrVerdict(nearbyPrs, github, context.policy, context.launches ?? [])
  return {
    ...base,
    id: bareOf(row.key),
    rung: row.kind === 'epic' ? 'epic' : 'story',
    ...(row.kind === 'epic' ? {} : { kind: 'story' as const }),
    parentId: epicKey === null ? null : bareOf(epicKey),
    blockedBy: afterOf(issue, github),
    ladderId: context.ladderIdOf?.(row.repo, number) ?? String(number),
    ...(epic === undefined ? {} : { epicUrl: epic.url }),
    ...(questions.length === 0 ? {} : { questions }),
    ...(issue === undefined || issue.labels.length === 0 ? {} : { labels: [...issue.labels] }),
    ...(issue?.askFacts === undefined || issue.askFacts.doneWhen.length === 0 ? {} : { doneWhen: issue.askFacts.doneWhen.map((item) => item.text) }),
    ...(issue?.reproPosted === true ? { reproPosted: true as const } : {}),
    ...(untrusted.length === 0 ? {} : { untrusted }),
    ...(blockedReason === undefined ? {} : { blockedReason }),
    ...(issue === undefined || issue.lint.length === 0 ? {} : { lint: [...issue.lint] }),
    ...(closing === undefined ? {} : { prUrl: closing.url, prNumber: closing.number }),
    ...(nearbyPrs === undefined ? {} : { nearbyPrs }),
    ...(mergeVerdict === undefined ? {} : { mergeVerdict }),
  }
}
