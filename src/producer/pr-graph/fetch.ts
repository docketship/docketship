// INBOX-1 (#20): reqts/pr-graph-fetch.md. Open PRs, their closing references and the develop/main check rollups for each
// registered repo. An ETag probe per repo (and per head) means an unchanged repo costs no GraphQL call.

import { z } from 'zod';
import { collapseContexts, isFailedConclusion, rollupVerdict } from '../../core/checks.js';
import { REVIEW_DECISIONS, type Checks, type Mergeable, type ReviewDecision } from '../../core/model.js';
import { canRetry, collapseThrown, createPageSizeMemory, halved, isResourceLimit, isServerTimeout, PAGE_FLOOR } from '../common/graph-limits.js';
import type { GitHubPort } from '../../ports/index.js';
import { withRenameSources } from '../../github-writes/pr-rename-sources.js';
import { probeChecks, probePulls, type CheckEtags } from './probe.js';
import { PR_CONTEXTS_QUERY, PR_FILES_QUERY, PR_GRAPH_QUERY, PR_ONE_QUERY, PRS_BATCH, PUSHED_BRANCH_QUERY, PUSHED_BRANCHES_QUERY, prsQuery } from './query.js';
import { humanCommitsOf } from './human-commits.js';

export interface OpenPr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  mergeable: Mergeable;
  /** reqts/merge-queue-enqueue.md: GitHub's `isInMergeQueue`; set only when true, absent in a snapshot held from before. */
  inMergeQueue?: true;
  /** docketship#3247: the head sha whose REST `mergeable_state` the hub already asked GitHub for, so a PR still UNKNOWN on that head is not asked again. Absent when none was asked. */
  mergeableProbedSha?: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  labels: string[];
  closingIssues: number[];
  checks: Checks;
  /** #1091: the failing check contexts of the head rollup, each as its name with its conclusion (a CheckRun) or its state (a StatusContext). Absent when the read held no contexts (an older page shape). */
  failingCheckContexts?: Array<{ name: string; conclusion: string | null; state: string | null }>;
  /** docketship#4081: every named context of the head rollup (the newest run per name), each as its conclusion (a CheckRun, null while it runs) or its state (a StatusContext). Present only when the whole rollup was read, so `readyChecks` never filters a partial page. */
  checkContexts?: Array<{ name: string; conclusion: string | null; state: string | null }>;
  /** True when the head rollup already reads `failure` but a context on it has not reached a final state. The aggregate `checks` hides that; a wake waits on it. Absent otherwise. */
  checksRunning?: true;
  /** #1459: set when the rollup is pending on commit statuses alone: the pending statuses' names and the newest `createdAt` among them. Absent when a check run is unfinished, a status has no `createdAt` or is EXPECTED, or the rollup has another page of contexts. */
  pendingStatus?: { name: string; since: string; description?: string };
  /** docketship#3477: the newest `createdAt` (a commit status) or `completedAt` (a check run) among the rollup's contexts read. Absent when none carries a time. */
  checksAt?: string;
  /** INBOX-6 (#25): inputs to the PR state rules (`work-graph/rows.ts` `prStateOf`). `files` is the changed paths, every page of them (docketship#4334). */
  createdAt: string;
  body: string;
  reviewDecision: ReviewDecision | null;
  files: string[];
  /** INBOX-6 (#25): `totalCount` exceeds the paths listed. */
  filesTruncated: boolean;
  /** docketship#3189: the added and removed lines of each path in `files`; absent when the read carried none (a snapshot held from before). */
  fileStats?: Array<{ path: string; additions: number; deletions: number }>;
  /** docketship#54: a promotion PR's commit headlines, oldest first (each squash merge's headline is the title of a PR merged into develop); absent on any other PR and when the read failed. */
  releasePrs?: string[];
  /** TEAM-2 (#43): the author's login (`null` for a deleted account), whether it is a bot, and the logins asked to review (a requested team is not listed). Absent in a snapshot held from before TEAM-2. */
  author?: string | null;
  authorIsBot?: boolean;
  /** docketship#3877: the body's last edit; absent when the body was never edited. A null editor is a deleted account. */
  bodyEdit?: { at: string; editor: { login: string; isBot: boolean } | null };
  requestedReviewers?: string[];
  /** docketship#426: the head commit's `committedDate`; absent when the read carried none. */
  lastPushAt?: string;
  /** reqts/reviewer-nudge-72h.md: when the wait on `requestedReviewers` began: the newest request of a reviewer still requested, else the newest ready-for-review event. Absent when the read carried neither. */
  reviewRequestedAt?: string;
  /** TEAM-5 (#672): the bodies of the PR's newest 20 comments, where other bridges' thread markers live. Absent in a snapshot held from before TEAM-5. */
  comments?: string[];
  /** docketship#4094: human commits of the first 100 and the head sha counted at (`human-commits.ts`); absent until counted. */ humanCommits?: number; humanCommitsSha?: string;
}

export interface BranchHead {
  name: string;
  sha: string;
  checks: Checks;
}

/**
 * docketship#425: one branch of the repo other than the default branch, as `fetchPushedBranches` reads it. `author` is the last commit's account login (`null` when GitHub has none),
 * `authorIsBot` whether that account is a bot, `ahead` the commits the default branch lacks, `hasPr` whether GitHub reports an open or merged PR with this branch as its head.
 */
