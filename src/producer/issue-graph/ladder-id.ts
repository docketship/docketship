// lib/issue-graph/ladder-id.ts: a story's ladder id is `<epic prefix>-<issue number>` (GRAPH-8, claude-conductor (retired) ladder-id.md).
// Readers compute it; no title, story line or file stores it. The epic prefix is the one stored part.

import { parseFrontmatter } from '../picker/frontmatter.js';
import { classify, isEpic } from './classify.js';
import { issuesByNumber } from './issue-index.js';
import type { Graph } from './schema.js';

const PREFIX_OK = /^[A-Za-z0-9-]{1,10}$/;
const TAG_RE = /^(?:STORY|TASK):\s*/i;
/** Uppercase only, as ladder ids are: `Phase-2: rerun` is a title, not a stored id. */
const STORED_RE = /^([A-Z][A-Z0-9]*)-(\d+):\s*/;

type PrefixSource = 'known' | 'body' | 'children' | 'fallback';
export interface EpicPrefix {
  prefix: string;
  source: PrefixSource;
}
export interface StoredTitlePrefix {
  id: string;
  prefix: string;
  number: number;
  /** The title without the prefix, trimmed. */
  rest: string;
}

export const ladderIdFor = (prefix: string, issue: number): string => `${prefix}-${issue}`;

/** The only ladder-id title parser. Readers never take the id from it; it finds prefixes to strip (normalizer, I5, display) and feeds the legacy epic-prefix fallback. */
export function storedTitlePrefix(title: string): StoredTitlePrefix | null {
  const untagged = title.replace(TAG_RE, '');
  const m = STORED_RE.exec(untagged);
  if (!m?.[1] || !m[2]) return null;
  return { id: `${m[1]}-${m[2]}`, prefix: m[1], number: Number(m[2]), rest: untagged.slice(m[0].length).trim() };
}

/** The epic's prefix: the `known` map, else the body's YAML `id:` line, else the prefix every prefixed child title shares, else `E<number>`. */
export function epicPrefixOf(epic: { number: number; body: string }, childTitles: readonly string[], known?: ReadonlyMap<number, string>): EpicPrefix {
  const fromMap = known?.get(epic.number);
  if (fromMap !== undefined) return { prefix: fromMap, source: 'known' };
  const fromBody = parseFrontmatter(epic.body.trimStart()).id;
  if (fromBody !== undefined && PREFIX_OK.test(fromBody)) return { prefix: fromBody, source: 'body' };
  const shared = new Set(childTitles.flatMap((t) => storedTitlePrefix(t)?.prefix ?? []));
  const [only] = [...shared];
  if (shared.size === 1 && only !== undefined && PREFIX_OK.test(only)) return { prefix: only, source: 'children' };
  return { prefix: `E${epic.number}`, source: 'fallback' };
}

/** `epicPrefixOf` for an epic number in a graph: children are the issues whose parent is the epic. An epic outside the graph has no body and no children. */
export function graphEpicPrefix(graph: Graph, known?: ReadonlyMap<number, string>): (epic: number) => EpicPrefix {
  const memo = new Map<number, EpicPrefix>();
  // docketship#3327: one pass over the issues on the first call; a scan per epic read the whole list once for each epic.
  let titles: Map<number, string[]> | undefined;
  const titlesOf = (epic: number): string[] => {
    if (titles === undefined) {
      titles = new Map();
      for (const i of graph.issues) {
        if (!i.parent) continue;
        const held = titles.get(i.parent.number);
        if (held) held.push(i.title);
        else titles.set(i.parent.number, [i.title]);
      }
    }
    return titles.get(epic) ?? [];
  };
  return (number) => {
    const hit = memo.get(number);
    if (hit) return hit;
    const found = epicPrefixOf({ number, body: issuesByNumber(graph).get(number)?.body ?? '' }, titlesOf(number), known);
    memo.set(number, found);
    return found;
  };
}

/** Ladder id -> the issue numbers carrying it: the computed id (GRAPH-8), plus the `ABC-N:` a pre-GRAPH-8 title still stores. */
export function ladderIdIndex(graph: Graph, known?: ReadonlyMap<number, string>): Map<string, number[]> {
  const byLadderId = new Map<string, number[]>();
  const bind = (id: string, n: number): void => void byLadderId.set(id, [...new Set([...(byLadderId.get(id) ?? []), n])]);
  for (const c of classify(graph, {}, undefined, { known })) if (c.ladderId !== null && c.kind !== 'epic') bind(c.ladderId, c.number);
  for (const issue of graph.issues) {
    const stored = storedTitlePrefix(issue.title);
    if (stored) bind(stored.id, issue.number);
  }
  return byLadderId;
}

/** Epic issue number -> prefix from the text of EPICS.md and of each `epic-*.md`, only when EPICS.md tracks `repo` on github. Empty when `epicsText` is null (no EPICS.md). */
export function epicPrefixesFrom(epicsText: string | null, epicTexts: readonly string[], repo: string): Map<number, string> {
  const out = new Map<number, string>();
  if (epicsText === null) return out;
  if (parseFrontmatter(epicsText).tracker?.toLowerCase() !== `github ${repo}`.toLowerCase()) return out;
  for (const text of epicTexts) {
    const fm = parseFrontmatter(text);
    const issue = Number(fm.issue);
    if (fm.id !== undefined && Number.isInteger(issue) && issue > 0) out.set(issue, fm.id);
  }
  return out;
}

const CODE_SKIP = new Set([
  'a', 'an', 'the', 'of', 'for', 'to', 'and', 'or', 'in', 'on', 'at', 'by', 'with', 'from', 'into', 'as', 'is', 'are', 'it', 'its', 'one', 'every', 'each', 'any', 'only', 'no', 'not', 'epic',
  'reusable', 'github', 'component', 'new',
]);

/** The short codes an epic title offers, best first: each word that is not an article, preposition or generic term, uppercased and cut to 10 characters (`a reusable GitHub mirror component` gives `MIRROR`). */
export function epicCodeCandidates(title: string): string[] {
  const words = title.replace(TAG_RE, '').split(/[^A-Za-z0-9]+/).filter((w) => w.length >= 2 && !CODE_SKIP.has(w.toLowerCase()));
  return [...new Set(words.map((w) => w.slice(0, 10).toUpperCase()))];
}

/**
 * The short code of each epic in a graph (a row's chip): the stored prefix when the epic has one, else a code derived from its title. Epics go in number order, so a code two
 * titles derive the same stays with the lower number and the later epic takes its next word; an epic whose title offers none reads `E<number>`. This reader writes nothing; `epic-id-sync` (#1494) stores the code in the body of an epic in a repo the picker may write to.
 */
export function epicCodes(graph: Graph, known?: ReadonlyMap<number, string>): Map<number, string> {
  const prefixOf = graphEpicPrefix(graph, known);
  const epics = graph.issues.filter((i) => isEpic(i.labels)).sort((a, b) => a.number - b.number);
  const out = new Map<number, string>();
  const stored = epics.filter((e) => prefixOf(e.number).source !== 'fallback');
  for (const e of stored) out.set(e.number, prefixOf(e.number).prefix);
  const taken = new Set(out.values());
  for (const e of epics) {
    if (out.has(e.number)) continue;
    const code = epicCodeCandidates(e.title).find((c) => !taken.has(c)) ?? `E${e.number}`;
    taken.add(code);
    out.set(e.number, code);
  }
  return out;
}
