// Row lifecycle (reqts/row-lifecycle.md §2, §7): maps the graphs the bridge already holds into `GithubSnapshot`.
// Shadow run: this module makes no GitHub call and writes nothing. It computes no state; every parser it
// calls is the one `classify` and the picker already use, so a difference in the shadow log is a real difference.

import { closingIssuesFromBody } from '../../../../src/github-mirror/closing-keywords.js'
import { storyKeysRefsIn } from './pr-body-refs.js'
import {
  epicKeyOf,
  envKeyOf,
  NO_STORIES_HEADING,
  prKeyOf,
  storyKeyOf,
  type DataFinding,
  type BranchSnapshot,
  type EnvSnapshot,
  type GithubSnapshot,
  type IssueFacts,
  type IssueRef,
  type Marker,
  type PrRef,
  type PrSnapshot,
  type SourceProblem,
  type SubjectKey,
} from '../../../../src/core/model.js'
import { latestReviewBlock, type ReviewBlock } from '../../../../src/core/review-standard.js'
import { deferredEnd } from '../../../core/src/story-rows.js'
import { markerOf, briefOf, runOf, reportOf, REPRO_HEADER } from '../../../../src/producer/issue-graph/comment-facts.js'
import { doneWhenLineOf, doneWhenUnrunnableOnly } from '../../../../src/core/done-when-line.js'
import { doneWhenCmdLint, doneWhenRunnabilityLint } from '../../../../src/core/done-when-items.js'
import { postMergeAsked } from '../../../../src/core/park-question.js'
import { parkedAllAnswered } from '../../../../src/core/parked-bullets.js'
import { answeredEntries, blockedByCycle, classify, mergedPullRequest, parkedQuestions, unacceptedReviewItems } from '../../../../src/producer/issue-graph/classify.js'
import { doneCheckDigest, hasDoneWhenSection } from '../../../../src/core/done-when-items.js'; import { doneWhenPaths } from '../../../../src/core/looks-done.js'; import { ownerInputFacts } from '../../../../src/core/owner-inputs.js'; import { storyAskFacts } from '../../../../src/core/story-ask.js'; import type { StoryAsk } from '../../../../src/core/model.js'
import { issuesByNumber } from '../../../../src/producer/issue-graph/issue-index.js'
import { blockerRefsOf, extractMarkerRefs } from '../../../../src/producer/issue-graph/marker-refs.js'
import type { Graph, GraphIssue } from '../../../../src/producer/issue-graph/schema.js'
import { extractQuestions, hasQuestionsForJames, isNeedsLine } from '../../../../src/producer/picker/action.js'
import type { RepoWork } from '../../../../src/producer/pr-graph/fetch.js'
import { buildWorkGraph, prSideSignature } from '../../../../src/producer/work-graph/build.js'
import type { WorkGraph, WorkGraphEdge, WorkGraphNode } from '../../../../src/producer/work-graph/schema.js'
import { ISSUE_URL_SHAPES } from '../../../../src/github-writes/issue-ref.js'

export interface IssueFactsContext {
  now: Date
  /** `stories --lint` hits by issue number, for this graph's repo. */
  lint?: ReadonlyMap<number, readonly string[]> | undefined
  /** docketship#949: the feature names of this graph's repo's feature map; a `journey:` item naming another feature is an `unknown-journey` finding. Absent: none is checked. */
  knownFeatures?: ReadonlySet<string> | undefined
}

/** A github.com issue url anywhere in a Stories line, in any letter case; the line reads it as `owner/repo#N`. */
const ISSUE_URL_ANYWHERE = new RegExp(ISSUE_URL_SHAPES['github-in-text'].source, 'gi')
/** Story #718: a line that opens with bold `Done when` (`**Done when**`, `**Done when:**`, `__Done when__`) where the body should have a `## Done when` heading. */
const BOLD_DONE_WHEN = /^\s*(\*\*|__)\s*Done when\s*:?\s*\1/i

/** Story #718: the lint for a body whose Done when is a bold line and has no `## Done when` heading, naming the line; `null` for any other body. */
function boldDoneWhenLint(body: string): string | null {
  if (hasDoneWhenSection(body)) return null
  const lines = body.split(/\r\n|\r|\n/)
  const at = lines.findIndex((line) => BOLD_DONE_WHEN.test(line))
  if (at < 0) return null
  const bold = BOLD_DONE_WHEN.exec(lines[at] ?? '')?.[0].trim() ?? ''
  return `Done when is a bold line ("${bold}" on line ${at + 1}), not a "## Done when" heading`
}
/** Story #1207: a story created at or after this instant needs a `## Related` section; earlier stories are not backfilled. */
export const RELATED_REQUIRED_SINCE = '2026-10-30T00:00:00Z'
const RELATED = /^#{2,}\s*Related\b/im