export interface PushedBranch {
  name: string;
  sha: string;
  author: string | null;
  authorIsBot: boolean;
  lastCommitAt: string;
  ahead: number;
  hasPr: boolean;
}

export interface RepoWork {
  repo: string;
  defaultBranch: string | null;
  prs: OpenPr[];
  branches: BranchHead[];
  /** docketship#425: absent in a snapshot held from before, and when the read of the repo's branches did not run. */
  pushedBranches?: PushedBranch[];
}

/** What a poller keeps between calls: the last read plus the ETags that say whether it is still current. Check ETags key on PR head sha or branch name. */
export interface RepoWorkHeld {
  work: RepoWork;
  pullsEtag: string | null;
  checkEtags: Record<string, CheckEtags>;
}

const RollupSchema = z.object({ state: z.string() }).nullable();
const HeadSchema = z.object({ target: z.object({ oid: z.string(), statusCheckRollup: RollupSchema.optional() }).nullable() }).nullable();

/** #1091: one check context of a PR's head rollup: a CheckRun names itself and ends with a conclusion; a StatusContext names its `context` and holds a state. */
const ContextSchema = z.object({
  __typename: z.string(),
  name: z.string().nullish(),
  conclusion: z.string().nullish(),
  context: z.string().nullish(),
  state: z.string().nullish(),
  description: z.string().nullish(),
  createdAt: z.string().nullish(),
  startedAt: z.string().nullish(),
  completedAt: z.string().nullish(),
});
const ContextsSchema = z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(ContextSchema) }).nullish();
type ContextsPage = NonNullable<z.infer<typeof ContextsSchema>>;
type Context = z.infer<typeof ContextSchema>;
/** #1383: the page of contexts after `after`, for the one PR the reader was built for. */
type ReadContextsPage = (after: string) => Promise<ContextsPage>;
/** #1383: the follow-up read's answer: the head commit's rollup of one PR, whose `contexts` is the page after the cursor. */
const ContextsPageResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({ commits: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ contexts: ContextsSchema }).nullable() }) })) }) }).nullable(),
    }),
  }),
});
/** A PR's rollup carries the failing-check contexts #1091 reads; a branch head's rollup needs only the aggregate state. */
const PrRollupSchema = z.object({ state: z.string(), contexts: ContextsSchema }).nullable();

/** docketship#4878: `changeType` is GitHub's `PatchStatus` (`RENAMED`, `MODIFIED`, ...); it is absent from a recording made before the query asked for it. */
const FileSchema = z.object({ path: z.string(), changeType: z.string().optional(), additions: z.number().optional(), deletions: z.number().optional() });
/** docketship#4334: one page of a PR's changed files; `pageInfo` is absent from a recording made before the query asked for it. */
const FilesSchema = z.object({ totalCount: z.number(), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }).optional(), nodes: z.array(FileSchema) });
type FilesPage = z.infer<typeof FilesSchema>;
const FilesPageResponseSchema = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ files: FilesSchema.nullable() }).nullable() }) }) });

const PrNodeSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  isInMergeQueue: z.boolean().optional(),
  baseRefName: z.string(),
  headRefName: z.string(),
  headRefOid: z.string(),
  createdAt: z.string(),
  body: z.string(),
  reviewDecision: z.enum(REVIEW_DECISIONS).nullable(),
  // GitHub returns null when it cannot list a PR's files; that PR then reads as truncated with no files.
  files: FilesSchema.nullable(),
  author: z.object({ login: z.string(), __typename: z.string() }).nullish(),
  /** docketship#3877: GitHub's `lastEditedAt` and `editor` of the PR body. */
  lastEditedAt: z.string().nullish(),
  editor: z.object({ login: z.string(), __typename: z.string() }).nullish(),
  reviewRequests: z.object({ nodes: z.array(z.object({ requestedReviewer: z.object({ login: z.string().optional() }).nullable() })) }).optional(),
  /** reqts/reviewer-nudge-72h.md: the PR's newest review request and ready-for-review events. */
  timelineItems: z.object({ nodes: z.array(z.object({ __typename: z.string(), createdAt: z.string().optional(), requestedReviewer: z.object({ login: z.string().optional() }).nullable().optional() }).nullable()) }).optional(),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  closingIssuesReferences: z.object({ nodes: z.array(z.object({ number: z.number(), repository: z.object({ nameWithOwner: z.string() }) })) }),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ committedDate: z.string().nullish(), statusCheckRollup: PrRollupSchema }) })) }),
  comments: z.object({ nodes: z.array(z.object({ body: z.string() }).nullable()) }).optional(),
});

const PrGraphPageSchema = z.object({
  data: z.object({
    repository: z.object({
      defaultBranchRef: z.object({ name: z.string() }).nullable(),
      develop: HeadSchema,
      main: HeadSchema,
      pullRequests: z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(PrNodeSchema) }),
    }),
  }),
});

/** #206: a single-PR read; `pullRequest` is null when GitHub has no PR of that number. */
const PrOnePageSchema = z.object({
  data: z.object({
    repository: z.object({ pullRequest: PrNodeSchema.extend({ state: z.enum(['OPEN', 'CLOSED', 'MERGED']) }).nullable() }),
  }),
});

/** A batched read: each requested PR under its alias `p<k>`; a null alias is a number GitHub no longer resolves. */
const PrsPageSchema = z.object({
  data: z.object({ repository: z.record(z.string(), PrNodeSchema.extend({ state: z.enum(['OPEN', 'CLOSED', 'MERGED']) }).nullable()) }),
});

