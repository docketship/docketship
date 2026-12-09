// lib/issue-graph/fetch.ts: one repo's open issues plus the issues closed in the last 30 days (GRAPH-1).
// One GraphQL query shape; a repo with more than 100 issues in a state takes one more request per
// page, and the summed `rateLimit.cost` comes back with the graph.

import { ports, type GhRunOptions, type GitHubPort, type RunOptions } from '../../ports/index.js';
import { createGhReadEnv } from '../../github-app/gh-env.js';
import type { TokenBroker } from '../../github-app/token-broker.js';
import { canRetry, collapseThrown, createPageSizeMemory, halved } from '../common/graph-limits.js';
import { parseStatusComment } from '../common/status-comment.js';
import { parseBriefComment } from '../../core/brief.js';
import { unacceptedReviewItems } from './classify.js';
import { unresolvedMarkerRefs, type MarkerRef } from './marker-refs.js';
import { unresolvedRunPrs, type RunPrRef } from './run-prs.js';
import { CommentsPageSchema, GraphPageSchema, IssueReadPageSchema, MarkerRefsErrorsSchema, MarkerRefsPageSchema, RunPrsPageSchema, type Graph, type GraphIssue, type GraphPage, type HeldRunPr, type RawIssue } from './schema.js';
import { cutUntrusted, outsideAssociation } from '../../core/trust.js'
import { errorMessage } from '../../util/errors.js'

import { errorFirstLine } from '../../util/errors.js'
const ISSUE_FIELDS = `number title state stateReason body lastEditedAt editor{login __typename} url updatedAt createdAt closedAt
  author{login __typename} authorAssociation
  timelineItems(last:30,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt label{name} actor{login __typename}}}}
  labels(first:50){nodes{name color}}
  assignees(first:10){nodes{login}}
  parent{number state repository{nameWithOwner} labels(first:50){nodes{name}}}
  subIssues(first:100){nodes{number title state stateReason body updatedAt repository{nameWithOwner}} pageInfo{hasNextPage}}
  blockedBy(first:50){totalCount nodes{number state stateReason repository{nameWithOwner}}}
  issueDependenciesSummary{blockedBy}
  comments(last:20){nodes{body createdAt lastEditedAt authorAssociation author{login __typename} editor{login __typename}}}
  closedByPullRequestsReferences(first:5,includeClosedPrs:true){nodes{number state baseRefName body mergedAt}}`;

/**
 * `$wantOpen` and `$wantClosed` switch a connection off once its pages are read, so no page is fetched twice.
 * `$pageSize` is the issues page size (`ISSUE_PAGE_SIZE` to start, halved on a resource-limits error).
 */
export const GRAPH_QUERY = `query($owner:String!,$name:String!,$since:DateTime!,$pageSize:Int!,$openAfter:String,$closedAfter:String,$wantOpen:Boolean!,$wantClosed:Boolean!){
  repository(owner:$owner,name:$name){
    defaultBranchRef{name}
    open:issues(first:$pageSize,after:$openAfter,states:OPEN) @include(if:$wantOpen){nodes{${ISSUE_FIELDS}} pageInfo{hasNextPage endCursor}}
    closed:issues(first:$pageSize,after:$closedAfter,states:CLOSED,filterBy:{since:$since}) @include(if:$wantClosed){nodes{${ISSUE_FIELDS}} pageInfo{hasNextPage endCursor}}
  }
  rateLimit{cost remaining limit resetAt}
}`;

/** docketship#129: a failed `gh` run. `stdout` keeps what gh printed before exiting 1; a GraphQL response with errors still carries its partial `data` there. */
export class GhError extends Error {
  // Explicit field: Node's type stripping (the CLIs run .ts directly) does not support constructor parameter properties.
  readonly stdout: string;
  constructor(message: string, stdout: string) {
    super(message);
    this.name = 'GhError';
    this.stdout = stdout;
  }
}

// A failed run's own message is "Command failed: <argv>", and argv holds the multi-line query, so a
// caller that keeps the first line loses gh's reason. Throw gh's stderr instead.
function ghError(err: unknown): GhError {
  const { stderr, stdout } = err as { stderr?: unknown; stdout?: unknown };
  const reason = typeof stderr === 'string' ? stderr.trim() : '';
  return new GhError(reason || errorFirstLine(err), typeof stdout === 'string' ? stdout : '');
}

/** How long one async `gh` page may run before it is killed. */
const GH_PAGE_TIMEOUT_MS = 60_000;