/** Story #1207: the lint for an open story (not an epic) created on or after `RELATED_REQUIRED_SINCE` whose body has no `## Related` heading; `null` otherwise. */
function relatedLint(issue: GraphIssue, epic: boolean): string | null {
  if (epic || issue.state === 'CLOSED' || RELATED.test(issue.body)) return null
  // No createdAt: no lint. updatedAt would put an old story edited after the cutoff into Draft.
  if (issue.createdAt === undefined || Date.parse(issue.createdAt) < Date.parse(RELATED_REQUIRED_SINCE)) return null
  return 'story missing a "## Related" section: run story related and list each candidate as agrees or conflicts'
}
/** Story #3878: a story created at or after this instant gets the runnability lint on its `cmd:` items; earlier stories are not pushed back to Draft. */
export const DONE_WHEN_RUNNABLE_SINCE = '2026-11-19T00:00:00Z'

/** Story #3878: the runnability lint for a story created on or after `DONE_WHEN_RUNNABLE_SINCE`; empty without `createdAt`. */
function runnabilityLint(issue: GraphIssue): string[] {
  if (issue.createdAt === undefined || Date.parse(issue.createdAt) < Date.parse(DONE_WHEN_RUNNABLE_SINCE)) return []
  return doneWhenRunnabilityLint(issue.body)
}
const FINDING_CODE_OF: Record<string, DataFinding['code']> = {
  'blocked-by-cycle': 'cycle',
  'dropped-blocker': 'dropped-blocker',
  'no-epic': 'no-epic',
  'blocker-overflow': 'blocker-overflow',
  'unknown-journey': 'unknown-journey',
}

const refKey = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`
const stateOf = (state: 'OPEN' | 'CLOSED'): IssueRef['state'] => (state === 'OPEN' ? 'open' : 'closed')
const prUrl = (repo: string, number: number): string => `https://github.com/${repo}/pull/${number}`

/** docketship#3488: the first output line of the newest done-check comment as the `doneWhenLine` field; no field when there is none. */
function doneWhenOf(comments: readonly string[]): { doneWhenLine?: string } {
  const line = doneWhenLineOf(comments)
  return line === null ? {} : { doneWhenLine: line }
}

/** The issues a `blocked` marker names, each with the state the graph holds for it. Only explicit `refs` count; a marker without them has none and reads as held (docketship#686). */
function markerRefsOf(marker: Marker | null, graph: Graph): IssueRef[] {
  if (marker === null || marker.status !== 'blocked') return []
  return blockerRefsOf(marker, graph.repo).map((ref): IssueRef => {
    const inGraph = ref.sameRepo ? issuesByNumber(graph).get(ref.number) : undefined
    if (inGraph !== undefined) return { ref: ref.key, state: stateOf(inGraph.state) }
    const held = graph.markerRefs?.[ref.key]
    if (held === 'OPEN') return { ref: ref.key, state: 'open' }
    if (held === 'CLOSED') return { ref: ref.key, state: 'closed' }
    // classify treats an explicit `owner/repo#N` that GitHub could not find as no longer blocking; a bare `#N` stays unknown.
    if (held === null && ref.explicit && !/^WAITING ON (?:[\w.-]+\/[\w.-]+)?#\d+ \(thread .+\)$/.test(marker.reason ?? '')) return { ref: ref.key, state: 'closed' }
    if (held === undefined) return { ref: ref.key, state: 'unread' }
    return { ref: ref.key, state: 'unknown' }
  })
}

function questionsOf(body: string, parked: readonly string[]): string[] {
  const questions: string[] = []
  if (hasQuestionsForJames(body)) questions.push(...extractQuestions({ taskFileText: body }).filter((q) => !parked.includes(q)))
  for (const line of body.split('\n')) {
    if (isNeedsLine(line)) questions.push(...extractQuestions({ storyLineText: line }))
  }
  return questions
}

/** Validate the epic's declared stories against the actual sub-issue connection, not the 30-day issue window. */
function epicChildrenOf(issue: GraphIssue, graph: Graph): { children: IssueRef[]; problems: string[] } | null {
  if (issue.subIssues === undefined) return null
  const repo = graph.repo.toLowerCase()
  const byNumber = issuesByNumber(graph)
  const inGraph = (child: { number: number; repo?: string }): GraphIssue | undefined => (child.repo === undefined || child.repo.toLowerCase() === repo ? byNumber.get(child.number) : undefined)
  // Standing issues are open and therefore in the graph; avoid a nested label connection on every sub-issue in the large GraphQL query.
  const nodes = issue.subIssues.nodes.filter((child) => !child.labels.includes('standing') && inGraph(child)?.labels.includes('standing') !== true)
  const fresh = nodes.map((child): GraphIssue | undefined => {
    const held = inGraph(child)
    return held !== undefined && held.parent?.number === issue.number && (child.updatedAt === undefined || held.updatedAt >= child.updatedAt) ? held : undefined
  })
  const children = nodes.map((child, index): IssueRef => ({ ref: refKey(child.repo ?? graph.repo, child.number), state: stateOf(fresh[index]?.state ?? child.state), ...(child.stateReason === 'NOT_PLANNED' ? { notPlanned: true as const } : {}) }))
  const linked = new Set(children.map((child) => child.ref))
  const problems: string[] = []
  if (issue.subIssues.hasNextPage) problems.push('sub-issue list is incomplete')
  const section = /^##\s+Stories\s*\r?\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im.exec(issue.body)?.[1]
  if (section === undefined) problems.push(NO_STORIES_HEADING)
  else {
    const lines = section.split('\n')
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? ''
      if (!/^\s*(?:[-*+]\s|\|)/.test(line) || /^\s*\|[\s:|-]+\|\s*$/.test(line)) continue
      const withUrls = line.replace(ISSUE_URL_ANYWHERE, '$<owner>/$<name>#$<number>')
      const refs = extractMarkerRefs(withUrls, graph.repo)
      if (refs.length === 0) {
        if (/^\s*\|/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[index + 1] ?? '')) continue
        problems.push(`unfiled story: ${line.trim().replace(/^[-*+]\s*/, '')}`)
      }
      for (const ref of refs) if (!linked.has(ref.key)) problems.push(`${ref.label} is not linked as a sub-issue`)
    }
  }
  nodes.forEach((child, index) => {
    if (!hasDoneWhenSection(fresh[index]?.body ?? child.body)) problems.push(`${child.repo && child.repo.toLowerCase() !== repo ? child.repo : ''}#${child.number} has no ## Done when heading`)
  })
  return { children, problems }
}

