// #1138: the only place the reusable mirror's types meet the picker's. The core (`types.ts`, `reduce.ts`) knows
// neither `GraphIssue` nor `OpenPr`; this adapter maps one held picker issue into the mirror, applies the pure reducer,
// and maps the answer back. A second consumer writes its own adapter and reuses the core unchanged.
import { z } from 'zod'
import { closingIssuesFromBody } from '../closing-keywords.js'
import { cutUntrusted, outsideAssociation } from '../../core/trust.js'
import type { MirrorIssue, MirrorMeta, MirrorPr, WebhookEvent } from '../types.js'
import { parseStatusComment } from '../../producer/common/status-comment.js'
import { parseBriefComment } from '../../core/brief.js'
import type { Graph, GraphIssue } from '../../producer/issue-graph/schema.js'
import type { OpenPr, RepoWorkHeld } from '../../producer/pr-graph/fetch.js'
import { CheckSchema, GraphIssueSchema, OpenPrSchema } from '../../producer/runtime/held-store.js'

const upper = (state: 'open' | 'closed'): 'OPEN' | 'CLOSED' => (state === 'open' ? 'OPEN' : 'CLOSED')
const lower = (state: 'OPEN' | 'CLOSED'): 'open' | 'closed' => (state === 'OPEN' ? 'open' : 'closed')

// #1180: the picker's fields the mirror's own records do not model ride in each record's `ext`, so a record the sync publisher wrote
// rebuilds the picker's whole `GraphIssue` / `OpenPr` on a bridge that never read GitHub itself.

/** The `GraphIssue` fields an `ext` carries: the closing PRs, the newest comment authors, the blocker list with its total, and the sub-issue page flag. */
const IssueExtSchema = z.object({
  recentComments: GraphIssueSchema.shape.recentComments,
  author: GraphIssueSchema.shape.author,
  bodyEdit: GraphIssueSchema.shape.bodyEdit,
  approvedBy: GraphIssueSchema.shape.approvedBy,
  heldBy: GraphIssueSchema.shape.heldBy,
  markerBy: GraphIssueSchema.shape.markerBy,
  briefAt: GraphIssueSchema.shape.briefAt,
  outsideText: GraphIssueSchema.shape.outsideText,
  prs: GraphIssueSchema.shape.prs,
  blockedBy: GraphIssueSchema.shape.blockedBy,
  subIssuesHasNextPage: z.boolean().optional(),
})

/** The `OpenPr` fields the mirror's PR record carries itself; every other field rides in `ext`. */
const MIRRORED_PR_FIELDS = new Set<string>(['number', 'title', 'isDraft', 'baseRef', 'headRef', 'headSha', 'labels', 'checks', 'createdAt'])
const PrExtSchema = OpenPrSchema.omit({ number: true, title: true, isDraft: true, baseRef: true, headRef: true, headSha: true, labels: true, checks: true, createdAt: true })

/** The meta fields the picker owns: `issues` is true once an issues publish landed, `branches` is set once a work publish landed. */
const MetaExtSchema = z.object({
  issues: z.literal(true).optional(),
  branches: z.array(z.object({ name: z.string(), sha: z.string(), checks: CheckSchema })).optional(),
  /** docketship#425: `PushedBranch` of each branch a work read found with commits the default branch lacks; absent until a work read that read them landed. */
  pushedBranches: z.array(z.object({ name: z.string(), sha: z.string(), author: z.string().nullable(), authorIsBot: z.boolean(), lastCommitAt: z.string(), ahead: z.number(), hasPr: z.boolean() })).optional(),
})
type MetaExt = z.infer<typeof MetaExtSchema>

/** The picker side of a repo's meta, or an empty one when the record carries none or an unreadable one. */
function metaExtOf(meta: MirrorMeta): MetaExt {
  const parsed = MetaExtSchema.safeParse(meta.ext ?? {})
  return parsed.success ? parsed.data : {}
}

