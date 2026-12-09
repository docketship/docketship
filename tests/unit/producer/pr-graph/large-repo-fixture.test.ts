// #1123, #3292: a synthetic large-repo fixture passes. `tests/fixtures/recordings/large-repo-pr-page.json` holds one
// page of a PR-work read with generated text in place of every title, body, login and path (see its `recordedWith`); the test materializes `repoSize`
// open PRs from the recorded nodes and reads them through the real `fetchRepoWork`, both as a paged read and through
// the resource-limit fallback to per-PR reads.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GhError } from '../../../../src/producer/issue-graph/fetch.js';
import { fakeGitHub, type FakeGitHub } from '../../../helpers/fakes/github.js';
import { isCommitsRead, NO_COMMITS_ANSWER } from '../../../helpers/fakes/pr-commits.js';
import { PR_PAGE_SIZE, fetchRepoWork } from '../../../../src/producer/pr-graph/fetch.js';

interface Recording {
  recordedWith: string;
  recordedAt: string;
  repo: string;
  repoSize: number;
  repository: {
    defaultBranchRef: { name: string } | null;
    develop: unknown;
    main: unknown;
    pullRequests: { nodes: Array<Record<string, unknown>> };
  };
}

const recording = JSON.parse(
  readFileSync(new URL('../../../fixtures/recordings/large-repo-pr-page.json', import.meta.url), 'utf8'),
) as Recording;

/** The recorded nodes cycled out to `repoSize` PRs, each with its own number, head oid and url. */
const materialized = (): Array<Record<string, unknown>> => {
  const recorded = recording.repository.pullRequests.nodes;
  return Array.from({ length: recording.repoSize }, (_, i) => {
    const node = structuredClone(recorded[i % recorded.length]!) as Record<string, unknown>;
    node.number = i + 1;
    node.headRefOid = `sha${i + 1}`;
    node.url = `https://github.com/${recording.repo}/pull/${i + 1}`;
    return node;
  });
};

const fresh = (seq: number): string => `HTTP/2.0 200 OK\r\nEtag: "e${seq}"\r\nContent-Type: application/json\r\n\r\n[]`;

/** A `gh` that serves the materialized nodes in pages of the requested `first`, keeping the recorded branch heads. */
function pagedRun(nodes: Array<Record<string, unknown>>): { gh: FakeGitHub; sizes: number[] } {
  let etagSeq = 0;
  const sizes: number[] = [];
  const branches = { defaultBranchRef: recording.repository.defaultBranchRef, develop: recording.repository.develop, main: recording.repository.main };
  const run = async (args: readonly string[]): Promise<string> => {
    if (args[1] === '-i') return fresh((etagSeq += 1));
    if (isCommitsRead(args)) return NO_COMMITS_ANSWER;
    if (args[1] !== 'graphql') throw new Error(`unrouted gh call: ${args.join(' ')}`);
    const size = Number(args.find((a) => a.startsWith('first='))?.slice('first='.length));
    sizes.push(size);
    const afterArg = args.find((a) => a.startsWith('after='));
    const start = afterArg === undefined ? 0 : Number(afterArg.slice('after='.length));
    const slice = nodes.slice(start, start + size);
    const hasNext = start + size < nodes.length;
    return JSON.stringify({
      data: { repository: { ...branches, pullRequests: { pageInfo: { hasNextPage: hasNext, endCursor: hasNext ? String(start + size) : null }, nodes: slice } } },
    });
  };
  return { gh: fakeGitHub({ run }), sizes };
}

/** A `gh` whose whole-repo pages all answer resource limits and whose per-PR batch (`p0:` queries) answers from `nodes`. */
function limitsThenBatchRun(nodes: Array<Record<string, unknown>>): { gh: FakeGitHub; batchCalls: number[][] } {
  let etagSeq = 0;
  const byNumber = new Map(nodes.map((n) => [n.number as number, n]));
  const batchCalls: number[][] = [];
  const run = async (args: readonly string[]): Promise<string> => {
    if (args[1] === '-i') return fresh((etagSeq += 1));
    if (args[1] !== 'graphql') throw new Error(`unrouted gh call: ${args.join(' ')}`);
    if (args.some((a) => a.startsWith('first='))) throw new GhError('gh: Resource limits for this query exceeded.', '');
    const numbers = args.filter((a) => /^n\d+=/.test(a)).map((a) => Number(a.slice(a.indexOf('=') + 1)));
    batchCalls.push(numbers);
    const data: Record<string, unknown> = {};
    numbers.forEach((number, i) => {
      data[`p${i}`] = { ...byNumber.get(number)!, state: 'OPEN' };
    });
    return JSON.stringify({ data: { repository: data } });
  };
  return { gh: fakeGitHub({ run }), batchCalls };
}

describe('a synthetic large-repo fixture (#1123)', () => {
  it('carries the shape the reader ships, at the scale of a large repo, and names no private repo, person or path', () => {
    expect(recording.repo).toBe('acme/app');
    expect(JSON.stringify(recording)).not.toMatch(/example-org|prediction|flux|example-owner|\/Users\//i);
    expect(recording.repoSize).toBe(211);
    expect(recording.repository.pullRequests.nodes.length).toBeGreaterThan(0);
  });

  it('reads every PR of the large repo in pages of at most PR_PAGE_SIZE', async () => {
    const nodes = materialized();
    const f = pagedRun(nodes);
    const held = await fetchRepoWork(recording.repo, null, f.gh);
    // Five queries for 211 PRs; each asks the full page size and GitHub answers the remainder short.
    expect(f.sizes).toEqual([50, 50, 50, 50, 50]);
    expect(f.sizes.every((s) => s <= PR_PAGE_SIZE)).toBe(true);
    expect(held.work.prs.map((p) => p.number)).toEqual(nodes.map((_, i) => i + 1));
    // The recorded shape survives the read: a truncated 234-file PR keeps its first 100 paths and its truncation mark.
    const heaviest = held.work.prs.find((p) => p.filesTruncated);
    expect(heaviest?.files).toHaveLength(100);
  });

  it('keeps the repo alive when every page size answers resource limits, re-reading the red and pending PRs by number', async () => {
    const nodes = materialized();
    const seed = pagedRun(nodes);
    const first = await fetchRepoWork(recording.repo, null, seed.gh);
    const f = limitsThenBatchRun(nodes);

    const next = await fetchRepoWork(recording.repo, first, f.gh);

    const red = nodes
      .map((n) => n.number as number)
      .filter((number) => first.work.prs.find((p) => p.number === number)?.checks !== 'success' && first.work.prs.find((p) => p.number === number)?.checks !== 'none');
    const perBatch = f.batchCalls.map((c) => c.length);
    expect(perBatch.length).toBeGreaterThan(0);
    expect(perBatch.every((n) => n <= 15)).toBe(true);
    expect(f.batchCalls.flat().sort((a, b) => a - b)).toEqual([...red].sort((a, b) => a - b));
    expect(next.work.prs).toHaveLength(recording.repoSize);
    expect(next.pullsEtag).toBe(first.pullsEtag);
  });
});