export function reviewItemsOf(issue: GraphIssue, graph: Graph): IssueFacts['reviewItems'] {
  // A PR merged into the default branch while the issue stayed open.
  if (issue.state !== 'OPEN' || !mergedPullRequest(issue, graph)) return []
  return unacceptedReviewItems(issue)
}

/** Maps one cached issue graph to `IssueFacts`. docketship#3379: with `only`, the facts of those issue numbers alone, in graph order; the graph is still read whole. */
export function issueFactsFromGraph(graph: Graph, ctx: IssueFactsContext, only?: ReadonlySet<number>): IssueFacts[] {
  const repo = graph.repo
  const isEpic = (i: GraphIssue): boolean => i.labels.includes('epic')
  // dataFindings come from the one classifier: its reason codes for cycle, dropped blocker, no epic and blocker overflow.
  const classified = new Map(classify(graph, { ...(ctx.lint === undefined ? {} : { lint: ctx.lint }), ...(ctx.knownFeatures === undefined ? {} : { knownFeatures: ctx.knownFeatures }) }, { repoRiskLow: false }, { now: ctx.now, only }).map((c) => [c.number, c]))
  const childrenOf = new Map<number, IssueRef[]>()
  for (const i of graph.issues) {
    // A `standing` issue (the audit digest) stays open by design, so it is not a story of its epic.
    if (i.parent === null || i.labels.includes('standing')) continue
    const ref: IssueRef = { ref: refKey(repo, i.number), state: stateOf(i.state) }
    const held = childrenOf.get(i.parent.number)
    if (held === undefined) childrenOf.set(i.parent.number, [ref])
    else held.push(ref)
  }

  return (only === undefined ? graph.issues : graph.issues.filter((issue) => only.has(issue.number))).map((issue): IssueFacts => {
    const epic = isEpic(issue)
    const epicChildren = epic ? epicChildrenOf(issue, graph) : null
    const closed = issue.state === 'CLOSED'
    const openOwner = closed ? [] : unacceptedReviewItems(issue)
    const c = classified.get(issue.number)
    const marker = markerOf(issue.body, issue.comments)
    const blockedBy = issue.blockedBy.nodes.map((b): IssueRef => ({ ref: refKey(b.repository?.nameWithOwner ?? repo, b.number), state: stateOf(b.state) }))
    // Epics and closed issues carry no parked or question entries, as classifier-rows.ts reads them.
    const parked = epic || closed ? [] : (parkedQuestions(issue) ?? [])
    const answered = epic || closed ? [] : answeredEntries(issue.body)
    // docketship#308: every `## Parked` bullet carries an Answer child and no `**Parked:**` comment stands, so the owner has answered what the thread last asked.
    const parkedAnswered = !epic && !closed && parked.length === 0 && parkedAllAnswered(issue.body)
    // docketship#4512: a closed story keeps the post-merge questions it was parked with, so a card can ask them.
    const closedAsks = closed && !epic ? (parkedQuestions(issue) ?? []).filter((bullet) => postMergeAsked(bullet) !== null) : []
    const findings: DataFinding[] = (c?.reasons ?? []).flatMap((r) => {
      const code = FINDING_CODE_OF[r.code]
      return code === undefined ? [] : [{ code, text: r.text }]
    })
    const epicNumber = epic ? null : (c?.epic ?? null)
    const bold = boldDoneWhenLint(issue.body)
    const related = relatedLint(issue, epic)
    const cmdLint = epic || closed ? [] : [...doneWhenCmdLint(issue.body), ...runnabilityLint(issue)]
    return {
      key: epic ? epicKeyOf(repo, issue.number) : storyKeyOf(repo, issue.number),
      repo,
      number: issue.number,
      kind: epic ? 'epic' : 'story',
      title: issue.title,
      url: issue.url,
      state: closed ? 'closed' : 'open',
      stateReason: issue.stateReason,
      createdAt: issue.createdAt ?? issue.updatedAt,
      updatedAt: issue.updatedAt,
      closedAt: issue.closedAt ?? null,
      labels: [...issue.labels],
      ...(issue.assignees === undefined ? {} : { assignees: [...issue.assignees] }),
      ...(issue.author === undefined ? {} : { author: { ...issue.author } }),
      ...(issue.approvedBy === undefined ? {} : { approvedBy: issue.approvedBy === null ? null : { ...issue.approvedBy } }),
      ...(issue.heldBy === undefined ? {} : { heldBy: issue.heldBy === null ? null : { ...issue.heldBy } }),
      ...(issue.markerBy === undefined ? {} : { markerBy: { ...issue.markerBy } }),
      ...(issue.outsideText === undefined ? {} : { outsideText: issue.outsideText.map((entry) => ({ ...entry })) }),
      ...(issue.recentComments === undefined ? {} : { recentComments: issue.recentComments.map((comment) => ({ ...comment })) }),
      marker,
      blockedBy,
      ...(issue.blockedBy.unlisted ? { unlistedBlockers: issue.blockedBy.unlisted } : {}),
      markerRefs: markerRefsOf(marker, graph),
      ...(parkedAnswered ? { parkedAnswered: true as const } : {}),
      hasDoneWhen: hasDoneWhenSection(issue.body), ...(epic || closed ? {} : { ...ownerInputFacts(issue.body, issue.comments), ...askFactsOf(issue.body) }),
      ...(issue.bodyEdit === undefined ? {} : { bodyEdit: issue.bodyEdit }), ...(closed ? {} : { doneCheckDigest: doneCheckDigest(issue.body), doneWhenPaths: doneWhenPaths(issue.body) }),
      lint: [...(bold === null ? [] : [bold]), ...(related === null ? [] : [related]), ...cmdLint, ...(ctx.lint?.get(issue.number) ?? [])],
      parked,
      ...(closedAsks.length === 0 ? {} : { closedAsks }),
      reproPosted: issue.comments.some((comment) => REPRO_HEADER.test(comment)),
      questions: epic || closed ? [] : questionsOf(issue.body, parked),
      report: reportOf(issue.body, issue.comments),
      ...(answered.length === 0 ? {} : { answered }),
      ...briefOf(issue.comments, issue.briefAt),
      ...runOf(issue.comments, issue.prs, repo, graph.runPrs),
      reviewItems: reviewItemsOf(issue, graph),
      openOwnerItems: openOwner.length,
      ...(openOwner.length === 0 ? {} : { openOwnerItemTexts: openOwner.map((item) => item.text) }),
      children: epicChildren?.children ?? childrenOf.get(issue.number) ?? [],
      ...(epicChildren === null ? {} : { epicChildren: { problems: epicChildren.problems } }),
      epic: epicNumber === null ? null : epicKeyOf(repo, epicNumber),
      dataFindings: findings,
      closingPrs: issue.prs.filter((p) => p.state === 'OPEN').map((p): PrRef => ({ repo, number: p.number, url: prUrl(repo, p.number) })),
      ...mergedPrsOf(issue.prs),
    }
  })
}