/** The picker's held issue as the mirror holds it. Comment ids are unknown here, so they read null. */
export function graphIssueToMirror(issue: GraphIssue): MirrorIssue {
  return {
    number: issue.number,
    title: issue.title,
    state: lower(issue.state),
    stateReason: issue.stateReason?.toLowerCase() ?? null,
    body: issue.body,
    url: issue.url,
    updatedAt: issue.updatedAt,
    ...(issue.createdAt === undefined ? {} : { createdAt: issue.createdAt }),
    ...(issue.closedAt === undefined ? {} : { closedAt: issue.closedAt }),
    labels: issue.labels.map((name) => ({ name, ...(issue.labelColors?.[name] === undefined ? {} : { color: issue.labelColors[name] }) })),
    ...(issue.assignees === undefined ? {} : { assignees: issue.assignees }),
    comments: issue.comments.map((body) => ({ id: null, body })),
    ...(issue.parent === undefined
      ? {}
      : { parent: issue.parent === null ? null : { number: issue.parent.number, state: lower(issue.parent.state), labels: issue.parent.labels } }),
    blockedBy: issue.blockedBy.nodes.map((node) => ({
      number: node.number,
      state: lower(node.state),
      ...(node.repository?.nameWithOwner === undefined ? {} : { repo: node.repository.nameWithOwner }),
    })),
    ...(issue.blockedBy.unlisted === undefined ? {} : { unlistedBlockers: issue.blockedBy.unlisted }),
    ...(issue.subIssues === undefined
      ? {}
      : {
          subIssues: issue.subIssues.nodes.map((node) => ({
            number: node.number,
            title: node.title,
            state: lower(node.state),
            ...(node.stateReason === undefined ? {} : { stateReason: node.stateReason?.toLowerCase() ?? null }),
            body: node.body,
            labels: node.labels,
            ...(node.repo === undefined ? {} : { repo: node.repo }),
            ...(node.updatedAt === undefined ? {} : { updatedAt: node.updatedAt }),
          })),
        }),
    ext: {
      prs: issue.prs,
      blockedBy: issue.blockedBy,
      ...(issue.recentComments === undefined ? {} : { recentComments: issue.recentComments }),
      ...(issue.author === undefined ? {} : { author: issue.author }),
      ...(issue.bodyEdit === undefined ? {} : { bodyEdit: issue.bodyEdit }),
      ...(issue.approvedBy === undefined ? {} : { approvedBy: issue.approvedBy }),
      ...(issue.heldBy === undefined ? {} : { heldBy: issue.heldBy }),
      ...(issue.markerBy === undefined ? {} : { markerBy: issue.markerBy }),
      ...(issue.briefAt === undefined ? {} : { briefAt: issue.briefAt }),
      ...(issue.outsideText === undefined ? {} : { outsideText: issue.outsideText }),
      ...(issue.subIssues === undefined ? {} : { subIssuesHasNextPage: issue.subIssues.hasNextPage }),
    },
  }
}

/** The mirror issue back in the picker's shape, keeping the fields the mirror does not carry (recent authors, PR links). */
function mirrorIssueToGraph(issue: MirrorIssue, previous: GraphIssue): GraphIssue {
  const labels = issue.labels.map((label) => label.name)
  const labelColors = Object.fromEntries(issue.labels.flatMap((label) => (label.color === undefined ? [] : [[label.name, label.color]])))
  return {
    ...previous,
    number: issue.number,
    title: issue.title,
    state: upper(issue.state),
    stateReason: issue.stateReason === null ? null : issue.stateReason.toUpperCase(),
    body: issue.body,
    url: issue.url,
    updatedAt: issue.updatedAt,
    createdAt: issue.createdAt ?? previous.createdAt,
    closedAt: issue.closedAt ?? undefined,
    labels,
    labelColors: Object.keys(labelColors).length === 0 ? undefined : labelColors,
    ...(issue.assignees === undefined ? {} : { assignees: issue.assignees }),
    comments: issue.comments.map((comment) => comment.body),
    ...(issue.parent === undefined
      ? {}
      : { parent: issue.parent === null ? null : { number: issue.parent.number, state: upper(issue.parent.state), labels: issue.parent.labels } }),
    blockedBy: {
      // The blockers the mirror does not list (a page cut, another repo) stay counted: the held total minus the held nodes, plus the nodes now listed.
      total: issue.blockedBy === undefined ? previous.blockedBy.total : previous.blockedBy.total - previous.blockedBy.nodes.length + issue.blockedBy.length,
      nodes: (issue.blockedBy ?? []).map((node) => ({
        number: node.number,
        state: upper(node.state),
        stateReason: previous.blockedBy.nodes.find((held) => held.number === node.number)?.stateReason,
        repository: node.repo === undefined ? null : { nameWithOwner: node.repo },
      })),
      ...(issue.unlistedBlockers === undefined ? {} : { unlisted: issue.unlistedBlockers }),
    },
    ...(issue.subIssues === undefined
      ? {}
      : {
          subIssues: {
            nodes: issue.subIssues.map((node) => ({
              number: node.number,
              title: node.title,
              state: upper(node.state),
              ...(node.stateReason === undefined ? {} : { stateReason: node.stateReason?.toUpperCase() ?? null }),
              body: node.body,
              labels: node.labels,
              ...(node.repo === undefined ? {} : { repo: node.repo }),
              ...(node.updatedAt === undefined ? {} : { updatedAt: node.updatedAt }),
            })),
            hasNextPage: previous.subIssues?.hasNextPage ?? false,
          },
        }),
  }
}

