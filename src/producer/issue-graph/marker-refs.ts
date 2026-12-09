// docketship#129, #686: the issues a `blocked` marker's explicit `refs` name, and whether they still block.
// Pure: classify() reads graph.issues first and graph.markerRefs (filled by fetch.ts) for the rest.

import { storyMarkerOf } from '../common/status-comment.js';
import { issuesByNumber } from './issue-index.js';
import type { Graph } from './schema.js';

export interface MarkerRef {
  /** Lowercased `owner/repo#N`; the key of `Graph.markerRefs`. */
  key: string;
  /** Lowercased `owner/repo`. */
  repo: string;
  number: number;
  /** `#N` for the story's own repo, else `owner/repo#N` as written. */
  label: string;
  sameRepo: boolean;
  /** Some mention wrote `owner/repo#N`. Only an explicit ref reads "not found" when the lookup returns null. */
  explicit: boolean;
}

// `owner/repo#N` (no word, slash, dot, dash or `#` glued before it), or a bare `#N` (no word character or `#` glued before it, so `#25/#26` and `#25-#26` give two refs).
// The lookahead rejects `#12abc`.
const REF = /(?:(?<![\w/#.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)|(?<![\w#])#(\d+))(?!\w)/g;

/** The distinct issue refs in `reason`, in order of first mention. A bare `#N` names an issue in `repo`. */
export function extractMarkerRefs(reason: string, repo: string): MarkerRef[] {
  const seen = new Map<string, MarkerRef>();
  for (const m of reason.matchAll(REF)) {
    const number = Number.parseInt((m[2] ?? m[3])!, 10);
    const named = m[1];
    const own = named === undefined || named.toLowerCase() === repo.toLowerCase();
    const full = (own ? repo : named!).toLowerCase();
    const key = `${full}#${number}`;
    const earlier = seen.get(key);
    if (earlier) earlier.explicit ||= named !== undefined;
    else seen.set(key, { key, repo: full, number, label: own ? `#${number}` : `${named}#${number}`, sameRepo: own, explicit: named !== undefined });
  }
  return [...seen.values()];
}

/**
 * The issues a `blocked` marker names: its explicit `refs` (docketship#313) and nothing else.
 * An issue number in the free-text reason is text (docketship#686); a marker with no `refs` blocks on nothing and reads as held.
 * `refs` hold full `owner/repo#N` strings, so each reads as an explicit mention.
 */
export function blockerRefsOf(marker: { refs?: readonly string[] | undefined }, repo: string): MarkerRef[] {
  return marker.refs === undefined || marker.refs.length === 0 ? [] : extractMarkerRefs(marker.refs.join(' '), repo);
}

type RefState = 'OPEN' | 'CLOSED' | 'NOT_FOUND' | 'UNKNOWN';

function stateOf(ref: MarkerRef, graph: Graph): RefState {
  if (ref.sameRepo) {
    const issue = issuesByNumber(graph).get(ref.number);
    if (issue !== undefined) return issue.state;
  }
  const held = graph.markerRefs?.[ref.key];
  if (held === undefined) return 'UNKNOWN';
  // A bare #N that the lookup could not find (it may name a PR number in another repo, or a typo) keeps the marker blocking.
  if (held === null) return ref.explicit ? 'NOT_FOUND' : 'UNKNOWN';
  return held;
}

/**
 * The reconfirm reason for a blocked marker whose `refs` are all closed or not found, else null.
 * An open or unresolved ref keeps the marker blocking; a marker with no `refs` returns null. `refs` of the result lists the same-repo numbers named.
 */
export function closedMarkerBlockers(marker: { refs?: readonly string[] | undefined }, graph: Graph): { text: string; refs: number[] } | null {
  const refs = blockerRefsOf(marker, graph.repo);
  if (refs.length === 0) return null;
  const states = refs.map((r) => ({ ref: r, state: stateOf(r, graph) }));
  if (states.some((s) => s.state === 'OPEN' || s.state === 'UNKNOWN')) return null;
  const list = (which: RefState): string[] => states.filter((s) => s.state === which).map((s) => s.ref.label);
  const closed = list('CLOSED');
  const missing = list('NOT_FOUND');
  const parts: string[] = [];
  if (closed.length > 0) parts.push(`${closed.length > 1 ? 'blockers' : 'blocker'} ${closed.join(', ')} closed`);
  if (missing.length > 0) parts.push(`${missing.length > 1 ? 'blockers' : 'blocker'} ${missing.join(', ')} not found`);
  if (closed.length > 0) parts.push('reconfirm or clear the blocked marker');
  return { text: parts.join('; '), refs: refs.filter((r) => r.sameRepo).map((r) => r.number) };
}

/** The refs named by open issues' `blocked` markers that `graph.issues` cannot answer: cross-repo refs, and same-repo refs outside the 30-day window. */
export function unresolvedMarkerRefs(graph: Graph): MarkerRef[] {
  const wanted = new Map<string, MarkerRef>();
  for (const issue of graph.issues) {
    if (issue.state !== 'OPEN') continue;
    const marker = storyMarkerOf(issue.body, issue.comments);
    if (marker.kind !== 'valid' || marker.status !== 'blocked') continue;
    for (const ref of blockerRefsOf(marker, graph.repo)) {
      if (ref.sameRepo && issuesByNumber(graph).has(ref.number)) continue;
      wanted.set(ref.key, ref);
    }
  }
  return [...wanted.values()];
}