/** docketship#4798: `{ mergedPrs }` when the issue's closing list holds a merged PR, else nothing. docketship#26: `closedPrs` likewise for a PR closed without a merge. */
function mergedPrsOf(prs: ReadonlyArray<{ number: number; state: string }>): { mergedPrs?: number[]; closedPrs?: number[] } {
  const merged = prs.filter((p) => p.state === 'MERGED').map((p) => p.number)
  const closed = prs.filter((p) => p.state === 'CLOSED').map((p) => p.number)
  return { ...(merged.length === 0 ? {} : { mergedPrs: merged }), ...(closed.length === 0 ? {} : { closedPrs: closed }) }
}

/** docketship#2349: `{ review }` when a comment of the PR holds a review thread's findings block, else nothing, so a PR with no review thread keeps the snapshot it had. */
function reviewOf(comments: readonly string[] | undefined): { review: ReviewBlock } | Record<string, never> {
  const review = comments === undefined ? null : latestReviewBlock(comments)
  return review === null ? {} : { review }
}

const pushTo = (index: Map<number, number[]>, key: number, value: number): void => {
  const held = index.get(key)
  if (held === undefined) index.set(key, [value])
  else held.push(value)
}

/** The in-repo open-issue edge list `blockedByCycle` reads for one issue; null for an issue it does not read (closed or absent). */
const cycleEdgesOf = (repo: string, issue: GraphIssue | undefined): string | null =>
  issue?.state !== 'OPEN' ? null : issue.blockedBy.nodes.filter((b) => !b.repository?.nameWithOwner || b.repository.nameWithOwner.toLowerCase() === repo).map((b) => b.number).join(',')

/**
 * docketship#3379: `graph`'s issue facts from `prevFacts`, the facts of `prev`, when `graph` is `prev` with some issues moved: every issue that did not move keeps its object, and the
 * graph-level reads (repo, default branch, held marker refs and Run-step PRs) are the same objects. The facts of each moved issue are rebuilt, and so are the facts of each issue that reads one:
 * its parent before and after (`children`), each epic listing it as a sub-issue (`epicChildrenOf`), each issue under it (classify's ancestor walk, for `epic` and `no-epic`), each story whose
 * blocked marker names it (`markerRefsOf`), and each issue that joined or left a `blocked_by` cycle. Every other issue keeps its facts object. Null when the graphs do not fit that shape, or when
 * more than half the issues need rebuilding and one whole pass costs less.
 */