type PrNode = z.infer<typeof PrNodeSchema>;

/** SUCCESS is success; FAILURE and ERROR fail; PENDING and EXPECTED wait; a missing rollup is none. */
export function mapChecks(state: string | null | undefined): Checks {
  switch (state) {
    case 'SUCCESS':
      return 'success';
    case 'FAILURE':
    case 'ERROR':
      return 'failure';
    case 'PENDING':
    case 'EXPECTED':
      return 'pending';
    default:
      return 'none';
  }
}

/**
 * #1091: the failing contexts of one rollup, in the page's order. A context fails when its conclusion (a CheckRun) or state (a StatusContext)
 * is one GitHub reports for a failed check — the same set `src/audit/github-source.ts` collapses a rollup with — and a CheckRun that has not
 * finished yet (no conclusion) is not failing. Absent when the read held no contexts at all, so an older page shape reads as an older snapshot.
 */
type FailingCheckContext = NonNullable<OpenPr['failingCheckContexts']>[number];

/** docketship#4081: every named context of a collapsed rollup, in the page's order; a context with no name cannot be matched against a `checks` tier and is left out. */
function checkContextsOf(nodes: readonly Context[]): FailingCheckContext[] {
  return nodes.flatMap((n): FailingCheckContext[] => {
    if (n.__typename === 'CheckRun') return n.name === null || n.name === undefined ? [] : [{ name: n.name, conclusion: n.conclusion ?? null, state: null }];
    return n.context === null || n.context === undefined ? [] : [{ name: n.context, conclusion: null, state: n.state ?? null }];
  });
}

function failingCheckContextsOf(nodes: Context[] | undefined): FailingCheckContext[] | undefined {
  if (nodes === undefined) return undefined;
  const failing = nodes.flatMap((n): FailingCheckContext[] => {
    if (n.__typename === 'CheckRun') {
      return n.name !== null && n.name !== undefined && n.conclusion != null && isFailedConclusion(n.conclusion)
        ? [{ name: n.name, conclusion: n.conclusion, state: null }]
        : [];
    }
    return n.context !== null && n.context !== undefined && n.state != null && isFailedConclusion(n.state)
      ? [{ name: n.context, conclusion: null, state: n.state }]
      : [];
  });
  return failing;
}

/**
 * #1927: the head rollup's check contexts across the pages read so far, and whether one is unfinished. Each page after the first is read only
 * while no unfinished context has shown up and another page exists (#1383), so `complete` is false when a read stopped short of the last page.
 */
async function readContexts(rollup: z.infer<typeof PrRollupSchema> | undefined, readPage?: ReadContextsPage): Promise<{ nodes: Context[]; running: boolean; complete: boolean } | undefined> {
  let page: ContextsPage | null | undefined = rollup?.contexts;
  if (page === null || page === undefined) return undefined;
  const nodes: Context[] = [];
  for (;;) {
    nodes.push(...page.nodes);
    if (page.nodes.some(isRunning)) return { nodes, running: true, complete: !page.pageInfo.hasNextPage };
    if (!page.pageInfo.hasNextPage) return { nodes, running: false, complete: true };
    if (readPage === undefined || page.pageInfo.endCursor === null) return { nodes, running: false, complete: false };
    page = await readPage(page.pageInfo.endCursor);
  }
}

/** A collapsed context as `rollupVerdict` reads it: a CheckRun with no conclusion has not completed. */
const verdictOf = (nodes: readonly Context[]): Checks =>
  rollupVerdict(nodes.map((n) => (n.__typename === 'CheckRun' ? { status: n.conclusion == null ? 'IN_PROGRESS' : 'COMPLETED', conclusion: n.conclusion } : { state: n.state })));

const isRunning = (n: Context): boolean =>
  n.__typename === 'CheckRun' ? n.conclusion === null || n.conclusion === undefined : n.state === 'PENDING' || n.state === 'EXPECTED';

/**
 * #1459: a rollup pending on commit statuses alone. Every unfinished context on the one page of contexts must be a PENDING StatusContext
 * with a `createdAt`: a running CheckRun will report on its own, an EXPECTED status has no start time, and a rollup with another page
 * could hold either. The name is every pending status's name, and `since` is the newest `createdAt`, so the PR reads stuck only once the latest pending status is old.
 */
function pendingStatusOf(rollup: z.infer<typeof PrRollupSchema> | undefined): { name: string; since: string; description?: string } | undefined {
  const page = rollup?.contexts;
  if (page === null || page === undefined || page.pageInfo.hasNextPage) return undefined;
  const open = collapseContexts(page.nodes).filter(isRunning);
  const pending = open.flatMap((n) => (n.__typename === 'StatusContext' && n.state === 'PENDING' && n.context && n.createdAt ? [{ name: n.context, createdAt: n.createdAt, description: n.description ?? undefined }] : []));
  if (pending.length === 0 || pending.length !== open.length) return undefined;
  const description = pending.length === 1 ? pending[0]?.description : undefined; // docketship#393: one status's text; a joined name has no single text
  return { name: pending.map((s) => s.name).join(', '), since: pending.map((s) => s.createdAt).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)), ...(description === undefined || description === '' ? {} : { description }) };
}

