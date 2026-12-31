// INBOX-1 (#20): reqts/pr-graph-fetch.md. A fake gh runner routes on args[1]: 'graphql' is the query, '-i' is a conditional REST probe.
import { describe, expect, it } from 'vitest';
import { PR_FILES_QUERY, PR_GRAPH_QUERY } from '../../../../src/producer/pr-graph/query.js';
import { GhError } from '../../../../src/producer/issue-graph/fetch.js';
import { fakeGitHub } from '../../../helpers/fakes/github.js';
import { isCommitsRead, NO_COMMITS_ANSWER } from '../../../helpers/fakes/pr-commits.js';
import type { RunOptions } from '../../../../src/ports/types.js';
import { mergeHoldListHolds } from '../../../../src/core/facts.js';
import { PR_PAGE_SIZE, fetchPrsWork, fetchPrWork, fetchRepoWork, mapChecks } from '../../../../src/producer/pr-graph/fetch.js'

const REPO = 'acme/widgets';

interface PrNode {
  number: number;
  closing?: Array<{ number: number; repo: string }>;
  rollup?: string | null;
  /** #1091: the rollup's check contexts, as the GraphQL answer holds them. */
  contexts?: Array<Record<string, unknown>>;
  /** #1383: the rollup reports another page of contexts after `contexts`, from this cursor. */
  contextsNext?: string;
  mergeable?: string;
  /** docketship#54: the head branch; default `story/<number>`. */
  headRef?: string;
  /** reqts/merge-queue-enqueue.md: the node's `isInMergeQueue`; absent: the node carries none (an older recording). */
  inQueue?: boolean;
  /** #3247: the head sha; default `sha<number>`. */
  headSha?: string;
  filesTotal?: number;
  /** #4334: the node carries these paths instead of `src/a.ts`, with the files connection reporting another page from this cursor when set. */
  filePaths?: string[];
  filesNext?: string;
  filesNull?: boolean;
  /** docketship#4878: GitHub's `changeType` of each path in `filePaths`, in order; absent: the node carries none (an older recording). */
  changeTypes?: string[];
  /** The first file's added and removed lines; absent: the node carries none (an older recording). */
  lines?: [number, number];
  author?: { login: string; __typename: string } | null;
  /** docketship#3877: the body's last edit, as GitHub's `lastEditedAt` and `editor`. */
  edit?: { lastEditedAt: string | null; editor: { login: string; __typename: string } | null };
  reviewers?: Array<{ login?: string } | null>;
  /** reqts/reviewer-nudge-72h.md: the PR's review request and ready-for-review events, oldest first. */
  timeline?: Array<{ __typename: 'ReviewRequestedEvent'; createdAt: string; requestedReviewer: { login?: string } | null } | { __typename: 'ReadyForReviewEvent'; createdAt: string } | null>;
  comments?: Array<string | null>;
  /** docketship#426: the head commit's `committedDate`; absent: the node carries none (an older recording). */
  committed?: string | null;
}

const prNode = (p: PrNode) => ({
  number: p.number,
  title: `PR ${p.number}`,
  url: `https://github.com/${REPO}/pull/${p.number}`,
  isDraft: false,
  mergeable: p.mergeable ?? 'MERGEABLE',
  ...(p.inQueue === undefined ? {} : { isInMergeQueue: p.inQueue }),
  baseRefName: 'develop',
  headRefName: p.headRef ?? `story/${p.number}`,
  headRefOid: p.headSha ?? `sha${p.number}`,
  createdAt: '2026-06-01T11:00:00Z',
  body: '',
  reviewDecision: null,
  ...(p.author === undefined ? {} : { author: p.author }),
  ...(p.edit === undefined ? {} : p.edit),
  ...(p.reviewers === undefined ? {} : { reviewRequests: { nodes: p.reviewers.map((r) => ({ requestedReviewer: r })) } }),
  ...(p.timeline === undefined ? {} : { timelineItems: { nodes: p.timeline } }),
  ...(p.comments === undefined ? {} : { comments: { nodes: p.comments.map((body) => (body === null ? null : { body })) } }),
  files: p.filesNull === true ? null : { totalCount: p.filesTotal ?? p.filePaths?.length ?? 1, pageInfo: { hasNextPage: p.filesNext !== undefined, endCursor: p.filesNext ?? null }, nodes: (p.filePaths ?? ['src/a.ts']).map((path, i) => ({ path, ...(p.changeTypes === undefined ? {} : { changeType: p.changeTypes[i] }), ...(p.lines === undefined ? {} : { additions: p.lines[0], deletions: p.lines[1] }) })) },
  labels: { nodes: [{ name: 'bug' }] },
  closingIssuesReferences: { nodes: (p.closing ?? []).map((c) => ({ number: c.number, repository: { nameWithOwner: c.repo } })) },
  commits: { nodes: [{ commit: { ...(p.committed === undefined ? {} : { committedDate: p.committed }), statusCheckRollup: p.rollup === null ? null : { state: p.rollup ?? 'SUCCESS', ...(p.contexts === undefined ? {} : { contexts: { pageInfo: { hasNextPage: p.contextsNext !== undefined, endCursor: p.contextsNext ?? null }, nodes: p.contexts } }) } } }] },
});

const head = (oid: string, state: string | null) => ({ target: { oid, statusCheckRollup: state === null ? null : { state } } });

interface PageOpts {
  prs: PrNode[];
  develop?: string | null;
  hasNext?: boolean;
  /** The `endCursor` the page reports when it has a next one; the next page starts after this many PRs. */
  cursor?: string;
}

const page = (o: PageOpts): string =>
  JSON.stringify({
    data: {
      repository: {
        defaultBranchRef: { name: 'develop' },
        develop: o.develop === undefined ? head('devsha', 'SUCCESS') : o.develop === null ? null : head('devsha', o.develop),
        main: head('mainsha', 'SUCCESS'),
        pullRequests: { pageInfo: { hasNextPage: o.hasNext ?? false, endCursor: o.hasNext ? (o.cursor ?? 'c1') : null }, nodes: o.prs.map(prNode) },
      },
    },
  });

const http200 = (etag: string): string => `HTTP/2.0 200 OK\r\nEtag: ${etag}\r\nContent-Type: application/json\r\n\r\n[]`;
const http304 = (etag: string): Error => Object.assign(new Error('exit status 1'), { stdout: `HTTP/2.0 304 Not Modified\r\nEtag: ${etag}\r\n\r\n` });

interface Fake {
  run: Script;
  /** #3247: the REST `pulls/<n>` reads that make GitHub compute `mergeable`, as the paths asked. */
  pullReads: string[];
  graphql: string[][];
  probes: string[][];
  /** Every call in arrival order: 'graphql' or the probe path. */
  order: string[];
  /** docketship#4878: the REST `pulls/<n>/files` reads, as the args asked. */
  restFileReads: string[][];
}

/** A gh script: the stdout of `gh <args>`, or a throw. */
type Script = (args: readonly string[], opts?: RunOptions) => Promise<string>;
/** docketship#4094: the commit-authors read is answered here, so it takes no scripted page and no call count. */
const gh = (run: Script) => fakeGitHub({ run: (args, opts) => (isCommitsRead(args) ? Promise.resolve(NO_COMMITS_ANSWER) : run(args, opts)) });

/** `probe(path, ifNoneMatch)` answers each REST probe; `pages` answers graphql calls in order. */
function fake(
  pages: string[],
  probe: (path: string, inm: string | null) => string | Error,
  mergeableState: (number: number) => string = () => 'unknown',
  /** docketship#4878: the stdout of the REST files read for a PR (the old path of each rename, one per line), or the error it fails with. */
  restFiles: (number: number) => string | Error = () => new Error('unrouted REST files read'),
): Fake {
  const f: Fake = { graphql: [], probes: [], pullReads: [], order: [], restFileReads: [], run: async () => '' };
  f.run = async (args) => {
    const files = args.map((a) => /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/.exec(a)).find((m) => m !== null);
    if (files !== undefined && files !== null) {
      f.restFileReads.push([...args]);
      f.order.push(`files:${files[1]}`);
      const out = restFiles(Number(files[1]));
      if (out instanceof Error) throw out;
      return out;
    }
    const rest = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(args[1] ?? '');
    if (rest !== null) {
      f.pullReads.push(args[1]!);
      f.order.push(args[1]!);
      return JSON.stringify({ number: Number(rest[1]), mergeable_state: mergeableState(Number(rest[1])) });
    }
    if (args[1] === 'graphql') {
      f.graphql.push([...args]);
      f.order.push('graphql');
      const next = pages[f.graphql.length - 1];
      if (next === undefined) throw new Error('unexpected graphql call');
      return next;
    }
    if (args[1] === '-i') {
      f.probes.push([...args]);
      f.order.push(args[args.length - 1]!);
      const hIdx = args.indexOf('-H');
      const inm = hIdx === -1 ? null : args[hIdx + 1]!.replace('If-None-Match: ', '');
      const out = probe(args[args.length - 1]!, inm);
      if (out instanceof Error) throw out;
      return out;
    }
    throw new Error(`unrouted gh call: ${args.join(' ')}`);
  };
  return f;
}