function issueFactsAfter(prev: Graph, prevFacts: readonly IssueFacts[], graph: Graph, ctx: IssueFactsContext): IssueFacts[] | null {
  if (graph.repo !== prev.repo || graph.defaultBranch !== prev.defaultBranch || graph.markerRefs !== prev.markerRefs || graph.runPrs !== prev.runPrs) return null
  const before = issuesByNumber(prev)
  const after = issuesByNumber(graph)
  if (prevFacts.length !== prev.issues.length || before.size !== prev.issues.length || after.size !== graph.issues.length) return null
  const moved: number[] = []
  for (const issue of graph.issues) if (before.get(issue.number) !== issue) moved.push(issue.number)
  for (const number of before.keys()) if (!after.has(number)) moved.push(number)
  if (moved.length === 0) return [...prevFacts]
  if (moved.length * 2 > graph.issues.length) return null
  const repo = graph.repo.toLowerCase()
  const children = new Map<number, number[]>()
  const listedIn = new Map<number, number[]>()
  for (const issue of graph.issues) {
    if (issue.parent) pushTo(children, issue.parent.number, issue.number)
    for (const node of issue.subIssues?.nodes ?? []) if (node.repo === undefined || node.repo.toLowerCase() === repo) pushTo(listedIn, node.number, issue.number)
  }
  const markedBy = new Map<number, number[]>()
  for (const fact of prevFacts) {
    for (const { ref } of fact.markerRefs) {
      const at = ref.lastIndexOf('#')
      if (ref.slice(0, at).toLowerCase() === repo) pushTo(markedBy, Number(ref.slice(at + 1)), fact.number)
    }
  }
  const dirty = new Set<number>()
  const below = new Set<number>()
  let edgesMoved = false
  for (const number of moved) {
    const was = before.get(number)
    const is = after.get(number)
    dirty.add(number)
    if (was?.parent) dirty.add(was.parent.number)
    if (is?.parent) dirty.add(is.parent.number)
    for (const epic of listedIn.get(number) ?? []) dirty.add(epic)
    for (const reader of markedBy.get(number) ?? []) dirty.add(reader)
    const queue = [...(children.get(number) ?? [])]
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      if (below.has(next)) continue
      below.add(next)
      dirty.add(next)
      queue.push(...(children.get(next) ?? []))
    }
    if (cycleEdgesOf(repo, was) !== cycleEdgesOf(repo, is)) edgesMoved = true
  }
  if (edgesMoved) {
    const cycleAfter = blockedByCycle(graph)
    for (const fact of prevFacts) if (fact.dataFindings.some((finding) => finding.code === 'cycle') !== cycleAfter.has(fact.number)) dirty.add(fact.number)
  }
  if (dirty.size * 2 > graph.issues.length) return null
  const held = new Map(prevFacts.map((fact) => [fact.number, fact]))
  const rebuilt = new Map(issueFactsFromGraph(graph, ctx, dirty).map((fact) => [fact.number, fact]))
  const facts: IssueFacts[] = []
  for (const issue of graph.issues) {
    const fact = rebuilt.get(issue.number) ?? held.get(issue.number)
    if (fact === undefined) return null
    facts.push(fact)
  }
  return facts
}