/** LIVE-4a (#121): `repo` (`owner/name`) in the options selects the GitHub App installation token the read runs under. */
function readOptions({ repo, ...rest }: GhRunOptions, env: NodeJS.ProcessEnv | undefined): RunOptions {
  return { maxBuffer: 256 * 1024 * 1024, ...rest, ...(env ? { env } : {}) };
}

/**
 * #1424: the installed GitHub port over `broker`, run the way the graph and the bridge's reads run it: a 256 MiB output cap, the installation
 * token for `opts.repo`, a kill after `GH_PAGE_TIMEOUT_MS` on an async run, and a `GhError` carrying gh's stderr on failure. `runSync` serves a
 * token an async read already minted and never mints one. A `null` broker runs `gh` on the login.
 */
export function createGhPort(broker: TokenBroker | null): GitHubPort {
  const read = createGhReadEnv(broker);
  return {
    async run(args, opts = {}) {
      const env = opts.repo === undefined ? undefined : await read.env(opts.repo);
      try {
        return await ports().github.run(args, { timeoutMs: GH_PAGE_TIMEOUT_MS, ...readOptions(opts, env) });
      } catch (err) {
        throw ghError(err);
      }
    },
    runSync(args, opts = {}) {
      const env = opts.repo === undefined ? undefined : read.envSync(opts.repo);
      try {
        return ports().github.runSync(args, readOptions(opts, env));
      } catch (err) {
        throw ghError(err);
      }
    },
    fetch: (input, init) => ports().github.fetch(input, init),
  };
}

/** The port on the login, for a command that starts no broker. */
export const ghPort = createGhPort(null);

/**
 * docketship#129: `gh api graphql` exits 1 when an alias is missing but prints the partial response. When `err` carries a string
 * `stdout` (a GhError, or the plain execFile error the hub's installation runner rethrows, #4540) that parses as a marker-refs page
 * and every error in it is NOT_FOUND, that page; else null.
 */
function notFoundPage(err: unknown): string | null {
  const stdout = typeof err === 'object' && err !== null ? (err as { stdout?: unknown }).stdout : undefined;
  if (typeof stdout !== 'string') return null;
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  const errors = MarkerRefsErrorsSchema.safeParse(json);
  if (!errors.success || errors.data.errors.length === 0 || !errors.data.errors.every((e) => e.type === 'NOT_FOUND')) return null;
  return stdout;
}

/**
 * docketship#129: the batch for marker refs failed with `err`. A NOT_FOUND-only partial response is still ingested; anything else
 * leaves the refs unresolved. Every swallowed error is logged (`console.warn`), and a failed batch counts as a request.
 */
function settleFailedRefs(p: { ingestRefs(raw: string): void; countFailedRefs(): void }, repo: string, err: unknown): void {
  settleFailedBatch('marker refs', (raw) => p.ingestRefs(raw), () => p.countFailedRefs(), repo, err);
}

/** docketship#3274: the same settle for the named-PR batch; a failed batch leaves the PRs unresolved, so a gate stays closed on them. */
function settleFailedRunPrs(p: { ingestRunPrs(raw: string): void; countFailedRunPrs(): void }, repo: string, err: unknown): void {
  settleFailedBatch('run PRs', (raw) => p.ingestRunPrs(raw), () => p.countFailedRunPrs(), repo, err);
}

function settleFailedBatch(label: string, ingest: (raw: string) => void, countFailed: () => void, repo: string, err: unknown): void {
  const partial = notFoundPage(err);
  if (partial !== null) {
    try {
      ingest(partial);
      return;
    } catch (inner) {
      console.warn(`${label} for ${repo}: partial response unreadable: ${errorMessage(inner)}`);
    }
  }
  countFailed();
  console.warn(`${label} for ${repo} left unresolved: ${errorMessage(err)}`);
}

/** docketship#129: one aliased query for `refs`, each as `r<k>:repository(owner:$o<k>,name:$n<k>){issueOrPullRequest(number:$i<k>){__typename ... on Issue{state} ... on PullRequest{state}}}`. */
function markerRefsArgs(refs: readonly MarkerRef[]): string[] {
  const decls = refs.map((_, k) => `$o${k}:String!,$n${k}:String!,$i${k}:Int!`).join(',');
  const fields = refs.map((_, k) => `r${k}:repository(owner:$o${k},name:$n${k}){issueOrPullRequest(number:$i${k}){__typename ... on Issue{state} ... on PullRequest{state}}}`).join('\n  ');
  const args = ['api', 'graphql', '-f', `query=query(${decls}){\n  ${fields}\n  rateLimit{cost remaining limit resetAt}\n}`];
  refs.forEach((ref, k) => {
    const [owner, name] = ref.repo.split('/');
    args.push('-f', `o${k}=${owner}`, '-f', `n${k}=${name}`, '-F', `i${k}=${ref.number}`);
  });
  return args;
}

