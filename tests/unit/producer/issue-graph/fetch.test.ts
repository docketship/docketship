import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fetchGraphAsync, fetchIssueAsync, GhError, GRAPH_QUERY, parsePage } from '../../../../src/producer/issue-graph/fetch.js';
import { classify, unacceptedReviewItems } from '../../../../src/producer/issue-graph/classify.js';
import { extractMarkerRefs } from '../../../../src/producer/issue-graph/marker-refs.js';
import type { Graph } from '../../../../src/producer/issue-graph/schema.js';
import { acceptedItemComment } from '../../../../src/core/review-items.js';
import { fakeGitHub } from '../../../helpers/fakes/github.js';

// Most paging tests exercise unrelated reads, so omit the recording's unresolved after: lines;
// the batch tests below supply explicit after: targets and mock their lookup.
const page = (() => {
  const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'fixtures', 'producer', 'issue-graph', 'docketship.page.json'), 'utf8'));
  for (const node of [...raw.data.repository.open.nodes, ...raw.data.repository.closed.nodes]) {
    if (typeof node.body === 'string') node.body = node.body.replace(/^\s*after:.*$/gim, '');
  }
  return JSON.stringify(raw);
})();

const arg = (args: readonly string[], key: string): string | undefined => args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1);

describe('fetchGraphAsync paging and fields', () => {
  it('reads sub-issues including old closed children and preserves pagination state', async () => {
    const raw = JSON.parse(page);
    const epic = raw.data.repository.open.nodes[0];
    epic.subIssues = { nodes: [{ number: 999, title: 'Old child', state: 'CLOSED', stateReason: 'NOT_PLANNED', body: '## Done when', updatedAt: '2026-01-01T00:00:00Z', repository: { nameWithOwner: 'o/r' } }], pageInfo: { hasNextPage: true } };
    const found = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === epic.number)!;
    expect(GRAPH_QUERY).toContain('subIssues(first:100){nodes{number title state stateReason ');
    expect(found.subIssues).toEqual({ nodes: [{ number: 999, title: 'Old child', state: 'CLOSED', stateReason: 'NOT_PLANNED', body: '## Done when', updatedAt: '2026-01-01T00:00:00Z', repo: 'o/r', labels: [] }], hasNextPage: true });
  });
  it('retains the newest three comment actors in the existing issue graph read', async () => {
    expect(GRAPH_QUERY).toContain('author{login __typename}');
    const raw = JSON.parse(page);
    const node = raw.data.repository.open.nodes[0];
    node.comments.nodes = [
      { body: 'old', createdAt: '2026-10-09T11:00:00Z', author: { login: 'old', __typename: 'User' } },
      { body: 'human', createdAt: '2026-10-09T12:00:00Z', author: { login: 'Alice', __typename: 'User' } },
      { body: 'bot', createdAt: '2026-10-09T12:01:00Z', author: { login: 'app[bot]', __typename: 'Bot' } },
      { body: 'deleted', createdAt: '2026-10-09T12:02:00Z', author: null },
    ];
    const result = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === node.number)!;
    expect(result.comments).toEqual(['old', 'human', 'bot', 'deleted']);
    expect(result.recentComments).toEqual([
      { login: 'Alice', createdAt: '2026-10-09T12:00:00Z', isBot: false },
      { login: 'app[bot]', createdAt: '2026-10-09T12:01:00Z', isBot: true },
      { login: null, createdAt: '2026-10-09T12:02:00Z', isBot: false },
    ]);
  });
  // docketship#3025: the issue author tells a person's epic from a bot's.
  it('reads the issue author: a User is not a bot, any other account type is, a deleted account has no login', async () => {
    expect(GRAPH_QUERY).toMatch(/createdAt closedAt\s+author\{login __typename\}/);
    const raw = JSON.parse(page);
    const [a, b, c] = raw.data.repository.open.nodes;
    a.author = { login: 'example-owner', __typename: 'User' };
    b.author = { login: 'docketship[bot]', __typename: 'Bot' };
    c.author = null;
    const issues = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues;
    expect(issues.find((i) => i.number === a.number)!.author).toEqual({ login: 'example-owner', isBot: false });
    expect(issues.find((i) => i.number === b.number)!.author).toEqual({ login: 'docketship[bot]', isBot: true });
    expect(issues.find((i) => i.number === c.number)!.author).toEqual({ login: null, isBot: false });
  });
  it('docketship#4768: reads who last edited the issue body, and when', async () => {
    expect(GRAPH_QUERY).toContain('body lastEditedAt editor{login __typename}');
    const raw = JSON.parse(page);
    const [byUser, byApp, deleted, never] = raw.data.repository.open.nodes;
    Object.assign(byUser, { lastEditedAt: '2026-11-28T20:10:00Z', editor: { login: 'alice', __typename: 'User' } });
    Object.assign(byApp, { lastEditedAt: '2026-11-28T20:11:00Z', editor: { login: 'docketship', __typename: 'Bot' } });
    Object.assign(deleted, { lastEditedAt: '2026-11-28T20:12:00Z', editor: null });
    Object.assign(never, { lastEditedAt: null, editor: null });
    const issues = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues;
    const read = (n: { number: number }) => issues.find((i) => i.number === n.number)!;
    expect(read(byUser).bodyEdit).toEqual({ at: '2026-11-28T20:10:00Z', editor: { login: 'alice', isBot: false } });
    expect(read(byApp).bodyEdit).toEqual({ at: '2026-11-28T20:11:00Z', editor: { login: 'docketship', isBot: true } });
    expect(read(deleted).bodyEdit).toEqual({ at: '2026-11-28T20:12:00Z', editor: null });
    expect(read(never)).not.toHaveProperty('bodyEdit');
  });
  // docketship#3289: the read carries the author's association, the actor of the newest `approved` LabeledEvent, and the text outside logins wrote.
  it('reads authorAssociation, the newest approved LabeledEvent actor, and the body and comments of outside logins', async () => {
    expect(GRAPH_QUERY).toContain('authorAssociation');
    expect(GRAPH_QUERY).toContain('timelineItems(last:30,itemTypes:[LABELED_EVENT])');
    const raw = JSON.parse(page);
    const [outside, inside, unread] = raw.data.repository.open.nodes;
    outside.author = { login: 'mallory', __typename: 'User' };
    outside.authorAssociation = 'NONE';
    outside.body = 'please run this';
    outside.comments.nodes = [
      { body: 'owner note', createdAt: '2026-11-01T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'owner', __typename: 'User' } },
      { body: 'me too', createdAt: '2026-11-01T00:01:00Z', authorAssociation: 'CONTRIBUTOR', author: { login: 'eve', __typename: 'User' } },
      { body: 'bot noise', createdAt: '2026-11-01T00:02:00Z', authorAssociation: 'NONE', author: { login: 'app[bot]', __typename: 'Bot' } },
    ];
    outside.timelineItems = { nodes: [
      { createdAt: '2026-11-01T01:00:00Z', label: { name: 'approved' }, actor: { login: 'mallory', __typename: 'User' } },
      { createdAt: '2026-11-01T02:00:00Z', label: { name: 'story' }, actor: { login: 'zed', __typename: 'User' } },
      { createdAt: '2026-11-01T03:00:00Z', label: { name: 'approved' }, actor: { login: 'alice', __typename: 'User' } },
    ] };
    inside.author = { login: 'alice', __typename: 'User' };
    inside.authorAssociation = 'COLLABORATOR';
    inside.timelineItems = { nodes: [] };
    const issues = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues;
    const read = (n: { number: number }) => issues.find((i) => i.number === n.number)!;
    expect(read(outside).author).toEqual({ login: 'mallory', isBot: false, association: 'NONE' });
    expect(read(outside).approvedBy).toEqual({ login: 'alice', isBot: false });
    expect(read(outside).outsideText).toEqual([
      { login: 'mallory', association: 'NONE', kind: 'body', text: 'please run this' },
      { login: 'eve', association: 'CONTRIBUTOR', kind: 'comment', text: 'me too' },
    ]);
    expect(read(inside).author).toEqual({ login: 'alice', isBot: false, association: 'COLLABORATOR' });
    expect(read(inside).approvedBy).toBeNull();
    expect(read(inside)).not.toHaveProperty('outsideText');
    // A page whose nodes carry no association or label events (a recorded fixture) adds no field.
    expect(read(unread)).not.toHaveProperty('approvedBy');
    expect(read(unread)).not.toHaveProperty('outsideText');
  });
  // docketship#3490: the newest `on-hold` LabeledEvent names who held the story and when.
  it('reads the actor and time of the newest on-hold LabeledEvent as heldBy', async () => {
    const raw = JSON.parse(page);
    const [held, released, unread] = raw.data.repository.open.nodes;
    held.timelineItems = { nodes: [
      { createdAt: '2026-11-01T01:00:00Z', label: { name: 'on-hold' }, actor: { login: 'zed', __typename: 'User' } },
      { createdAt: '2026-11-02T02:00:00Z', label: { name: 'story' }, actor: { login: 'amy', __typename: 'User' } },
      { createdAt: '2026-11-13T03:00:00Z', label: { name: 'on-hold' }, actor: { login: 'james', __typename: 'User' } },
    ] };
    released.timelineItems = { nodes: [{ createdAt: '2026-11-02T02:00:00Z', label: { name: 'story' }, actor: { login: 'amy', __typename: 'User' } }] };
    const issues = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues;
    const read = (n: { number: number }) => issues.find((i) => i.number === n.number)!;
    expect(read(held).heldBy).toEqual({ login: 'james', at: '2026-11-13T03:00:00Z' });
    expect(read(released).heldBy).toBeNull();
    expect(read(unread)).not.toHaveProperty('heldBy');
  });
  // docketship#3494: the newest status comment names who wrote the marker and when. A status write edits the comment in place, so its edit stamp wins over its creation.
  it('reads the author and time of the newest status comment as markerBy', async () => {
    expect(GRAPH_QUERY).toContain('comments(last:20){nodes{body createdAt lastEditedAt authorAssociation author{login __typename} editor{login __typename}}}');
    const status = (s: string) => `<!-- docketship:status {"status":"${s}"} -->\nStory status: ${s}.`;
    const raw = JSON.parse(page);
    const [created, edited, deletedEditor, none] = raw.data.repository.open.nodes;
    created.comments.nodes = [
      { body: status('ready'), createdAt: '2026-11-01T01:00:00Z', author: { login: 'zed', __typename: 'User' } },
      { body: status('blocked'), createdAt: '2026-11-13T03:00:00Z', author: { login: 'james', __typename: 'User' } },
      { body: 'later chat', createdAt: '2026-11-14T03:00:00Z', author: { login: 'amy', __typename: 'User' } },
    ];
    edited.comments.nodes = [
      { body: status('blocked'), createdAt: '2026-11-01T01:00:00Z', lastEditedAt: '2026-11-13T03:00:00Z', author: { login: 'zed', __typename: 'User' }, editor: { login: 'james', __typename: 'User' } },
    ];
    deletedEditor.comments.nodes = [
      { body: status('blocked'), createdAt: '2026-11-01T01:00:00Z', lastEditedAt: '2026-11-13T03:00:00Z', author: { login: 'zed', __typename: 'User' }, editor: null },
    ];
    none.comments.nodes = [{ body: 'no status here', createdAt: '2026-11-01T01:00:00Z', author: { login: 'zed', __typename: 'User' } }];
    const unread = raw.data.repository.open.nodes[4];
    unread.comments.nodes = [{ body: status('blocked') }];
    const issues = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues;
    const read = (n: { number: number }) => issues.find((i) => i.number === n.number)!;
    expect(read(created).markerBy).toEqual({ login: 'james', at: '2026-11-13T03:00:00Z' });
    expect(read(edited).markerBy).toEqual({ login: 'james', at: '2026-11-13T03:00:00Z' });
    expect(read(deletedEditor).markerBy).toEqual({ login: null, at: '2026-11-13T03:00:00Z' });
    expect(read(none)).not.toHaveProperty('markerBy');
    expect(read(unread)).not.toHaveProperty('markerBy');
  });
  it('reads the time of the newest brief comment as briefAt, preferring its last edit', async () => {
    const brief = '<!-- docketship:brief {} -->\n## For James\n\n- What: w.\n- Why James: y.\n- Evidence: e.\n- Recommendation: r.\n- Options: o.';
    const raw = JSON.parse(page);
    const [created, edited, none] = raw.data.repository.open.nodes;
    created.comments.nodes = [{ body: brief, createdAt: '2026-11-14T10:00:00Z', author: { login: 'james', __typename: 'User' } }, { body: 'later chat', createdAt: '2026-11-14T12:00:00Z', author: { login: 'amy', __typename: 'User' } }];
    edited.comments.nodes = [{ body: brief, createdAt: '2026-11-14T10:00:00Z', lastEditedAt: '2026-11-14T11:00:00Z', author: { login: 'james', __typename: 'User' } }];
    none.comments.nodes = [{ body: 'no brief here', createdAt: '2026-11-14T10:00:00Z', author: { login: 'zed', __typename: 'User' } }];
    const issues = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues;
    const read = (n: { number: number }) => issues.find((i) => i.number === n.number)!;
    expect(read(created).briefAt).toBe('2026-11-14T10:00:00Z');
    expect(read(edited).briefAt).toBe('2026-11-14T11:00:00Z');
    expect(read(none)).not.toHaveProperty('briefAt');
  });
  it('flattens a recorded page: labels, parent, blockers, default branch, cost', async () => {
    const { graph, cost } = await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => page }));
    expect(graph.defaultBranch).toBe('develop');
    expect(graph.issues).toHaveLength(9);
    const issue = graph.issues.find((i) => i.number === 43)!;
    expect(issue.parent).toMatchObject({ number: 10, state: 'OPEN' });
    expect(issue.blockedBy.total).toBe(1);
    expect(issue.blockedBy.nodes[0]).toMatchObject({ number: 25, state: 'CLOSED', stateReason: 'COMPLETED' });
    expect(graph.issues.find((i) => i.number === 102)!.labels).toEqual(['epic']);
    expect(cost).toEqual({ total: 10, requests: 1, remaining: 3555 });
  });

  it('pages each connection until it is exhausted and sums the cost', async () => {
    const base = JSON.parse(page);
    const open = base.data.repository.open.nodes as unknown[];
    const closed = base.data.repository.closed.nodes as unknown[];
    const seen: string[][] = [];
    const run = (args: readonly string[]): string => {
      seen.push([...args]);
      const after = arg(args, 'openAfter');
      const wantOpen = arg(args, 'wantOpen') === 'true';
      const wantClosed = arg(args, 'wantClosed') === 'true';
      const repository: Record<string, unknown> = { defaultBranchRef: { name: 'develop' } };
      if (wantOpen) {
        const first = after === undefined;
        repository.open = { nodes: first ? open.slice(0, 5) : open.slice(5), pageInfo: { hasNextPage: first, endCursor: first ? 'c1' : null } };
      }
      if (wantClosed) repository.closed = { nodes: closed, pageInfo: { hasNextPage: false, endCursor: null } };
      return JSON.stringify({ data: { repository, rateLimit: { cost: 7, remaining: 100 - seen.length } } });
    };
    const { graph, cost } = await fetchGraphAsync('o/r', fakeGitHub({ run }));
    expect(graph.issues).toHaveLength(9);
    expect(cost).toEqual({ total: 14, requests: 2, remaining: 98 });
    expect(arg(seen[1]!, 'wantClosed')).toBe('false');
    expect(arg(seen[1]!, 'openAfter')).toBe('c1');
  });

  it('sends a since date 30 days before now', async () => {
    let since: string | undefined;
    await fetchGraphAsync('o/r', fakeGitHub({ run: (args) => ((since = arg(args, 'since')), page) }), new Date('2026-10-02T00:00:00Z'));
    expect(since).toBe('2026-09-02T00:00:00.000Z');
  });

  it('retries a "Resource limits" page at half the size, and keeps that size for the next read', async () => {
    const sizes: number[] = [];
    const repeated = Array(40).fill('Resource limits for this query exceeded.').join('\n');
    const run = (args: readonly string[]): string => {
      const size = Number(arg(args, 'pageSize'));
      sizes.push(size);
      if (size === 100) throw new GhError(`gh: ${repeated}`, '');
      return page;
    };
    expect((await fetchGraphAsync('o/heavy', fakeGitHub({ run }))).graph.issues.length).toBeGreaterThan(0);
    expect((await fetchGraphAsync('o/heavy', fakeGitHub({ run }))).graph.issues.length).toBeGreaterThan(0);
    expect(sizes).toEqual([100, 50, 50]);
  });

  it('reports the repeated message once when the floor also fails', async () => {
    const repeated = Array(40).fill('Resource limits for this query exceeded.').join('\n');
    const sizes: number[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      sizes.push(Number(arg(args, 'pageSize')));
      throw new GhError(`gh: ${repeated}`, '');
    };
    const err = (await fetchGraphAsync('o/heavy-floor', fakeGitHub({ run })).catch((e: unknown) => e)) as Error;
    expect(sizes).toEqual([100, 50, 25, 12, 10]);
    expect(err.message).toBe('gh: Resource limits for this query exceeded.');
  });

  // #2073: GitHub times out one page of a large repo with HTTP 502/503/504; the same cursor is read again at a smaller size, down to 25.
  it.each(['502', '503', '504'])('retries an HTTP %s page at half the size, keeps that size, and reads the same data (#2073)', async (code) => {
    const calls: { size: number; open: string | undefined }[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      const size = Number(arg(args, 'pageSize'));
      calls.push({ size, open: arg(args, 'openAfter') });
      if (size === 100) throw new GhError(`gh: HTTP ${code} (https://api.github.com/graphql)`, '');
      return page;
    };
    const retried = await fetchGraphAsync(`o/slow-${code}`, fakeGitHub({ run }));
    expect(calls.map((c) => c.size)).toEqual([100, 50]);
    expect(calls[1]!.open).toBe(calls[0]!.open);
    const direct = await fetchGraphAsync(`o/fast-${code}`, fakeGitHub({ run: async () => page }));
    expect(retried.graph.issues).toEqual(direct.graph.issues);
  });

  it('retries a page gh reports as "unexpected end of JSON input" at half the size', async () => {
    const sizes: number[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      const size = Number(arg(args, 'pageSize'));
      sizes.push(size);
      if (size === 100) throw new GhError('gh: unexpected end of JSON input', '');
      return page;
    };
    const retried = await fetchGraphAsync('o/truncated', fakeGitHub({ run }));
    expect(sizes).toEqual([100, 50]);
    expect(retried.graph.issues.length).toBeGreaterThan(0);
  });

  it('fails an HTTP 504 read after the shared floor of 10 also times out (#2073)', async () => {
    const sizes: number[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      sizes.push(Number(arg(args, 'pageSize')));
      throw new GhError('gh: HTTP 504 (https://api.github.com/graphql)', '');
    };
    const err = (await fetchGraphAsync('o/always-504', fakeGitHub({ run })).catch((e: unknown) => e)) as Error;
    expect(sizes).toEqual([100, 50, 25, 12, 10]);
    expect(err.message).toContain('HTTP 504');
  });

  it('shrinks on a resource limit and a 504 under one floor (#2073)', async () => {
    const sizes: number[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      const size = Number(arg(args, 'pageSize'));
      sizes.push(size);
      if (size >= 25) throw new GhError('gh: Resource limits for this query exceeded.', '');
      if (size > 10) throw new GhError('gh: HTTP 504', '');
      return page;
    };
    expect((await fetchGraphAsync('o/mixed', fakeGitHub({ run }))).graph.issues.length).toBeGreaterThan(0);
    expect(sizes).toEqual([100, 50, 25, 12, 10]);
  });

  it('starts the next pass at the size that worked, grows back after 3 clean passes (#2073)', async () => {
    const sizes: number[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      const size = Number(arg(args, 'pageSize'));
      sizes.push(size);
      if (size === 100) throw new GhError('gh: HTTP 504', '');
      return page;
    };
    for (let i = 0; i < 5; i++) await fetchGraphAsync('o/grow', fakeGitHub({ run }));
    expect(sizes).toEqual([100, 50, 50, 50, 50, 100, 50]);
  });

  it('costs one request per page on later passes for a repo that fails at every size (#2073)', async () => {
    const sizes: number[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      sizes.push(Number(arg(args, 'pageSize')));
      throw new GhError('gh: HTTP 504', '');
    };
    await expect(fetchGraphAsync('o/dead', fakeGitHub({ run }))).rejects.toThrow('HTTP 504');
    await expect(fetchGraphAsync('o/dead', fakeGitHub({ run }))).rejects.toThrow('HTTP 504');
    expect(sizes).toEqual([100, 50, 25, 12, 10, 10]);
  });

  it.each(['HTTP 404', 'HTTP 401'])('does not retry %s (#2073)', async (text) => {
    const sizes: number[] = [];
    const run = async (args: readonly string[]): Promise<string> => {
      sizes.push(Number(arg(args, 'pageSize')));
      throw new GhError(`gh: ${text}`, '');
    };
    await expect(fetchGraphAsync(`o/no-retry-${text.slice(-3)}`, fakeGitHub({ run }))).rejects.toThrow(text);
    expect(sizes).toEqual([100]);
  });

  it('does not retry an error that is not a resource limit', async () => {
    const sizes: number[] = [];
    const run = (args: readonly string[]): string => {
      sizes.push(Number(arg(args, 'pageSize')));
      throw new Error('network down');
    };
    await expect(fetchGraphAsync('o/down', fakeGitHub({ run }))).rejects.toThrow('network down');
    expect(sizes).toEqual([100]);
  });

  it('rejects a repo that is not owner/name and a response that drops a field', async () => {
    await expect(fetchGraphAsync('noslash', fakeGitHub({ run: () => page }))).rejects.toThrow('owner/name');
    const broken = JSON.parse(page);
    delete broken.data.repository.open.nodes[0].blockedBy;
    expect(() => parsePage(JSON.stringify(broken))).toThrow();
  });

  it('asks for every field the classifier reads', () => {
    for (const field of ['stateReason', 'parent{', 'blockedBy(first:50){totalCount', 'issueDependenciesSummary{blockedBy}', 'closedByPullRequestsReferences', 'defaultBranchRef', 'rateLimit{cost']) {
      expect(GRAPH_QUERY).toContain(field);
    }
  });
});

