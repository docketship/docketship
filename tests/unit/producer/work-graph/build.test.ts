// INBOX-2 (#21): one PR that closes #N gets a `closes` edge to #N; a PR with no closing reference on
// branch `story/X-1-slug` gets a `closes` edge to story X-1. Plus the other edges the issue body names
// (epic->story, story->story blocked_by, PR->environment) so the graph is actually "one graph", not three.
import { describe, expect, it } from 'vitest';
import type { Graph, GraphIssue } from '../../../../src/producer/issue-graph/schema.js';
import type { BranchHead, OpenPr, PushedBranch, RepoWork } from '../../../../src/producer/pr-graph/fetch.js';
import { buildWorkGraph } from '../../../../src/producer/work-graph/build.js';
import { branchKey, envKey, epicKey, prKey, storyKey } from '../../../../src/producer/work-graph/schema.js';

const REPO = 'acme/widgets';

function pr(overrides: Partial<OpenPr> & { number: number }): OpenPr {
  return {
    title: `PR ${overrides.number}`,
    url: `https://github.com/${REPO}/pull/${overrides.number}`,
    isDraft: false,
    mergeable: 'MERGEABLE',
    baseRef: 'develop',
    headRef: `branch-${overrides.number}`,
    headSha: `sha${overrides.number}`,
    labels: [],
    closingIssues: [],
    checks: 'none',
    createdAt: '2026-06-01T11:00:00Z',
    body: '',
    reviewDecision: null,
    files: [],
    filesTruncated: false,
    ...overrides,
  };
}

function branch(name: string, sha = `${name}-sha`): BranchHead {
  return { name, sha, checks: 'success' };
}

function repoWork(overrides: Partial<RepoWork> = {}): RepoWork {
  return { repo: REPO, defaultBranch: 'develop', prs: [], branches: [branch('develop'), branch('main')], ...overrides };
}

function issue(overrides: Partial<GraphIssue> & { number: number }): GraphIssue {
  return {
    title: `Issue ${overrides.number}`,
    state: 'OPEN',
    stateReason: null,
    body: '',
    url: `https://github.com/${REPO}/issues/${overrides.number}`,
    updatedAt: '2026-01-01T00:00:00Z',
    labels: [],
    parent: null,
    blockedBy: { total: 0, nodes: [] },
    comments: [],
    prs: [],
    ...overrides,
  };
}

function graph(issues: GraphIssue[]): Graph {
  return { repo: REPO, defaultBranch: 'develop', issues };
}