/** The picker's held open PR as the mirror holds it. */
export function openPrToMirror(pr: OpenPr): MirrorPr {
  return {
    number: pr.number,
    title: pr.title,
    state: 'open',
    draft: pr.isDraft,
    headSha: pr.headSha,
    headRef: pr.headRef,
    baseRef: pr.baseRef,
    updatedAt: pr.createdAt,
    labels: pr.labels.map((name) => ({ name })),
    checks: pr.checks === 'none' ? 'unknown' : pr.checks, // mirror shape mapping, not a head read
    ext: Object.fromEntries(Object.entries(pr).filter(([field]) => !MIRRORED_PR_FIELDS.has(field))),
  }
}

/** The mirror PR back in the picker's shape, keeping the fields the mirror does not carry (files, mergeable, review). */
function mirrorPrToOpenPr(pr: MirrorPr, previous: OpenPr): OpenPr {
  return {
    ...previous,
    title: pr.title,
    isDraft: pr.draft,
    headSha: pr.headSha,
    headRef: pr.headRef,
    baseRef: pr.baseRef,
    labels: pr.labels.map((label) => label.name),
    checks: pr.checks === 'unknown' || pr.checks === 'neutral' ? 'none' : pr.checks, // mirror shape mapping, not a head read
  }
}

// --- whole-shape mappings (#1138): the mirror's repo as the picker holds it, and back ---

/** The required fields of a `GraphIssue`; a mirror-only bootstrap starts here and the mirror's values overwrite the rest. */
const blankIssue = (number: number): GraphIssue => ({
  number,
  title: '',
  state: 'OPEN',
  stateReason: null,
  body: '',
  url: '',
  updatedAt: '',
  labels: [],
  parent: null,
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
})

/** The held issue a record with no earlier copy starts from: the blank fields, then what its own `ext` carries. */
function previousIssueFromExt(issue: MirrorIssue): GraphIssue {
  const parsed = IssueExtSchema.safeParse(issue.ext ?? {})
  if (!parsed.success) return blankIssue(issue.number)
  const { recentComments, author, bodyEdit, approvedBy, heldBy, markerBy, briefAt, outsideText, prs, blockedBy, subIssuesHasNextPage } = parsed.data
  return {
    ...blankIssue(issue.number),
    prs,
    blockedBy,
    ...(recentComments === undefined ? {} : { recentComments }),
    ...(author === undefined ? {} : { author }),
    ...(bodyEdit === undefined ? {} : { bodyEdit }),
    ...(approvedBy === undefined ? {} : { approvedBy }),
    ...(heldBy === undefined ? {} : { heldBy }),
    ...(markerBy === undefined ? {} : { markerBy }),
    ...(briefAt === undefined ? {} : { briefAt }),
    ...(outsideText === undefined ? {} : { outsideText }),
    ...(subIssuesHasNextPage === undefined ? {} : { subIssues: { nodes: [], hasNextPage: subIssuesHasNextPage } }),
  }
}

const upperRefs = (refs: Record<string, 'open' | 'closed' | null>): Record<string, 'OPEN' | 'CLOSED' | null> =>
  Object.fromEntries(Object.entries(refs).map(([key, state]) => [key, state === null ? null : (state.toUpperCase() as 'OPEN' | 'CLOSED')]))

const upperRunPrs = (held: NonNullable<MirrorMeta['runPrs']>): NonNullable<Graph['runPrs']> =>
  Object.fromEntries(Object.entries(held).map(([key, pr]) => [key, pr === null ? null : { state: pr.state.toUpperCase() as 'OPEN' | 'MERGED' | 'CLOSED', baseRefName: pr.base }]))