/** Maps the work graph's PR, env and branch nodes. `reviewedSha` looks up the reviewed-sha comment by `pr:owner/repo#N`. */
export function prSnapshotsFromWorkGraph(graph: WorkGraph, reviewedSha: (prKey: string) => string | null = () => null): { prs: PrSnapshot[]; envs: EnvSnapshot[]; branches: BranchSnapshot[] } {
  const byKey = new Map<string, WorkGraphNode>(graph.nodes.map((n) => [n.key, n]))
  const closesOf = new Map<string, WorkGraphEdge[]>()
  for (const e of graph.edges) {
    if (e.kind === 'closes') closesOf.set(e.from, [...(closesOf.get(e.from) ?? []), e])
  }
  // A `closes` edge always points at a story key, even when the issue is an epic; the epic node tells them apart.
  const subjectOf = (to: string): SubjectKey | null => {
    const node = byKey.get(to)
    if (node?.kind !== 'story' || node.number === null) return null
    return byKey.get(epicKeyOf(node.repo, node.number))?.kind === 'epic' ? epicKeyOf(node.repo, node.number) : storyKeyOf(node.repo, node.number)
  }
  const prs: PrSnapshot[] = []
  const envs: EnvSnapshot[] = []
  const branches: BranchSnapshot[] = []
  for (const node of graph.nodes) {
    if (node.kind === 'pr') {
      prs.push({
        key: prKeyOf(node.repo, node.number),
        repo: node.repo,
        number: node.number,
        title: node.title,
        url: node.url,
        isDraft: node.isDraft,
        checks: node.checks,
        mergeable: node.mergeable,
        reviewDecision: node.reviewDecision,
        headRef: node.headRef,
        baseRef: node.baseRef,
        headSha: node.headSha ?? null,
        labels: [...node.labels],
        createdAt: node.createdAt,
        body: node.body,
        files: [...node.files],
        filesTruncated: node.filesTruncated,
        closes: (closesOf.get(node.key) ?? []).flatMap((e) => subjectOf(e.to) ?? []),
        reviewedSha: reviewedSha(node.key),
        ...(node.fileStats === undefined ? {} : { fileStats: node.fileStats }),
        ...(node.releasePrs === undefined ? {} : { releasePrs: node.releasePrs }),
        ...briefOf(node.comments ?? []),
        ...runOf(node.comments ?? [], [], node.repo, undefined, node.number),
        ...reviewOf(node.comments),
        ...(node.author === undefined ? {} : { author: node.author }),
        ...(node.authorIsBot === undefined ? {} : { authorIsBot: node.authorIsBot }),
        ...(node.bodyEdit === undefined ? {} : { bodyEdit: node.bodyEdit }),
        ...(node.requestedReviewers === undefined ? {} : { requestedReviewers: [...node.requestedReviewers] }),
        ...(node.reviewRequestedAt === undefined ? {} : { reviewRequestedAt: node.reviewRequestedAt }),
        ...(node.lastPushAt === undefined ? {} : { lastPushAt: node.lastPushAt }),
        // #1091: the failure signature is the context's conclusion (a CheckRun) or state (a StatusContext), as GitHub reports it.
        ...(node.checksRunning === true ? { checksRunning: true as const } : {}),
        ...(node.pendingStatus === undefined ? {} : { pendingStatus: node.pendingStatus }),
        ...(node.checksAt === undefined ? {} : { checksAt: node.checksAt }),
        ...(node.inMergeQueue === undefined ? {} : { inMergeQueue: true as const }),
        ...doneWhenOf(node.comments ?? []),
        ...(doneWhenUnrunnableOnly(node.comments ?? [], node.headSha ?? null) ? { doneWhenUnrunnable: true as const } : {}),
        ...(node.checkContexts === undefined ? {} : { checkContexts: node.checkContexts.map((c) => ({ name: c.name, conclusion: c.conclusion, state: c.state })) }),
        ...(node.failingCheckContexts === undefined ? {} : { failingChecks: node.failingCheckContexts.map((c) => ({ name: c.name, signature: c.conclusion ?? c.state ?? '' })) }),
      })
    } else if (node.kind === 'env') {
      envs.push({ key: envKeyOf(node.repo, node.branch), repo: node.repo, branch: node.branch, sha: node.sha, checks: node.checks })
    } else if (node.kind === 'branch') {
      branches.push({ key: node.key, repo: node.repo, branch: node.branch, sha: node.sha, author: node.author, lastCommitAt: node.lastCommitAt, ahead: node.ahead, url: node.url })
    }
  }
  return { prs, envs, branches }
}

/** #896: the work graph of `prWork` over `graphs`, as the derive reads it: PR, env, epic and story nodes. */
export function workGraphOf(graphs: readonly Graph[], prWork: readonly RepoWork[]): WorkGraph {
  return buildWorkGraph({ repoWork: prWork, issueGraphs: graphs })
}

const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((item, i) => item === b[i])

export interface GithubSourceDeps {
  /** The issue graphs the bridge holds now (from `GraphStore`), one per repo. */
  graphs: () => Array<{ repo: string; graph: Graph }>
  /** #896: each repo's PR work the reader holds, or null before every tracked repo's first PR read. Absent: no PR or env snapshots. */
  prWork?: () => readonly RepoWork[] | null
  lint?: (repo: string) => ReadonlyMap<number, readonly string[]> | undefined
  /** docketship#949, #4794: the feature names of a repo's own feature map, or undefined when none is held (that repo's `journey:` items are not checked). A map that moves is a new set object. */
  knownFeatures?: (repo: string) => ReadonlySet<string> | undefined
  reviewedSha?: (prKey: string) => string | null
  /** #1237: the reader's degraded state, read on every snapshot. It becomes the snapshot's `problem`, which `recordHealth` writes to the health registry. Absent: no problem. */
  problem?: () => SourceProblem | null
  now: () => Date
}

export interface GithubSource {
  snapshot(): GithubSnapshot
  /**
   * #546: `snapshot()` as steps. The generator yields after each repo whose issue facts it computed (a repo served from the cache costs
   * nothing and does not yield), and its return value is the snapshot. A caller that gives the event loop a turn between steps keeps
   * each synchronous stretch to one repo's facts.
   */
  steps(): Generator<void, GithubSnapshot, void>
}

/**
 * The first instant after `now` at which `classify` would read these facts differently: it reads the clock only to tell whether a deferred
 * marker's `until` day has passed. `Infinity` when no deferral is still pending.
 */
export function validUntil(facts: readonly IssueFacts[], now: Date): number {
  let earliest = Number.POSITIVE_INFINITY
  for (const fact of facts) {
    const until = fact.marker?.status === 'deferred' ? fact.marker.until : null
    if (until === null || until === undefined) continue
    const end = deferredEnd(until)
    if (end > now.getTime() && end < earliest) earliest = end
  }
  return earliest
}