/** #1383: the reader of PR `number`'s check contexts after a cursor. A GraphQL error rejects, like any other read of this module. */
function contextsReader(repo: string, gh: Pick<GitHubPort, 'run'>, number: number): ReadContextsPage {
  const [owner, name] = repo.split('/');
  return async (after) => {
    const args = ['api', 'graphql', '-f', `query=${PR_CONTEXTS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`, '-f', `after=${after}`];
    const rollup = ContextsPageResponseSchema.parse(JSON.parse((await gh.run(args, { repo })).stdout)).data.repository.pullRequest?.commits.nodes[0]?.commit.statusCheckRollup;
    return rollup?.contexts ?? { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  };
}

const withPendingStatus = (rollup: z.infer<typeof PrRollupSchema> | undefined): { pendingStatus?: { name: string; since: string; description?: string } } => {
  const pendingStatus = pendingStatusOf(rollup);
  return pendingStatus === undefined ? {} : { pendingStatus };
};

/** docketship#3477: the newest time any context read carries, as a `checksAt` field; empty when no context has one. */
function withChecksAt(nodes: readonly Context[] | undefined): { checksAt?: string } {
  const times = (nodes ?? []).flatMap((n) => {
    const at = n.__typename === 'CheckRun' ? n.completedAt : n.createdAt;
    return at != null && !Number.isNaN(Date.parse(at)) ? [at] : [];
  });
  return times.length === 0 ? {} : { checksAt: times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) };
}

/** The most 100-file pages read after the first; GitHub lists at most 3000 files of a PR, so 29 more pages cover the cap. */
const MAX_FILE_PAGES = 29;

/**
 * docketship#4334: every changed file of a PR. The PR-list query reads the first 100; while the connection reports another page, the pages after the cursor are read.
 * A page read that fails, or a page limit reached, leaves the pages read so far, so the PR reads as truncated (`totalCount` exceeds the nodes) and the repo read survives.
 */
async function readFiles(repo: string, number: number, files: FilesPage | null, gh: Pick<GitHubPort, 'run'>): Promise<FilesPage | null> {
  if (files === null || files.pageInfo === undefined || !files.pageInfo.hasNextPage || files.totalCount <= files.nodes.length) return files;
  const [owner, name] = repo.split('/');
  const nodes = [...files.nodes];
  let hasNextPage: boolean = files.pageInfo.hasNextPage;
  let endCursor: string | null = files.pageInfo.endCursor;
  try {
    for (let read = 0; hasNextPage && endCursor !== null && read < MAX_FILE_PAGES; read++) {
      const args = ['api', 'graphql', '-f', `query=${PR_FILES_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`, '-f', `after=${endCursor}`];
      const next = FilesPageResponseSchema.parse(JSON.parse((await gh.run(args, { repo })).stdout)).data.repository.pullRequest?.files;
      if (next === null || next === undefined) break;
      nodes.push(...next.nodes);
      ({ hasNextPage, endCursor } = next.pageInfo ?? { hasNextPage: false, endCursor: null });
    }
  } catch {
    // Keep the pages read; the PR reads as truncated until the next read finds the page.
  }
  return { totalCount: files.totalCount, pageInfo: { hasNextPage, endCursor }, nodes };
}

/**
 * docketship#4878: the paths a PR touches: each changed file's new path and, for a rename, its old path, since a `hold_paths` glob holds a file moved out of its folder.
 * GraphQL gives no old path, so a PR with a `RENAMED` file reads them through REST. The old paths of the same head sha in `prior` are kept, so a poll that finds the head unchanged makes no read.
 * A failed read, or one that lists fewer old paths than the PR has renames, leaves the list incomplete (`complete: false`).
 */
async function touchedPaths(repo: string, node: PrNode, files: FilesPage | null, gh: Pick<GitHubPort, 'run'>, prior: OpenPr | undefined): Promise<{ paths: string[]; complete: boolean }> {
  const nodes = files?.nodes ?? [];
  const paths = nodes.map((n) => n.path);
  const renames = nodes.filter((n) => n.changeType === 'RENAMED').length;
  if (renames === 0) return { paths, complete: true };
  const newPaths = new Set(paths);
  const known = prior?.headSha === node.headRefOid && !prior.filesTruncated ? prior.files.filter((p) => !newPaths.has(p)) : [];
  if (known.length >= renames) return { paths: [...paths, ...known], complete: true };
  return withRenameSources(repo, node.number, paths, renames, gh);
}

/** docketship#54: Pipecraft opens its promotion PR from `develop` or from a `pipecraft-promote/` branch (as `holdsOf`, packages/core/src/pr-rows.ts). */
const isPromotion = (node: PrNode): boolean => node.headRefName === 'develop' || node.headRefName.startsWith('pipecraft-promote/');

/**
 * docketship#54: the commit headlines of a promotion PR, one per PR merged into develop since the last release. The head sha in `prior` keeps them, so a poll that finds the head unchanged makes no
 * read. A failed read leaves the list absent and the next poll tries again.
 */
async function releasePrsOf(repo: string, node: PrNode, gh: Pick<GitHubPort, 'run'>, prior: OpenPr | undefined): Promise<Pick<OpenPr, 'releasePrs'>> {
  if (!isPromotion(node)) return {};
  if (prior?.headSha === node.headRefOid && prior.releasePrs !== undefined) return { releasePrs: prior.releasePrs };
  try {
    const out = (await gh.run(['api', '--paginate', `repos/${repo}/pulls/${node.number}/commits?per_page=100`, '--jq', '.[] | .commit.message | split("\\n")[0]'], { repo })).stdout;
    return { releasePrs: out.split('\n').map((l) => l.trim()).filter((l) => l !== '') };
  } catch {
    return {};
  }
}