/** #3274: the graph's named-PR reads as the meta holds them. */
export const lowerRunPrs = (held: NonNullable<Graph['runPrs']>): NonNullable<MirrorMeta['runPrs']> =>
  Object.fromEntries(Object.entries(held).map(([key, pr]) => [key, pr === null ? null : { state: pr.state.toLowerCase() as 'open' | 'merged' | 'closed', base: pr.baseRefName }]))

export const lowerRefs = (refs: Record<string, 'OPEN' | 'CLOSED' | null>): Record<string, 'open' | 'closed' | null> =>
  Object.fromEntries(Object.entries(refs).map(([key, state]) => [key, state === null ? null : (state.toLowerCase() as 'open' | 'closed')]))

/**
 * docketship#2744: records parsed from a store give each sub-issue node and each issue's PR entry its own copy of a body. A sub-issue node of this repo
 * takes its issue's own body string when the two are equal, and a PR entry takes the first body string seen for that PR number when equal, so the graph
 * holds one copy of each text. Only entries whose string changes are copied; the values the graph shows are the same.
 */
function shareBodies(repo: string, issues: GraphIssue[], only?: ReadonlySet<number>): GraphIssue[] {
  const bodies = new Map(issues.map((issue) => [issue.number, issue.body]))
  const prBodies = new Map<number, string>()
  const here = repo.toLowerCase()
  return issues.map((issue) => {
    // docketship#3379: an issue outside `only` keeps its object; its PR bodies still count as the first seen.
    if (only !== undefined && !only.has(issue.number)) {
      for (const pr of issue.prs) if (!prBodies.has(pr.number)) prBodies.set(pr.number, pr.body)
      return issue
    }
    let changed = false
    const prs = issue.prs.map((pr) => {
      const first = prBodies.get(pr.number)
      if (first === undefined) prBodies.set(pr.number, pr.body)
      else if (first === pr.body) {
        changed = true
        return { ...pr, body: first }
      }
      return pr
    })
    const subIssues = issue.subIssues === undefined
      ? undefined
      : {
          ...issue.subIssues,
          nodes: issue.subIssues.nodes.map((node) => {
            const own = node.repo === undefined || node.repo.toLowerCase() === here ? bodies.get(node.number) : undefined
            if (own === undefined || own !== node.body) return node
            changed = true
            return { ...node, body: own }
          }),
        }
    return changed ? { ...issue, prs, ...(subIssues === undefined ? {} : { subIssues }) } : issue
  })
}

/**
 * The mirror's repo as the picker's `Graph`. Fields the mirror does not carry (recent comment authors, closing PRs)
 * come from the held copy when there is one, else start empty until the next whole read.
 */
export function graphFromMirror(meta: MirrorMeta, issues: readonly MirrorIssue[], previous?: readonly GraphIssue[]): Graph {
  const held = new Map((previous ?? []).map((issue) => [issue.number, issue]))
  return {
    repo: meta.repo,
    defaultBranch: meta.defaultBranch,
    issues: shareBodies(meta.repo, issues.map((issue) => mirrorIssueToGraph(issue, held.get(issue.number) ?? previousIssueFromExt(issue))).sort((a, b) => a.number - b.number)),
    ...(meta.markerRefs === undefined ? {} : { markerRefs: upperRefs(meta.markerRefs) }),
    ...(meta.runPrs === undefined ? {} : { runPrs: upperRunPrs(meta.runPrs) }),
  }
}

/**
 * docketship#3379: `graph` with each record's issue in place of the one it held, as `graphFromMirror` with no held copy maps it; a record with no issue removes that number.
 * Every other issue keeps its object, so a facts source that diffs issues by object rebuilds only what moved.
 */
export function graphWithIssues(graph: Graph, records: ReadonlyArray<{ number: number; issue: MirrorIssue | undefined }>): Graph {
  const moved = new Set(records.map((record) => record.number))
  const issues = graph.issues.filter((issue) => !moved.has(issue.number))
  for (const { issue } of records) if (issue !== undefined) issues.push(mirrorIssueToGraph(issue, previousIssueFromExt(issue)))
  issues.sort((a, b) => a.number - b.number)
  return { ...graph, issues: shareBodies(graph.repo, issues, moved) }
}