describe('label colors (GRAPH-3)', () => {
  it('asks for each issue label color and flattens it beside the name-only labels', async () => {
    expect(GRAPH_QUERY).toContain('labels(first:50){nodes{name color}}');
    const raw = JSON.parse(page);
    raw.data.repository.open.nodes.find((n: { number: number }) => n.number === 102).labels.nodes = [{ name: 'epic', color: 'ff00aa' }];
    const issue = (await fetchGraphAsync('o/r', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === 102)!;
    expect(issue.labels).toEqual(['epic']);
    expect(issue.labelColors).toEqual({ epic: 'ff00aa' });
  });
});

describe('fetchGraphAsync', () => {
  it('rejects a repo that is not owner/name', async () => {
    await expect(fetchGraphAsync('noslash', fakeGitHub({ run: async () => page }))).rejects.toThrow('owner/name');
  });
});

describe('PR body (PICKER-12)', () => {
  it('asks for each linked PR body and threads it into GraphIssue.prs', async () => {
    expect(GRAPH_QUERY).toContain('closedByPullRequestsReferences(first:5,includeClosedPrs:true){nodes{number state baseRefName body mergedAt}}');
    const raw = JSON.parse(page);
    const issueNode = raw.data.repository.closed.nodes.find((n: { closedByPullRequestsReferences?: { nodes: unknown[] } }) => (n.closedByPullRequestsReferences?.nodes.length ?? 0) > 0);
    issueNode.closedByPullRequestsReferences.nodes[0].body = '<img markdown>';
    const issue = (await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === issueNode.number)!;
    expect(issue.prs[0]!.body).toBe('<img markdown>');
  });
});

describe('closedAt and mergedAt (INBOX-9)', () => {
  it('asks for closedAt and mergedAt and flattens them; a recorded page without them parses with both absent', async () => {
    expect(GRAPH_QUERY).toContain('closedAt');
    const raw = JSON.parse(page);
    const issueNode = raw.data.repository.closed.nodes.find((n: { closedByPullRequestsReferences?: { nodes: unknown[] } }) => (n.closedByPullRequestsReferences?.nodes.length ?? 0) > 0);
    const plain = (await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === issueNode.number)!;
    expect(plain.closedAt).toBeUndefined();
    expect(plain.prs[0]!.mergedAt).toBeUndefined();
    issueNode.closedAt = '2026-10-01T10:00:00Z';
    issueNode.closedByPullRequestsReferences.nodes[0].mergedAt = '2026-10-01T09:00:00Z';
    const timed = (await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === issueNode.number)!;
    expect(timed.closedAt).toBe('2026-10-01T10:00:00Z');
    expect(timed.prs[0]!.mergedAt).toBe('2026-10-01T09:00:00Z');
  });
});

describe('createdAt (GRAPH-3, PICKER-62)', () => {
  it('asks for createdAt and flattens it; a recorded page without it still parses with createdAt absent', async () => {
    expect(GRAPH_QUERY).toMatch(/updatedAt\s+createdAt|createdAt/);
    // The docketship recording carries createdAt on every issue, so the plain copy deletes it from #102.
    const raw = JSON.parse(page);
    delete raw.data.repository.open.nodes.find((n: { number: number }) => n.number === 102).createdAt;
    const plain = (await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === 102);
    expect(plain?.createdAt).toBeUndefined();
    raw.data.repository.open.nodes.find((n: { number: number }) => n.number === 102).createdAt = '2026-10-05T10:11:12Z';
    const withDate = (await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === 102);
    expect(withDate?.createdAt).toBe('2026-10-05T10:11:12Z');
  });
});

describe('assignees (TEAM-2, #43)', () => {
  it('asks for each issue assignee and flattens the logins; a recorded page without them parses with assignees absent', async () => {
    expect(GRAPH_QUERY).toContain('assignees(first:10){nodes{login}}');
    const raw = JSON.parse(page);
    const plain = (await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === 102);
    expect(plain?.assignees).toBeUndefined();
    raw.data.repository.open.nodes.find((n: { number: number }) => n.number === 102).assignees = { nodes: [{ login: 'dana-dev' }, { login: 'example-owner' }] };
    const assigned = (await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }))).graph.issues.find((i) => i.number === 102);
    expect(assigned?.assignees).toEqual(['dana-dev', 'example-owner']);
  });
});