/** docketship#3189: the line counts of the files read, when every node carries them. */
function fileStatsOf(files: FilesPage | null): Pick<OpenPr, 'fileStats'> {
  const nodes = files?.nodes ?? [];
  if (nodes.length === 0 || nodes.some((n) => n.additions === undefined || n.deletions === undefined)) return {};
  return { fileStats: nodes.map((n) => ({ path: n.path, additions: n.additions ?? 0, deletions: n.deletions ?? 0 })) };
}

/** docketship#3247: REST `mergeable_state` as GraphQL's `mergeable`: `dirty` conflicts; `clean`, `unstable`, `blocked` and `behind` have no conflict; `unknown` (or anything else) is not computed. */
function mergeableOfState(state: string | null | undefined): Mergeable {
  switch (state) {
    case 'dirty':
      return 'CONFLICTING';
    case 'clean':
    case 'unstable':
    case 'blocked':
    case 'behind':
      return 'MERGEABLE';
    default:
      return 'UNKNOWN';
  }
}

const PullStateSchema = z.object({ mergeable_state: z.string().nullish() });

/**
 * docketship#3247: GraphQL `mergeable` stays UNKNOWN until something asks GitHub to compute it, and a REST pull read asks. A PR GraphQL reports UNKNOWN is
 * read once per head sha (`prior` carries the head already read); the result maps through {@link mergeableOfState}. A failed read leaves the PR UNKNOWN and
 * unmarked, so the next read tries again.
 */