/**
 * #510: the derive runs back to back and the held graphs change rarely, so each graph's issue facts and the work graph's PR snapshots
 * are computed once per graph object (a graph that GitHub changed is a new object) and, for issue facts, until the next deferral ends
 * and for the same lint map and feature map. The reviewed sha is read on every snapshot because Mark reviewed changes it without a new work graph.
 * #896: the work graph is built here from the same issue graphs the issue facts come from, so a PR's `closes` edge and the issue it
 * names are one copy of the same age; it is built again only when an issue graph or a repo's PR work is a new object.
 */
/**
 * A `blockedBy` or marker-ref entry carries a copy of its blocker's state, refreshed only when the blocked issue itself is re-read, so closing the blocker never unblocked the dependent
 * (2026-11-10: #2368 read "Blocked on #2695" after #2695 closed). A blocker the snapshot holds, in any served repo, supplies its own current state; the embedded state stays for a blocker it does not hold.
 * One map of held states per snapshot; an issue with no entry to change keeps its object.
 */
export function withHeldBlockerStates(issues: IssueFacts[]): IssueFacts[] {
  const held = new Map<string, IssueRef['state']>()
  for (const issue of issues) held.set(refKey(issue.repo, issue.number), issue.state)
  const resolve = (refs: readonly IssueRef[]): IssueRef[] | null => {
    let changed = false
    const next = refs.map((entry): IssueRef => {
      const state = held.get(entry.ref.toLowerCase())
      if (state === undefined || state === entry.state) return entry
      changed = true
      return { ...entry, state }
    })
    return changed ? next : null
  }
  return issues.map((issue) => {
    if (issue.blockedBy.length === 0 && issue.markerRefs.length === 0) return issue
    const blockedBy = resolve(issue.blockedBy)
    const markerRefs = resolve(issue.markerRefs)
    if (blockedBy === null && markerRefs === null) return issue
    return { ...issue, ...(blockedBy === null ? {} : { blockedBy }), ...(markerRefs === null ? {} : { markerRefs }) }
  })
}

/**
 * Adds to each issue's `closingPrs` the open PRs whose own closing list names it, or whose body names it with `refs #N`. An issue's PR list is read with the issue, so a PR opened since that read
 * is missing there while the PR read already names the issue (2026-11-08: the hub closed 10 stories as done-claimed with their PRs still open).
 * `defaultBranchOf` is a repo's default branch, or null when unknown.
 */
function withPrSideClosers(issues: IssueFacts[], prs: readonly PrSnapshot[], defaultBranchOf: (repo: string) => string | null): IssueFacts[] {
  const closers = new Map<string, PrRef[]>()
  const add = (key: string, pr: PrSnapshot): void => {
    const lower = key.toLowerCase()
    const held = closers.get(lower) ?? []
    if (!held.some((ref) => ref.repo === pr.repo && ref.number === pr.number)) closers.set(lower, [...held, { repo: pr.repo, number: pr.number, url: pr.url }])
  }
  // docketship#3074: a PR that names a story with `refs #N` holds no closing keyword, so GitHub lists no closing issue, but the PR is the story's open work.
  // The PR's own `closes` stays as GitHub reads it, so merging a refs PR does not close the story.
  for (const pr of prs) {
    for (const key of pr.closes) add(key, pr)
    for (const key of storyKeysRefsIn(pr.body, pr.repo)) add(key, pr)
    // docketship#358: GitHub fills a PR's closing list only for a PR into the default branch, so a stacked PR with `Closes #N` has `closes: []` and its story reads Ready. The body's closing keyword
    // makes the PR the story's open work; the PR's own `closes` stays as GitHub reads it, so merging a stacked PR into a feature branch does not close the story.
    const defaultBranch = defaultBranchOf(pr.repo)
    if (defaultBranch !== null && pr.baseRef !== defaultBranch) for (const number of closingIssuesFromBody(pr.body, pr.repo)) add(storyKeyOf(pr.repo, number), pr)
  }
  if (closers.size === 0) return issues
  return issues.map((issue) => {
    const extra = (closers.get(issue.key.toLowerCase()) ?? []).filter((ref) => !issue.closingPrs.some((held) => held.repo.toLowerCase() === ref.repo.toLowerCase() && held.number === ref.number))
    return extra.length === 0 ? issue : { ...issue, closingPrs: [...issue.closingPrs, ...extra] }
  })
}

/** One repo's PR and env snapshots, with the PR work and the issue graph signature they were built from. */
interface PrSide {
  work: RepoWork
  graph: Graph | undefined
  signature: string
  prs: PrSnapshot[]
  envs: EnvSnapshot[]
  branches: BranchSnapshot[]
}

/** docketship#3404: `work`'s PR side from the cache when its work is the same object and `graph` gives the PR side the signature it was built with; else built from this repo's work and graph alone. */
function prSideOf(held: Map<string, PrSide>, work: RepoWork, graph: Graph | undefined): PrSide {
  const kept = held.get(work.repo)
  if (kept !== undefined && kept.work === work) {
    if (kept.graph === graph) return kept
    const signature = prSideSignature(graph, work)
    if (signature === kept.signature) {
      kept.graph = graph
      return kept
    }
  }
  const built: PrSide = { work, graph, signature: prSideSignature(graph, work), ...prSnapshotsFromWorkGraph(workGraphOf(graph === undefined ? [] : [graph], [work])) }
  held.set(work.repo, built)
  return built
}