const alwaysFresh = (): string => http200('"new"');
const unchanged = (path: string, inm: string | null): string | Error => (inm === null ? http200('"first"') : http304(inm));

describe('PR body edit (docketship#3877)', () => {
  it('reads the body\'s last edit time and editor, and nothing for a body never edited', async () => {
    expect(PR_GRAPH_QUERY).toContain('lastEditedAt editor{login __typename}');
    const f = fake(
      [
        page({
          prs: [
            { number: 1, edit: { lastEditedAt: '2026-11-15T03:34:28Z', editor: { login: 'dana-dev', __typename: 'User' } } },
            { number: 2, edit: { lastEditedAt: '2026-11-05T17:22:45Z', editor: { login: 'blacksmith-sh', __typename: 'Bot' } } },
            { number: 3, edit: { lastEditedAt: '2026-11-06T00:00:00Z', editor: null } },
            { number: 4, edit: { lastEditedAt: null, editor: null } },
            { number: 5 },
          ],
        }),
      ],
      alwaysFresh,
    );
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]).toMatchObject({ bodyEdit: { at: '2026-11-15T03:34:28Z', editor: { login: 'dana-dev', isBot: false } } });
    expect(prs[1]).toMatchObject({ bodyEdit: { at: '2026-11-05T17:22:45Z', editor: { login: 'blacksmith-sh', isBot: true } } });
    expect(prs[2]).toMatchObject({ bodyEdit: { at: '2026-11-06T00:00:00Z', editor: null } });
    expect(prs[3]).not.toHaveProperty('bodyEdit');
    expect(prs[4]).not.toHaveProperty('bodyEdit');
  });
});

describe('PR author and requested reviewers (TEAM-2, #43)', () => {
  it('reads the author login, whether the author is a bot, and the requested reviewers, skipping a requested team', async () => {
    expect(PR_GRAPH_QUERY).toContain('reviewRequests(first:20)');
    const f = fake(
      [
        page({
          prs: [
            { number: 1, author: { login: 'dana-dev', __typename: 'User' }, reviewers: [{ login: 'example-owner' }, {}, null] },
            { number: 2, author: { login: 'dependabot', __typename: 'Bot' } },
            { number: 3, author: null },
          ],
        }),
      ],
      alwaysFresh,
    );
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]).toMatchObject({ author: 'dana-dev', authorIsBot: false, requestedReviewers: ['example-owner'] });
    expect(prs[1]).toMatchObject({ author: 'dependabot', authorIsBot: true, requestedReviewers: [] });
    expect(prs[2]).toMatchObject({ author: null, authorIsBot: false, requestedReviewers: [] });
  });
});

describe('PR comments (TEAM-5, #672)', () => {
  it("reads each PR's newest comment bodies, so another bridge's thread marker reaches the row", async () => {
    expect(PR_GRAPH_QUERY).toContain('comments(last:20)');
    const f = fake([page({ prs: [{ number: 1, comments: ['<!-- docketship:thread {"login":"dana-dev","threadId":"t1"} -->', 'LGTM'] }, { number: 2 }] })], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.comments).toEqual(['<!-- docketship:thread {"login":"dana-dev","threadId":"t1"} -->', 'LGTM']);
    expect(prs[1]?.comments).toEqual([]);
  });
});

describe('a comment node GitHub answers as null', () => {
  it('skips a null comment node and keeps the PR', async () => {
    const f = fake([page({ prs: [{ number: 7, comments: [null, 'kept'] }] })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.prs[0]?.comments).toEqual(['kept']);
  });
});

describe('#1091: failing check contexts', () => {
  it('keeps only the failing check contexts of the head rollup, each as its name with its conclusion or state', async () => {
    expect(PR_GRAPH_QUERY).toContain('... on CheckRun{name conclusion startedAt completedAt}');
    const f = fake(
      [
        page({
          prs: [
            {
              number: 9,
              rollup: 'FAILURE',
              contexts: [
                { __typename: 'CheckRun', name: 'build', conclusion: 'FAILURE' },
                { __typename: 'CheckRun', name: 'unit', conclusion: 'SUCCESS' },
                { __typename: 'CheckRun', name: 'running', conclusion: null },
                { __typename: 'CheckRun', name: 'cancelled-job', conclusion: 'CANCELLED' },
                { __typename: 'CheckRun', name: 'timed-out-job', conclusion: 'TIMED_OUT' },
                { __typename: 'CheckRun', name: 'stale-job', conclusion: 'STALE' },
                { __typename: 'StatusContext', context: 'ci/jenkins', state: 'ERROR' },
                { __typename: 'StatusContext', context: 'ci/green', state: 'SUCCESS' },
                { __typename: 'StatusContext', context: 'ci/waiting', state: 'EXPECTED' },
              ],
            },
            { number: 10 },
          ],
        }),
      ],
      alwaysFresh,
    );
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.failingCheckContexts).toEqual([
      { name: 'build', conclusion: 'FAILURE', state: null },
      { name: 'cancelled-job', conclusion: 'CANCELLED', state: null },
      { name: 'timed-out-job', conclusion: 'TIMED_OUT', state: null },
      { name: 'stale-job', conclusion: 'STALE', state: null },
      { name: 'ci/jenkins', conclusion: null, state: 'ERROR' },
    ]);
    // A rollup with no contexts read (an older page shape) leaves the field absent, and a green PR holds none.
    expect(prs[1]?.failingCheckContexts).toBeUndefined();
  });
});

describe('docketship#4081: every check context of the head rollup', () => {
  it('lists each named context once at its newest run, as a conclusion (CheckRun) or a state (StatusContext), passing ones included', async () => {
    const f = fake(
      [
        page({
          prs: [
            {
              number: 9,
              rollup: 'FAILURE',
              contexts: [
                { __typename: 'CheckRun', name: 'typecheck', conclusion: 'SUCCESS', startedAt: '2026-11-27T10:00:00Z' },
                { __typename: 'CheckRun', name: 'integration', conclusion: 'FAILURE', startedAt: '2026-11-27T10:00:00Z' },
                { __typename: 'CheckRun', name: 'unit', conclusion: null, startedAt: '2026-11-27T10:00:00Z' },
                { __typename: 'StatusContext', context: 'ci/green', state: 'SUCCESS', createdAt: '2026-11-27T10:00:00Z' },
              ],
            },
            { number: 10 },
          ],
        }),
      ],
      alwaysFresh,
    );
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.checkContexts).toEqual([
      { name: 'typecheck', conclusion: 'SUCCESS', state: null },
      { name: 'integration', conclusion: 'FAILURE', state: null },
      { name: 'unit', conclusion: null, state: null },
      { name: 'ci/green', conclusion: null, state: 'SUCCESS' },
    ]);
    // A rollup with no contexts read leaves the field absent, so `readyChecks` keeps the rollup verdict.
    expect(prs[1]?.checkContexts).toBeUndefined();
  });
});

describe('#1927: failing check contexts read the newest run per check name', () => {
  const run = (conclusion: string | null, startedAt: string, completedAt: string | null) => ({ __typename: 'CheckRun', name: 'hygiene', conclusion, startedAt, completedAt });
  const failingOf = async (contexts: Array<Record<string, unknown>>, rollup = 'FAILURE') => {
    const f = fake([page({ prs: [{ number: 9, rollup, contexts }] })], alwaysFresh);
    return (await fetchRepoWork(REPO, null, gh(f.run))).work.prs[0]!;
  };
  it('drops a FAILURE run that a later SUCCESS run of the same check superseded, and reads the PR green', async () => {
    const pr = await failingOf([run('FAILURE', '2026-10-28T16:42:17Z', '2026-10-28T16:45:00Z'), run('SUCCESS', '2026-10-28T16:59:47Z', '2026-10-28T17:02:00Z')]);
    expect(pr.failingCheckContexts).toEqual([]);
    expect(pr.checks).toBe('success');
  });
  it('keeps the FAILURE run when it started after the SUCCESS run', async () => {
    const pr = await failingOf([run('SUCCESS', '2026-10-28T16:42:17Z', '2026-10-28T16:45:00Z'), run('FAILURE', '2026-10-28T16:59:47Z', '2026-10-28T17:02:00Z')], 'SUCCESS');
    expect(pr.failingCheckContexts).toEqual([{ name: 'hygiene', conclusion: 'FAILURE', state: null }]);
    expect(pr.checks).toBe('failure');
  });
  it('keeps only the newest state of a StatusContext posted twice under one context name', async () => {
    const status = (state: string, createdAt: string) => ({ __typename: 'StatusContext', context: 'ci/legacy', state, createdAt });
    const green = await failingOf([status('FAILURE', '2026-10-28T16:00:00Z'), status('SUCCESS', '2026-10-28T16:30:00Z')]);
    expect(green.failingCheckContexts).toEqual([]);
    expect(green.checks).toBe('success');
    const red = await failingOf([status('SUCCESS', '2026-10-28T16:00:00Z'), status('ERROR', '2026-10-28T16:30:00Z')], 'SUCCESS');
    expect(red.failingCheckContexts).toEqual([{ name: 'ci/legacy', conclusion: null, state: 'ERROR' }]);
  });
});