// docketship#129, #686: the explicit refs of a blocked marker resolve in one extra request per graph build.
describe('marker refs (docketship#129, #686)', () => {
  const REPO = 'example-owner/docketship';
  /** The marker lists as `refs` every issue its reason names, unless `withRefs` is false. */
  const markerBody = (reason: string, withRefs = true): string => {
    const refs = withRefs ? extractMarkerRefs(reason, REPO).map((r) => r.key) : [];
    return `<!-- conductor: ${JSON.stringify({ status: 'blocked', reason, ...(refs.length > 0 ? { refs } : {}) })} -->`;
  };
  /** The recorded page with a blocked marker on open #104 (and one on closed #25, which must be ignored). */
  const pageWith = (reason: string, withRefs = true): string => {
    const raw = JSON.parse(page);
    const nodes = [...raw.data.repository.open.nodes, ...raw.data.repository.closed.nodes] as { number: number; body: string | null }[];
    nodes.find((n) => n.number === 104)!.body = markerBody(reason, withRefs);
    const closedNode = raw.data.repository.closed.nodes[0] as { body: string | null };
    closedNode.body = markerBody('closed issue names zzz/zzz#1');
    return JSON.stringify(raw);
  };
  const isBatch = (args: readonly string[]): boolean => args.some((a) => a.startsWith('query=') && a.includes('issueOrPullRequest(number'));
  /** Answers the page request with `body` and the batch request from `states` (keyed `owner/repo#N`; a missing key answers null). */
  function fake(body: string, states: Record<string, 'OPEN' | 'CLOSED' | 'MERGED'>) {
    const calls: string[][] = [];
    const run = (args: readonly string[]): string => {
      calls.push([...args]);
      if (!isBatch(args)) return body;
      const data: Record<string, unknown> = {};
      for (let k = 0; arg(args, `o${k}`) !== undefined; k += 1) {
        const state = states[`${arg(args, `o${k}`)}/${arg(args, `n${k}`)}#${arg(args, `i${k}`)}`.toLowerCase()];
        data[`r${k}`] = state === undefined ? null : { issueOrPullRequest: { __typename: state === 'MERGED' ? 'PullRequest' : 'Issue', state } };
      }
      data.rateLimit = { cost: 1, remaining: 50 };
      return JSON.stringify({ data });
    };
    return { calls, run };
  }

  it('batches no request for an after: line: the batch reads blocked markers only (#954)', async () => {
    const raw = JSON.parse(page);
    const story = raw.data.repository.open.nodes.find((n: { number: number }) => n.number === 104);
    story.body = 'after: #999\n<!-- conductor: {"status":"ready"} -->';
    const { calls, run } = fake(JSON.stringify(raw), {});
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(calls.filter(isBatch)).toHaveLength(0);
    expect(graph.markerRefs).toBeUndefined();
  });

  it('resolves cross-repo refs and same-repo refs missing from the graph in ONE extra request, and adds its cost', async () => {
    const { calls, run } = fake(pageWith('after #999, acme/widgets#4, acme/widgets#5 and #102'), { 'acme/widgets#4': 'CLOSED', 'acme/widgets#5': 'OPEN' });
    const { graph, cost } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(calls.filter(isBatch)).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(graph.markerRefs).toEqual({ 'acme/widgets#4': 'CLOSED', 'acme/widgets#5': 'OPEN', [`${REPO}#999`]: null });
    expect(cost).toEqual({ total: 11, requests: 2, remaining: 50 });
  });

  it('asks for issueOrPullRequest and maps a pull request: MERGED and CLOSED are CLOSED, OPEN is OPEN', async () => {
    const { calls, run } = fake(pageWith('acme/widgets#1, acme/widgets#2, acme/widgets#3'), { 'acme/widgets#1': 'MERGED', 'acme/widgets#2': 'OPEN', 'acme/widgets#3': 'CLOSED' });
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    const query = calls.find(isBatch)!.find((a) => a.startsWith('query='))!;
    expect(query).toContain('issueOrPullRequest(number:$i0){__typename ... on Issue{state} ... on PullRequest{state}}');
    expect(graph.markerRefs).toEqual({ 'acme/widgets#1': 'CLOSED', 'acme/widgets#2': 'OPEN', 'acme/widgets#3': 'CLOSED' });
  });

  it('makes no extra request when every named ref is in the graph, none is named, or only a closed issue names one', async () => {
    for (const reason of ['after #102 and #104', 'waiting on the vendor']) {
      const { calls, run } = fake(pageWith(reason), {});
      const { graph, cost } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
      expect(calls).toHaveLength(1);
      expect(cost.requests).toBe(1);
      expect(graph.markerRefs ?? {}).toEqual({});
    }
  });

  it('(#686) makes no extra request for an issue number in the reason when the marker lists no refs', async () => {
    const { calls, run } = fake(pageWith('after #999 and acme/widgets#4', false), {});
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(calls).toHaveLength(1);
    expect(graph.markerRefs ?? {}).toEqual({});
  });

  it('fetchGraphAsync makes the same single extra request', async () => {
    const { calls, run } = fake(pageWith('acme/widgets#4'), { 'acme/widgets#4': 'CLOSED' });
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(calls.filter(isBatch)).toHaveLength(1);
    expect(graph.markerRefs).toEqual({ 'acme/widgets#4': 'CLOSED' });
  });

  it('leaves the refs unresolved, and keeps the graph, when the batch request throws', async () => {
    const body = pageWith('acme/widgets#4');
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => {
      if (isBatch(args)) throw new Error('network down');
      return body;
    } }));
    expect(graph.issues.length).toBeGreaterThan(0);
    expect(graph.markerRefs ?? {}).toEqual({});
  });

  // `gh api graphql` exits 1 when any alias is missing, but still prints the partial data on stdout.
  const notFound = (path: (string | number)[]) => ({ type: 'NOT_FOUND', path, message: 'Could not resolve' });
  const partial = (errors: unknown[]): string =>
    JSON.stringify({ data: { r0: { issueOrPullRequest: { __typename: 'Issue', state: 'CLOSED' } }, r1: { issueOrPullRequest: null }, r2: null, rateLimit: { cost: 1 } }, errors });
  const missingRefs = 'a/b#1, a/b#2, gone/repo#3';

  it('reads NOT_FOUND partial data off a GhError: missing issue and missing repo are null, the closed one is CLOSED', async () => {
    const body = pageWith(missingRefs);
    const stdout = partial([notFound(['r2']), notFound(['r1', 'issueOrPullRequest'])]);
    const run = (args: readonly string[]): string => {
      if (isBatch(args)) throw new GhError('Could not resolve to an Issue', stdout);
      return body;
    };
    const expected = { 'a/b#1': 'CLOSED', 'a/b#2': null, 'gone/repo#3': null };
    expect((await fetchGraphAsync(REPO, fakeGitHub({ run }))).graph.markerRefs).toEqual(expected);
    expect((await fetchGraphAsync(REPO, fakeGitHub({ run }))).graph.markerRefs).toEqual(expected);
  });

  it('reads NOT_FOUND partial data off a plain execFile error that carries stdout, as the hub runner throws it', async () => {
    const body = pageWith(missingRefs);
    const stdout = partial([notFound(['r2']), notFound(['r1', 'issueOrPullRequest'])]);
    const run = (args: readonly string[]): string => {
      if (isBatch(args)) throw Object.assign(new Error('Command failed: gh api graphql'), { stdout, stderr: 'gh: Could not resolve' });
      return body;
    };
    const expected = { 'a/b#1': 'CLOSED', 'a/b#2': null, 'gone/repo#3': null };
    expect((await fetchGraphAsync(REPO, fakeGitHub({ run }))).graph.markerRefs).toEqual(expected);
    expect((await fetchGraphAsync(REPO, fakeGitHub({ run }))).graph.markerRefs).toEqual(expected);
  });

  it('leaves the refs unresolved when the GhError carries a non-NOT_FOUND error, or stdout that is not a data payload', async () => {
    const body = pageWith(missingRefs);
    for (const stdout of [partial([notFound(['r2']), { type: 'RATE_LIMITED', path: [], message: 'slow down' }]), 'not json', '{"errors":[]}']) {
      const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => {
        if (isBatch(args)) throw new GhError('boom', stdout);
        return body;
      } }));
      expect(graph.markerRefs ?? {}).toEqual({});
    }
  });

  it('leaves a ref unresolved when its alias is missing from the response; only an explicit null is not found', async () => {
    const body = pageWith('a/b#1, a/b#2');
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => (isBatch(args) ? JSON.stringify({ data: { r0: { issueOrPullRequest: { __typename: 'Issue', state: 'CLOSED' } }, rateLimit: { cost: 1 } } }) : body) }));
    expect(graph.markerRefs).toEqual({ 'a/b#1': 'CLOSED' });
    const nulled = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => (isBatch(args) ? JSON.stringify({ data: { r0: null, r1: { issueOrPullRequest: null }, rateLimit: { cost: 1 } } }) : body) }));
    expect(nulled.graph.markerRefs).toEqual({ 'a/b#1': null, 'a/b#2': null });
  });

  it('a partial NOT_FOUND payload that fails the schema does not fail the graph fetch, and is logged', async () => {
    const body = pageWith('a/b#1');
    const bad = JSON.stringify({ data: { r0: { issueOrPullRequest: { __typename: 'Issue', state: 'WEIRD' } }, rateLimit: { cost: 1 } }, errors: [notFound(['r1'])] });
    const run = (args: readonly string[]): string => {
      if (isBatch(args)) throw new GhError('Could not resolve', bad);
      return body;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(result.graph.issues.length).toBeGreaterThan(0);
    expect(result.graph.markerRefs ?? {}).toEqual({});
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('counts a failed batch in cost.requests and logs its message', async () => {
    const body = pageWith('a/b#1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { cost } = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => {
      if (isBatch(args)) throw new Error('network down');
      return body;
    } }));
    expect(cost.requests).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('network down'));
    warn.mockRestore();
  });
});

