// INBOX-2 (#21): assembles the bridge's one work graph from already-fetched inputs. Pure: no `gh`,
// no T3 database, no registry read here, so a unit test needs no fixtures beyond plain objects.
// #896: `shell/github-source.ts` builds it from the GitHub reader's held issue graphs and PR work, one copy of each.
import { storyFromBranch } from '../threads/report.js';
import { parseFrontmatter } from '../picker/frontmatter.js';
import { ladderIdIndex, storedTitlePrefix } from '../issue-graph/ladder-id.js';
import type { Graph, GraphIssue } from '../issue-graph/schema.js';
import type { OpenPr, RepoWork } from '../pr-graph/fetch.js';
import { branchKey, envKey, epicKey, prKey, storyKey, type BranchNode, type EpicNode, type PrNode, type StoryNode, type WorkGraph, type WorkGraphEdge, type WorkGraphNode } from './schema.js';

export interface BuildWorkGraphInput {
  repoWork: readonly RepoWork[];
  issueGraphs: readonly Graph[];
}

/** Repo -> branch ladder id -> the one issue number carrying it (#77). An ambiguous or unknown id stays a ladder-id key. */
type StoryIds = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** #3380: a graph's branch ladder ids, kept per graph object. A graph the reader holds is replaced, never edited, when its issues change, so one object has one answer. */
const idsOfGraph = new WeakMap<Graph, ReadonlyMap<string, number>>();

/** docketship#3413: a repo's last branch ladder ids with the key of the graph inputs they came from, so a new graph object with the same key (a write to one issue that moves no title prefix and no epic) reuses them. */
const idsOfRepo = new Map<string, { key: string; ids: ReadonlyMap<string, number> }>();

/**
 * What `ladderIdIndex` reads from a graph, in issue order: each issue's number, whether it carries the `epic` label, its parent's number and `epic` label (an ancestor outside the graph answers
 * from the child's parent field), its title's stored ladder id, and an epic's body `id:` line. Two graphs of one repo with the same key have the same ladder ids; the key is one pass with no classify.
 */
function ladderIdInputsKey(graph: Graph): string {
  const parts: string[] = [];
  for (const issue of graph.issues) {
    const epic = isEpicIssue(issue);
    const parent = issue.parent === null ? '' : `${issue.parent.number}${isEpicIssue(issue.parent) ? 'e' : ''}`;
    parts.push(`${issue.number}${epic ? 'e' : ''}|${parent}|${storedTitlePrefix(issue.title)?.id ?? ''}|${epic ? (parseFrontmatter(issue.body.trimStart()).id ?? '') : ''}`);
  }
  return parts.join('\n');
}

function storyIdsOf(graph: Graph): ReadonlyMap<string, number> {
  const held = idsOfGraph.get(graph);
  if (held !== undefined) return held;
  const key = ladderIdInputsKey(graph);
  const kept = idsOfRepo.get(graph.repo);
  if (kept !== undefined && kept.key === key) {
    idsOfGraph.set(graph, kept.ids);
    return kept.ids;
  }
  const ids = new Map<string, number>();
  for (const [ladderId, numbers] of ladderIdIndex(graph)) if (numbers.length === 1) ids.set(ladderId, numbers[0]!);
  idsOfGraph.set(graph, ids);
  idsOfRepo.set(graph.repo, { key, ids });
  return ids;
}

function storyIdsFrom(graphs: readonly Graph[]): StoryIds {
  const out = new Map<string, ReadonlyMap<string, number>>();
  for (const graph of graphs) out.set(graph.repo, storyIdsOf(graph));
  return out;
}

/** The story a `story/<ladder id>-slug` branch names: its issue number when the repo's issue graph knows the id, else the ladder id. */
function storyIdFromBranch(branch: string | null, repo: string, storyIds: StoryIds): string | number | null {
  const ladderId = storyFromBranch(branch);
  if (ladderId === null) return null;
  return storyIds.get(repo)?.get(ladderId) ?? ladderId;
}

const isEpicIssue = (issue: Pick<GraphIssue, 'labels'>): boolean => issue.labels.includes('epic');
const edgeId = (e: WorkGraphEdge): string => `${e.from}|${e.to}|${e.kind}`;

class GraphBuilder {
  private readonly nodes = new Map<string, WorkGraphNode>();
  private readonly edges = new Map<string, WorkGraphEdge>();

  node(n: WorkGraphNode): void {
    if (!this.nodes.has(n.key)) this.nodes.set(n.key, n);
  }