/** docketship#3274: one aliased query for `refs`, each as `r<k>:repository(owner:$o<k>,name:$n<k>){pullRequest(number:$i<k>){state baseRefName}}`. */
function runPrsArgs(refs: readonly RunPrRef[]): string[] {
  const decls = refs.map((_, k) => `$o${k}:String!,$n${k}:String!,$i${k}:Int!`).join(',');
  const fields = refs.map((_, k) => `r${k}:repository(owner:$o${k},name:$n${k}){pullRequest(number:$i${k}){state baseRefName}}`).join('\n  ');
  const args = ['api', 'graphql', '-f', `query=query(${decls}){\n  ${fields}\n  rateLimit{cost remaining limit resetAt}\n}`];
  refs.forEach((ref, k) => {
    const [owner, name] = ref.repo.split('/');
    args.push('-f', `o${k}=${owner}`, '-f', `n${k}=${name}`, '-F', `i${k}=${ref.number}`);
  });
  return args;
}

/** The newest comments `ISSUE_FIELDS` reads per issue. A story with this many has an older tail the graph query does not see. */
const COMMENT_WINDOW = 20;

/**
 * docketship#908: one aliased query for the next 100 comments of each of `wanted`, as `c<k>:repository(...){issue(number:$i<k>){comments(first:100,after:$a<k>)...}}`.
 * `after[k]` is the cursor of issue k's previous page, null for its first.
 */