describe('checksRunning: a red rollup with a check still running', () => {
  it('flags a FAILURE rollup that holds an unfinished context, and leaves a fully final one unflagged', async () => {
    const f = fake(
      [
        page({
          prs: [
            { number: 21, rollup: 'FAILURE', contexts: [{ __typename: 'CheckRun', name: 'build', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'e2e', conclusion: null }] },
            { number: 22, rollup: 'FAILURE', contexts: [{ __typename: 'CheckRun', name: 'build', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'unit', conclusion: 'SUCCESS' }] },
            { number: 23, rollup: 'PENDING', contexts: [{ __typename: 'CheckRun', name: 'e2e', conclusion: null }] },
          ],
        }),
      ],
      alwaysFresh,
    );
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.checksRunning).toBe(true);
    expect(prs[1]?.checksRunning).toBeUndefined();
    expect(prs[2]?.checksRunning).toBeUndefined();
  });
});

describe('#1459: pendingStatus, a pending commit status no check run accompanies', () => {
  const status = (context: string, state: string, createdAt?: string, description?: string): Record<string, unknown> => ({ __typename: 'StatusContext', context, state, ...(createdAt === undefined ? {} : { createdAt }), ...(description === undefined ? {} : { description }) });
  const run = (name: string, conclusion: string | null): Record<string, unknown> => ({ __typename: 'CheckRun', name, conclusion });
  const read = async (contexts: Array<Record<string, unknown>>, contextsNext?: string) => {
    const f = fake([page({ prs: [{ number: 41, rollup: 'PENDING', contexts, ...(contextsNext === undefined ? {} : { contextsNext }) }] })], alwaysFresh);
    return (await fetchRepoWork(REPO, null, gh(f.run))).work.prs[0];
  };

  it('the PR query reads each StatusContext createdAt', () => {
    expect(PR_GRAPH_QUERY).toContain('... on StatusContext{context state description createdAt}');
  });

  it('names the pending status and its createdAt when the rollup is pending on that status alone', async () => {
    const pr = await read([run('build', 'SUCCESS'), status('moscow-review', 'PENDING', '2026-06-01T12:00:00Z')]);
    expect(pr?.checks).toBe('pending');
    expect(pr?.pendingStatus).toEqual({ name: 'moscow-review', since: '2026-06-01T12:00:00Z' });
  });

  // docketship#393: the refusal's description is how `prFacts` tells a done-check refusal from a stuck status.
  it('carries the description of a lone pending status, and none for two joined names', async () => {
    const lone = await read([status('docketship/done-when', 'PENDING', '2026-06-01T12:00:00Z', 'untrusted body: #1')]);
    expect(lone?.pendingStatus).toEqual({ name: 'docketship/done-when', since: '2026-06-01T12:00:00Z', description: 'untrusted body: #1' });
    const two = await read([status('docketship/done-when', 'PENDING', '2026-06-01T12:00:00Z', 'untrusted body: #1'), status('lint', 'PENDING', '2026-06-01T13:00:00Z', 'waiting')]);
    expect(two?.pendingStatus).toEqual({ name: 'docketship/done-when, lint', since: '2026-06-01T13:00:00Z' });
  });

  it('takes the newest createdAt and joins the names when two statuses are pending', async () => {
    const pr = await read([status('moscow-review', 'PENDING', '2026-06-01T12:00:00Z'), status('lint', 'PENDING', '2026-06-01T13:00:00Z')]);
    expect(pr?.pendingStatus).toEqual({ name: 'moscow-review, lint', since: '2026-06-01T13:00:00Z' });
  });

  it('leaves it unset while a CheckRun is still running', async () => {
    expect((await read([run('e2e', null), status('moscow-review', 'PENDING', '2026-06-01T12:00:00Z')]))?.pendingStatus).toBeUndefined();
  });

  it('leaves it unset for an EXPECTED status or a pending status with no createdAt', async () => {
    expect((await read([status('moscow-review', 'EXPECTED', '2026-06-01T12:00:00Z')]))?.pendingStatus).toBeUndefined();
    expect((await read([status('moscow-review', 'PENDING')]))?.pendingStatus).toBeUndefined();
  });

  it('leaves it unset when the rollup reports another page of contexts, which could hold a running check', async () => {
    expect((await read([status('moscow-review', 'PENDING', '2026-06-01T12:00:00Z')], 'c100'))?.pendingStatus).toBeUndefined();
  });

  it('leaves it unset for a rollup that is not pending', async () => {
    const f = fake([page({ prs: [{ number: 42, rollup: 'FAILURE', contexts: [{ __typename: 'CheckRun', name: 'build', conclusion: 'FAILURE' }, status('moscow-review', 'PENDING', '2026-06-01T12:00:00Z')] }] })], alwaysFresh);
    expect((await fetchRepoWork(REPO, null, gh(f.run))).work.prs[0]?.pendingStatus).toBeUndefined();
  });
});

describe('reqts/merge-queue-enqueue.md: inMergeQueue, GitHub\'s isInMergeQueue on the PR', () => {
  const read = async (inQueue: boolean | undefined) => (await fetchRepoWork(REPO, null, gh(fake([page({ prs: [{ number: 61, inQueue }] })], alwaysFresh).run))).work.prs[0];

  it('is true for a PR in the queue, and unset for a PR out of it or a node that carries no field', async () => {
    expect((await read(true))?.inMergeQueue).toBe(true);
    expect((await read(false))?.inMergeQueue).toBeUndefined();
    expect((await read(undefined))?.inMergeQueue).toBeUndefined();
  });

  it('asks for isInMergeQueue in the PR graph query', () => {
    expect(PR_GRAPH_QUERY).toContain('isInMergeQueue');
  });
});

describe('docketship#3477: checksAt, the newest check or status time at the head', () => {
  const read = async (contexts: Array<Record<string, unknown>>) => {
    const f = fake([page({ prs: [{ number: 51, rollup: 'SUCCESS', contexts }] })], alwaysFresh);
    return (await fetchRepoWork(REPO, null, gh(f.run))).work.prs[0];
  };

  it('takes the newest of a check run completedAt and a status createdAt', async () => {
    const pr = await read([
      { __typename: 'CheckRun', name: 'build', conclusion: 'SUCCESS', completedAt: '2026-11-13T17:00:00Z' },
      { __typename: 'StatusContext', context: 'docketship/done-when', state: 'SUCCESS', createdAt: '2026-11-13T17:30:00Z' },
      { __typename: 'CheckRun', name: 'unit', conclusion: 'SUCCESS', completedAt: '2026-11-13T17:10:00Z' },
    ]);
    expect(pr?.checksAt).toBe('2026-11-13T17:30:00Z');
  });

  it('leaves it unset when no context carries a time', async () => {
    expect((await read([{ __typename: 'CheckRun', name: 'build', conclusion: 'SUCCESS' }]))?.checksAt).toBeUndefined();
  });
});