/** The `OpenPr` fields the mirror does not carry, as a mirror-only bootstrap holds them until a work read lands. */
const blankPr = (repo: string, pr: MirrorPr): OpenPr => ({
  number: pr.number,
  title: pr.title,
  url: `https://github.com/${repo}/pull/${pr.number}`,
  isDraft: pr.draft,
  mergeable: 'UNKNOWN',
  baseRef: pr.baseRef,
  headRef: pr.headRef,
  headSha: pr.headSha,
  labels: pr.labels.map((label) => label.name),
  closingIssues: [],
  checks: pr.checks === 'unknown' || pr.checks === 'neutral' ? 'none' : pr.checks, // mirror shape mapping, not a head read
  createdAt: pr.updatedAt,
  body: '',
  reviewDecision: null,
  files: [],
  filesTruncated: false,
})

/**
 * The held PR a record with no earlier copy starts from: the blank fields, then what its own `ext` carries. A record with no complete `ext`
 * (a PR that arrived by webhook and has had no full read) has no closing list from GitHub, so its closing issues come from the body the
 * `pull_request` payload carried, for a PR into the default branch. A record with a complete `ext` keeps GitHub's list, empty or not.
 */
function previousPrFromExt(meta: Pick<MirrorMeta, 'repo' | 'defaultBranch'>, pr: MirrorPr): OpenPr {
  const blank = blankPr(meta.repo, pr)
  const parsed = PrExtSchema.safeParse(pr.ext ?? {})
  if (parsed.success) return { ...blank, ...parsed.data }
  const body = pr.body ?? ''
  return { ...blank, body, closingIssues: meta.defaultBranch !== null && pr.baseRef === meta.defaultBranch ? closingIssuesFromBody(body, meta.repo) : [] }
}

/** docketship#3074: the PR body the rows read: a complete `ext`'s, else the webhook payload's. The hub store's `refs` edges parse it. */
export const bodyOfMirrorPr = (meta: Pick<MirrorMeta, 'repo' | 'defaultBranch'>, pr: MirrorPr): string => previousPrFromExt(meta, pr).body

/** The issue numbers `pr` closes, as the picker's rows read them: GitHub's list from a complete `ext`, else the parse of the webhook body for a PR into the default branch. #2584 P4: the hub store's `closes` edges use the same list. */
export const closingIssuesOfMirrorPr = (meta: Pick<MirrorMeta, 'repo' | 'defaultBranch'>, pr: MirrorPr): number[] => previousPrFromExt(meta, pr).closingIssues

/**
 * docketship#4957: `work` with each record's PR in place of the one it held, as `workFromMirror` with no held copy maps it; a record with no PR removes that number. Every other PR keeps its
 * object, so the PR snapshot cache that keys on those objects rebuilds only what moved. `meta` is the one `work` was built from.
 */
export function workWithPrs(meta: MirrorMeta, work: RepoWorkHeld['work'], records: ReadonlyArray<{ number: number; pr: MirrorPr | undefined }>): RepoWorkHeld['work'] {
  const moved = new Set(records.map((record) => record.number))
  const prs = work.prs.filter((pr) => !moved.has(pr.number))
  for (const { pr } of records) if (pr !== undefined) prs.push(mirrorPrToOpenPr(pr, previousPrFromExt(meta, pr)))
  prs.sort((a, b) => a.number - b.number)
  return { ...work, prs }
}

/**
 * The mirror's open PRs as the picker's held work. The branch heads come from the meta's `ext` once a work publish
 * landed, and start empty before that.
 */
export function workFromMirror(meta: MirrorMeta, prs: readonly MirrorPr[], previous?: RepoWorkHeld): RepoWorkHeld {
  const held = new Map((previous?.work.prs ?? []).map((pr) => [pr.number, pr]))
  const ext = metaExtOf(meta)
  return {
    work: {
      repo: meta.repo,
      defaultBranch: meta.defaultBranch,
      prs: prs.map((pr) => mirrorPrToOpenPr(pr, held.get(pr.number) ?? previousPrFromExt(meta, pr))).sort((a, b) => a.number - b.number),
      branches: ext.branches ?? [],
      ...(ext.pushedBranches === undefined ? {} : { pushedBranches: ext.pushedBranches }),
    },
    pullsEtag: meta.pullsEtag ?? previous?.pullsEtag ?? null,
    checkEtags: { ...(previous?.checkEtags ?? {}), ...(meta.checkEtags ?? {}) },
  }
}