function commentsArgs(repo: string, wanted: readonly number[], after: ReadonlyArray<string | null>): string[] {
  const decls = wanted.map((_, k) => `$i${k}:Int!,$a${k}:String`).join(',');
  const fields = wanted
    .map((_, k) => `c${k}:repository(owner:$owner,name:$name){issue(number:$i${k}){comments(first:100,after:$a${k}){nodes{body} pageInfo{hasNextPage endCursor}}}}`)
    .join('\n  ');
  const [owner, name] = repo.split('/');
  const args = ['api', 'graphql', '-f', `query=query($owner:String!,$name:String!,${decls}){\n  ${fields}\n  rateLimit{cost remaining limit resetAt}\n}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
  wanted.forEach((number, k) => {
    args.push('-F', `i${k}=${number}`);
    const cursor = after[k];
    if (cursor) args.push('-f', `a${k}=${cursor}`);
  });
  return args;
}

const CLOSED_WINDOW_DAYS = 30;

/** A page starts at 100 issues, halves on a GitHub "Resource limits" error or an HTTP 502, 503 or 504, and stops halving at `PAGE_FLOOR` (#2073). */
const ISSUE_PAGE_SIZE = 100;

/** The page size each repo's next pass starts at (#2073), so a heavy repo is not retried at 100 every poll. */
const pageSizes = createPageSizeMemory(ISSUE_PAGE_SIZE);

export interface FetchResult {
  graph: Graph;
  cost: { total: number; requests: number; remaining: number; limit?: number; resetAt?: string };
}

/** docketship#3289: the actor of the newest `approved` LabeledEvent; null when the read saw label events and none was `approved`; undefined when it saw none. */
function approvedByOf(issue: RawIssue): GraphIssue['approvedBy'] {
  if (issue.timelineItems === undefined) return undefined
  const newest = issue.timelineItems.nodes.filter((n) => n !== null && n.label?.name === 'approved').at(-1)
  if (newest === undefined || newest === null) return null
  return { login: newest.actor?.login ?? null, isBot: newest.actor != null && newest.actor.__typename !== 'User' }
}

/** docketship#3490: the actor and time of the newest `on-hold` LabeledEvent; null when the read saw label events and none was `on-hold`; undefined when it saw none. */
function heldByOf(issue: RawIssue): GraphIssue['heldBy'] {
  if (issue.timelineItems === undefined) return undefined
  const newest = issue.timelineItems.nodes.filter((n) => n !== null && n.label?.name === 'on-hold' && n.createdAt !== undefined).at(-1)
  if (newest === undefined || newest === null || newest.createdAt === undefined) return null
  return { login: newest.actor?.login ?? null, at: newest.createdAt }
}

/**
 * docketship#3494: the author and time of the newest status comment, as the marker's writer. A status write edits that comment in place, so its last edit (and the editor) stands
 * for the write; a comment never edited reads from its creation. Absent when the issue has no status comment, when the newest one is cleared, or when the read carried no time for it.
 */
function markerByOf(issue: RawIssue): GraphIssue['markerBy'] {
  const newest = issue.comments.nodes.filter((c) => c !== null && parseStatusComment(c.body) !== null).at(-1)
  if (newest == null || parseStatusComment(newest.body)?.kind !== 'valid') return undefined
  const at = newest.lastEditedAt ?? newest.createdAt
  if (at === undefined) return undefined
  const actor = newest.lastEditedAt != null && newest.editor !== undefined ? newest.editor : newest.author
  return { login: actor?.login ?? null, at }
}

/** The time of the newest brief comment: its last edit (a rewrite edits in place), else its creation. Absent when there is none or the read carried no time for it. */
function briefAtOf(issue: RawIssue): string | undefined {
  const newest = issue.comments.nodes.filter((c) => c !== null && parseBriefComment(c.body) !== null).at(-1)
  return newest == null ? undefined : (newest.lastEditedAt ?? newest.createdAt)
}

/** docketship#3289: the text written by logins whose GitHub association is not OWNER, MEMBER or COLLABORATOR. A bot's comment is left out. */
function outsideTextOf(issue: RawIssue): NonNullable<GraphIssue['outsideText']> {
  const out: NonNullable<GraphIssue['outsideText']> = []
  if (outsideAssociation(issue.authorAssociation) && (issue.body ?? '').trim() !== '') out.push({ login: issue.author?.login ?? null, association: issue.authorAssociation ?? null, kind: 'body', text: cutUntrusted(issue.body ?? '') })
  for (const c of issue.comments.nodes) {
    if (c === null || !outsideAssociation(c.authorAssociation) || (c.author != null && c.author.__typename !== 'User')) continue
    out.push({ login: c.author?.login ?? null, association: c.authorAssociation ?? null, kind: 'comment', text: cutUntrusted(c.body) })
  }
  return out
}

/**
 * docketship#4829: the issue's blockers, with `unlisted`: the open blockers GitHub's summary counts and the list leaves out, as it does for one in a repo the token cannot read (`totalCount` leaves it out too).
 * The count is the summary's less the open listed ones, so a listed blocker that closes later never reads as unlisted. Absent `unlisted`: the read carried no summary.
 */
function blockedByOf(issue: RawIssue): GraphIssue['blockedBy'] {
  const { totalCount: total, nodes } = issue.blockedBy
  const summary = issue.issueDependenciesSummary
  return { total, nodes, ...(summary === undefined ? {} : { unlisted: Math.max(0, summary.blockedBy - nodes.filter((node) => node.state === 'OPEN').length) }) }
}

/** docketship#5065: every reader of `parent` looks its number up in the issue's own repo, so a parent in another repo is dropped here. */
function parentOf(repo: string, parent: RawIssue['parent']): GraphIssue['parent'] {
  if (parent === null || (parent.repository !== undefined && parent.repository.nameWithOwner.toLowerCase() !== repo.toLowerCase())) return null
  return { number: parent.number, state: parent.state, labels: parent.labels.nodes.map((l) => l.name) }
}

function flatten(repo: string, issue: RawIssue): GraphIssue {
  const approvedBy = approvedByOf(issue)
  const heldBy = heldByOf(issue)
  const markerBy = markerByOf(issue)
  const briefAt = briefAtOf(issue)
  const outsideText = outsideTextOf(issue)
  const newest = issue.comments.nodes.slice(-3).filter((c) => c !== null);
  const actorsKnown = newest.every((c) => c.createdAt !== undefined && c.author !== undefined);
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    stateReason: issue.stateReason ?? null,
    body: issue.body ?? '',
    url: issue.url,
    updatedAt: issue.updatedAt,
    ...(issue.createdAt === undefined ? {} : { createdAt: issue.createdAt }),
    ...(issue.closedAt == null ? {} : { closedAt: issue.closedAt }),
    labels: issue.labels.nodes.map((l) => l.name),
    ...(issue.assignees === undefined ? {} : { assignees: issue.assignees.nodes.map((a) => a.login) }),
    ...(issue.author === undefined ? {} : { author: { login: issue.author?.login ?? null, isBot: issue.author !== null && issue.author.__typename !== 'User', ...(issue.authorAssociation === undefined ? {} : { association: issue.authorAssociation }) } }),
    ...(issue.lastEditedAt == null ? {} : { bodyEdit: { at: issue.lastEditedAt, editor: issue.editor == null ? null : { login: issue.editor.login, isBot: issue.editor.__typename === 'Bot' } } }),
    ...(approvedBy === undefined ? {} : { approvedBy }),
    ...(heldBy === undefined ? {} : { heldBy }),
    ...(markerBy === undefined ? {} : { markerBy }),
    ...(briefAt == null ? {} : { briefAt }),
    ...(outsideText.length === 0 ? {} : { outsideText }),
    labelColors: Object.fromEntries(issue.labels.nodes.flatMap((l) => (l.color ? [[l.name, l.color]] : []))),
    parent: parentOf(repo, issue.parent),
    ...(issue.subIssues === undefined ? {} : { subIssues: { nodes: issue.subIssues.nodes.map((s) => ({ number: s.number, title: s.title, state: s.state, ...(s.stateReason === undefined ? {} : { stateReason: s.stateReason }), body: s.body ?? '', labels: s.labels?.nodes.map((l) => l.name) ?? [], ...(s.repository === undefined ? {} : { repo: s.repository.nameWithOwner }), ...(s.updatedAt === undefined ? {} : { updatedAt: s.updatedAt }) })), hasNextPage: issue.subIssues.pageInfo.hasNextPage } }),
    blockedBy: blockedByOf(issue),
    comments: issue.comments.nodes.flatMap((c) => (c === null ? [] : [c.body])),
    ...(actorsKnown ? { recentComments: newest.map((c) => ({ login: c.author?.login ?? null, createdAt: c.createdAt!, isBot: c.author != null && c.author.__typename !== 'User' })) } : {}),
    prs: issue.closedByPullRequestsReferences.nodes.map(({ mergedAt, ...pr }) => (mergedAt == null ? pr : { ...pr, mergedAt })),
  };
}

/** Parses one `gh api graphql` response. Throws with the zod issue list when GitHub changes a field. */
export function parsePage(raw: string): GraphPage {
  return GraphPageSchema.parse(JSON.parse(raw));
}

/** The states one marker-refs response answers for `wanted`, keyed like `Graph.markerRefs`. */
function markerRefStates(wanted: readonly MarkerRef[], data: Record<string, { issueOrPullRequest?: { state?: string } | null } | null | undefined | unknown>): Record<string, 'OPEN' | 'CLOSED' | null> {
  const states: Record<string, 'OPEN' | 'CLOSED' | null> = {};
  wanted.forEach((ref, k) => {
    const alias = `r${k}`;
    // A response missing the alias says nothing about the ref; only an explicit null is "not found".
    if (!(alias in data)) return;
    const hit = data[alias] as { issueOrPullRequest?: { state?: string } | null } | null;
    const state = hit?.issueOrPullRequest?.state;
    // A merged pull request no longer blocks, like a closed issue.
    states[ref.key] = state === undefined ? null : state === 'OPEN' ? 'OPEN' : 'CLOSED';
  });
  return states;
}

/** The state and base one run-PR response answers for `wanted`, keyed like `Graph.runPrs`. A missing alias says nothing about the PR; only an explicit null is "not found". */
function runPrStates(wanted: readonly RunPrRef[], data: Record<string, { pullRequest?: HeldRunPr | null } | null | undefined | unknown>): Record<string, HeldRunPr | null> {
  const states: Record<string, HeldRunPr | null> = {};
  wanted.forEach((ref, k) => {
    const alias = `r${k}`;
    if (!(alias in data)) return;
    const pr = (data[alias] as { pullRequest?: HeldRunPr | null } | null)?.pullRequest;
    states[ref.key] = pr == null ? null : { state: pr.state, baseRefName: pr.baseRefName };
  });
  return states;
}

/**
 * #2646: the states of `refs` (marker refs a graph cannot answer) in one batched request, as a whole read resolves them. A NOT_FOUND-only partial response still answers; any other failure is logged and answers
 * null, so a caller keeps the states it holds.
 */
export async function fetchMarkerRefsAsync(repo: string, refs: readonly MarkerRef[], gh: Pick<GitHubPort, 'run'>): Promise<Record<string, 'OPEN' | 'CLOSED' | null> | null> {
  if (refs.length === 0) return {};
  const read = (raw: string): Record<string, 'OPEN' | 'CLOSED' | null> => markerRefStates(refs, MarkerRefsPageSchema.parse(JSON.parse(raw)).data);
  try {
    return read((await gh.run(markerRefsArgs(refs), { repo })).stdout);
  } catch (err) {
    const partial = notFoundPage(err);
    try {
      if (partial !== null) return read(partial);
    } catch (inner) {
      console.warn(`marker refs for ${repo}: partial response unreadable: ${errorMessage(inner)}`);
      return null;
    }
    console.warn(`marker refs for ${repo} left unresolved: ${errorMessage(err)}`);
    return null;
  }
}

/**
 * docketship#3274: the state and base of `refs` (PRs a Run step names) in one batched request, as a since read resolves them for the issues it holds. A NOT_FOUND-only partial response still answers; any other failure
 * is logged and answers null, so a caller keeps the states it holds.
 */
export async function fetchRunPrsAsync(repo: string, refs: readonly RunPrRef[], gh: Pick<GitHubPort, 'run'>): Promise<Record<string, HeldRunPr | null> | null> {
  if (refs.length === 0) return {};
  const read = (raw: string): Record<string, HeldRunPr | null> => runPrStates(refs, RunPrsPageSchema.parse(JSON.parse(raw)).data);
  try {
    return read((await gh.run(runPrsArgs(refs), { repo })).stdout);
  } catch (err) {
    try {
      const partial = notFoundPage(err);
      if (partial !== null) return read(partial);
    } catch (inner) {
      console.warn(`run PRs for ${repo}: partial response unreadable: ${errorMessage(inner)}`);
      return null;
    }
    console.warn(`run PRs for ${repo} left unresolved: ${errorMessage(err)}`);
    return null;
  }
}

/**
 * The paging state both fetchers share. `nextArgs()` builds the `gh` argv for the next request, or null once both
 * connections are exhausted; `ingest()` reads one response and moves the cursors.
 */
function pager(repo: string, now: Date) {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`repo must be owner/name, got "${repo}"`);
  const since = new Date(now.getTime() - CLOSED_WINDOW_DAYS * 86_400_000).toISOString();
  const issues: GraphIssue[] = [];
  let defaultBranch: string | null = null;
  let openAfter: string | null = null;
  let closedAfter: string | null = null;
  let wantOpen = true;
  let wantClosed = true;
  const startSize = pageSizes.sizeFor(repo);
  let size = startSize;
  let total = 0;
  let requests = 0;
  let remaining = 0;
  let limit: number | undefined;
  let resetAt: string | undefined;
  let wanted: MarkerRef[] = [];
  const markerRefs: Record<string, 'OPEN' | 'CLOSED' | null> = {};
  let wantedRunPrs: RunPrRef[] = [];
  const runPrs: Record<string, HeldRunPr | null> = {};
  // docketship#908: the stories whose accepted review items may sit past the newest-20 window, and the comment pages read for them so far.
  let tail: { issue: GraphIssue; comments: string[]; after: string | null; more: boolean }[] | null = null;
  return {
    nextArgs(): string[] | null {
      if (!wantOpen && !wantClosed) return null;
      const args: string[] = ['api', 'graphql', '-f', `query=${GRAPH_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `since=${since}`, '-F', `pageSize=${size}`, '-F', `wantOpen=${wantOpen}`, '-F', `wantClosed=${wantClosed}`];
      if (openAfter) args.push('-f', `openAfter=${openAfter}`);
      if (closedAfter) args.push('-f', `closedAfter=${closedAfter}`);
      return args;
    },
    /** A page GitHub refused for its cost or timed out reads again at half the size. */
    halve(): void {
      size = halved(size);
    },
    /** The size now in use. */
    size: () => size,
    /** Ends the paging pass (read or failed): the smallest size it reached is remembered for the next pass. */
    settle(): void {
      pageSizes.settle(repo, size, size < startSize);
    },
    ingest(raw: string): void {
      const page: GraphPage['data'] = parsePage(raw).data;
      requests += 1;
      total += page.rateLimit.cost;
      remaining = page.rateLimit.remaining;
      limit = page.rateLimit.limit ?? limit;
      resetAt = page.rateLimit.resetAt ?? resetAt;
      defaultBranch = page.repository.defaultBranchRef?.name ?? defaultBranch;
      for (const conn of [page.repository.open, page.repository.closed]) {
        if (conn) issues.push(...conn.nodes.map((node) => flatten(repo, node)));
      }
      wantOpen = page.repository.open?.pageInfo.hasNextPage ?? false;
      wantClosed = page.repository.closed?.pageInfo.hasNextPage ?? false;
      openAfter = page.repository.open?.pageInfo.endCursor ?? null;
      closedAfter = page.repository.closed?.pageInfo.endCursor ?? null;
    },
    /** docketship#129: the argv of the one batched request for marker refs `issues` cannot answer, or null when there are none. Call once, after the last page. */
    refsArgs(): string[] | null {
      wanted = unresolvedMarkerRefs({ repo, defaultBranch, issues });
      return wanted.length === 0 ? null : markerRefsArgs(wanted);
    },
    ingestRefs(raw: string): void {
      const { data } = MarkerRefsPageSchema.parse(JSON.parse(raw));
      requests += 1;
      total += data.rateLimit.cost;
      remaining = data.rateLimit.remaining ?? remaining;
      limit = data.rateLimit.limit ?? limit;
      resetAt = data.rateLimit.resetAt ?? resetAt;
      Object.assign(markerRefs, markerRefStates(wanted, data));
    },
    /** docketship#3274: the argv of the one batched request for the PRs open stories' Run steps name that their closing lists do not hold, or null when there are none. Call once, after the last page. */
    runPrsArgs(): string[] | null {
      wantedRunPrs = unresolvedRunPrs({ repo, defaultBranch, issues });
      return wantedRunPrs.length === 0 ? null : runPrsArgs(wantedRunPrs);
    },
    ingestRunPrs(raw: string): void {
      const { data } = RunPrsPageSchema.parse(JSON.parse(raw));
      requests += 1;
      total += data.rateLimit.cost;
      remaining = data.rateLimit.remaining ?? remaining;
      limit = data.rateLimit.limit ?? limit;
      resetAt = data.rateLimit.resetAt ?? resetAt;
      Object.assign(runPrs, runPrStates(wantedRunPrs, data));
    },
    /** A named-PR request that failed still cost a request. */
    countFailedRunPrs(): void {
      requests += 1;
    },
    /**
     * docketship#908: the argv of the next batched request for the full comments of every story that needs them, or null when none does (or every
     * page is read). A story needs them when a PR merged into the default branch, its newest-20 window is full, and an `owner:` item still reads
     * unaccepted: an accept comment older than the window would otherwise show that item as unaccepted again. Call after the last page, until null.
     */
    commentsArgs(): string[] | null {
      tail ??= issues
        .filter((i) => i.state === 'OPEN' && i.comments.length >= COMMENT_WINDOW && defaultBranch !== null && i.prs.some((p) => p.state === 'MERGED' && p.baseRefName === defaultBranch) && unacceptedReviewItems(i).length > 0)
        .map((issue) => ({ issue, comments: [], after: null, more: true }));
      const open = tail.filter((t) => t.more);
      return open.length === 0 ? null : commentsArgs(repo, open.map((t) => t.issue.number), open.map((t) => t.after));
    },
    /** Reads one comments response. A story's list replaces its newest-20 window only once its last page is in. */
    ingestComments(raw: string): void {
      const { data } = CommentsPageSchema.parse(JSON.parse(raw));
      requests += 1;
      total += data.rateLimit.cost;
      remaining = data.rateLimit.remaining ?? remaining;
      limit = data.rateLimit.limit ?? limit;
      resetAt = data.rateLimit.resetAt ?? resetAt;
      const open = (tail ?? []).filter((t) => t.more);
      open.forEach((t, k) => {
        const comments = data[`c${k}`]?.issue?.comments;
        if (!comments) {
          t.more = false;
          return;
        }
        t.comments.push(...comments.nodes.flatMap((c) => (c === null ? [] : [c.body])));
        t.after = comments.pageInfo.endCursor;
        t.more = comments.pageInfo.hasNextPage && comments.pageInfo.endCursor !== null;
        if (!t.more) t.issue.comments = t.comments;
      });
    },
    /** A comments request that failed still cost a request, and ends the paging: every story keeps its newest-20 window. */
    failComments(): void {
      requests += 1;
      for (const t of tail ?? []) t.more = false;
    },
    /** A batch request that failed still cost a request. */
    countFailedRefs(): void {
      requests += 1;
    },
    result(): FetchResult {
      return { graph: { repo, defaultBranch, issues, ...(Object.keys(markerRefs).length > 0 ? { markerRefs } : {}), ...(Object.keys(runPrs).length > 0 ? { runPrs } : {}) }, cost: { total, requests, remaining, ...(limit === undefined ? {} : { limit }), ...(resetAt === undefined ? {} : { resetAt }) } };
    },
  };
}