async function settledMergeable(repo: string, node: PrNode, gh: Pick<GitHubPort, 'run'>, prior: OpenPr | undefined): Promise<Pick<OpenPr, 'mergeable' | 'mergeableProbedSha'>> {
  if (node.mergeable !== 'UNKNOWN') return { mergeable: node.mergeable };
  if (prior?.mergeableProbedSha === node.headRefOid) return { mergeable: 'UNKNOWN', mergeableProbedSha: node.headRefOid };
  try {
    const state = PullStateSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/pulls/${node.number}`], { repo })).stdout)).mergeable_state;
    return { mergeable: mergeableOfState(state), mergeableProbedSha: node.headRefOid };
  } catch {
    return { mergeable: 'UNKNOWN' };
  }
}

async function toOpenPr(repo: string, node: PrNode, gh: Pick<GitHubPort, 'run'>, prior?: OpenPr): Promise<OpenPr> {
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup;
  // #1927: a FAILURE rollup may count a superseded run, so its remaining pages are read (#1383) and the verdict comes from the newest run of each check.
  // Another rollup state with a further page keeps GitHub's aggregate, which the first page alone cannot overrule.
  const read = rollup?.state === 'FAILURE' ? await readContexts(rollup, contextsReader(repo, gh, node.number)) : await readContexts(rollup);
  const collapsed = read === undefined ? undefined : collapseContexts(read.nodes);
  const derive = collapsed !== undefined && collapsed.length > 0 && read?.complete === true;
  const checks = derive ? verdictOf(collapsed) : mapChecks(rollup?.state);
  const files = await readFiles(repo, node.number, node.files, gh);
  const touched = await touchedPaths(repo, node, files, gh, prior);
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    isDraft: node.isDraft,
    ...(await settledMergeable(repo, node, gh, prior)),
    ...(node.isInMergeQueue === true ? { inMergeQueue: true as const } : {}),
    baseRef: node.baseRefName,
    headRef: node.headRefName,
    headSha: node.headRefOid,
    labels: node.labels.nodes.map((l) => l.name),
    closingIssues: node.closingIssuesReferences.nodes.filter((r) => r.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()).map((r) => r.number),
    checks,
    failingCheckContexts: failingCheckContextsOf(collapsed),
    ...(derive ? { checkContexts: checkContextsOf(collapsed) } : {}),
    ...(checks === 'pending' ? withPendingStatus(rollup) : {}),
    ...withChecksAt(read?.nodes),
    ...(checks === 'failure' && read?.running === true ? { checksRunning: true as const } : {}),
    createdAt: node.createdAt,
    body: node.body,
    reviewDecision: node.reviewDecision,
    files: touched.paths,
    // An unread rename source reads as a truncated list: the PR may touch a path the list lacks.
    filesTruncated: files === null || files.totalCount > files.nodes.length || !touched.complete,
    ...fileStatsOf(files),
    ...(await releasePrsOf(repo, node, gh, prior)),
    author: node.author?.login ?? null,
    authorIsBot: node.author?.__typename === 'Bot',
    ...(node.lastEditedAt == null ? {} : { bodyEdit: { at: node.lastEditedAt, editor: node.editor == null ? null : { login: node.editor.login, isBot: node.editor.__typename === 'Bot' } } }),
    requestedReviewers: (node.reviewRequests?.nodes ?? []).flatMap((r) => r.requestedReviewer?.login ?? []),
    ...withReviewRequestedAt(node),
    ...(node.commits.nodes[0]?.commit.committedDate == null ? {} : { lastPushAt: node.commits.nodes[0].commit.committedDate }),
    comments: (node.comments?.nodes ?? []).flatMap((c) => (c === null ? [] : [c.body])),
    ...(await humanCommitsOf(repo, node, gh, prior)),
  };
}

/** reqts/reviewer-nudge-72h.md: `reviewRequestedAt` of a PR node, or nothing when no reviewer is requested or the timeline held neither event. Newest wins; an ISO time sorts as text. */
function withReviewRequestedAt(node: z.infer<typeof PrNodeSchema>): { reviewRequestedAt?: string } {
  const requested = new Set((node.reviewRequests?.nodes ?? []).flatMap((r) => r.requestedReviewer?.login?.toLowerCase() ?? []));
  if (requested.size === 0) return {};
  const events = (node.timelineItems?.nodes ?? []).flatMap((event) => (event === null || event.createdAt === undefined ? [] : [{ ...event, createdAt: event.createdAt }]));
  const newest = (times: string[]): string | undefined => times.reduce<string | undefined>((best, at) => (best === undefined || at > best ? at : best), undefined);
  const request = newest(events.filter((e) => e.__typename === 'ReviewRequestedEvent' && requested.has(e.requestedReviewer?.login?.toLowerCase() ?? '')).map((e) => e.createdAt));
  const at = request ?? newest(events.filter((e) => e.__typename === 'ReadyForReviewEvent').map((e) => e.createdAt));
  return at === undefined ? {} : { reviewRequestedAt: at };
}

function toBranch(name: string, head: z.infer<typeof HeadSchema>): BranchHead[] {
  return head?.target ? [{ name, sha: head.target.oid, checks: mapChecks(head.target.statusCheckRollup?.state) }] : [];
}

/** A page starts at 50 PRs, halves on a GitHub 502 (#825) or a "Resource limits" error, and stops halving at 10. */
export const PR_PAGE_SIZE = 50;

/** #825: the page size that last read each repo (key lowercased), so the next fetch starts there and a heavy repo is not retried at 50 every poll. */
const pageSizes = createPageSizeMemory(PR_PAGE_SIZE);

/** #825: GitHub answers an HTML 502 for a page it cannot build in time; `gh` reports it as "HTTP 502" or "invalid character '<'", or the body arrives as HTML. */
function isBadGateway(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { stdout } = err as { stdout?: unknown };
  return isServerTimeout(err) || /invalid character '<'/.test(err.message) || (typeof stdout === 'string' && stdout.trimStart().startsWith('<'));
}

class HtmlBodyError extends Error {}

/** #825: one page at `size`; a body that is not JSON but starts with `<` is the same failure as a 502. */
async function readPage(repo: string, gh: Pick<GitHubPort, 'run'>, args: string[]): Promise<unknown> {
  const raw = (await gh.run(args, { repo })).stdout;
  if (raw.trimStart().startsWith('<')) throw new HtmlBodyError(`gh: HTTP 502 (HTML body) for ${repo}`);
  return JSON.parse(raw);
}

async function readGraphql(repo: string, gh: Pick<GitHubPort, 'run'>, held: readonly OpenPr[] = []): Promise<RepoWork> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`repo must be owner/name, got "${repo}"`);
  const prs: OpenPr[] = [];
  let defaultBranch: string | null = null;
  let branches: BranchHead[] = [];
  let after: string | null = null;
  const startSize = pageSizes.sizeFor(repo);
  let size = startSize;
  try {
  for (let first = true; first || after !== null; first = false) {
    let json: unknown;
    for (;;) {
      const args = ['api', 'graphql', '-f', `query=${PR_GRAPH_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `first=${size}`];
      if (after !== null) args.push('-f', `after=${after}`);
      try {
        json = await readPage(repo, gh, args);
        break;
      } catch (err) {
        if (!canRetry(err, size) && !(size > PAGE_FLOOR && (err instanceof HtmlBodyError || isBadGateway(err)))) throw collapseThrown(err);
        size = halved(size);
      }
    }
    const repository = PrGraphPageSchema.parse(json).data.repository;
    if (first) {
      defaultBranch = repository.defaultBranchRef?.name ?? null;
      branches = [...toBranch('develop', repository.develop), ...toBranch('main', repository.main)];
    }
    prs.push(...(await Promise.all(repository.pullRequests.nodes.map((n) => toOpenPr(repo, n, gh, held.find((p) => p.number === n.number))))));
    after = repository.pullRequests.pageInfo.hasNextPage ? repository.pullRequests.pageInfo.endCursor : null;
  }
  } finally {
    pageSizes.settle(repo, size, size < startSize);
  }
  return { repo, defaultBranch, prs, branches };
}

const headRefs = (work: RepoWork): string[] => [...work.prs.map((p) => p.headSha), ...work.branches.map((b) => b.name)];

/**
 * #1123: the fallback when a repo's paged read still answers "Resource limits" at the floor of 10: keep the held work
 * and re-read the held PRs whose checks are red or pending, by number (`fetchPrsWork`), so one oversized repo fails no
 * row. The held pulls ETag is kept (#266), so the next poll re-reads the whole repo; the PRs the fallback did not read
 * keep their held check ETags, so a probe that changed during the failed read is not swallowed. With nothing held there
 * is nothing to fall back to and the error throws.
 */
function fallbackToPerPrReads(repo: string, held: RepoWorkHeld, gh: Pick<GitHubPort, 'run'>): Promise<RepoWorkHeld> {
  const numbers = held.work.prs.filter((p) => p.checks === 'failure' || p.checks === 'pending').map((p) => p.number); // fetch layer: which held PRs need their contexts read again, from the raw rollup
  return fetchPrsWork(repo, held, numbers, gh);
}

