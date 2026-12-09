import type { Graph, GraphIssue } from './schema.js';

const indexes = new WeakMap<readonly GraphIssue[], { length: number; byNumber: ReadonlyMap<number, GraphIssue> }>();

/**
 * docketship#3327: a graph's issues by number, the first issue holding a number as `find` returns it. Built once per issue list and held while the list lives, so a lookup per sub-issue, blocker ref
 * or epic costs one map read instead of a scan of every issue (the 2026-11-13 hub-resource profile spent about 1.7 s of 15 s in such scans). A list that grew since (`fetch.ts` pushes each page) is
 * indexed again.
 */
export function issuesByNumber(graph: Pick<Graph, 'issues'>): ReadonlyMap<number, GraphIssue> {
  const held = indexes.get(graph.issues);
  if (held !== undefined && held.length === graph.issues.length) return held.byNumber;
  const byNumber = new Map<number, GraphIssue>();
  for (const issue of graph.issues) if (!byNumber.has(issue.number)) byNumber.set(issue.number, issue);
  indexes.set(graph.issues, { length: graph.issues.length, byNumber });
  return byNumber;
}