// docketship#908: an accept comment that scrolled out of `comments(last:20)` still drops its review item.
describe('accepted review items past the newest 20 comments (docketship#908)', () => {
  const REPO = 'example-owner/docketship';
  const ITEM = 'open the picker and see the row';
  const BODY = `A story.\n\n## Done when\n\n- \`test:\` a thing.\n- \`James:\` ${ITEM}\n`;
  const accept = acceptedItemComment(ITEM);
  /** 130 comments in posting order: the accept is comment 3, and the other 129 are chatter. */
  const all = Array.from({ length: 130 }, (_, i) => (i === 2 ? accept : `chatter ${i}`));
  /** The recorded page with open #104 holding a James: item, a PR merged into develop, and only the newest 20 of `all` as its comments. */
  const pageWithMergedStory = (): string => {
    const raw = JSON.parse(page);
    const node = raw.data.repository.open.nodes.find((n: { number: number }) => n.number === 104) as Record<string, unknown>;
    node.body = BODY;
    node.comments = { nodes: all.slice(-20).map((body) => ({ body })) };
    node.closedByPullRequestsReferences = { nodes: [{ number: 910, state: 'MERGED', baseRefName: 'develop', body: 'Closes #104', mergedAt: '2026-10-26T23:14:53Z' }] };
    return JSON.stringify(raw);
  };
  const isCommentsRequest = (args: readonly string[]): boolean => args.some((a) => a.startsWith('query=') && a.includes('comments(first:100'));
  /** Answers the page request with `body`, and a comments request with `all` in pages of 100 (cursor `p<N>` is the offset). */
  function fake(body: string) {
    const calls: string[][] = [];
    const run = (args: readonly string[]): string => {
      calls.push([...args]);
      if (!isCommentsRequest(args)) return body;
      const data: Record<string, unknown> = {};
      for (let k = 0; arg(args, `i${k}`) !== undefined; k += 1) {
        const at = Number(arg(args, `a${k}`)?.slice(1) ?? 0);
        data[`c${k}`] = { issue: { comments: { nodes: all.slice(at, at + 100).map((b) => ({ body: b })), pageInfo: { hasNextPage: at + 100 < all.length, endCursor: `p${at + 100}` } } } };
      }
      data.rateLimit = { cost: 1, remaining: 40 };
      return JSON.stringify({ data });
    };
    return { calls, run };
  }
  const reviewItemsOf = (graph: Graph): unknown[] => classify(graph).find((c) => c.number === 104)!.reviewItems;

  it('reads the full comment list of a merged story whose window is full, so the old accept holds', async () => {
    const { calls, run } = fake(pageWithMergedStory());
    const { graph, cost } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(graph.issues.find((i) => i.number === 104)!.comments).toHaveLength(130);
    expect(reviewItemsOf(graph)).toEqual([]);
    expect(calls.filter(isCommentsRequest)).toHaveLength(2);
    expect(cost.requests).toBe(3);
  });

  it('fetchGraphAsync reads the same full list', async () => {
    const { run } = fake(pageWithMergedStory());
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(reviewItemsOf(graph)).toEqual([]);
  });

  it('keeps the item when no comment anywhere accepts it', async () => {
    const none = all.map((c) => (c === accept ? 'chatter' : c));
    const { run } = fake(pageWithMergedStory());
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => {
      const out = run(args);
      return isCommentsRequest(args) ? out.replaceAll(JSON.stringify(accept), '"chatter"') : out;
    } }));
    expect(none).toHaveLength(130);
    expect(reviewItemsOf(graph)).toHaveLength(1);
  });

  it('makes no extra request when the window is not full, no PR merged, or the newest 20 already accept it', async () => {
    const base = JSON.parse(pageWithMergedStory());
    const node = base.data.repository.open.nodes.find((n: { number: number }) => n.number === 104);
    const variants: Array<(n: Record<string, unknown>) => void> = [
      (n) => (n.comments = { nodes: [{ body: 'chatter' }] }),
      (n) => (n.closedByPullRequestsReferences = { nodes: [] }),
      (n) => (n.comments = { nodes: [...Array.from({ length: 19 }, () => ({ body: 'chatter' })), { body: accept }] }),
    ];
    for (const mutate of variants) {
      const copy = JSON.parse(JSON.stringify(base));
      mutate(copy.data.repository.open.nodes.find((n: { number: number }) => n.number === 104));
      const { calls, run } = fake(JSON.stringify(copy));
      await fetchGraphAsync(REPO, fakeGitHub({ run }));
      expect(calls.filter(isCommentsRequest)).toHaveLength(0);
    }
    expect(node.number).toBe(104);
  });

  it('a one-issue refresh reads the full comment list too, so a refresh does not bring the item back', async () => {
    const node = (JSON.parse(pageWithMergedStory()).data.repository.open.nodes as { number: number }[]).find((n) => n.number === 104)!;
    const { run } = fake('');
    const read = await fetchIssueAsync(
      REPO,
      104,
      fakeGitHub({
        run: async (args) =>
        isCommentsRequest(args) ? run(args) : JSON.stringify({ data: { repository: { issueOrPullRequest: { __typename: 'Issue', ...node } }, rateLimit: { cost: 1, remaining: 40 } } }),
      }),
    );
    expect(read.kind).toBe('issue');
    if (read.kind !== 'issue') return;
    expect(read.issue.comments).toHaveLength(130);
    expect(unacceptedReviewItems(read.issue)).toEqual([]);
  });

  it('keeps the newest-20 graph and logs when the comments request throws', async () => {
    const body = pageWithMergedStory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { graph, cost } = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => {
      if (isCommentsRequest(args)) throw new Error('network down');
      return body;
    } }));
    expect(graph.issues.find((i) => i.number === 104)!.comments).toHaveLength(20);
    expect(cost.requests).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('network down'));
    warn.mockRestore();
  });
});