/** The mirror records one fresh whole-repo read lands as, with the issues side of the meta. */
export function mirrorStateFromGraph(etag: string | null, graph: Graph): { issues: MirrorIssue[]; meta: MirrorMeta } {
  return {
    issues: graph.issues.map(graphIssueToMirror),
    meta: {
      repo: graph.repo,
      defaultBranch: graph.defaultBranch,
      etag,
      ...(graph.markerRefs === undefined ? {} : { markerRefs: lowerRefs(graph.markerRefs) }),
      ...(graph.runPrs === undefined ? {} : { runPrs: lowerRunPrs(graph.runPrs) }),
      ext: { issues: true },
    },
  }
}

/** The mirror records one fresh work read lands as, with the work side of the meta. */
export function mirrorStateFromWork(held: RepoWorkHeld): { prs: MirrorPr[]; meta: Pick<MirrorMeta, 'repo' | 'defaultBranch' | 'pullsEtag' | 'checkEtags' | 'ext'> } {
  return {
    prs: held.work.prs.map(openPrToMirror),
    meta: { repo: held.work.repo, defaultBranch: held.work.defaultBranch, pullsEtag: held.pullsEtag, checkEtags: held.checkEtags, ext: { branches: held.work.branches, ...(held.work.pushedBranches === undefined ? {} : { pushedBranches: held.work.pushedBranches }) } },
  }
}

/** One side's meta fields: the issues side or the work side, each carrying only the fields it owns. */
export type MirrorMetaSide = Pick<MirrorMeta, 'repo' | 'defaultBranch' | 'etag' | 'markerRefs' | 'runPrs' | 'ext'> | Pick<MirrorMeta, 'repo' | 'defaultBranch' | 'pullsEtag' | 'checkEtags' | 'ext'>

/** Merges one side's meta fields into the repo's single meta record; each side owns its own fields and never erases the other's. Null when nothing differs. */
export function mergeMirrorMeta(existing: MirrorMeta | null, meta: MirrorMetaSide): MirrorMeta | null {
  const side = meta as Partial<MirrorMeta>
  const ext = existing?.ext === undefined && side.ext === undefined ? undefined : { ...existing?.ext, ...side.ext }
  const next: MirrorMeta = {
    repo: existing?.repo ?? side.repo!,
    defaultBranch: side.defaultBranch ?? existing?.defaultBranch ?? null,
    etag: side.etag !== undefined ? (side.etag ?? existing?.etag ?? null) : (existing?.etag ?? null),
    ...(side.markerRefs === undefined ? (existing?.markerRefs === undefined ? {} : { markerRefs: existing.markerRefs }) : { markerRefs: side.markerRefs }),
    ...(side.runPrs === undefined ? (existing?.runPrs === undefined ? {} : { runPrs: existing.runPrs }) : { runPrs: side.runPrs }),
    ...(side.pullsEtag === undefined ? (existing?.pullsEtag === undefined ? {} : { pullsEtag: existing.pullsEtag }) : { pullsEtag: side.pullsEtag }),
    ...(side.checkEtags === undefined ? (existing?.checkEtags === undefined ? {} : { checkEtags: existing.checkEtags }) : { checkEtags: side.checkEtags }),
    ...(ext === undefined ? {} : { ext }),
  }
  return existing !== null && JSON.stringify(existing) === JSON.stringify(next) ? null : next
}

/**
 * The record a fresh read lands as, keeping the comments the store already holds. A whole-repo save maps a comment to
 * `{ id: null, body }`; a webhook ingest stores GitHub's id, and an edited or deleted comment event matches by it, so a
 * comment that is still there with the same body keeps its stored record (id, author, time).
 */
export function keepCommentIds(fresh: MirrorIssue, stored: MirrorIssue | null | undefined): MirrorIssue {
  if (stored === null || stored === undefined || fresh.comments.every((comment) => comment.id !== null)) return fresh
  const unused = stored.comments.filter((comment) => comment.id !== null)
  const comments = fresh.comments.map((comment) => {
    if (comment.id !== null) return comment
    const at = unused.findIndex((held) => held.body === comment.body)
    return at < 0 ? comment : unused.splice(at, 1)[0]!
  })
  return { ...fresh, comments }
}