/** Reads every page for `repo` (`owner/name`) with an async runner, so the daemon's event loop stays free while `gh` runs. `now` fixes the 30-day window for tests. */
export async function fetchGraphAsync(repo: string, gh: Pick<GitHubPort, 'run'>, now: Date = new Date(ports().clock.now())): Promise<FetchResult> {
  const p = pager(repo, now);
  try {
    for (let args = p.nextArgs(); args; args = p.nextArgs()) {
      for (;;) {
        try {
          p.ingest((await gh.run(args, { repo })).stdout);
          break;
        } catch (err) {
          if (!canRetry(err, p.size())) throw collapseThrown(err);
          p.halve();
          args = p.nextArgs()!;
        }
      }
    }
  } finally {
    p.settle();
  }
  const refs = p.refsArgs();
  if (refs) {
    try {
      p.ingestRefs((await gh.run(refs, { repo })).stdout);
    } catch (err) {
      settleFailedRefs(p, repo, err);
    }
  }
  const runPrBatch = p.runPrsArgs();
  if (runPrBatch) {
    try {
      p.ingestRunPrs((await gh.run(runPrBatch, { repo })).stdout);
    } catch (err) {
      settleFailedRunPrs(p, repo, err);
    }
  }
  for (let args = p.commentsArgs(); args; args = p.commentsArgs()) {
    try {
      p.ingestComments((await gh.run(args, { repo })).stdout);
    } catch (err) {
      p.failComments();
      console.warn(`full comments for ${repo} left unread: ${errorMessage(err)}`);
    }
  }
  return p.result();
}