describe('#1383: a PR with more than 100 check contexts', () => {
  const finals = (n: number): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => ({ __typename: 'CheckRun', name: `job-${i}`, conclusion: i === 0 ? 'FAILURE' : 'SUCCESS' }));
  const contextsPage = (nodes: Array<Record<string, unknown>>, next: string | null): string =>
    JSON.stringify({
      data: { repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } }] } } } },
    });

  it('fetchRepoWork sets checksRunning for a FAILURE rollup whose running CheckRun is on page 2', async () => {
    const f = fake([page({ prs: [{ number: 31, rollup: 'FAILURE', contexts: finals(100), contextsNext: 'c100' }] }), contextsPage([{ __typename: 'CheckRun', name: 'e2e', conclusion: null }], null)], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.checksRunning).toBe(true);
    expect(f.graphql).toHaveLength(2);
    expect(f.graphql[1]).toContain('number=31');
    expect(f.graphql[1]).toContain('after=c100');
  });

  it('leaves checksRunning unset when page 2 holds only final contexts', async () => {
    const f = fake([page({ prs: [{ number: 32, rollup: 'FAILURE', contexts: finals(100), contextsNext: 'c100' }] }), contextsPage([{ __typename: 'CheckRun', name: 'e2e', conclusion: 'SUCCESS' }], null)], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.checksRunning).toBeUndefined();
  });

  it('follows page 3 when page 2 is final and has another page', async () => {
    const f = fake(
      [
        page({ prs: [{ number: 33, rollup: 'FAILURE', contexts: finals(100), contextsNext: 'c100' }] }),
        contextsPage(finals(100), 'c200'),
        contextsPage([{ __typename: 'StatusContext', context: 'ci/slow', state: 'PENDING' }], null),
      ],
      alwaysFresh,
    );
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.checksRunning).toBe(true);
    expect(f.graphql).toHaveLength(3);
  });

  it('makes no extra read when page 1 already holds a running context, or the rollup is not FAILURE, or there is no next page', async () => {
    const running = [...finals(99), { __typename: 'CheckRun', name: 'e2e', conclusion: null }];
    const f = fake(
      [
        page({
          prs: [
            { number: 34, rollup: 'FAILURE', contexts: running, contextsNext: 'c100' },
            { number: 35, rollup: 'PENDING', contexts: finals(100), contextsNext: 'c100' },
            { number: 36, rollup: 'FAILURE', contexts: finals(100) },
          ],
        }),
      ],
      alwaysFresh,
    );
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(f.graphql).toHaveLength(1);
    expect(prs.map((p) => p.checksRunning)).toEqual([true, undefined, undefined]);
  });

  it('applies the same follow-up read on a single-PR re-read', async () => {
    const seed = fake([page({ prs: [{ number: 37 }] })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(seed.run));
    const one = JSON.stringify({ data: { repository: { pullRequest: { ...prNode({ number: 37, rollup: 'FAILURE', contexts: finals(100), contextsNext: 'c100' }), state: 'OPEN' } } } });
    const f = fake([one, contextsPage([{ __typename: 'CheckRun', name: 'e2e', conclusion: null }], null)], alwaysFresh);
    const next = await fetchPrWork(REPO, held, 37, gh(f.run));
    expect(next.work.prs.find((p) => p.number === 37)?.checksRunning).toBe(true);
  });
});

describe('#4334: a PR with more than 100 changed files', () => {
  const paths = (from: number, n: number): string[] => Array.from({ length: n }, (_, i) => `src/f${from + i}.ts`);
  const filesPage = (nodes: string[], next: string | null): string =>
    JSON.stringify({ data: { repository: { pullRequest: { files: { totalCount: 107, pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: nodes.map((path) => ({ path, additions: 1, deletions: 0 })) } } } } });
  const first = (): string => page({ prs: [{ number: 2650, filePaths: paths(0, 100), filesTotal: 107, filesNext: 'f100', lines: [1, 0] }] });

  it('reads the rest of the file list after the cursor, so it carries all 107 paths and is not truncated', async () => {
    const f = fake([first(), filesPage(paths(100, 7), null)], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.files).toEqual(paths(0, 107));
    expect(prs[0]?.filesTruncated).toBe(false);
    expect(prs[0]?.fileStats).toHaveLength(107);
    expect(f.graphql).toHaveLength(2);
    expect(f.graphql[1]).toEqual(expect.arrayContaining(['-F', 'number=2650', '-f', 'after=f100']));
  });

  it('reads every page until the list ends', async () => {
    const f = fake([page({ prs: [{ number: 2650, filePaths: paths(0, 100), filesTotal: 250, filesNext: 'f100' }] }), filesPage(paths(100, 100), 'f200'), filesPage(paths(200, 50), null)], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.files).toHaveLength(250);
    expect(prs[0]?.filesTruncated).toBe(false);
  });

  it('carries no `file list truncated` hold in a hold_paths repo when none of the 107 files matches', async () => {
    const f = fake([first(), filesPage(paths(100, 7), null)], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(mergeHoldListHolds({ ...prs[0]!, key: `pr:${REPO}#2650`, repo: REPO, closes: [], reviewedSha: null }, { hold: [], holdPaths: ['migrations/*'], labels: [] }, [])).toEqual([]);
  });

  it('keeps the list truncated when a later page read stops short of totalCount', async () => {
    const f = fake([first(), filesPage(paths(100, 3), null)], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.files).toHaveLength(103);
    expect(prs[0]?.filesTruncated).toBe(true);
  });

  it('keeps the first page and marks the list truncated when the page read fails, so the repo read survives', async () => {
    const f = fake([first()], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.files).toEqual(paths(0, 100));
    expect(prs[0]?.filesTruncated).toBe(true);
  });

  it('queries the files page with pageInfo and an after cursor', () => {
    expect(PR_GRAPH_QUERY).toContain('files(first:100){totalCount pageInfo{hasNextPage endCursor} nodes{path changeType additions deletions}}');
    expect(PR_FILES_QUERY).toContain('files(first:100,after:$after)');
  });
});

describe('docketship#4878: a PR that renames a file out of a hold_paths glob', () => {
  const HOLD = { hold: [], holdPaths: ['infra/platform/**'], labels: [] };
  const holdsOf = (pr: Awaited<ReturnType<typeof fetchRepoWork>>['work']['prs'][number], number: number): string[] =>
    mergeHoldListHolds({ ...pr, key: `pr:${REPO}#${number}`, repo: REPO, closes: [], reviewedSha: null }, HOLD, []);
  const renamed = (number: number): PrNode => ({ number, filePaths: ['docs/Pulumi.dev.yaml'], changeTypes: ['RENAMED'] });

  it('asks GraphQL for each changed file\'s changeType, on the first page and on the pages after it', () => {
    expect(PR_GRAPH_QUERY).toContain('nodes{path changeType additions deletions}');
    expect(PR_FILES_QUERY).toContain('nodes{path changeType additions deletions}');
  });

  it('carries the old path of the rename, so the PR touches infra/platform/** and the hold names that glob', async () => {
    const f = fake([page({ prs: [renamed(4900)] })], alwaysFresh, undefined, () => 'infra/platform/Pulumi.dev.yaml\n');
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.files).toEqual(['docs/Pulumi.dev.yaml', 'infra/platform/Pulumi.dev.yaml']);
    expect(prs[0]?.filesTruncated).toBe(false);
    expect(holdsOf(prs[0]!, 4900)).toEqual(['touches infra/platform/**']);
    expect(f.restFileReads).toHaveLength(1);
  });

  it('keeps fileStats to the files GitHub lists, with no entry for an old path', async () => {
    const f = fake([page({ prs: [{ ...renamed(4900), lines: [0, 0] }] })], alwaysFresh, undefined, () => 'infra/platform/Pulumi.dev.yaml\n');
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.fileStats).toEqual([{ path: 'docs/Pulumi.dev.yaml', additions: 0, deletions: 0 }]);
  });

  it('holds the PR when the read of the old paths fails', async () => {
    const f = fake([page({ prs: [renamed(4900)] })], alwaysFresh, undefined, () => new Error('HTTP 502'));
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.filesTruncated).toBe(true);
    expect(holdsOf(prs[0]!, 4900)).toEqual(['file list truncated']);
  });

  it('holds the PR when the REST list names fewer old paths than GitHub counts renames', async () => {
    const f = fake([page({ prs: [{ number: 4900, filePaths: ['docs/a.yaml', 'docs/b.yaml'], changeTypes: ['RENAMED', 'RENAMED'] }] })], alwaysFresh, undefined, () => 'infra/platform/a.yaml\n');
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(prs[0]?.filesTruncated).toBe(true);
  });

  it('makes no REST files read for a PR whose files carry no rename', async () => {
    const f = fake([page({ prs: [{ number: 4901, filePaths: ['src/a.ts', 'src/b.ts'], changeTypes: ['MODIFIED', 'ADDED'] }, { number: 4902 }] })], alwaysFresh);
    const { prs } = (await fetchRepoWork(REPO, null, gh(f.run))).work;
    expect(f.restFileReads).toHaveLength(0);
    expect(prs.map((p) => p.filesTruncated)).toEqual([false, false]);
  });

  it('reads the old paths again only when the PR head changes', async () => {
    const seed = fake([page({ prs: [renamed(4900)] })], alwaysFresh, undefined, () => 'infra/platform/Pulumi.dev.yaml\n');
    const first = await fetchRepoWork(REPO, null, gh(seed.run));
    const again = fake([page({ prs: [renamed(4900)] })], alwaysFresh, undefined, () => 'infra/platform/Pulumi.dev.yaml\n');
    const second = await fetchRepoWork(REPO, first, gh(again.run));
    expect(again.restFileReads).toHaveLength(0);
    expect(second.work.prs[0]?.files).toEqual(first.work.prs[0]?.files);
  });
});