// docketship#3344: the webhook slices that move `approvedBy` and `outsideText`.
const LabelEventSchema = z.object({
  action: z.string(),
  label: z.object({ name: z.string() }),
  sender: z.object({ login: z.string(), type: z.string() }),
})
const CommentEventSchema = z.object({
  action: z.string().optional(),
  comment: z.object({
    id: z.number().int(),
    body: z.string().nullable().optional(),
    author_association: z.string().nullable().optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    user: z.object({ login: z.string(), type: z.string() }).nullable().optional(),
  }),
})

// docketship#3366: an `issues` `edited` delivery carries the issue's new body and its author's association.
const IssueEditEventSchema = z.object({
  action: z.literal('edited'),
  issue: z.object({
    body: z.string().nullable().optional(),
    author_association: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).nullable().optional(),
  }),
})

type OutsideEntry = NonNullable<GraphIssue['outsideText']>[number]

/** The `outsideText` entry the graph read would build for a comment, or null when the comment is not outside text (a trusted association, a bot, or no association carried). */
function outsideCommentOf(comment: z.infer<typeof CommentEventSchema>['comment'], body: string): OutsideEntry | null {
  const association = comment.author_association
  if (association === undefined || !outsideAssociation(association)) return null
  if (comment.user != null && comment.user.type !== 'User') return null
  return { login: comment.user?.login ?? null, association, kind: 'comment', text: cutUntrusted(body) }
}

/**
 * docketship#3366: replaces the `kind: 'body'` entry of `outsideText` with the one the graph read would build from the edited body: present for an outside author
 * with a non-blank body (first, as the read orders it), absent otherwise. A delivery that carries no association leaves the held entries as they are.
 */
function reduceBodyEdit(after: MirrorIssue, ext: NonNullable<MirrorIssue['ext']>, issue: z.infer<typeof IssueEditEventSchema>['issue']): MirrorIssue {
  const association = issue.author_association
  if (association === undefined || association === null) return after
  const held = IssueExtSchema.shape.outsideText.safeParse(ext.outsideText)
  const rest = (held.success ? (held.data ?? []) : []).filter((entry) => entry.kind !== 'body')
  const text = issue.body ?? ''
  const entry: OutsideEntry | null = outsideAssociation(association) && text.trim() !== '' ? { login: issue.user?.login ?? null, association, kind: 'body', text: cutUntrusted(text) } : null
  const next = entry === null ? rest : [entry, ...rest]
  const { outsideText: _held, ...others } = ext
  return { ...after, ext: next.length === 0 ? others : { ...others, outsideText: next } }
}

/**
 * docketship#3344: refreshes the picker's `ext` fields after an `issues` or `issue_comment` delivery, so a hold decided from them moves without a graph read.
 * A `labeled` or `unlabeled` delivery for `approved` sets `approvedBy` to the sender (a bot is any sender GitHub does not type `User`) or null; one for `on-hold` sets `heldBy` (docketship#3490) or null. An `issue_comment`
 * delivery adds, replaces or removes that comment's `outsideText` entry; an edited or deleted comment is found by its held body, since an entry carries no comment id.
 * An `edited` issue delivery replaces the `kind: 'body'` entry (docketship#3366).
 * A record with no `ext` (no graph read has landed) is left as it is.
 */