/** docketship#908: every comment of issue `number`, in posting order, 100 per request. Throws on a failed request, so a caller never holds a partial list. */
async function readAllComments(repo: string, number: number, gh: Pick<GitHubPort, 'run'>): Promise<string[]> {
  const comments: string[] = [];
  let after: string | null = null;
  for (;;) {
    const { data } = CommentsPageSchema.parse(JSON.parse((await gh.run(commentsArgs(repo, [number], [after]), { repo })).stdout));
    const page = data.c0?.issue?.comments;
    if (!page) return comments;
    comments.push(...page.nodes.flatMap((c) => (c === null ? [] : [c.body])));
    if (!page.pageInfo.hasNextPage || page.pageInfo.endCursor === null) return comments;
    after = page.pageInfo.endCursor;
  }
}

/** #312: one issue by number, GraphQL cost about 1. `issueOrPullRequest` tells a pull request (not a row) from a number GitHub no longer has (`gone`). */
const ISSUE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    issueOrPullRequest(number:$number){__typename ... on Issue{${ISSUE_FIELDS}}}
  }
  rateLimit{cost remaining limit resetAt}
}`;

export type IssueRead =
  | { kind: 'issue'; issue: GraphIssue; rate?: { remaining: number; limit: number; resetAt: string } }
  | { kind: 'pull-request' }
  | { kind: 'gone' };

/** Reads issue `number` of `repo` (`owner/name`). A repository GitHub no longer finds (a transfer or a delete) reads as `gone`, like a missing number. */
export async function fetchIssueAsync(repo: string, number: number, gh: Pick<GitHubPort, 'run'>): Promise<IssueRead> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`repo must be owner/name, got "${repo}"`);
  const raw = (await gh.run(['api', 'graphql', '-f', `query=${ISSUE_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`], { repo })).stdout;
  const { data } = IssueReadPageSchema.parse(JSON.parse(raw));
  const found = data.repository?.issueOrPullRequest;
  if (found === null || found === undefined) return { kind: 'gone' };
  if (found.__typename === 'PullRequest') return { kind: 'pull-request' };
  const { rateLimit } = data;
  const issue = flatten(repo, found);
  // docketship#908: the refresh reads the same newest-20 window, so a story whose accept scrolled out of it reads the full list too. The query
  // carries no default branch, so any merged PR qualifies (the graph fetch checks the base).
  if (issue.state === 'OPEN' && issue.comments.length >= COMMENT_WINDOW && issue.prs.some((p) => p.state === 'MERGED') && unacceptedReviewItems(issue).length > 0) {
    try {
      issue.comments = await readAllComments(repo, number, gh);
    } catch (err) {
      console.warn(`full comments for ${repo}#${number} left unread: ${errorMessage(err)}`);
    }
  }
  return {
    kind: 'issue',
    issue,
    ...(rateLimit.limit !== undefined && rateLimit.resetAt !== undefined ? { rate: { remaining: rateLimit.remaining, limit: rateLimit.limit, resetAt: rateLimit.resetAt } } : {}),
  };
}