describe('fetchRepoWork', () => {
  it('returns an open PR with its closing issue, base branch, mergeable state and check rollup', async () => {
    const f = fake([page({ prs: [{ number: 7, closing: [{ number: 12, repo: REPO }], rollup: 'PENDING' }] })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(f.graphql).toHaveLength(1);
    expect(held.work.defaultBranch).toBe('develop');
    expect(held.work.prs).toHaveLength(1);
    expect(held.work.prs[0]).toMatchObject({ number: 7, closingIssues: [12], baseRef: 'develop', headRef: 'story/7', headSha: 'sha7', mergeable: 'MERGEABLE', checks: 'pending', labels: ['bug'] });
  });

  it('marks the file list truncated when totalCount exceeds the nodes returned', async () => {
    const f = fake([page({ prs: [{ number: 7 }, { number: 8, filesTotal: 250 }] })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.prs.map((p) => p.filesTruncated)).toEqual([false, true]);
    expect(PR_GRAPH_QUERY).toContain('files(first:100){totalCount pageInfo{hasNextPage endCursor} nodes{path changeType additions deletions}}');
  });

  it('keeps each changed file\'s added and removed lines as fileStats, and none when the node carries none (#3189)', async () => {
    const f = fake([page({ prs: [{ number: 7, lines: [12, 3] }, { number: 8 }] })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.prs.map((p) => p.fileStats)).toEqual([[{ path: 'src/a.ts', additions: 12, deletions: 3 }], undefined]);
  });

  it('keeps the repo read alive when GitHub returns files: null, and marks that PR truncated with no files', async () => {
    const f = fake([page({ prs: [{ number: 7 }, { number: 8, filesNull: true }, { number: 9 }] })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.prs.map((p) => p.number)).toEqual([7, 8, 9]);
    expect(held.work.prs.map((p) => p.files)).toEqual([['src/a.ts'], [], ['src/a.ts']]);
    expect(held.work.prs.map((p) => p.filesTruncated)).toEqual([false, true, false]);
  });

  it('makes no GraphQL call when the pulls probe and every check probe answer 304', async () => {
    const seed = fake([page({ prs: [{ number: 7 }] })], alwaysFresh);
    const first = await fetchRepoWork(REPO, null, gh(seed.run));
    const f = fake([], unchanged);
    const second = await fetchRepoWork(REPO, first, gh(f.run));
    expect(f.graphql).toHaveLength(0);
    expect(second.work).toEqual(first.work);
    expect(f.probes.length).toBe(1 + 2 * 3); // pulls + (check-runs, status) for sha7, develop, main
  });

  it('reads a failing develop rollup as checks: failure', async () => {
    const f = fake([page({ prs: [], develop: 'FAILURE' })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.branches).toContainEqual({ name: 'develop', sha: 'devsha', checks: 'failure' });
  });

  it('runs exactly one GraphQL call when the pulls probe is 304 but one check probe is a 200', async () => {
    const seed = fake([page({ prs: [{ number: 7 }] })], alwaysFresh);
    const first = await fetchRepoWork(REPO, null, gh(seed.run));
    const f = fake([page({ prs: [{ number: 7 }], develop: 'FAILURE' })], (path, inm) => (path.includes('/commits/develop/') ? http200('"changed"') : unchanged(path, inm)));
    const second = await fetchRepoWork(REPO, first, gh(f.run));
    expect(f.graphql).toHaveLength(1);
    expect(second.work.branches.find((b) => b.name === 'develop')?.checks).toBe('failure');
  });

  it('requests per_page=100 on the check-runs and status probes', async () => {
    const f = fake([page({ prs: [{ number: 7 }] })], alwaysFresh);
    await fetchRepoWork(REPO, null, gh(f.run));
    const paths = f.probes.map((a) => a[a.length - 1]!).filter((p) => p.includes('/check-runs') || p.includes('/status'));
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p).toContain('per_page=100');
  });

  it('runs one GraphQL call when a held PR is mergeable UNKNOWN and every probe answers 304', async () => {
    const seed = fake([page({ prs: [{ number: 7, mergeable: 'UNKNOWN' }] })], alwaysFresh);
    const first = await fetchRepoWork(REPO, null, gh(seed.run));
    const f = fake([page({ prs: [{ number: 7 }] })], unchanged);
    const second = await fetchRepoWork(REPO, first, gh(f.run));
    expect(f.graphql).toHaveLength(1);
    expect(second.work.prs[0]!.mergeable).toBe('MERGEABLE');
  });

  it('probes held heads before the GraphQL read when the pulls probe is changed', async () => {
    const seed = fake([page({ prs: [{ number: 7 }] })], alwaysFresh);
    const first = await fetchRepoWork(REPO, null, gh(seed.run));
    const f = fake([page({ prs: [{ number: 7 }] })], (path, inm) => (path.includes('/pulls') ? http200('"pulls2"') : unchanged(path, inm)));
    await fetchRepoWork(REPO, first, gh(f.run));
    expect(f.graphql).toHaveLength(1);
    const gql = f.order.indexOf('graphql');
    const before = f.order.slice(0, gql);
    for (const ref of ['sha7', 'develop', 'main']) expect(before.some((p) => p.includes(`/commits/${ref}/check-runs`))).toBe(true);
    // Heads probed before the read are not probed again after it.
    expect(f.order.slice(gql + 1).filter((p) => p.includes('/check-runs'))).toHaveLength(0);
  });

  it('leaves develop out of branches when the ref is null', async () => {
    const f = fake([page({ prs: [], develop: null })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.branches.map((b) => b.name)).toEqual(['main']);
  });

  it('drops a closing reference to another repo and merges two pages', async () => {
    const f = fake(
      [
        page({ prs: [{ number: 1, closing: [{ number: 5, repo: 'Acme/Widgets' }, { number: 9, repo: 'other/repo' }] }], hasNext: true }),
        page({ prs: [{ number: 2 }] }),
      ],
      alwaysFresh,
    );
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(f.graphql).toHaveLength(2);
    expect(f.graphql[1]).toContain('after=c1');
    expect(held.work.prs.map((p) => p.number)).toEqual([1, 2]);
    expect(held.work.prs[0]!.closingIssues).toEqual([5]);
  });
});

// #266: a single-PR read must not hide a change it did not read.
describe('fetchPrWork', () => {
  const single = (number: number): string => JSON.stringify({ data: { repository: { pullRequest: { ...prNode({ number }), title: `PR ${number} after`, state: 'OPEN' } } } });
  /** A pulls probe that answers 304 while the held ETag is the server's current one; check probes never change. */
  const server = (current: { pulls: string }) => (path: string, inm: string | null): string | Error => {
    if (path.includes('/pulls?')) return inm === current.pulls ? http304(inm) : http200(current.pulls);
    return inm === null ? http200('"c"') : http304(inm);
  };

  it('leaves the next whole-repo read to see PR 8 when PR 8 changed under a single-PR read of PR 7 and its delivery was lost', async () => {
    const current = { pulls: '"e1"' };
    const f = fake([page({ prs: [{ number: 5 }, { number: 7 }] }), single(7), page({ prs: [{ number: 5 }, { number: 7 }, { number: 8 }] })], server(current));
    const first = await fetchRepoWork(REPO, null, gh(f.run));
    current.pulls = '"e2"'; // PR 8 changed; its delivery never arrived
    const afterPr7 = await fetchPrWork(REPO, first, 7, gh(f.run));
    expect(f.graphql).toHaveLength(2);

    const next = await fetchRepoWork(REPO, afterPr7, gh(f.run));

    expect(f.graphql).toHaveLength(3);
    expect(next.work.prs.map((pr) => pr.number).sort()).toEqual([5, 7, 8]);
  });

  // #343: the pulls probe result was dropped, so the call only cost a REST request.
  it('makes one GraphQL call and no pulls probe for a single-PR read, and keeps the held pulls ETag', async () => {
    const f = fake([page({ prs: [{ number: 5 }, { number: 7 }] }), single(7)], server({ pulls: '"e1"' }));
    const first = await fetchRepoWork(REPO, null, gh(f.run));
    const graphqlBefore = f.graphql.length;
    const callsBefore = f.order.length;

    const afterPr7 = await fetchPrWork(REPO, first, 7, gh(f.run));

    expect(f.graphql.length - graphqlBefore).toBe(1);
    expect(f.order.slice(callsBefore).filter((p) => p.includes('/pulls?'))).toEqual([]);
    expect(afterPr7.pullsEtag).toBe(first.pullsEtag);
  });

  it('makes no whole-repo read after a single-PR read when nothing else changed', async () => {
    const current = { pulls: '"e1"' };
    const f = fake([page({ prs: [{ number: 5 }, { number: 7 }] }), single(7)], server(current));
    const first = await fetchRepoWork(REPO, null, gh(f.run));
    const afterPr7 = await fetchPrWork(REPO, first, 7, gh(f.run));

    await fetchRepoWork(REPO, afterPr7, gh(f.run));

    expect(f.graphql).toHaveLength(2);
  });
});

describe('fetchPrsWork', () => {
  const batch = (nodes: Array<{ number: number; state?: string; gone?: boolean }>): string =>
    JSON.stringify({ data: { repository: Object.fromEntries(nodes.map((n, i) => [`p${i}`, n.gone === true ? null : { ...prNode({ number: n.number }), title: `PR ${n.number} after`, state: n.state ?? 'OPEN' }])) } });
  const server = (path: string, inm: string | null): string | Error => (inm === null ? http200('"c"') : http304(inm));

  it('reads several PRs of one repo in one GraphQL call and replaces each held copy', async () => {
    const f = fake([page({ prs: [{ number: 5 }, { number: 7 }, { number: 8 }, { number: 9 }] }), batch([{ number: 7 }, { number: 8 }, { number: 9 }])], server);
    const first = await fetchRepoWork(REPO, null, gh(f.run));
    const before = f.graphql.length;

    const next = await fetchPrsWork(REPO, first, [7, 8, 9], gh(f.run));

    expect(f.graphql.length - before).toBe(1);
    const query = f.graphql[f.graphql.length - 1]!.find((a) => a.startsWith('query='))!;
    expect(query).toContain('p2:pullRequest(number:$n2)');
    expect(next.work.prs.map((p) => [p.number, p.title])).toEqual([[5, 'PR 5'], [7, 'PR 7 after'], [8, 'PR 8 after'], [9, 'PR 9 after']]);
    expect(next.pullsEtag).toBe(first.pullsEtag);
  });

  it('drops a PR that is no longer open or no longer resolves, and keeps the others', async () => {
    const f = fake([page({ prs: [{ number: 7 }, { number: 8 }, { number: 9 }] }), batch([{ number: 7, state: 'MERGED' }, { number: 8, gone: true }, { number: 9 }])], server);
    const first = await fetchRepoWork(REPO, null, gh(f.run));

    const next = await fetchPrsWork(REPO, first, [7, 8, 9], gh(f.run));

    expect(next.work.prs.map((p) => p.number)).toEqual([9]);
  });

  it('splits more than 15 PRs into one call per 15', async () => {
    const numbers = Array.from({ length: 20 }, (_, i) => i + 1);
    const f = fake([page({ prs: numbers.map((number) => ({ number })) }), batch(numbers.slice(0, 15).map((number) => ({ number }))), batch(numbers.slice(15).map((number) => ({ number })))], server);
    const first = await fetchRepoWork(REPO, null, gh(f.run));
    const before = f.graphql.length;

    await fetchPrsWork(REPO, first, numbers, gh(f.run));

    expect(f.graphql.length - before).toBe(2);
  });
});

describe('mapChecks', () => {
  it('maps ERROR to failure, EXPECTED to pending and null to none', () => {
    expect(mapChecks('ERROR')).toBe('failure');
    expect(mapChecks('EXPECTED')).toBe('pending');
    expect(mapChecks(null)).toBe('none');
  });
});

// #825: GitHub answers an HTML 502 when a 50-PR page is too heavy (Example-Org/example-app); the page is retried at half the size.
const sizeArg = (args: readonly string[]): number => Number(args.find((a) => a.startsWith('first='))?.slice('first='.length));
describe('page size on a GitHub 502 (#825)', () => {
  const bad502 = (): Error => new GhError("gh: HTTP 502 (https://api.github.com/graphql)\ninvalid character '<' looking for beginning of value", '<html>502</html>');

  /** A graphql page answers `502` while its page size is above `okAt`, else the next of `pages`. */
  function sized(okAt: number, pages: string[]) {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      if (args[1] !== 'graphql') throw new Error(`unrouted gh call: ${args.join(' ')}`);
      const size = sizeArg(args);
      sizes.push(size);
      if (size > okAt) throw bad502();
      return pages[0]!;
    };
    return { run, sizes };
  }

  it('retries a 502 page at half the size, down to a floor of 10', async () => {
    const f = sized(10, [page({ prs: [{ number: 1 }] })]);
    const { prs } = (await fetchRepoWork('acme/halving', null, gh(f.run))).work;
    expect(f.sizes).toEqual([50, 25, 12, 10]);
    expect(prs.map((p) => p.number)).toEqual([1]);
  });

  it.each(['503', '504'])('retries an HTTP %s page at half the size (#2073)', async (code) => {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      if (sizes.length === 1) throw new GhError(`gh: HTTP ${code} (https://api.github.com/graphql)`, '');
      return page({ prs: [{ number: 3 }] });
    };
    const { prs } = (await fetchRepoWork(`acme/slow-${code}`, null, gh(run))).work;
    expect(sizes).toEqual([50, 25]);
    expect(prs.map((p) => p.number)).toEqual([3]);
  });

  // Example-Org/example-app, 2026-11-09: gh printed Go's "unexpected end of JSON input" when GitHub cut a 50-PR page short.
  it('retries a page gh reports as "unexpected end of JSON input" at half the size', async () => {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      if (sizes.length === 1) throw new GhError('gh: unexpected end of JSON input', '');
      return page({ prs: [{ number: 5 }] });
    };
    const { prs } = (await fetchRepoWork('acme/truncated', null, gh(run))).work;
    expect(sizes).toEqual([50, 25]);
    expect(prs.map((p) => p.number)).toEqual([5]);
  });

  // #4540: the hub's installation runner rethrows Node's execFile error, which is no GhError but still carries stdout.
  it('retries a page at half the size when a plain execFile error carries an HTML stdout', async () => {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      if (sizes.length === 1) throw Object.assign(new Error('Command failed: gh api graphql'), { stdout: '<html><body>502 Bad Gateway</body></html>' });
      return page({ prs: [{ number: 7 }] });
    };
    const { prs } = (await fetchRepoWork('acme/plain-error', null, gh(run))).work;
    expect(sizes).toEqual([50, 25]);
    expect(prs.map((p) => p.number)).toEqual([7]);
  });

  it('retries a page whose stdout is empty at half the size', async () => {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      return sizes.length === 1 ? '' : page({ prs: [{ number: 6 }] });
    };
    const { prs } = (await fetchRepoWork('acme/empty-body', null, gh(run))).work;
    expect(sizes).toEqual([50, 25]);
    expect(prs.map((p) => p.number)).toEqual([6]);
  });

  it.each(['404', '401'])('does not retry an HTTP %s page (#2073)', async (code) => {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      throw new GhError(`gh: HTTP ${code}`, '');
    };
    await expect(fetchRepoWork(`acme/no-retry-${code}`, null, gh(run))).rejects.toThrow(`HTTP ${code}`);
    expect(sizes).toEqual([50]);
  });

  it('rejects once the floor size also answers 502', async () => {
    const f = sized(9, [page({ prs: [] })]);
    await expect(fetchRepoWork('acme/floor', null, gh(f.run))).rejects.toThrow('HTTP 502');
    expect(f.sizes).toEqual([50, 25, 12, 10]);
  });

  it('treats a response that resolves as HTML like a 502', async () => {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      return sizes.length === 1 ? '<html><body>502 Bad Gateway</body></html>' : page({ prs: [{ number: 7 }] });
    };
    const { prs } = (await fetchRepoWork('acme/html', null, gh(run))).work;
    expect(sizes).toEqual([50, 25]);
    expect(prs.map((p) => p.number)).toEqual([7]);
  });

  it('retries a "Resource limits" error at half the size and reports it once when the floor also fails', async () => {
    const repeated = Array(40).fill('Resource limits for this query exceeded.').join(' ');
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      throw new GhError(`gh: ${repeated}`, '');
    };
    const err = (await fetchRepoWork('acme/limits', null, gh(run)).catch((e: unknown) => e)) as Error;
    expect(sizes).toEqual([50, 25, 12, 10]);
    expect(err.message).toBe('gh: Resource limits for this query exceeded.');
  });

  it('does not retry an error that is not a 502', async () => {
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      sizes.push(sizeArg(args));
      throw new GhError('gh: HTTP 401', '');
    };
    await expect(fetchRepoWork('acme/auth', null, gh(run))).rejects.toThrow('HTTP 401');
    expect(sizes).toEqual([50]);
  });

  it("keeps the page size that succeeded for the repo's next fetch", async () => {
    const f = sized(25, [page({ prs: [{ number: 1 }] })]);
    const held = await fetchRepoWork('acme/kept', null, gh(f.run));
    expect(f.sizes).toEqual([50, 25]);
    f.sizes.length = 0;
    // A changed pulls ETag forces a second read; it starts at the size that worked.
    const again = await fetchRepoWork('acme/kept', { ...held, pullsEtag: '"stale"' }, gh(f.run));
    expect(f.sizes).toEqual([25]);
    expect(again.work.prs).toHaveLength(1);
  });

  it('keeps the reduced size for later pages of the same read', async () => {
    const f = sized(25, [page({ prs: [{ number: 1 }], hasNext: true })]);
    const run: Script = async (args) => (args[1] === 'graphql' && args.includes('after=c1') ? page({ prs: [{ number: 2 }] }) : f.run(args));
    const spy: number[] = [];
    const wrapped: Script = async (args, repo) => {
      if (args[1] === 'graphql') spy.push(sizeArg(args));
      return run(args, repo);
    };
    const { prs } = (await fetchRepoWork('acme/paged', null, gh(wrapped))).work;
    expect(spy).toEqual([50, 25, 25]);
    expect(prs.map((p) => p.number)).toEqual([1, 2]);
  });
});