/**
 * One repo's work. GraphQL runs when nothing is held, the pulls probe is not a 304, or any held head's check probe is not a 304;
 * otherwise `held` comes back with refreshed ETags. A GraphQL error rejects, unless it is a resource limit and work is held:
 * the read then falls back to per-PR reads of the red and pending held PRs (#1123) instead of failing the repo.
 */
export async function fetchRepoWork(repo: string, held: RepoWorkHeld | null, gh: Pick<GitHubPort, 'run'>): Promise<RepoWorkHeld> {
  const pulls = await probePulls(gh, repo, held?.pullsEtag ?? null);
  const checkEtags: Record<string, CheckEtags> = {};
  if (held !== null) {
    // Probe held heads before the read, so a CI result that lands during the read still changes the next probe's ETag.
    const refs = headRefs(held.work);
    const probes = await Promise.all(refs.map((ref) => probeChecks(gh, repo, ref, held.checkEtags[ref])));
    refs.forEach((ref, i) => {
      checkEtags[ref] = probes[i]!.etags;
    });
    // GitHub computes `mergeable` lazily, so an UNKNOWN stays UNKNOWN until the next read; no probe sees it settle.
    const settled = held.work.prs.every((pr) => pr.mergeable !== 'UNKNOWN');
    if (settled && !pulls.changed && !probes.some((p) => p.changed)) return { work: held.work, pullsEtag: pulls.etag, checkEtags };
  }
  let work: RepoWork;
  try {
    work = await readGraphql(repo, gh, held?.work.prs);
  } catch (err) {
    if (held === null || !(isResourceLimit(err) || isBadGateway(err))) throw err;
    return fallbackToPerPrReads(repo, held, gh);
  }
  const unprimed = headRefs(work).filter((ref) => checkEtags[ref] === undefined);
  const primed = await Promise.all(unprimed.map((ref) => probeChecks(gh, repo, ref, undefined)));
  unprimed.forEach((ref, i) => {
    checkEtags[ref] = primed[i]!.etags;
  });
  // Keep only the heads that still exist, so the map does not grow with every force-push.
  const live = new Set(headRefs(work));
  for (const ref of Object.keys(checkEtags)) if (!live.has(ref)) delete checkEtags[ref];
  return { work, pullsEtag: pulls.etag, checkEtags };
}

/**
 * #206: `held` after a re-read of PR `number` alone: one single-PR GraphQL read, with no whole-repo read. The PR replaces its
 * held copy, joins the held PRs when it is new, or leaves them when it is no longer open; every other held PR stays as it was.
 * `held.pullsEtag` is kept as it was, never the one a probe returns now: the pulls ETag tracks the newest-updated PR, so a
 * changed ETag may come from another PR whose delivery was lost (#266), and adopting it would let the next poll or
 * reconcile answer 304 and leave that PR stale. The next `fetchRepoWork` reads the repo once and takes the ETag then.
 * No pulls probe runs, since its result would be dropped (#343). A GraphQL error rejects.
 */
export async function fetchPrWork(repo: string, held: RepoWorkHeld, number: number, gh: Pick<GitHubPort, 'run'>): Promise<RepoWorkHeld> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`repo must be owner/name, got "${repo}"`);
  const args = ['api', 'graphql', '-f', `query=${PR_ONE_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
  const node = PrOnePageSchema.parse(JSON.parse((await gh.run(args, { repo })).stdout)).data.repository.pullRequest;
  const fresh = node !== null && node.state === 'OPEN' ? await toOpenPr(repo, node, gh, held.work.prs.find((pr) => pr.number === number)) : null;
  const others = held.work.prs.filter((pr) => pr.number !== number);
  const wasHeld = others.length < held.work.prs.length;
  const prs = fresh === null ? others : wasHeld ? held.work.prs.map((pr) => (pr.number === number ? fresh : pr)) : [fresh, ...others];
  const work: RepoWork = { ...held.work, prs };
  const checkEtags: Record<string, CheckEtags> = { ...held.checkEtags };
  if (fresh !== null) checkEtags[fresh.headSha] = (await probeChecks(gh, repo, fresh.headSha, checkEtags[fresh.headSha])).etags;
  // Keep only the heads that still exist, so the map does not grow with every force-push.
  const live = new Set(headRefs(work));
  for (const ref of Object.keys(checkEtags)) if (!live.has(ref)) delete checkEtags[ref];
  return { work, pullsEtag: held.pullsEtag, checkEtags };
}

/**
 * Several PRs of one repo re-read together: one GraphQL call per `PRS_BATCH` numbers, with each PR applied as `fetchPrWork` applies
 * one. The held pulls ETag is kept for the same reason (#266). A single number is the single-PR read.
 */
export async function fetchPrsWork(repo: string, held: RepoWorkHeld, numbers: readonly number[], gh: Pick<GitHubPort, 'run'>): Promise<RepoWorkHeld> {
  if (numbers.length === 1) return fetchPrWork(repo, held, numbers[0]!, gh);
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`repo must be owner/name, got "${repo}"`);
  let prs = held.work.prs;
  const checkEtags: Record<string, CheckEtags> = { ...held.checkEtags };
  for (let at = 0; at < numbers.length; at += PRS_BATCH) {
    const chunk = numbers.slice(at, at + PRS_BATCH);
    const args = ['api', 'graphql', '-f', `query=${prsQuery(chunk.length)}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...chunk.flatMap((n, i) => ['-F', `n${i}=${n}`])];
    const repository = PrsPageSchema.parse(JSON.parse((await gh.run(args, { repo })).stdout)).data.repository;
    for (const [i, number] of chunk.entries()) {
      const node = repository[`p${i}`] ?? null;
      const fresh = node !== null && node.state === 'OPEN' ? await toOpenPr(repo, node, gh, prs.find((pr) => pr.number === number)) : null;
      const others = prs.filter((pr) => pr.number !== number);
      const wasHeld = others.length < prs.length;
      prs = fresh === null ? others : wasHeld ? prs.map((pr) => (pr.number === number ? fresh : pr)) : [fresh, ...others];
      if (fresh !== null) checkEtags[fresh.headSha] = (await probeChecks(gh, repo, fresh.headSha, checkEtags[fresh.headSha])).etags;
    }
  }
  const work: RepoWork = { ...held.work, prs };
  const live = new Set(headRefs(work));
  for (const ref of Object.keys(checkEtags)) if (!live.has(ref)) delete checkEtags[ref];
  return { work, pullsEtag: held.pullsEtag, checkEtags };
}

