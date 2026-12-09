import { describe, expect, it } from 'vitest';
import { epicCodeCandidates, epicCodes, epicPrefixOf, epicPrefixesFrom, ladderIdFor, storedTitlePrefix } from '../../../../src/producer/issue-graph/ladder-id.js';
import type { Graph, GraphIssue } from '../../../../src/producer/issue-graph/schema.js';

describe('ladderIdFor', () => {
  it('joins the epic prefix and the issue number', () => {
    expect(ladderIdFor('FOOTPRINT', 99)).toBe('FOOTPRINT-99');
  });
});

describe('storedTitlePrefix', () => {
  it('parses a leading ABC-N: and returns the rest of the title trimmed', () => {
    expect(storedTitlePrefix('FOOTPRINT-5:  write the loop inventory ')).toEqual({ id: 'FOOTPRINT-5', prefix: 'FOOTPRINT', number: 5, rest: 'write the loop inventory' });
  });

  it('sees the prefix after a STORY: or TASK: tag', () => {
    expect(storedTitlePrefix('STORY: GRAPH-8: x')).toMatchObject({ id: 'GRAPH-8', rest: 'x' });
    expect(storedTitlePrefix('task: GRAPH-9: y')).toMatchObject({ id: 'GRAPH-9', rest: 'y' });
  });

  it('returns null for a title with no stored id', () => {
    expect(storedTitlePrefix('write the loop inventory')).toBeNull();
    expect(storedTitlePrefix('EPIC: claude-conductor')).toBeNull();
    expect(storedTitlePrefix('COMPASS: every thread')).toBeNull();
    expect(storedTitlePrefix('see GRAPH-8: later')).toBeNull();
    expect(storedTitlePrefix('Phase-2: rerun the import')).toBeNull();
  });
});

describe('epicPrefixOf', () => {
  const epic = { number: 94, body: 'prose only' };
  const yamlBody = (id: string): string => `\`\`\`yaml\nrung: epic\nid: ${id}\ntitle: t\n\`\`\`\n\n# Epic\n`;

  it('takes the known map first', () => {
    expect(epicPrefixOf({ number: 94, body: yamlBody('BODY') }, ['KIDS-1: a'], new Map([[94, 'FOOTPRINT']]))).toEqual({ prefix: 'FOOTPRINT', source: 'known' });
  });

  it('takes the body YAML id: line when the map has no entry', () => {
    expect(epicPrefixOf({ number: 124, body: yamlBody('COMPASS') }, ['KIDS-1: a'], new Map())).toEqual({ prefix: 'COMPASS', source: 'body' });
    expect(epicPrefixOf({ number: 124, body: yamlBody('COMPASS') }, [])).toEqual({ prefix: 'COMPASS', source: 'body' });
  });

  it('takes the one prefix every prefixed child title shares', () => {
    expect(epicPrefixOf(epic, ['TSMONO-2: a', 'TSMONO-3: b', 'plain title'])).toEqual({ prefix: 'TSMONO', source: 'children' });
  });

  it('falls back to E<number> when children disagree, none is prefixed, or the prefix is invalid', () => {
    expect(epicPrefixOf(epic, ['A-1: a', 'B-2: b'])).toEqual({ prefix: 'E94', source: 'fallback' });
    expect(epicPrefixOf(epic, ['plain'])).toEqual({ prefix: 'E94', source: 'fallback' });
    expect(epicPrefixOf(epic, ['TOOLONGPREFIX-1: a'])).toEqual({ prefix: 'E94', source: 'fallback' });
  });
});

describe('epicPrefixesFrom', () => {
  const epics = (tracker: string): string => `\`\`\`yaml\nrung: epics\ntracker: ${tracker}\n\`\`\`\n`;
  const epicFile = (id: string, issue: string): string => `\`\`\`yaml\nrung: epic\nid: ${id}\n${issue}\n\`\`\`\n`;

  it('maps each epic file issue number to its id when EPICS.md tracks the repo on github', () => {
    expect(epicPrefixesFrom(epics('github o/r'), [epicFile('CAP', 'issue: 114'), epicFile('X', 'status: done')], 'o/r')).toEqual(new Map([[114, 'CAP']]));
  });

  it('is empty for a different repo, a local tracker, or no EPICS.md', () => {
    expect(epicPrefixesFrom(epics('github other/repo'), [epicFile('CAP', 'issue: 114')], 'o/r').size).toBe(0);
    expect(epicPrefixesFrom(epics('local'), [epicFile('CAP', 'issue: 114')], 'o/r').size).toBe(0);
    expect(epicPrefixesFrom(null, [epicFile('CAP', 'issue: 114')], 'o/r').size).toBe(0);
  });
});

describe('epicCodeCandidates', () => {
  it('drops the tag, articles and generic words, and uppercases each remaining word', () => {
    expect(epicCodeCandidates('EPIC: a reusable GitHub mirror component, fed by webhooks and read without gh')[0]).toBe('MIRROR');
    expect(epicCodeCandidates('EPIC: a picker row shows the fields James reads')).toEqual(['PICKER', 'ROW', 'SHOWS', 'FIELDS', 'JAMES', 'READS']);
  });

  it('cuts a long word to the 10 characters a stored prefix may hold', () => {
    expect(epicCodeCandidates('EPIC: documentation of everything')[0]).toBe('DOCUMENTAT');
  });

  it('returns nothing for a title with no usable word', () => {
    expect(epicCodeCandidates('EPIC: a the of')).toEqual([]);
  });
});

describe('epicCodes', () => {
  const issue = (number: number, title: string, over: Partial<GraphIssue> = {}): GraphIssue => ({
    number, title, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/o/r/issues/${number}`, updatedAt: '2026-10-08T00:00:00Z',
    labels: ['epic'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...over,
  });
  const graph = (issues: GraphIssue[]): Graph => ({ repo: 'o/r', defaultBranch: 'develop', issues });

  it('derives the code of an epic with no id: line from its title', () => {
    const codes = epicCodes(graph([issue(1132, 'EPIC: a reusable GitHub mirror component, fed by webhooks')]));
    expect(codes.get(1132)).toBe('MIRROR');
  });

  it('keeps the code an epic stores in its body id: line', () => {
    const codes = epicCodes(graph([issue(7, 'EPIC: a picker that starts threads', { body: '```yaml\nid: START\n```\nBody.' })]));
    expect(codes.get(7)).toBe('START');
  });

  it('keeps a code the known map holds', () => {
    const codes = epicCodes(graph([issue(7, 'EPIC: a picker that starts threads')]), new Map([[7, 'PICKOWN']]));
    expect(codes.get(7)).toBe('PICKOWN');
  });

  it('gives a second epic with the same first word its next word, the lower number keeping the first', () => {
    const codes = epicCodes(graph([issue(20, 'EPIC: the picker offers launch buttons'), issue(10, 'EPIC: a picker row shows fields')]));
    expect(codes.get(10)).toBe('PICKER');
    expect(codes.get(20)).toBe('OFFERS');
  });

  it('falls back to E<number> when the title has no usable word', () => {
    expect(epicCodes(graph([issue(9, 'EPIC: a the')])).get(9)).toBe('E9');
  });

  it('holds no code for an issue that is not an epic', () => {
    expect(epicCodes(graph([issue(3, 'STORY: mirror', { labels: [] })])).has(3)).toBe(false);
  });
});
