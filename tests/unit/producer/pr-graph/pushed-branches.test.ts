// docketship#425: one GraphQL query per repo reads every branch with its commits ahead of the default branch, its last commit and whether a PR names it.
import { describe, expect, it } from 'vitest';
import { fetchPushedBranch, fetchPushedBranches } from '../../../../src/producer/pr-graph/fetch.js';
import { PUSHED_BRANCH_QUERY, PUSHED_BRANCHES_QUERY } from '../../../../src/producer/pr-graph/query.js';

const REPO = 'acme/widgets';

interface RefNode {
  name: string;
  behindBy: number | null;
  prs?: number;
  oid?: string;
  committedDate?: string;
  author?: { name: string | null; user: { login: string } | null } | null;
}

const refNode = (r: RefNode) => ({
  name: r.name,
  compare: r.behindBy === null ? null : { behindBy: r.behindBy },
  associatedPullRequests: { totalCount: r.prs ?? 0 },
  target: { oid: r.oid ?? `${r.name}-sha`, committedDate: r.committedDate ?? '2026-12-17T10:00:00Z', author: r.author === undefined ? { name: 'Rev One', user: { login: 'reviewer-one' } } : r.author },
});

/** A gh runner that answers each graphql call with the next page and records the arguments of every call. */
function fakeGh(pages: Array<{ nodes: RefNode[]; next?: string }>) {
  const calls: string[][] = [];
  return {
    calls,
    async run(args: string[]) {
      calls.push(args);
      const page = pages[calls.length - 1];
      if (page === undefined) throw new Error(`unexpected call ${args.join(' ')}`);
      const body = { data: { repository: { refs: { pageInfo: { hasNextPage: page.next !== undefined, endCursor: page.next ?? null }, nodes: page.nodes.map(refNode) } } } };
      return { stdout: JSON.stringify(body), stderr: '', exitCode: 0 };
    },
  };
}

describe('fetchPushedBranches', () => {
  it('reads each branch with its author login, last commit date, commits ahead and whether a PR names it, in one GraphQL call', async () => {
    const gh = fakeGh([{ nodes: [{ name: 'study/six-folders', behindBy: 94 }, { name: 'old-pr', behindBy: 3, prs: 1 }] }]);
    const branches = await fetchPushedBranches(REPO, 'develop', gh);
    expect(branches).toEqual([
      { name: 'study/six-folders', sha: 'study/six-folders-sha', author: 'reviewer-one', authorIsBot: false, lastCommitAt: '2026-12-17T10:00:00Z', ahead: 94, hasPr: false },
      { name: 'old-pr', sha: 'old-pr-sha', author: 'reviewer-one', authorIsBot: false, lastCommitAt: '2026-12-17T10:00:00Z', ahead: 3, hasPr: true },
    ]);
    expect(gh.calls).toHaveLength(1);
    const args = gh.calls[0]!.join(' ');
    expect(args).toContain(`query=${PUSHED_BRANCHES_QUERY}`);
    expect(args).toContain('base=develop');
    expect(args).toContain('owner=acme');
    expect(args).toContain('name=widgets');
  });

  it('reads an account whose login or name ends in [bot] as a bot, and an author with no account as null', async () => {
    const gh = fakeGh([{ nodes: [
      { name: 'bot-branch', behindBy: 2, author: { name: 'docketship[bot]', user: { login: 'docketship[bot]' } } },
      { name: 'app-branch', behindBy: 2, author: { name: 'release-app[bot]', user: null } },
      { name: 'ghost-branch', behindBy: 2, author: { name: 'Someone', user: null } },
    ] }]);
    const branches = await fetchPushedBranches(REPO, 'develop', gh);
    expect(branches.map((b) => [b.name, b.author, b.authorIsBot])).toEqual([['bot-branch', 'docketship[bot]', true], ['app-branch', null, true], ['ghost-branch', null, false]]);
  });

  it('drops the default branch and a ref GitHub could not compare', async () => {
    const gh = fakeGh([{ nodes: [{ name: 'develop', behindBy: 0 }, { name: 'unreadable', behindBy: null }, { name: 'kept', behindBy: 1 }] }]);
    expect((await fetchPushedBranches(REPO, 'develop', gh)).map((b) => b.name)).toEqual(['kept']);
  });

  it('reads the next page with its cursor when the repo holds more branches than one page', async () => {
    const gh = fakeGh([{ nodes: [{ name: 'a', behindBy: 1 }], next: 'CURSOR1' }, { nodes: [{ name: 'b', behindBy: 1 }] }]);
    expect((await fetchPushedBranches(REPO, 'develop', gh)).map((b) => b.name)).toEqual(['a', 'b']);
    expect(gh.calls).toHaveLength(2);
    expect(gh.calls[1]!.join(' ')).toContain('after=CURSOR1');
  });

  it('runs no query when the repo has no default branch to compare against', async () => {
    const gh = fakeGh([]);
    expect(await fetchPushedBranches(REPO, null, gh)).toEqual([]);
    expect(gh.calls).toHaveLength(0);
  });
});

// docketship#431: a push delivery reads the one branch it names, with the node shape the whole-repo read uses.
describe('fetchPushedBranch', () => {
  const oneBranch = (ref: ReturnType<typeof refNode> | null) => {
    const calls: string[][] = [];
    return { calls, async run(args: string[]) { calls.push(args); return { stdout: JSON.stringify({ data: { repository: { ref } } }), stderr: '', exitCode: 0 }; } };
  };

  it('reads one ref by its qualified name against the default branch, and maps the node the way the whole-repo read does', async () => {
    const gh = oneBranch(refNode({ name: 'study/six-folders', behindBy: 94, oid: 'c'.repeat(40) }));
    expect(await fetchPushedBranch(REPO, 'develop', 'study/six-folders', gh)).toEqual({ name: 'study/six-folders', sha: 'c'.repeat(40), author: 'reviewer-one', authorIsBot: false, lastCommitAt: '2026-12-17T10:00:00Z', ahead: 94, hasPr: false });
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toEqual(expect.arrayContaining([`query=${PUSHED_BRANCH_QUERY}`, 'owner=acme', 'name=widgets', 'ref=refs/heads/study/six-folders', 'base=develop']));
  });

  it('flags a bot author and a branch a PR names', async () => {
    const gh = oneBranch(refNode({ name: 'bot-work', behindBy: 2, prs: 1, author: { name: 'dependabot[bot]', user: { login: 'dependabot[bot]' } } }));
    expect(await fetchPushedBranch(REPO, 'develop', 'bot-work', gh)).toMatchObject({ authorIsBot: true, hasPr: true });
  });

  it('answers null for a ref GitHub no longer lists, one it cannot compare, and the default branch', async () => {
    expect(await fetchPushedBranch(REPO, 'develop', 'gone', oneBranch(null))).toBeNull();
    expect(await fetchPushedBranch(REPO, 'develop', 'x', oneBranch(refNode({ name: 'x', behindBy: null })))).toBeNull();
    expect(await fetchPushedBranch(REPO, 'develop', 'develop', oneBranch(refNode({ name: 'develop', behindBy: 0 })))).toBeNull();
  });
});