describe('buildWorkGraph', () => {
  it('a PR that closes #N gets a closes edge to #N', () => {
    const work = [repoWork({ prs: [pr({ number: 5, closingIssues: [21] })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [] });
    expect(g.edges).toContainEqual({ from: prKey(REPO, 5), to: storyKey(REPO, 21), kind: 'closes' });
  });

  it('a PR with no closing reference on branch story/X-1-slug gets a closes edge to story X-1', () => {
    const work = [repoWork({ prs: [pr({ number: 6, headRef: 'story/X-1-slug', closingIssues: [] })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [] });
    expect(g.edges).toContainEqual({ from: prKey(REPO, 6), to: storyKey(REPO, 'X-1'), kind: 'closes' });
  });

  it('a PR with neither a closing reference nor a story branch gets no closes edge', () => {
    const work = [repoWork({ prs: [pr({ number: 7, headRef: 'misc-cleanup', closingIssues: [] })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [] });
    expect(g.edges.filter((e) => e.kind === 'closes')).toEqual([]);
  });

  it('a PR base ref matching a fetched branch gets a base edge to that environment', () => {
    const work = [repoWork({ prs: [pr({ number: 10, baseRef: 'develop' })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [] });
    expect(g.edges).toContainEqual({ from: prKey(REPO, 10), to: envKey(REPO, 'develop'), kind: 'base' });
  });

  it('an epic-labelled issues child gets a sub_issue edge from the epic to the story', () => {
    const issues = [
      issue({ number: 1, labels: ['epic'] }),
      issue({ number: 2, parent: { number: 1, state: 'OPEN', labels: ['epic'] } }),
    ];
    const g = buildWorkGraph({ repoWork: [], issueGraphs: [graph(issues)] });
    expect(g.edges).toContainEqual({ from: epicKey(REPO, 1), to: storyKey(REPO, 2), kind: 'sub_issue' });
  });

  it('an open storys blockedBy entry gets a blocked_by edge to the blocker', () => {
    const issues = [
      issue({ number: 3, blockedBy: { total: 1, nodes: [{ number: 4, state: 'OPEN' }] } }),
      issue({ number: 4 }),
    ];
    const g = buildWorkGraph({ repoWork: [], issueGraphs: [graph(issues)] });
    expect(g.edges).toContainEqual({ from: storyKey(REPO, 3), to: storyKey(REPO, 4), kind: 'blocked_by' });
  });

  it('a blockedBy entry naming another repo gets a blocked_by edge into that repo, not its own', () => {
    const OTHER = 'acme/other';
    const issues = [issue({ number: 3, blockedBy: { total: 1, nodes: [{ number: 9, state: 'OPEN', repository: { nameWithOwner: OTHER } }] } })];
    const g = buildWorkGraph({ repoWork: [], issueGraphs: [graph(issues)] });
    expect(g.edges).toContainEqual({ from: storyKey(REPO, 3), to: storyKey(OTHER, 9), kind: 'blocked_by' });
    expect(g.edges.filter((e) => e.kind === 'blocked_by')).toHaveLength(1);
  });

  it('a closed storys blockedBy entry gets no blocked_by edge', () => {
    const issues = [
      issue({ number: 3, state: 'CLOSED', blockedBy: { total: 1, nodes: [{ number: 4, state: 'OPEN' }] } }),
      issue({ number: 4 }),
    ];
    const g = buildWorkGraph({ repoWork: [], issueGraphs: [graph(issues)] });
    expect(g.edges.filter((e) => e.kind === 'blocked_by')).toEqual([]);
  });

  it('a built graph round-trips through JSON unchanged, so the snapshot store (loop.ts) can serialise it as-is', () => {
    const work = [repoWork({ prs: [pr({ number: 11, closingIssues: [30] })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [] });
    const restored = JSON.parse(JSON.stringify(g)) as typeof g;
    expect(restored).toEqual(g);
  });

  // #77: a branch-only story resolves to its issue number through the repo's issue graph, so a
  // story reached by branch and by issue number is one node.
  const epicX = issue({ number: 3, labels: ['epic'], body: '```yaml\nid: X\n```\n' });
  const storyX7 = issue({ number: 7, parent: { number: 3, state: 'OPEN', labels: ['epic'] } });

  it('a PR on story/X-7-slug with no closing reference gets a closes edge to the story issue #7 when the issue graph holds X-7', () => {
    const work = [repoWork({ prs: [pr({ number: 11, headRef: 'story/X-7-slug' })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [graph([epicX, storyX7])] });
    expect(g.edges).toContainEqual({ from: prKey(REPO, 11), to: storyKey(REPO, 7), kind: 'closes' });
    expect(g.nodes.map((n) => n.key)).not.toContain(storyKey(REPO, 'X-7'));
  });

  it('a branch whose ladder id matches no issue in the graph keeps its ladder-id key', () => {
    const work = [repoWork({ prs: [pr({ number: 12, headRef: 'story/X-99-slug' })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [graph([epicX, storyX7])] });
    expect(g.edges).toContainEqual({ from: prKey(REPO, 12), to: storyKey(REPO, 'X-99'), kind: 'closes' });
  });

  it('a ladder id two issues carry keeps its ladder-id key rather than picking one', () => {
    const titled = issue({ number: 8, title: 'X-7: a pre-GRAPH-8 title' });
    const work = [repoWork({ prs: [pr({ number: 13, headRef: 'story/X-7-slug' })] })];
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [graph([epicX, storyX7, titled])] });
    expect(g.edges).toContainEqual({ from: prKey(REPO, 13), to: storyKey(REPO, 'X-7'), kind: 'closes' });
  });
});

describe('buildWorkGraph reuses the story ids of a graph it already classified (#3380)', () => {
  const epicX = issue({ number: 3, labels: ['epic'], body: '```yaml\nid: X\n```\n' });
  const storyX7 = issue({ number: 7, parent: { number: 3, state: 'OPEN', labels: ['epic'] } });

  /** A graph whose `issues` counts each iteration started over it. */
  function counted(issues: GraphIssue[]): { graph: Graph; iterations: () => number } {
    let n = 0;
    const proxy = new Proxy(issues, {
      get(target, key, receiver) {
        if (key === Symbol.iterator) n += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    return { graph: { repo: REPO, defaultBranch: 'develop', issues: proxy }, iterations: () => n };
  }

  it('the same graph object with a new PR work list is classified no second time, and the work graph equals one built from fresh graph copies', () => {
    const { graph: held, iterations } = counted([epicX, storyX7]);
    const first = [repoWork({ prs: [pr({ number: 11, headRef: 'story/X-7-slug' })] })];
    buildWorkGraph({ repoWork: first, issueGraphs: [held] });
    const afterFirst = iterations();

    const second = [repoWork({ prs: [pr({ number: 11, headRef: 'story/X-7-slug' }), pr({ number: 12, headRef: 'story/X-7-other' })] })];
    const reused = buildWorkGraph({ repoWork: second, issueGraphs: [held] });
    // addIssueGraph walks `issues` twice per build; classify and the stored-title scan walk it more.
    expect(iterations() - afterFirst).toBe(2);

    const fresh = buildWorkGraph({ repoWork: second, issueGraphs: [graph([epicX, storyX7])] });
    expect(reused).toEqual(fresh);
  });

  it('a graph object with the same repo but a new issue list is classified again', () => {
    const work = [repoWork({ prs: [pr({ number: 13, headRef: 'story/X-8-slug' })] })];
    buildWorkGraph({ repoWork: work, issueGraphs: [graph([epicX, storyX7])] });
    const storyX8 = issue({ number: 8, parent: { number: 3, state: 'OPEN', labels: ['epic'] } });
    const g = buildWorkGraph({ repoWork: work, issueGraphs: [graph([epicX, storyX7, storyX8])] });
    expect(g.edges).toContainEqual({ from: prKey(REPO, 13), to: storyKey(REPO, 8), kind: 'closes' });
  });
});

describe('PR author and requested reviewers (TEAM-2, #43)', () => {
  it('copies them from the OpenPr onto the pr node, and leaves them off a PR held from before TEAM-2', () => {
    const work = [repoWork({ prs: [pr({ number: 5, author: 'dana-dev', authorIsBot: false, requestedReviewers: ['example-owner'], reviewRequestedAt: '2026-11-01T10:00:00Z' }), pr({ number: 6 })] })];
    const graph = buildWorkGraph({ repoWork: work, issueGraphs: [] });
    const node = (n: number) => graph.nodes.find((x) => x.key === prKey(REPO, n));
    expect(node(5)).toMatchObject({ author: 'dana-dev', authorIsBot: false, requestedReviewers: ['example-owner'], reviewRequestedAt: '2026-11-01T10:00:00Z' });
    expect(node(6)).not.toHaveProperty('author');
    expect(node(6)).not.toHaveProperty('reviewRequestedAt');
  });
});

// docketship#425: a pushed branch with no PR is a node of its own.
function pushed(name: string, overrides: Partial<PushedBranch> = {}): PushedBranch {
  return { name, sha: `${name}-sha`, author: 'reviewer-one', authorIsBot: false, lastCommitAt: '2026-12-17T10:00:00Z', ahead: 94, hasPr: false, ...overrides };
}

describe('buildWorkGraph: pushed branches (#425)', () => {
  it('a branch with commits ahead of the default branch and no PR becomes one node carrying its name, author, date and commit count', () => {
    const g = buildWorkGraph({ repoWork: [repoWork({ pushedBranches: [pushed('study/six-folders')] })], issueGraphs: [] });
    const nodes = g.nodes.filter((n) => n.kind === 'branch');
    expect(nodes).toEqual([
      { kind: 'branch', key: branchKey(REPO, 'study/six-folders'), repo: REPO, branch: 'study/six-folders', sha: 'study/six-folders-sha', author: 'reviewer-one', lastCommitAt: '2026-12-17T10:00:00Z', ahead: 94, url: `https://github.com/${REPO}/tree/study/six-folders` },
    ]);
  });

  it('a branch an open PR names as its head makes no node', () => {
    const work = repoWork({ prs: [pr({ number: 9, headRef: 'study/six-folders' })], pushedBranches: [pushed('study/six-folders')] });
    expect(buildWorkGraph({ repoWork: [work], issueGraphs: [] }).nodes.filter((n) => n.kind === 'branch')).toEqual([]);
  });

  it('a branch GitHub reports a PR for (open or merged), a branch authored by a bot, and a branch with no commits ahead make no node', () => {
    const work = repoWork({ pushedBranches: [pushed('merged-already', { hasPr: true }), pushed('bot-work', { author: 'dependabot[bot]', authorIsBot: true }), pushed('even-with-develop', { ahead: 0 })] });
    expect(buildWorkGraph({ repoWork: [work], issueGraphs: [] }).nodes.filter((n) => n.kind === 'branch')).toEqual([]);
  });

  it('the default branch and the environment branches make no branch node', () => {
    const work = repoWork({ pushedBranches: [pushed('develop'), pushed('main')] });
    expect(buildWorkGraph({ repoWork: [work], issueGraphs: [] }).nodes.filter((n) => n.kind === 'branch')).toEqual([]);
  });

  it('a snapshot with no pushedBranches field builds the same graph as before', () => {
    const g = buildWorkGraph({ repoWork: [repoWork()], issueGraphs: [] });
    expect(g.nodes.map((n) => n.kind).sort()).toEqual(['env', 'env']);
  });
});