const PushedBranchNodeSchema = z.object({
  name: z.string(),
  compare: z.object({ behindBy: z.number() }).nullable(),
  associatedPullRequests: z.object({ totalCount: z.number() }),
  target: z.object({ oid: z.string(), committedDate: z.string(), author: z.object({ name: z.string().nullish(), user: z.object({ login: z.string() }).nullish() }).nullish() }).nullable(),
});

const PushedBranchesPageSchema = z.object({
  data: z.object({
    repository: z.object({
      refs: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        nodes: z.array(PushedBranchNodeSchema),
      }),
    }),
  }),
});

const PushedBranchOneSchema = z.object({ data: z.object({ repository: z.object({ ref: PushedBranchNodeSchema.nullable() }) }) });

/** The branches one page of `fetchPushedBranches` reads, and the pages it follows at most: 500 branches, past which a repo's oldest-listed branches read as absent. */
const PUSHED_BRANCHES_PAGE = 100;
const PUSHED_BRANCHES_MAX_PAGES = 5;

const isBotAccount = (login: string | null | undefined, name: string | null | undefined): boolean => [login, name].some((account) => account?.toLowerCase().endsWith('[bot]') === true);

/** One branch node as a `PushedBranch`; null for the default branch, a ref GitHub could not compare (`compare` null) and one with no commit. */
function pushedBranchOf(node: z.infer<typeof PushedBranchNodeSchema>, defaultBranch: string): PushedBranch | null {
  if (node.name === defaultBranch || node.compare === null || node.target === null) return null;
  const login = node.target.author?.user?.login ?? null;
  return { name: node.name, sha: node.target.oid, author: login, authorIsBot: isBotAccount(login, node.target.author?.name), lastCommitAt: node.target.committedDate, ahead: node.compare.behindBy, hasPr: node.associatedPullRequests.totalCount > 0 };
}

/**
 * docketship#425: the branches of `repo` other than `defaultBranch`, each with its commits ahead of that branch. One GraphQL call per 100 branches; a repo with no default branch reads none.
 * A ref GitHub could not compare (`compare` null) or one with no commit is left out. A GraphQL error rejects.
 */
export async function fetchPushedBranches(repo: string, defaultBranch: string | null, gh: Pick<GitHubPort, 'run'>): Promise<PushedBranch[]> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`repo must be owner/name, got "${repo}"`);
  if (defaultBranch === null) return [];
  const out: PushedBranch[] = [];
  let after: string | null = null;
  for (let page = 0; page < PUSHED_BRANCHES_MAX_PAGES; page++) {
    const args: string[] = ['api', 'graphql', '-f', `query=${PUSHED_BRANCHES_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `first=${PUSHED_BRANCHES_PAGE}`, '-f', `base=${defaultBranch}`];
    if (after !== null) args.push('-f', `after=${after}`);
    const refs: z.infer<typeof PushedBranchesPageSchema>['data']['repository']['refs'] = PushedBranchesPageSchema.parse(await readPage(repo, gh, args)).data.repository.refs;
    for (const node of refs.nodes) {
      const branch = pushedBranchOf(node, defaultBranch);
      if (branch !== null) out.push(branch);
    }
    if (!refs.pageInfo.hasNextPage) break;
    after = refs.pageInfo.endCursor;
  }
  return out;
}

/**
 * docketship#431: the one branch `branch` of `repo` with its commits ahead of `defaultBranch`, read with one GraphQL call after a push names it. Null when GitHub no longer lists the branch, cannot compare it,
 * or it is the default branch. A GraphQL error rejects.
 */
export async function fetchPushedBranch(repo: string, defaultBranch: string, branch: string, gh: Pick<GitHubPort, 'run'>): Promise<PushedBranch | null> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`repo must be owner/name, got "${repo}"`);
  const args = ['api', 'graphql', '-f', `query=${PUSHED_BRANCH_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `ref=refs/heads/${branch}`, '-f', `base=${defaultBranch}`];
  const node = PushedBranchOneSchema.parse(await readPage(repo, gh, args)).data.repository.ref;
  return node === null ? null : pushedBranchOf(node, defaultBranch);
}