// #1123: a repo with more open PRs than one page reads them all across pages, and every query asks at most PR_PAGE_SIZE PRs.
describe('a repo larger than one page (#1123)', () => {
  it('returns every PR across the pages, asking at most PR_PAGE_SIZE per query', async () => {
    const total = 211;
    const all = Array.from({ length: total }, (_, i) => ({ number: i + 1 }));
    const sizes: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      const size = sizeArg(args);
      sizes.push(size);
      const afterArg = args.find((a) => a.startsWith('after='));
      const start = afterArg === undefined ? 0 : Number(afterArg.slice('after='.length));
      const slice = all.slice(start, start + size);
      return page({ prs: slice, hasNext: start + size < total, cursor: String(start + size) });
    };
    const { prs } = (await fetchRepoWork('acme/large', null, gh(run))).work;
    // Five queries for 211 PRs; each asks the full page size and GitHub answers the remainder short.
    expect(sizes).toEqual([50, 50, 50, 50, 50]);
    expect(sizes.every((s) => s <= PR_PAGE_SIZE)).toBe(true);
    expect(prs.map((p) => p.number)).toEqual(all.map((p) => p.number));
  });
});

// #1123: a repo whose page read still answers "Resource limits" at the floor of 10 keeps its held work and re-reads
// the red and pending held PRs by number, instead of failing the repo.
describe('resource-limit fallback to per-PR reads (#1123)', () => {
  const batchOf = (numbers: number[]): string =>
    JSON.stringify({
      data: { repository: Object.fromEntries(numbers.map((number, i) => [`p${i}`, { ...prNode({ number }), title: `PR ${number} after`, state: 'OPEN' }])) },
    });

  /** Every whole-repo page (a `first=` query) answers resource limits; a per-PR batch (a `p0:` query) answers `batch`. */
  function limitsThen(batch: string, error: () => Error = () => new GhError('gh: Resource limits for this query exceeded.', '')) {
    let etagSeq = 0;
    const sizes: number[] = [];
    const batchArgs: string[][] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') {
        etagSeq += 1;
        return http200(`"e${etagSeq}"`);
      }
      if (args[1] !== 'graphql') throw new Error(`unrouted gh call: ${args.join(' ')}`);
      if (args.some((a) => a.startsWith('first='))) {
        sizes.push(sizeArg(args));
        throw error();
      }
      batchArgs.push([...args]);
      return batch;
    };
    return { run, sizes, batchArgs };
  }

  it('falls back to per-PR reads of the red and pending held PRs and keeps the held copies of the rest', async () => {
    const seed = fake([page({ prs: [{ number: 5 }, { number: 7, rollup: 'PENDING' }, { number: 8, rollup: 'FAILURE' }, { number: 9 }] })], alwaysFresh);
    const first = await fetchRepoWork(REPO, null, gh(seed.run));
    const f = limitsThen(batchOf([7, 8]));

    const next = await fetchRepoWork(REPO, first, gh(f.run));

    expect(f.sizes).toEqual([50, 25, 12, 10]);
    expect(f.batchArgs).toHaveLength(1);
    expect(f.batchArgs[0]).toContain('n0=7');
    expect(f.batchArgs[0]).toContain('n1=8');
    const byNumber = new Map(next.work.prs.map((p) => [p.number, p]));
    expect(byNumber.get(7)!.title).toBe('PR 7 after');
    expect(byNumber.get(8)!.title).toBe('PR 8 after');
    expect(byNumber.get(5)!.title).toBe('PR 5');
    expect(byNumber.get(9)!.title).toBe('PR 9');
    // The held ETags stay: the next poll re-reads the whole repo, and a PR that was not re-read keeps its check ETag.
    expect(next.pullsEtag).toBe(first.pullsEtag);
    expect(next.checkEtags.sha5).toBe(first.checkEtags.sha5);
    expect(next.checkEtags.sha7).not.toBe(first.checkEtags.sha7);
  });

  // #2073: an HTTP 5xx that persists at the floor degrades the same way a resource limit does.
  it('falls back to per-PR reads when an HTTP 504 persists at the floor', async () => {
    const repo = 'acme/timeouts-fallback';
    const seed = fake([page({ prs: [{ number: 5 }, { number: 7, rollup: 'PENDING' }, { number: 8, rollup: 'FAILURE' }] })], alwaysFresh);
    const first = await fetchRepoWork(repo, null, gh(seed.run));
    const f = limitsThen(batchOf([7, 8]), () => new GhError('gh: HTTP 504 (https://api.github.com/graphql)', ''));

    const next = await fetchRepoWork(repo, first, gh(f.run));

    expect(f.sizes).toEqual([50, 25, 12, 10]);
    expect(f.batchArgs).toHaveLength(1);
    expect(next.work.prs.find((p) => p.number === 7)!.title).toBe('PR 7 after');
  });

  // #2073: the smallest size reached is remembered across passes, so a repo that never answers costs one request per page after the first pass.
  it('starts the next pass at the size that worked, and at the floor for a repo that fails at every size', async () => {
    const seen: number[] = [];
    const run: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      const size = sizeArg(args);
      seen.push(size);
      if (size > 25) throw new GhError('gh: HTTP 504', '');
      return page({ prs: [{ number: 1 }] });
    };
    await fetchRepoWork('acme/mem-pr', null, gh(run));
    await fetchRepoWork('acme/mem-pr', null, gh(run));
    expect(seen).toEqual([50, 25, 25]);
    const dead: number[] = [];
    const deadRun: Script = async (args) => {
      if (args[1] === '-i') return http200('"e"');
      dead.push(sizeArg(args));
      throw new GhError('gh: HTTP 504', '');
    };
    await expect(fetchRepoWork('acme/dead-pr', null, gh(deadRun))).rejects.toThrow('HTTP 504');
    await expect(fetchRepoWork('acme/dead-pr', null, gh(deadRun))).rejects.toThrow('HTTP 504');
    expect(dead).toEqual([50, 25, 12, 10, 10]);
  });

  it('keeps the held work untouched when no held PR is red or pending, and still throws with nothing held', async () => {
    const seed = fake([page({ prs: [{ number: 5 }] })], alwaysFresh);
    const first = await fetchRepoWork(REPO, null, gh(seed.run));
    const f = limitsThen(batchOf([]));

    const next = await fetchRepoWork(REPO, first, gh(f.run));

    expect(f.batchArgs).toHaveLength(0);
    expect(next).toEqual(first);
    await expect(fetchRepoWork('acme/cold', null, gh(f.run))).rejects.toThrow('Resource limits');
  });
});