  edge(e: WorkGraphEdge): void {
    this.edges.set(edgeId(e), e);
  }

  epicPlaceholder(repo: string, number: number): EpicNode {
    const key = epicKey(repo, number);
    const existing = this.nodes.get(key);
    if (existing?.kind === 'epic') return existing;
    const made: EpicNode = { kind: 'epic', key, repo, number };
    this.node(made);
    return made;
  }

  storyPlaceholder(repo: string, id: string | number, open?: boolean): StoryNode {
    const key = storyKey(repo, id);
    const existing = this.nodes.get(key);
    if (existing?.kind === 'story') return existing;
    const made: StoryNode = { kind: 'story', key, repo, id: String(id), number: typeof id === 'number' ? id : null, ...(open === undefined ? {} : { open }) };
    this.node(made);
    return made;
  }

  build(): WorkGraph {
    return { nodes: [...this.nodes.values()], edges: [...this.edges.values()] };
  }
}

function addIssueGraph(b: GraphBuilder, graph: Graph): void {
  for (const issue of graph.issues) {
    if (isEpicIssue(issue)) b.node({ kind: 'epic', key: epicKey(graph.repo, issue.number), repo: graph.repo, number: issue.number });
    else b.storyPlaceholder(graph.repo, issue.number, issue.state === 'OPEN');
  }
  for (const issue of graph.issues) {
    if (issue.parent !== null) {
      b.epicPlaceholder(graph.repo, issue.parent.number);
      b.storyPlaceholder(graph.repo, issue.number);
      b.edge({ from: epicKey(graph.repo, issue.parent.number), to: storyKey(graph.repo, issue.number), kind: 'sub_issue' });
    }
    if (issue.state === 'OPEN') {
      for (const blocker of issue.blockedBy.nodes) {
        const blockerRepo = blocker.repository?.nameWithOwner ?? graph.repo;
        b.storyPlaceholder(graph.repo, issue.number);
        b.storyPlaceholder(blockerRepo, blocker.number);
        b.edge({ from: storyKey(graph.repo, issue.number), to: storyKey(blockerRepo, blocker.number), kind: 'blocked_by' });
      }
    }
  }
}

function addRepoWork(b: GraphBuilder, work: RepoWork, storyIds: StoryIds): void {
  for (const branch of work.branches) {
    b.node({ kind: 'env', key: envKey(work.repo, branch.name), repo: work.repo, branch: branch.name, sha: branch.sha, checks: branch.checks });
  }
  addPushedBranches(b, work);
  for (const pr of work.prs) {
    const node: PrNode = { kind: 'pr', key: prKey(work.repo, pr.number), repo: work.repo, number: pr.number, title: pr.title, url: pr.url, isDraft: pr.isDraft, checks: pr.checks, headRef: pr.headRef, baseRef: pr.baseRef, headSha: pr.headSha,
      mergeable: pr.mergeable, labels: pr.labels, createdAt: pr.createdAt, body: pr.body, reviewDecision: pr.reviewDecision, files: pr.files, filesTruncated: pr.filesTruncated,
      ...(pr.author === undefined ? {} : { author: pr.author }), ...(pr.authorIsBot === undefined ? {} : { authorIsBot: pr.authorIsBot }), ...(pr.bodyEdit === undefined ? {} : { bodyEdit: pr.bodyEdit }), ...(pr.requestedReviewers === undefined ? {} : { requestedReviewers: pr.requestedReviewers }), ...(pr.reviewRequestedAt === undefined ? {} : { reviewRequestedAt: pr.reviewRequestedAt }), ...(pr.lastPushAt === undefined ? {} : { lastPushAt: pr.lastPushAt }),
      ...(pr.fileStats === undefined ? {} : { fileStats: pr.fileStats }), ...(pr.releasePrs === undefined ? {} : { releasePrs: pr.releasePrs }), ...(pr.comments === undefined ? {} : { comments: pr.comments }), ...(pr.failingCheckContexts === undefined ? {} : { failingCheckContexts: pr.failingCheckContexts }), ...(pr.checkContexts === undefined ? {} : { checkContexts: pr.checkContexts }), ...(pr.checksRunning === undefined ? {} : { checksRunning: pr.checksRunning }), ...(pr.pendingStatus === undefined ? {} : { pendingStatus: pr.pendingStatus }), ...(pr.checksAt === undefined ? {} : { checksAt: pr.checksAt }), ...(pr.inMergeQueue === undefined ? {} : { inMergeQueue: pr.inMergeQueue }) };
    b.node(node);
    addClosesEdges(b, work.repo, pr, storyIds);
    const base = work.branches.find((branch) => branch.name === pr.baseRef);
    if (base) b.edge({ from: prKey(work.repo, pr.number), to: envKey(work.repo, base.name), kind: 'base' });
  }
}