export function reduceIssueExt(before: MirrorIssue | undefined, after: MirrorIssue, event: WebhookEvent): MirrorIssue {
  if (after.ext === undefined) return after
  if (event.event === 'issues') {
    const edit = IssueEditEventSchema.safeParse(event.payload)
    if (edit.success) return reduceBodyEdit(after, after.ext, edit.data.issue)
    const parsed = LabelEventSchema.safeParse(event.payload)
    if (!parsed.success) return after
    const { action, sender } = parsed.data
    // docketship#3490: an `on-hold` label event names who held the story; the issue's own update time stands for the event's.
    if (parsed.data.label.name === 'on-hold') {
      if (action === 'labeled') return { ...after, ext: { ...after.ext, heldBy: { login: sender.login, at: after.updatedAt } } }
      if (action === 'unlabeled') return { ...after, ext: { ...after.ext, heldBy: null } }
      return after
    }
    if (parsed.data.label.name !== 'approved') return after
    if (action === 'labeled') return { ...after, ext: { ...after.ext, approvedBy: { login: sender.login, isBot: sender.type !== 'User' } } }
    if (action === 'unlabeled') return { ...after, ext: { ...after.ext, approvedBy: null } }
    return after
  }
  if (event.event !== 'issue_comment') return after
  const parsed = CommentEventSchema.safeParse(event.payload)
  if (!parsed.success) return after
  const { comment } = parsed.data
  const action = parsed.data.action ?? event.action
  if (action !== 'created' && action !== 'edited' && action !== 'deleted') return after
  const held = IssueExtSchema.shape.outsideText.safeParse(after.ext.outsideText)
  const entries: OutsideEntry[] = held.success ? (held.data ?? []) : []
  const heldBody = before?.comments.find((c) => c.id === comment.id)?.body
  // The entry the held copy of this comment made: same author, same cut text.
  const previous = heldBody === undefined ? null : outsideCommentOf(comment, heldBody)
  const stale = (entry: OutsideEntry): boolean => previous !== null && entry.kind === 'comment' && entry.login === previous.login && entry.text === previous.text
  const kept = action === 'created' ? entries : entries.filter((entry, at) => !(stale(entry) && at === entries.findIndex(stale)))
  const added = action === 'deleted' ? null : outsideCommentOf(comment, comment.body ?? '')
  const next = added === null ? kept : [...kept, added]
  const { outsideText: _held, markerBy: heldStamp, ...rest } = after.ext
  const stamp = markerStampAfter(comment, action, heldBody, IssueExtSchema.shape.markerBy.safeParse(heldStamp).data)
  const stampedMarker = stamp === undefined ? rest : { ...rest, markerBy: stamp }
  // A created or edited brief comment stamps its time; a deleted one leaves the held stamp until the next graph read.
  const briefWritten = action !== 'deleted' && parseBriefComment(comment.body ?? '') !== null ? (comment.updated_at ?? comment.created_at) : undefined
  const stamped = briefWritten === undefined ? stampedMarker : { ...stampedMarker, briefAt: briefWritten }
  return { ...after, ext: next.length === 0 ? stamped : { ...stamped, outsideText: next } }
}

/**
 * docketship#3494: the `markerBy` after a comment delivery. A created or edited status comment carrying a marker stamps it with its author and its time (last edit, else creation);
 * a cleared one, or the deletion of a status comment, drops the stamp until the next graph read; any other comment leaves it.
 */
function markerStampAfter(comment: z.infer<typeof CommentEventSchema>['comment'], action: string, heldBody: string | undefined, held: GraphIssue['markerBy']): GraphIssue['markerBy'] {
  const written = action === 'deleted' ? null : parseStatusComment(comment.body ?? '')
  if (written !== null) {
    const at = comment.updated_at ?? comment.created_at
    return written.kind !== 'valid' ? undefined : at === undefined ? held : { login: comment.user?.login ?? null, at }
  }
  return action === 'deleted' && heldBody !== undefined && parseStatusComment(heldBody) !== null ? undefined : held
}

/** #3377: true for a held issue whose `ext.author` has no `association`: a record written before #3347 kept the association. A record with no author at all is not flagged: a delivery that created it carries none. The hub's backfill reads such an issue again (`needsReread`), as `held-store.ts` does for the bridge's cache. */
export function lacksAuthorAssociation(issue: MirrorIssue): boolean {
  const parsed = IssueExtSchema.safeParse(issue.ext ?? {})
  return parsed.success && parsed.data.author !== undefined && parsed.data.author.association === undefined
}

/** docketship#4829: true for a held open issue a graph read wrote (it has an `ext`) before the read carried GitHub's open-blocker count. The hub's backfill reads such an issue again (`needsReread`): nothing on GitHub changes to list it. */
export function lacksBlockerCount(issue: MirrorIssue): boolean {
  return issue.state === 'open' && issue.ext !== undefined && issue.unlistedBlockers === undefined
}

/** docketship#5050: true for an open epic with a sub-issue entry stored before the read carried the entry's close reason. An entry that reads open counts too: a close delivery never reached it. The hub's backfill reads the epic again (`needsReread`): nothing on GitHub changes to list it. */
export function lacksSubIssueReason(issue: MirrorIssue): boolean {
  return issue.state === 'open' && issue.labels.some((label) => label.name === 'epic') && (issue.subIssues ?? []).some((child) => child.stateReason === undefined)
}