// docketship#3247: GitHub's GraphQL `mergeable` stays UNKNOWN until something asks it to compute; the REST pull read asks, so the hub reads it once per head sha.
describe('mergeable UNKNOWN (#3247)', () => {
  const states = (m: Record<number, string>) => (n: number) => m[n] ?? 'unknown';

  it('reads REST mergeable_state for a PR GraphQL reports UNKNOWN: dirty is CONFLICTING; clean, unstable, blocked and behind are MERGEABLE', async () => {
    const nums = [1, 2, 3, 4, 5];
    const f = fake([page({ prs: nums.map((number) => ({ number, mergeable: 'UNKNOWN' })) })], alwaysFresh, states({ 1: 'dirty', 2: 'clean', 3: 'unstable', 4: 'blocked', 5: 'behind' }));
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.prs.map((p) => p.mergeable)).toEqual(['CONFLICTING', 'MERGEABLE', 'MERGEABLE', 'MERGEABLE', 'MERGEABLE']);
    expect(f.pullReads).toEqual(nums.map((n) => `repos/${REPO}/pulls/${n}`));
  });

  it('keeps UNKNOWN when REST still reports unknown', async () => {
    const f = fake([page({ prs: [{ number: 7, mergeable: 'UNKNOWN' }] })], alwaysFresh, states({ 7: 'unknown' }));
    const held = await fetchRepoWork(REPO, null, gh(f.run));
    expect(held.work.prs[0]!.mergeable).toBe('UNKNOWN');
  });

  it('makes no REST read for a PR GraphQL already settled', async () => {
    const f = fake([page({ prs: [{ number: 7, mergeable: 'MERGEABLE' }, { number: 8, mergeable: 'CONFLICTING' }] })], alwaysFresh);
    await fetchRepoWork(REPO, null, gh(f.run));
    expect(f.pullReads).toEqual([]);
  });

  it('reads REST once per head sha: a PR still UNKNOWN on the same head is not read again, and a new head is', async () => {
    const first = fake([page({ prs: [{ number: 7, mergeable: 'UNKNOWN' }] })], alwaysFresh, states({ 7: 'unknown' }));
    const held = await fetchRepoWork(REPO, null, gh(first.run));
    expect(first.pullReads).toHaveLength(1);
    const same = fake([page({ prs: [{ number: 7, mergeable: 'UNKNOWN' }] })], alwaysFresh, states({ 7: 'dirty' }));
    const again = await fetchRepoWork(REPO, held, gh(same.run));
    expect(same.pullReads).toEqual([]);
    expect(again.work.prs[0]!.mergeable).toBe('UNKNOWN');
    const moved = fake([page({ prs: [{ number: 7, mergeable: 'UNKNOWN', headSha: 'newhead' }] })], alwaysFresh, states({ 7: 'dirty' }));
    const next = await fetchRepoWork(REPO, again, gh(moved.run));
    expect(moved.pullReads).toHaveLength(1);
    expect(next.work.prs[0]!.mergeable).toBe('CONFLICTING');
  });

  it('reads REST for a single-PR re-read too', async () => {
    const seed = fake([page({ prs: [{ number: 7 }] })], alwaysFresh);
    const held = await fetchRepoWork(REPO, null, gh(seed.run));
    const f = fake([], alwaysFresh, states({ 7: 'dirty' }));
    const one = JSON.stringify({ data: { repository: { pullRequest: { ...prNode({ number: 7, mergeable: 'UNKNOWN' }), state: 'OPEN' } } } });
    const run: Script = async (args) => (args[1] === 'graphql' ? one : f.run(args));
    const out = await fetchPrWork(REPO, held, 7, gh(run));
    expect(out.work.prs.find((p) => p.number === 7)!.mergeable).toBe('CONFLICTING');
  });
});