/** The page of a branch on GitHub: each path segment encoded, the slashes of a `feature/x` name kept. */
const branchUrl = (repo: string, name: string): string => `https://github.com/${repo}/tree/${name.split('/').map(encodeURIComponent).join('/')}`;

/**
 * docketship#425: a node for each pushed branch that holds commits the default branch lacks and that no PR names: not the default branch or an environment branch, not a branch an open PR
 * has as its head, not a branch GitHub reports an open or merged PR for, and not a branch whose last commit a bot authored. The 180-day age limit reads `now`, so the row derive applies it.
 */
function addPushedBranches(b: GraphBuilder, work: RepoWork): void {
  const taken = new Set([work.defaultBranch, ...work.branches.map((branch) => branch.name), ...work.prs.map((pr) => pr.headRef)]);
  for (const branch of work.pushedBranches ?? []) {
    if (taken.has(branch.name) || branch.hasPr || branch.authorIsBot || branch.ahead <= 0) continue;
    const node: BranchNode = { kind: 'branch', key: branchKey(work.repo, branch.name), repo: work.repo, branch: branch.name, sha: branch.sha, author: branch.author, lastCommitAt: branch.lastCommitAt, ahead: branch.ahead, url: branchUrl(work.repo, branch.name) };
    b.node(node);
  }
}

function addClosesEdges(b: GraphBuilder, repo: string, pr: OpenPr, storyIds: StoryIds): void {
  if (pr.closingIssues.length > 0) {
    for (const number of pr.closingIssues) {
      b.storyPlaceholder(repo, number);
      b.edge({ from: prKey(repo, pr.number), to: storyKey(repo, number), kind: 'closes' });
    }
    return;
  }
  const story = storyIdFromBranch(pr.headRef, repo, storyIds);
  if (story === null) return;
  b.storyPlaceholder(repo, story);
  b.edge({ from: prKey(repo, pr.number), to: storyKey(repo, story), kind: 'closes' });
}

export function buildWorkGraph(input: BuildWorkGraphInput): WorkGraph {
  const b = new GraphBuilder();
  const storyIds = storyIdsFrom(input.issueGraphs);
  for (const graph of input.issueGraphs) addIssueGraph(b, graph);
  for (const work of input.repoWork) addRepoWork(b, work, storyIds);
  return b.build();
}

/** docketship#3404: the epic numbers a graph's issues name (a labelled epic, or any issue's parent), kept per graph object like the branch ladder ids. */
const epicsOfGraph = new WeakMap<Graph, string>();

function epicNumbersOf(graph: Graph): string {
  const held = epicsOfGraph.get(graph);
  if (held !== undefined) return held;
  const epics = new Set<number>();
  for (const issue of graph.issues) {
    if (isEpicIssue(issue)) epics.add(issue.number);
    if (issue.parent !== null) epics.add(issue.parent.number);
  }
  const key = [...epics].sort((a, b) => a - b).join(',');
  epicsOfGraph.set(graph, key);
  return key;
}

/** Whether a PR of `work` names its story by branch alone, so its `closes` edge reads the repo's branch ladder ids (`addClosesEdges`). */
function prReadsLadderIds(work: RepoWork): boolean {
  return work.prs.some((pr) => pr.closingIssues.length === 0 && storyFromBranch(pr.headRef) !== null);
}

/**
 * docketship#3404: what the PR and env nodes of one repo read from that repo's issue graph. A PR's `closes` subject is a story or an epic node, so the graph's epic numbers matter,
 * and a PR with no closing list reads the branch ladder ids; no other issue field reaches a PR or env node. Two graphs of one repo with the same signature give `work` the same PR
 * and env nodes and edges, so a write to one issue that moves neither keeps the repo's PR and env snapshots.
 */
export function prSideSignature(graph: Graph | undefined, work: RepoWork): string {
  if (graph === undefined) return '';
  const ids = prReadsLadderIds(work) ? [...storyIdsOf(graph)].map(([id, number]) => `${id}=${number}`).join(',') : '-';
  return `${epicNumbersOf(graph)}|${ids}`;
}