export function createGithubSource(deps: GithubSourceDeps): GithubSource {
  const issueCache = new WeakMap<Graph, { validUntil: number; lint: ReadonlyMap<number, readonly string[]> | undefined; features: ReadonlySet<string> | undefined; facts: IssueFacts[] }>()
  // docketship#3404: each repo's PR and env snapshots, kept while the repo's PR work is the same object and its issue graph gives the PR side the same signature (`prSideSignature`).
  // A write to one issue gives its repo a new graph object but usually the same signature, and a write to one repo's PRs moves that repo alone.
  const prSides = new Map<string, PrSide>()
  let prCache: { sides: readonly PrSide[]; prs: PrSnapshot[]; envs: EnvSnapshot[]; branches: BranchSnapshot[] } | null = null
  // docketship#3379: each repo's graph of the last snapshot, so a new graph that keeps most issue objects rebuilds only the facts that read a moved issue (`issueFactsAfter`).
  const lastGraph = new Map<string, Graph>()
  // docketship#2873: the hub's page-rows compute reuses a row whose inputs are the same objects as the compute before. A PR keeps its object while its reviewed sha is the same,
  // and an issue that a blocker's held state or a PR-side closer copied keeps the copy while the copied fields are the same.
  const withSha = new WeakMap<PrSnapshot, PrSnapshot>()
  const carried = new WeakMap<IssueFacts, { sig: string; out: IssueFacts }>()
  const steady = (sources: readonly IssueFacts[], outs: IssueFacts[]): IssueFacts[] =>
    outs.map((out, i) => {
      const source = sources[i]
      if (source === undefined || out === source) return out
      const sig = JSON.stringify([out.blockedBy, out.markerRefs, out.closingPrs])
      const held = carried.get(source)
      if (held !== undefined && held.sig === sig) return held.out
      carried.set(source, { sig, out })
      return out
    })
  function* steps(): Generator<void, GithubSnapshot, void> {
    const now = deps.now()
    const issues: IssueFacts[] = []
    const problem = deps.problem?.() ?? null
    const held = deps.graphs()
    for (const { repo, graph } of held) {
      const lint = deps.lint?.(repo)
      const features = deps.knownFeatures?.(repo)
      const held = issueCache.get(graph)
      const last = lastGraph.get(repo)
      lastGraph.set(repo, graph)
      if (held !== undefined && now.getTime() < held.validUntil && held.lint === lint && held.features === features) {
        issues.push(...held.facts)
        continue
      }
      const ctx: IssueFactsContext = { now, lint, knownFeatures: features }
      const prior = last === undefined || last === graph ? undefined : issueCache.get(last)
      const reused = prior !== undefined && last !== undefined && now.getTime() < prior.validUntil && prior.lint === lint && prior.features === features ? issueFactsAfter(last, prior.facts, graph, ctx) : null
      const facts = reused ?? issueFactsFromGraph(graph, ctx)
      issueCache.set(graph, { validUntil: validUntil(facts, now), lint, features, facts })
      issues.push(...facts)
      yield
    }
    const resolved = withHeldBlockerStates(issues)
    const work = deps.prWork?.() ?? null
    if (work === null) return { issues: steady(issues, resolved), prs: [], envs: [], problem }
    const graphOf = new Map(held.map((h) => [h.graph.repo, h.graph]))
    const sides = work.map((w) => prSideOf(prSides, w, graphOf.get(w.repo)))
    for (const repo of [...prSides.keys()]) if (!work.some((w) => w.repo === repo)) prSides.delete(repo)
    if (prCache === null || !sameItems(prCache.sides, sides)) prCache = { sides, prs: sides.flatMap((side) => side.prs), envs: sides.flatMap((side) => side.envs), branches: sides.flatMap((side) => side.branches) }
    const reviewedSha = deps.reviewedSha ?? (() => null)
    const prs = prCache.prs.map((pr) => {
      const sha = reviewedSha(pr.key)
      const held = withSha.get(pr)
      if (held !== undefined && held.reviewedSha === sha) return held
      const next = { ...pr, reviewedSha: sha }
      withSha.set(pr, next)
      return next
    })
    return { issues: steady(issues, withPrSideClosers(resolved, prs, (repo) => graphOf.get(repo)?.defaultBranch ?? null)), prs, envs: prCache.envs, branches: prCache.branches, problem }
  }
  return {
    snapshot(): GithubSnapshot {
      const run = steps()
      for (;;) {
        const step = run.next()
        if (step.done) return step.value
      }
    },
    steps,
  }
}

/** The `askFacts` fact of a story body: absent when the body has no outcome paragraph and no Done-when bullet. */
function askFactsOf(body: string): { askFacts?: StoryAsk } {
  const facts = storyAskFacts(body)
  return facts === null ? {} : { askFacts: facts }
}