// The owner, 2026-11-16: `clean-mac` fails on every docketship PR (no runner picks up its macos-latest job) and `gate` is the required check. A red `clean-mac` alone does not make a PR red.
describe('a check on the ignored list', () => {
  const run = (name: string, conclusion: string) => ({ __typename: 'CheckRun', name, conclusion, startedAt: '2026-11-16T10:00:00Z', completedAt: '2026-11-16T10:05:00Z' });
  const prOf = async (contexts: Array<Record<string, unknown>>) => {
    const f = fake([page({ prs: [{ number: 9, rollup: 'FAILURE', contexts }] })], alwaysFresh);
    return (await fetchRepoWork(REPO, null, gh(f.run))).work.prs[0]!;
  };
  it('reads a PR whose only failure is clean-mac as green, with no failing check', async () => {
    const pr = await prOf([run('gate', 'SUCCESS'), run('clean-mac', 'FAILURE')]);
    expect(pr.failingCheckContexts).toEqual([]);
    expect(pr.checks).toBe('success');
  });
  it('still reads another failing check beside clean-mac', async () => {
    const pr = await prOf([run('gate', 'FAILURE'), run('clean-mac', 'FAILURE')]);
    expect(pr.failingCheckContexts).toEqual([{ name: 'gate', conclusion: 'FAILURE', state: null }]);
    expect(pr.checks).toBe('failure');
  });
});

describe('last push time (docketship#426)', () => {
  const read = async (committed: string | null | undefined) => {
    const f = fake([page({ prs: [{ number: 1, ...(committed === undefined ? {} : { committed }) }] })], alwaysFresh);
    return (await fetchRepoWork(REPO, null, gh(f.run))).work.prs[0];
  };

  it('asks for the head commit\'s committedDate', () => {
    expect(PR_GRAPH_QUERY).toContain('commits(last:1){nodes{commit{committedDate statusCheckRollup');
  });

  it('reads it as lastPushAt, and leaves the field absent when the node carries none', async () => {
    expect((await read('2026-12-01T09:30:00Z'))?.lastPushAt).toBe('2026-12-01T09:30:00Z');
    expect(await read(null)).not.toHaveProperty('lastPushAt');
    expect(await read(undefined)).not.toHaveProperty('lastPushAt');
  });
});

describe('review request time (reqts/reviewer-nudge-72h.md)', () => {
  const asked = (login: string, createdAt: string) => ({ __typename: 'ReviewRequestedEvent' as const, createdAt, requestedReviewer: { login } });
  const read = async (timeline: PrNode['timeline'], reviewers: PrNode['reviewers'] = [{ login: 'alice' }]) => {
    const f = fake([page({ prs: [{ number: 1, reviewers, ...(timeline === undefined ? {} : { timeline }) }] })], alwaysFresh);
    return (await fetchRepoWork(REPO, null, gh(f.run))).work.prs[0];
  };

  it('asks the timeline for review requests and ready-for-review events', () => {
    expect(PR_GRAPH_QUERY).toContain('timelineItems(last:20,itemTypes:[REVIEW_REQUESTED_EVENT,READY_FOR_REVIEW_EVENT])');
  });

  it('reads the newest request of a reviewer who is still requested', async () => {
    const pr = await read([asked('alice', '2026-06-01T12:00:00Z'), asked('bob', '2026-06-02T12:00:00Z'), asked('alice', '2026-06-03T12:00:00Z')]);
    expect(pr?.reviewRequestedAt).toBe('2026-06-03T12:00:00Z');
  });

  it('ignores a request whose reviewer is no longer requested', async () => {
    const pr = await read([asked('alice', '2026-06-01T12:00:00Z'), asked('bob', '2026-06-05T12:00:00Z')]);
    expect(pr?.reviewRequestedAt).toBe('2026-06-01T12:00:00Z');
  });

  it('falls back to the newest ready-for-review event when no request event matches', async () => {
    const pr = await read([{ __typename: 'ReadyForReviewEvent', createdAt: '2026-06-02T09:00:00Z' }, asked('bob', '2026-06-05T12:00:00Z')]);
    expect(pr?.reviewRequestedAt).toBe('2026-06-02T09:00:00Z');
  });

  it('leaves the field absent when the read has neither event, or no reviewer is requested', async () => {
    expect(await read([])).not.toHaveProperty('reviewRequestedAt');
    expect(await read(undefined)).not.toHaveProperty('reviewRequestedAt');
    expect(await read([asked('alice', '2026-06-01T12:00:00Z')], [])).not.toHaveProperty('reviewRequestedAt');
  });
});


// docketship#54: a promotion PR (develop into main) carries its commit headlines, which are the titles of the PRs merged into develop since the last release.
describe('a promotion PR (#54)', () => {
  const HEADLINES = 'feat(ui): a card drops empty regions (#47)\nfix(ui): keep BusyLabel buttons at exact height (#45)\n';
  const routed = (reads: string[][], answer: string | Error = HEADLINES): { f: Fake; run: Script } => {
    const f = fake([page({ prs: [{ number: 52, headRef: 'develop' }, { number: 53 }] })], alwaysFresh);
    const run: Script = async (args) => {
      if (args.some((a) => /\/pulls\/\d+\/commits/.test(a))) {
        reads.push([...args]);
        if (answer instanceof Error) throw answer;
        return answer;
      }
      return f.run(args);
    };
    return { f, run };
  };

  it('reads the commit headlines of the PR whose head is develop, and of no other PR', async () => {
    const reads: string[][] = [];
    const { run } = routed(reads);
    const held = await fetchRepoWork(REPO, null, gh(run));
    expect(held.work.prs.find((p) => p.number === 52)!.releasePrs).toEqual(['feat(ui): a card drops empty regions (#47)', 'fix(ui): keep BusyLabel buttons at exact height (#45)']);
    expect(held.work.prs.find((p) => p.number === 53)).not.toHaveProperty('releasePrs');
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain(`repos/${REPO}/pulls/52/commits?per_page=100`);
  });

  it('reads the commits once per head sha', async () => {
    const first: string[][] = [];
    const held = await fetchRepoWork(REPO, null, gh(routed(first).run));
    const again: string[][] = [];
    const next = await fetchRepoWork(REPO, held, gh(routed(again).run));
    expect(again).toEqual([]);
    expect(next.work.prs.find((p) => p.number === 52)!.releasePrs).toHaveLength(2);
  });

  it('leaves releasePrs off when the read fails, so the next poll tries again', async () => {
    const reads: string[][] = [];
    const held = await fetchRepoWork(REPO, null, gh(routed(reads, new Error('boom')).run));
    expect(held.work.prs.find((p) => p.number === 52)).not.toHaveProperty('releasePrs');
  });
});