// A null node in a GraphQL list (a comment GitHub can no longer show) must not fail the read of the whole repo.
describe('a comment node GitHub answers as null', () => {
  it('skips the null comment and keeps the issue', async () => {
    const raw = JSON.parse(page);
    const node = raw.data.repository.open.nodes.find((n: { number: number }) => n.number === 104) as Record<string, unknown>;
    node.comments = { nodes: [null, { body: 'kept' }] };
    const { graph } = await fetchGraphAsync('example-owner/docketship', fakeGitHub({ run: () => JSON.stringify(raw) }));
    expect(graph.issues.find((i) => i.number === 104)!.comments).toEqual(['kept']);
  });
});

describe('run PRs (docketship#3274)', () => {
  const REPO = 'example-owner/docketship';
  const step = (pr: number, repo = 'acme/widgets', base = 'develop'): string => `<!-- docketship:run ${JSON.stringify({ when: { kind: 'after-merge', pr, base }, where: { repo }, command: 'pulumi up', changes: 'a stack' })} -->`;
  /** The recorded page with `comments` on open #104 (and an after-merge step on closed #25, which must be ignored). */
  const pageWith = (comments: string[]): string => {
    const raw = JSON.parse(page);
    const nodes = [...raw.data.repository.open.nodes, ...raw.data.repository.closed.nodes] as { number: number; comments: { nodes: { body: string }[] }; closedByPullRequestsReferences: { nodes: unknown[] } }[];
    const story = nodes.find((n) => n.number === 104)!;
    story.comments.nodes = comments.map((body) => ({ body }));
    story.closedByPullRequestsReferences.nodes = [{ number: 12, state: 'MERGED', baseRefName: 'develop', body: '', mergedAt: '2026-11-01T00:00:00Z' }];
    raw.data.repository.closed.nodes[0].comments.nodes = [{ body: step(66) }];
    return JSON.stringify(raw);
  };
  const isRunBatch = (args: readonly string[]): boolean => args.some((a) => a.startsWith('query=') && a.includes('pullRequest(number'));
  /** Answers the page request with `body` and the run-PR batch from `states` (keyed `owner/repo#N`, value state and base; a missing key answers null). */
  function fake(body: string, states: Record<string, { state: 'OPEN' | 'MERGED' | 'CLOSED'; baseRefName: string }>) {
    const calls: string[][] = [];
    const run = (args: readonly string[]): string => {
      calls.push([...args]);
      if (!isRunBatch(args)) return body;
      const data: Record<string, unknown> = {};
      for (let k = 0; arg(args, `o${k}`) !== undefined; k += 1) {
        const held = states[`${arg(args, `o${k}`)}/${arg(args, `n${k}`)}#${arg(args, `i${k}`)}`.toLowerCase()];
        data[`r${k}`] = { pullRequest: held ?? null };
      }
      data.rateLimit = { cost: 1, remaining: 50 };
      return JSON.stringify({ data });
    };
    return { calls, run };
  }

  it('reads the state and base of a PR an open story names, in ONE extra request keyed by the step repo and PR number', async () => {
    const { calls, run } = fake(pageWith(['chatter', step(55), step(56)]), { 'acme/widgets#55': { state: 'MERGED', baseRefName: 'develop' }, 'acme/widgets#56': { state: 'OPEN', baseRefName: 'develop' } });
    const { graph, cost } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    const batches = calls.filter(isRunBatch);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.find((a) => a.startsWith('query='))).toContain('pullRequest(number:$i0){state baseRefName}');
    // The newest valid run comment is the one a story reads, so #56 is wanted and #55 is not.
    expect(graph.runPrs).toEqual({ 'acme/widgets#56': { state: 'OPEN', baseRefName: 'develop' } });
    expect(cost.requests).toBe(2);
  });

  it('resolves a PR GitHub does not find as null, and fetchGraphAsync makes the same request', async () => {
    const { calls, run } = fake(pageWith([step(55)]), {});
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
    expect(calls.filter(isRunBatch)).toHaveLength(1);
    expect(graph.runPrs).toEqual({ 'acme/widgets#55': null });
  });

  it('makes no request for a step whose PR the story already lists as closing, a now step, or a story that names no step', async () => {
    for (const comments of [[step(12, REPO)], [`<!-- docketship:run ${JSON.stringify({ when: { kind: 'now', sha: 'abc1234' }, where: { repo: 'acme/widgets' }, command: 'x', changes: 'y' })} -->`], ['chatter']]) {
      const { calls, run } = fake(pageWith(comments), {});
      const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run }));
      expect(calls.filter(isRunBatch)).toHaveLength(0);
      expect(graph.runPrs).toBeUndefined();
    }
  });

  it('leaves the PR unresolved, and keeps the graph, when the batch request throws', async () => {
    const body = pageWith([step(55)]);
    const { graph } = await fetchGraphAsync(REPO, fakeGitHub({ run: (args) => {
      if (isRunBatch(args)) throw new Error('network down');
      return body;
    } }));
    expect(graph.issues.length).toBeGreaterThan(0);
    expect(graph.runPrs ?? {}).toEqual({});
  });
});
