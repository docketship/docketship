import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answeredEntries, classify, ladderFacts, parkedQuestions } from '../../../../src/producer/issue-graph/classify.js';
import { fetchGraphAsync } from '../../../../src/producer/issue-graph/fetch.js';
import { storedTitlePrefix } from '../../../../src/producer/issue-graph/ladder-id.js';
import type { Classified, Graph, GraphIssue, Overlay, Policy } from '../../../../src/producer/issue-graph/schema.js';
import { acceptedItemComment, reviewItemKey } from '../../../../src/core/review-items.js';
import { fakeGitHub } from '../../../helpers/fakes/github.js';

// docketship.page.json holds nodes recorded verbatim from `GRAPH_QUERY` on 2026-10-08:
// #102 (labelled epic) with its children #104/#105/#106, #10 (TEAM epic, labelled), #43 (blocked by the
// closed-completed #25, whose parent #6 is not in the page), #45 (blocked by the open #26 and #42, neither in the page),
// #74 (no parent). Tests that need another state edit a node with
// the helpers below and say so in the test name.
const fixturePage = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'fixtures', 'producer', 'issue-graph', 'docketship.page.json'), 'utf8');
const REPO = 'example-owner/docketship';
const POLICY: Policy = { repoRiskLow: false };

const verbatimGraph: Graph = (await fetchGraphAsync(REPO, fakeGitHub({ run: () => fixturePage }))).graph;
const recordedVerbatim = (): Graph => structuredClone(verbatimGraph);
// GRAPH-8: a stored `ABC-N:` title prefix is an I5 fix reason. The lane tests below care about other
// reasons, so `recorded()` is the page with those prefixes stripped; the ladder-id tests use the verbatim page.
// The docketship bodies also carry `after:` lines naming issues outside the page (an unresolved ref puts a story in
// fix), and #105's body names #104 the same way; `recorded()` drops those lines so the lane tests see the recorded graph links only.
const recorded = (): Graph => {
  const g = recordedVerbatim();
  for (const i of g.issues) {
    i.title = storedTitlePrefix(i.title)?.rest ?? i.title;
    i.body = i.body.replace(/^after:.*$/gm, '');
  }
  return g;
};

function edit(graph: Graph, n: number, change: (i: GraphIssue) => void): Graph {
  const copy: Graph = structuredClone(graph);
  const issue = copy.issues.find((i) => i.number === n);
  if (!issue) throw new Error(`fixture has no #${n}`);
  change(issue);
  return copy;
}
const label = (g: Graph, n: number, name: string): Graph => edit(g, n, (i) => void i.labels.push(name));
const withSpec = (g: Graph, n: number): Graph => edit(g, n, (i) => void (i.body += '\n\n## Done when\n- test: x\n'));
const unlabel = (g: Graph, n: number, name: string): Graph => edit(g, n, (i) => void (i.labels = i.labels.filter((l) => l !== name)));

function rows(graph: Graph, overlay: Overlay = {}, policy: Policy = POLICY, known?: ReadonlyMap<number, string>): Map<number, Classified> {
  return new Map(classify(graph, overlay, policy, { known }).map((c) => [c.number, c]));
}
const codes = (c: Classified | undefined): string[] => (c?.reasons ?? []).map((r) => r.code);

let next = 1000;
/** A minimal synthetic issue for cases the recorded data does not hold. */
function make(over: Partial<GraphIssue> & { number?: number } = {}): GraphIssue {
  const number = over.number ?? next++;
  return {
    number,
    title: `synthetic ${number}`,
    state: 'OPEN',
    stateReason: null,
    body: '## Done when\n- test: x\n',
    url: `https://github.com/o/r/issues/${number}`,
    updatedAt: '2026-10-02T00:00:00Z',
    labels: [],
    parent: null,
    blockedBy: { total: 0, nodes: [] },
    comments: [],
    prs: [],
    ...over,
  };
}
const epic = (number: number, extra: Partial<GraphIssue> = {}): GraphIssue => make({ number, title: `EPIC: e${number}`, labels: ['epic'], ...extra });

it('reads no reason from an after: line: only blocked_by links are dependencies (#954)', () => {
  const parent = { number: 102, state: 'OPEN' as const, labels: ['epic'] };
  const story = make({ number: 60, parent, labels: ['approved'], body: '## Done when\n- test: x\nafter: #61\n' });
  const blocker = make({ number: 61, parent });
  const g: Graph = { ...recorded(), issues: [...recorded().issues, blocker, story] };
  expect(codes(rows(g).get(60))).toEqual([]);
});
const under = (number: number, parent: GraphIssue, extra: Partial<GraphIssue> = {}): GraphIssue =>
  make({ number, parent: { number: parent.number, state: parent.state, labels: parent.labels }, labels: ['approved'], ...extra });
const graphOf = (...issues: GraphIssue[]): Graph => ({ repo: 'o/r', defaultBranch: 'develop', issues });

describe('classify on recorded fixtures', () => {
  it('puts #102 children in fix with "epic not labelled" (I2) while #102 lacks the epic label', () => {
    const r = rows(unlabel(recorded(), 102, 'epic'));
    for (const n of [104, 105, 106]) {
      const row = r.get(n)!;
      expect(row.lane).toBe('fix');
      expect(row.reasons[0]).toMatchObject({ code: 'epic-not-labelled', invariant: 'I2', refs: [102] });
      expect(row.reasons[0]!.text).toContain('epic not labelled');
    }
    expect(r.get(102)!.lane).toBe('fix');
    expect(r.get(102)!.reasons[0]).toMatchObject({ code: 'epic-not-labelled', invariant: 'I2' });
  });

  it('files #102 children under BRIEF once #102 carries the epic label', () => {
    const r = rows(recorded());
    expect(r.get(102)!.kind).toBe('epic');
    for (const n of [104, 105, 106]) {
      const row = r.get(n)!;
      expect(row.epic).toBe(102);
      expect(row.kind).toBe('story');
      expect(row.lane).not.toBe('fix');
    }
  });

  it('lands #43 in ready when its only blocker #25 is closed completed (#10 is labelled epic in the recording; #43 approved and given a Done when: edited)', () => {
    const g = withSpec(label(recorded(), 43, 'approved'), 43);
    const row = rows(g).get(43)!;
    expect(row.lane).toBe('ready');
    expect(row.reasons).toEqual([]);
  });

  it('lands #43 in fix "depends on dropped #25" when #25 is closed not_planned (edited)', () => {
    const g = edit(withSpec(label(recorded(), 43, 'approved'), 43), 43, (i) => {
      i.blockedBy.nodes[0]!.stateReason = 'NOT_PLANNED';
    });
    const row = rows(g).get(43)!;
    expect(row.lane).toBe('fix');
    expect(row.reasons[0]).toMatchObject({ code: 'dropped-blocker', refs: [25] });
    expect(row.reasons[0]!.text).toBe('depends on dropped #25');
  });

  it('lands #45 in waiting while #26 and #42, its open blockers, are open and absent from the page (#45 approved: edited)', () => {
    const g = label(recorded(), 45, 'approved');
    const row = rows(g).get(45)!;
    expect(row.lane).toBe('waiting');
    expect(row.reasons.map((r) => [r.code, r.refs])).toEqual([
      ['blocked', [26]],
      ['blocked', [42]],
    ]);
  });

  it('lands #74, which has no parent, in fix with reason "no epic" (I1)', () => {
    const row = rows(recorded()).get(74)!;
    expect(row.lane).toBe('fix');
    expect(row.epic).toBeNull();
    expect(row.reasons[0]).toMatchObject({ code: 'no-epic', invariant: 'I1', text: 'no epic' });
  });

  it('keeps lane running for a thread-bound #43 with a lint hit and lists both reasons (edited)', () => {
    const g = withSpec(label(recorded(), 43, 'approved'), 43);
    const row = rows(g, { threads: new Set([43]), lint: new Map([[43, ['Done when has no tag']]]) }).get(43)!;
    expect(row.lane).toBe('running');
    expect(row.reasons.map((r) => r.code)).toEqual(['thread-running', 'lint']);
    expect(row.reasons[1]!.text).toContain('Done when has no tag');
  });

  it('returns a row for every issue in the graph, open and closed', () => {
    const r = rows(recorded());
    expect([...r.keys()].sort((a, b) => a - b)).toEqual([10, 25, 43, 45, 74, 102, 104, 105, 106]);
    expect(r.get(25)!.lane).toBe('done');
  });
});

describe('classify lanes on synthetic graphs', () => {
  const E = epic(1);

  it('ready: approved, no blockers, Done when present', () => {
    expect(rows(graphOf(E, under(2, E))).get(2)!.lane).toBe('ready');
  });

  it('approve: no approved label, epic without auto-approve, repo not low risk', () => {
    const r = rows(graphOf(E, under(2, E, { labels: [] })));
    expect(r.get(2)!.lane).toBe('approve');
    expect(codes(r.get(2))).toEqual(['not-approved']);
  });

  it('a story labelled agent-in-progress without approved is not in the approve lane (#723)', () => {
    expect(rows(graphOf(E, under(2, E, { labels: ['agent-in-progress'] }))).get(2)!.lane).not.toBe('approve');
  });

  it('auto-approve on the epic or repo risk low replaces the approved label', () => {
    expect(rows(graphOf(epic(1, { labels: ['epic', 'auto-approve'] }), under(2, epic(1), { labels: [] }))).get(2)!.lane).not.toBe('approve');
    expect(rows(graphOf(E, under(2, E, { labels: [] })), {}, { repoRiskLow: true }).get(2)!.lane).not.toBe('approve');
  });

  it('held: label on-hold', () => {
    const r = rows(graphOf(E, under(2, E, { labels: ['approved', 'on-hold'] })));
    expect(r.get(2)!.lane).toBe('held');
    expect(codes(r.get(2))).toEqual(['on-hold']);
  });

  it('review: label needs-review; an overlay mergeReady PR also qualifies', () => {
    expect(rows(graphOf(E, under(2, E, { labels: ['needs-review'] }))).get(2)!.lane).toBe('review');
    const r = rows(graphOf(E, under(2, E)), { mergeReady: new Set([2]) });
    expect(r.get(2)!.lane).toBe('review');
    expect(codes(r.get(2))).toEqual(['pr-ready-to-merge']);
  });

  it('PICKER-65: review: a needs-review marker; the old draft and proposed markers stay in answer', () => {
    const marked = (status: string) => rows(graphOf(E, under(2, E, { body: `## Done when\n- test: x\n<!-- conductor: {"status":"${status}"} -->` }))).get(2);
    expect(marked('needs-review')!.lane).toBe('review');
    expect(codes(marked('needs-review'))).toEqual(['marker-needs-review']);
    expect(marked('draft')!.lane).toBe('answer');
    expect(marked('proposed')!.lane).toBe('answer');
  });

  it('ALIVE-1: an open PR with Closes #N and no live bound thread lands in review, noted "PR #9, no thread"', () => {
    const r = rows(graphOf(E, under(2, E, { prs: [{ number: 9, state: 'OPEN', baseRefName: 'develop', body: '' }] })));
    expect(r.get(2)!.lane).toBe('review');
    expect(r.get(2)!.reasons).toEqual([expect.objectContaining({ code: 'pr-open', text: 'PR #9, no thread', refs: [9] })]);
  });

  it('ALIVE-1: an open PR with a live bound thread stays in running', () => {
    const r = rows(graphOf(E, under(2, E, { prs: [{ number: 9, state: 'OPEN', baseRefName: 'develop', body: '' }] })), { threads: new Set([2]) });
    expect(r.get(2)!.lane).toBe('running');
    expect(codes(r.get(2))).toEqual(['thread-running', 'pr-open']);
  });

  it('answer: newest **Parked:** comment with no later non-Claude comment; a later plain comment answers it', () => {
    const parked = '**Parked:** which option?';
    expect(rows(graphOf(E, under(2, E, { comments: ['hello', parked] }))).get(2)!.lane).toBe('answer');
    expect(rows(graphOf(E, under(2, E, { comments: [parked, '**Log:** progress'] }))).get(2)!.lane).toBe('answer');
    expect(rows(graphOf(E, under(2, E, { comments: [parked, 'use option A'] }))).get(2)!.lane).toBe('ready');
  });

  // docketship#17 / #408: only a top-level `## Parked` bullet is a question, and an indented `Answer` child answers it.
  describe('## Parked bullets in the body', () => {
    const withParked = (parked: string) => under(2, E, { body: `## Done when\n- test: x\n\n## Parked\n\n${parked}` });
    const E = epic(1);

    it('an unanswered top-level bullet is a question and puts the story in answer', () => {
      const issue = withParked('- Which backoff, fixed or jittered?\n- Keep the old flag?\n');
      expect(rows(graphOf(E, issue)).get(2)!.lane).toBe('answer');
      expect(parkedQuestions(issue)).toEqual(['Which backoff, fixed or jittered?', 'Keep the old flag?']);
    });

    it('a bullet with a nested Answer reply is answered, so the story is not in answer', () => {
      const issue = withParked('- Which backoff, fixed or jittered?\n  - Answer (James, 2026-10-08): jittered.\n- Keep the old flag?\n  - **Answer:** drop it.\n');
      expect(parkedQuestions(issue)).toBeNull();
      const row = rows(graphOf(E, issue)).get(2)!;
      expect(row.lane).toBe('ready');
      expect(codes(row)).not.toContain('parked-question');
    });

    it('an answered bullet drops out, a nested note is not a question, and the unanswered bullet stays a question', () => {
      const issue = withParked('- Which backoff, fixed or jittered?\n  - answer: jittered\n- Keep the old flag?\n  - Context: three callers still read it.\n');
      expect(parkedQuestions(issue)).toEqual(['Keep the old flag?']);
      expect(rows(graphOf(E, issue)).get(2)!.lane).toBe('answer');
    });

    // docketship#3575: prediction#885's bullet opens `James-only: james-done-when`, so the card's question read as that class tag.
    it('a bullet whose first line is an owner-only class tag is asked by its first nested line, not by the tag', () => {
      const issue = withParked('- James-only: james-done-when\n  - Which of the nine legacy Product IDs are live?\n  - Context: the blank sheet is docs/tmp/sheet.md.\n  - Claude recommends: fill the sheet.\n');
      expect(parkedQuestions(issue)).toEqual(['Which of the nine legacy Product IDs are live?']);
    });

    it('an Owner-only tag bullet with a nested Answer reply is answered, and one with no nested line keeps the tag as its text', () => {
      expect(parkedQuestions(withParked('- Owner-only: spend\n  - Pay for the plan?\n  - Answer (James, 2026-11-14): yes.\n'))).toBeNull();
      expect(parkedQuestions(withParked('- Owner-only: spend\n'))).toEqual(['Owner-only: spend']);
    });

    it('a ## Parked section with no bullets (None.) is not parked (docketship#258)', () => {
      const issue = withParked('None.\n');
      expect(parkedQuestions(issue)).toBeNull();
      expect(rows(graphOf(E, issue)).get(2)!.lane).toBe('ready');
    });

    it('a lone bullet saying None is not parked (docketship#834)', () => {
      for (const none of ['- None; no open questions remain.\n', '- None.\n', '- None\n']) {
        const issue = withParked(none);
        expect(parkedQuestions(issue)).toBeNull();
        expect(codes(rows(graphOf(E, issue)).get(2)!)).not.toContain('parked-question');
      }
    });

    it('a bullet that only starts with the word None is still a question (docketship#834)', () => {
      const issue = withParked('- None of the options fit; James picks the SKU.\n');
      expect(parkedQuestions(issue)).toEqual(['None of the options fit; James picks the SKU.']);
      expect(codes(rows(graphOf(E, issue)).get(2)!)).toContain('parked-question');
    });
  });

  it('draft: no ## Done when section, or a lint hit', () => {
    expect(rows(graphOf(E, under(2, E, { body: 'just prose' }))).get(2)!.lane).toBe('draft');
    expect(rows(graphOf(E, under(2, E)), { lint: new Map([[2, ['bad']]]) }).get(2)!.lane).toBe('draft');
  });

  it('done: closed issues, with no reasons', () => {
    const r = rows(graphOf(E, under(2, E, { state: 'CLOSED', stateReason: 'COMPLETED' })));
    expect(r.get(2)!.lane).toBe('done');
    expect(r.get(2)!.reasons).toEqual([]);
  });

  it('a cross-repo blocker counts by its own state', () => {
    const blocker = { number: 7, state: 'OPEN' as const, stateReason: null, repository: { nameWithOwner: 'o/other' } };
    const r = rows(graphOf(E, under(2, E, { blockedBy: { total: 1, nodes: [blocker] } })));
    expect(r.get(2)!.lane).toBe('waiting');
  });
});

describe('classify invariants', () => {
  const E = epic(1);

  it('I2: a title starting EPIC: or a body with rung: epic needs the label', () => {
    const byTitle = make({ number: 5, title: 'EPIC: x' });
    const byBody = make({ number: 6, body: '```yaml\nrung: epic\n```' });
    const r = rows(graphOf(byTitle, byBody));
    expect(r.get(5)!.reasons[0]).toMatchObject({ invariant: 'I2' });
    expect(r.get(6)!.reasons[0]).toMatchObject({ invariant: 'I2' });
  });

  it('I3: an epic under a story, and a task under a task, both fail', () => {
    const story = under(2, E);
    const nestedEpic = epic(3, { parent: { number: 2, state: 'OPEN', labels: [] } });
    const task = under(4, story);
    const subtask = under(5, task);
    const r = rows(graphOf(E, story, nestedEpic, task, subtask));
    expect(r.get(3)!.reasons[0]).toMatchObject({ code: 'epic-nesting', invariant: 'I3' });
    expect(r.get(4)!.kind).toBe('task');
    expect(r.get(4)!.lane).not.toBe('fix');
    expect(r.get(5)!.reasons[0]).toMatchObject({ code: 'epic-nesting', invariant: 'I3' });
  });

  it('I4: open children of a closed epic fail; the closed epic is done', () => {
    const closed = epic(1, { state: 'CLOSED', stateReason: 'COMPLETED' });
    const r = rows(graphOf(closed, under(2, closed)));
    expect(r.get(1)!.lane).toBe('done');
    expect(r.get(2)!.reasons[0]).toMatchObject({ code: 'closed-epic-open-children', invariant: 'I4', refs: [1] });
  });

  it('I5: an open issue whose title stores a ladder id gets stored-ladder-id naming the computed id, and keeps its lane', () => {
    const r = rows(graphOf(E, under(2, E, { title: 'GRAPH-8: a' }), under(3, E, { title: 'a' })), {}, POLICY, new Map([[1, 'GRAPH']]));
    expect(r.get(2)!.lane).toBe(r.get(3)!.lane);
    expect(r.get(2)!.reasons.find((x) => x.code === 'stored-ladder-id')).toMatchObject({ invariant: 'I5', text: 'title stores GRAPH-8; the ladder id is GRAPH-2' });
  });

  it('I5: no reason when the title prefix is not the epic prefix, or there is no epic', () => {
    const r = rows(graphOf(E, under(2, E, { title: 'UTF-8: handle BOM' }), make({ number: 7, title: 'GRAPH-8: a' })), {}, POLICY, new Map([[1, 'GRAPH']]));
    expect(codes(r.get(2))).toEqual([]);
    expect(r.get(2)!.ladderId).toBe('GRAPH-2');
    expect(codes(r.get(7))).not.toContain('stored-ladder-id');
  });

  it('I5: two issues sharing a title prefix get no duplicate reason, and a closed issue gets none', () => {
    const r = rows(graphOf(E, under(2, E, { title: 'DUP-1: a' }), under(3, E, { title: 'DUP-1: b', state: 'CLOSED', stateReason: 'COMPLETED' })), {}, POLICY, new Map([[1, 'DUP']]));
    expect(codes(r.get(2))).toEqual(['stored-ladder-id']);
    expect(r.get(3)!.reasons).toEqual([]);
  });

  it('I6: a blocked_by cycle fails every issue on it, and nothing off it', () => {
    const edge = (n: number) => ({ total: 1, nodes: [{ number: n, state: 'OPEN' as const, stateReason: null, repository: { nameWithOwner: 'o/r' } }] });
    const a = under(2, E, { blockedBy: edge(3) });
    const b = under(3, E, { blockedBy: edge(2) });
    const c = under(4, E, { blockedBy: edge(2) });
    const r = rows(graphOf(E, a, b, c));
    expect(r.get(2)!.reasons[0]).toMatchObject({ code: 'blocked-by-cycle', invariant: 'I6' });
    expect(r.get(3)!.lane).toBe('fix');
    expect(r.get(4)!.lane).toBe('waiting');
  });

  it('I7: a merged PR into the default branch that left the issue open fails; a merge into another branch does not', () => {
    const merged = (base: string) => [{ number: 9, state: 'MERGED' as const, baseRefName: base, body: '' }];
    expect(rows(graphOf(E, under(2, E, { prs: merged('develop') }))).get(2)!.reasons[0]).toMatchObject({ code: 'merged-pr-left-open', invariant: 'I7' });
    expect(rows(graphOf(E, under(2, E, { prs: merged('feature/x') }))).get(2)!.lane).toBe('ready');
  });

  it('a blocker count above the nodes read is a fix reason, not silent truncation (D12)', () => {
    const r = rows(graphOf(E, under(2, E, { blockedBy: { total: 60, nodes: [] } })));
    expect(r.get(2)!.lane).toBe('fix');
    expect(r.get(2)!.reasons[0]).toMatchObject({ code: 'blocker-overflow' });
    expect(r.get(2)!.reasons[0]!.text).toContain('60');
  });

  it('#949: a journey: item naming a feature that is not in the map fails with unknown-journey; a mapped feature and an absent map do not', () => {
    const body = '## Done when\n\n- `journey:` `no-such-feature/rows`\n- `journey:` `work-graph/rows`\n';
    const graph = graphOf(E, under(2, E, { body }));
    const known = rows(graph, { knownFeatures: new Set(['work-graph']) }).get(2)!;
    expect(known.lane).toBe('fix');
    expect(known.reasons[0]).toMatchObject({ code: 'unknown-journey', text: 'journey: names no-such-feature/rows, a feature that is not in the feature map' });
    expect(rows(graph, { knownFeatures: new Set(['work-graph', 'no-such-feature']) }).get(2)!.lane).not.toBe('fix');
    expect(rows(graph).get(2)!.lane).not.toBe('fix');
  });

  it('#4779: a journey: bullet with text after the ref fails with a reason that quotes the line, with no feature map', () => {
    const ticked = "- `journey:` `liquid-to-liquid/reload` loads `/app/l2l` twice in one browser and the predictor page still renders.";
    const plain = '- journey: work-graph/rows after a reload';
    const r = rows(graphOf(E, under(2, E, { body: `## Done when\n\n${ticked}\n${plain}\n` }))).get(2)!;
    expect(r.lane).toBe('fix');
    expect(r.reasons.filter((x) => x.code === 'unknown-journey').map((x) => x.text)).toEqual(
      [ticked, plain].map((line) => `journey: line cannot run; it holds only <feature>/<name>, and notes go on an indented line below it: ${line}`),
    );
  });

  it('#4779: a backticked journey: item that names no ref fails, since done-check reads it and cannot run it', () => {
    const r = rows(graphOf(E, under(2, E, { body: '## Done when\n\n- `journey:` the page loads twice\n' }))).get(2)!;
    expect(codes(r)).toContain('unknown-journey');
  });

  it('#4779: a ref alone with its note below, plain journey: prose, and a line outside Done when give no reason', () => {
    const body = '## Done when\n\n- `journey:` `work-graph/rows`\n  Loads the page twice.\n- journey: the owner walks through it\n\n## Notes\n\n- `journey:` `work-graph/rows` was slow\n';
    expect(codes(rows(graphOf(E, under(2, E, { body }))).get(2))).not.toContain('unknown-journey');
  });

  it('a fix issue still lists its non-fix reasons after the invariant', () => {
    const r = rows(graphOf(make({ number: 2, labels: [] })));
    expect(r.get(2)!.lane).toBe('fix');
    expect(codes(r.get(2))).toEqual(['no-epic', 'not-approved']);
  });
});

describe('classify ladderId (GRAPH-8)', () => {
  const E94 = epic(94);
  const known = new Map([[94, 'FOOTPRINT']]);

  it('computes FOOTPRINT-99 for story #99 from the known epic prefix, not from its title', () => {
    const r = rows(graphOf(E94, under(99, E94, { title: 'write the loop inventory' })), {}, POLICY, known);
    expect(r.get(99)!.ladderId).toBe('FOOTPRINT-99');
    expect(r.get(94)!.ladderId).toBe('FOOTPRINT');
  });

  it('keeps FOOTPRINT-99 for a story titled FOOTPRINT-5: and adds a stored-ladder-id reason', () => {
    const r = rows(graphOf(E94, under(99, E94, { title: 'FOOTPRINT-5: write the loop inventory' })), {}, POLICY, known);
    expect(r.get(99)!.ladderId).toBe('FOOTPRINT-99');
    expect(r.get(99)!.reasons.map((x) => x.text)).toContain('title stores FOOTPRINT-5; the ladder id is FOOTPRINT-99');
  });

  it('a stored ladder id is a reason but does not move the lane: a running story stays running', () => {
    const plain = rows(graphOf(E94, under(99, E94, { title: 'write the loop inventory' })), { threads: new Set([99]) }, POLICY, known);
    const prefixed = rows(graphOf(E94, under(99, E94, { title: 'FOOTPRINT-5: write the loop inventory' })), { threads: new Set([99]) }, POLICY, known);
    expect(plain.get(99)!.lane).toBe('running');
    expect(prefixed.get(99)!.lane).toBe('running');
    expect(prefixed.get(99)!.reasons.map((x) => x.code)).toEqual([...plain.get(99)!.reasons.map((x) => x.code), 'stored-ladder-id']);
  });

  it('reads the prefix from the epic body id: line when no map is given', () => {
    const withId = epic(94, { body: '```yaml\nrung: epic\nid: BODYID\n```\n' });
    const r = rows(graphOf(withId, under(99, withId, { title: 'plain' })));
    expect(r.get(99)!.ladderId).toBe('BODYID-99');
  });

  it('is E<number>-based with no map, body id or prefixed children, and null with no epic', () => {
    const r = rows(graphOf(E94, under(99, E94), make({ number: 7 })));
    expect(r.get(99)!.ladderId).toBe('E94-99');
    expect(r.get(7)!.ladderId).toBeNull();
  });

  it('computes the verbatim #104 as BRIEF-104 from #102 body id, though its title says BRIEF-2', () => {
    const r = rows(recordedVerbatim());
    expect(r.get(104)!.ladderId).toBe('BRIEF-104');
    expect(r.get(104)!.reasons.map((x) => x.text)).toContain('title stores BRIEF-2; the ladder id is BRIEF-104');
  });
});

describe('reviewItems and reviewScreenshotUrl (PICKER-35)', () => {
  const E = epic(1);
  const bodyWithJames = ['## Done when', '- James: checks the dashboard renders in `src/page/Dashboard.tsx`', '- James: confirms the colors by eye'].join(
    '\n',
  );
  const mergedPr = (body: string) => [{ number: 9, state: 'MERGED' as const, baseRefName: 'develop', body }];

  it('is empty with no merged PR, even when the body carries James: Done-when items', () => {
    const r = rows(graphOf(E, under(2, E, { body: bodyWithJames, prs: [] })));
    expect(r.get(2)!.reviewItems).toEqual([]);
  });

  it('surfaces every unaccepted owner: Done-when item once a PR has merged into the default branch', () => {
    const r = rows(graphOf(E, under(2, E, { body: bodyWithJames, prs: mergedPr('') })));
    expect(r.get(2)!.reviewItems).toEqual([
      { text: 'checks the dashboard renders in `src/page/Dashboard.tsx`', referencePath: 'src/page/Dashboard.tsx' },
      { text: 'confirms the colors by eye', referencePath: null },
    ]);
  });

  it('drops an item once its accepted marker is already on the issue body', () => {
    const accepted = `${bodyWithJames}\n<!-- conductor-review-item:${reviewItemKey('confirms the colors by eye')} accepted -->\n`;
    const r = rows(graphOf(E, under(2, E, { body: accepted, prs: mergedPr('') })));
    expect(r.get(2)!.reviewItems).toEqual([
      { text: 'checks the dashboard renders in `src/page/Dashboard.tsx`', referencePath: 'src/page/Dashboard.tsx' },
    ]);
  });

  it('drops an item once an issue comment carries its accepted marker (#903)', () => {
    const comment = acceptedItemComment('confirms the colors by eye');
    const r = rows(graphOf(E, under(2, E, { body: bodyWithJames, comments: ['unrelated', comment], prs: mergedPr('') })));
    expect(r.get(2)!.reviewItems).toEqual([
      { text: 'checks the dashboard renders in `src/page/Dashboard.tsx`', referencePath: 'src/page/Dashboard.tsx' },
    ]);
  });

  it('reads the last markdown image in the merged PR body as reviewScreenshotUrl', () => {
    const prBody = '![before](https://img.example/before.png)\ntext between\n![after](https://img.example/after.png)';
    const r = rows(graphOf(E, under(2, E, { body: bodyWithJames, prs: mergedPr(prBody) })));
    expect(r.get(2)!.reviewScreenshotUrl).toBe('https://img.example/after.png');
  });

  it('is null with no image in the merged PR body, or with no merged PR at all', () => {
    const noImage = rows(graphOf(E, under(2, E, { body: bodyWithJames, prs: mergedPr('no images here') })));
    expect(noImage.get(2)!.reviewScreenshotUrl).toBeNull();
    const noPr = rows(graphOf(E, under(3, E, { body: bodyWithJames, prs: [] })));
    expect(noPr.get(3)!.reviewScreenshotUrl).toBeNull();
  });
});

// docketship#129, #686: a `blocked` marker blocks on its explicit `refs`; issue numbers in its reason are text.
describe('blocked marker that names issues (docketship#129, #686)', () => {
  const E = epic(1);
  const marker = (reason: string, refs: string[]): string => `## Done when\n- test: x\n\n<!-- conductor: ${JSON.stringify({ status: 'blocked', reason, ...(refs.length > 0 ? { refs } : {}) })} -->\n`;
  const blocked = (reason: string, refs: string[], others: GraphIssue[], markerRefs?: Graph['markerRefs']): Classified => {
    const g = graphOf(E, under(2, E, { body: marker(reason, refs) }), ...others);
    if (markerRefs) g.markerRefs = markerRefs;
    return rows(g).get(2)!;
  };
  const closed = (n: number): GraphIssue => make({ number: n, state: 'CLOSED' });

  it('goes to the answer lane with the closed-blocker reason when the one ref is closed', () => {
    const row = blocked('INBOX-6 (#25) is open', ['o/r#25'], [closed(25)]);
    expect(row.lane).toBe('answer');
    expect(row.reasons[0]).toMatchObject({ code: 'marker-blocker-closed', text: 'blocker #25 closed; reconfirm or clear the blocked marker', refs: [25] });
    expect(codes(row)).not.toContain('marker-blocked');
  });

  it('stays blocked while the ref is open', () => {
    const row = blocked('INBOX-6 (#25) is open', ['o/r#25'], [make({ number: 25 })]);
    expect(row.lane).toBe('waiting');
    expect(row.reasons[0]).toMatchObject({ code: 'marker-blocked', text: 'INBOX-6 (#25) is open' });
  });

  it('resolves an owner/repo#N ref from markerRefs: closed is needs-input, null is not found, OPEN stays blocked', () => {
    const closedRow = blocked('waiting on a/b#3', ['a/b#3'], [], { 'a/b#3': 'CLOSED' });
    expect(closedRow.lane).toBe('answer');
    expect(closedRow.reasons[0]!.text).toBe('blocker a/b#3 closed; reconfirm or clear the blocked marker');
    const missing = blocked('waiting on a/b#3', ['a/b#3'], [], { 'a/b#3': null });
    expect(missing.lane).toBe('answer');
    expect(missing.reasons[0]).toMatchObject({ code: 'marker-blocker-closed', text: 'blocker a/b#3 not found' });
    expect(blocked('waiting on a/b#3', ['a/b#3'], [], { 'a/b#3': 'OPEN' }).lane).toBe('waiting');
  });

  it('stays blocked when a cross-repo ref was never resolved', () => {
    expect(blocked('waiting on a/b#3', ['a/b#3'], []).lane).toBe('waiting');
  });

  it('resolves a same-repo ref missing from the issues through markerRefs', () => {
    expect(blocked('after #77', ['o/r#77'], [], { 'o/r#77': 'CLOSED' }).lane).toBe('answer');
  });

  it('stays blocked while any of several refs is open, and lists every closed one when none is', () => {
    expect(blocked('#25 and #26', ['o/r#25', 'o/r#26'], [closed(25), make({ number: 26 })]).lane).toBe('waiting');
    expect(blocked('#25, #26 and a/b#3', ['o/r#25', 'o/r#26', 'a/b#3'], [closed(25), closed(26)], { 'a/b#3': 'OPEN' }).lane).toBe('waiting');
    const row = blocked('#25 and #26', ['o/r#25', 'o/r#26'], [closed(25), closed(26)]);
    expect(row.lane).toBe('answer');
    expect(row.reasons[0]).toMatchObject({ text: 'blockers #25, #26 closed; reconfirm or clear the blocked marker', refs: [25, 26] });
  });

  it('stays blocked, as before, when the marker has no refs and the reason names no issue', () => {
    const row = blocked('waiting on the vendor', [], []);
    expect(row.lane).toBe('waiting');
    expect(row.reasons[0]).toMatchObject({ code: 'marker-blocked', text: 'waiting on the vendor' });
  });

  it('(#686) reads an issue number in the reason as text when refs is empty: an open #25 does not change the reason', () => {
    const row = blocked('the #25 relay fixed (secret re-set)', [], [make({ number: 25 })]);
    expect(row.lane).toBe('waiting');
    expect(row.reasons[0]).toMatchObject({ code: 'marker-blocked', text: 'the #25 relay fixed (secret re-set)' });
  });

  it('(#686) does not ask for a reconfirm when the reason names only closed issues and refs is empty', () => {
    const row = blocked('INBOX-6 (#25) is open', [], [closed(25)]);
    expect(codes(row)).not.toContain('marker-blocker-closed');
    expect(row.reasons[0]).toMatchObject({ code: 'marker-blocked', text: 'INBOX-6 (#25) is open' });
  });

  it('(#686) blocks on refs only: a closed ref in refs wins over an open number in the reason', () => {
    const row = blocked('waiting on #26', ['o/r#25'], [closed(25), make({ number: 26 })]);
    expect(row.lane).toBe('answer');
    expect(row.reasons[0]).toMatchObject({ code: 'marker-blocker-closed', refs: [25] });
  });

  it('keeps a bare ref blocked when its markerRefs entry is null: only an explicit owner/repo#N is "not found"', () => {
    const t3code = 'pingdotgg/t3code#8246 is OPEN ... before a build carries #8246 breaks Open.';
    expect(blocked(t3code, ['pingdotgg/t3code#8246'], [], { 'pingdotgg/t3code#8246': 'OPEN', 'o/r#8246': null }).lane).toBe('waiting');
    expect(blocked('after o/r#77', ['o/r#77'], [], { 'o/r#77': null }).reasons[0]).toMatchObject({ code: 'marker-blocker-closed', text: 'blocker #77 not found' });
  });

  it('keeps #4 and acme/widgets#4 blocked while own #4 is open, even with acme/widgets#4 closed', () => {
    expect(blocked('#4 and acme/widgets#4', ['o/r#4', 'acme/widgets#4'], [make({ number: 4 })], { 'acme/widgets#4': 'CLOSED' }).lane).toBe('waiting');
  });

  it('puts a story with a blocker GitHub counts and does not list in the waiting lane (#4829)', () => {
    const row = rows(graphOf(E, under(2, E, { blockedBy: { total: 0, nodes: [], unlisted: 1 } }))).get(2)!;
    expect(row.lane).toBe('waiting');
    expect(row.reasons).toContainEqual({ code: 'blocked', text: 'blocked by an issue GitHub does not list' });
  });

  it('lets the waiting lane win over a stale marker when an open blockedBy link holds', () => {
    const row = rows(graphOf(E, make({ number: 30 }), under(2, E, { body: marker('INBOX-6 (#25) is open', ['o/r#25']), blockedBy: { total: 1, nodes: [{ number: 30, state: 'OPEN' }] } }), closed(25))).get(2)!;
    expect(row.lane).toBe('waiting');
    expect(codes(row)).not.toContain('marker-blocker-closed');
    expect(codes(row)).toContain('blocked');
  });

  it('keeps today\'s marker-blocked on an epic whose marker names only closed issues', () => {
    const epicRow = rows(graphOf(epic(1, { body: marker('INBOX-6 (#25) is open', ['o/r#25']), labels: ['epic', 'approved'] }), closed(25))).get(1)!;
    expect(codes(epicRow)).toContain('marker-blocked');
    expect(codes(epicRow)).not.toContain('marker-blocker-closed');
  });
});

// docketship#74: an invalid conductor marker keeps the classifier's lane and logs one warning.
describe('invalid conductor marker (docketship#74)', () => {
  const E = epic(1);
  const warnSpy = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  afterEach(() => vi.restoreAllMocks());

  it('keeps the lane of an issue with no marker and logs no warning', () => {
    const warn = warnSpy();
    const row = rows(graphOf(E, under(2, E))).get(2)!;
    expect(row.lane).toBe('ready');
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the lane of an issue with an invalid marker and logs one warning naming the issue and the problem', () => {
    const warn = warnSpy();
    const body = '## Done when\n- test: x\n\n<!-- conductor: {"status":"bogus"} -->\n';
    const row = rows(graphOf(E, under(2, E, { body }))).get(2)!;
    expect(row.lane).toBe('ready');
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('#2');
    expect(line).toContain('marker status "bogus" is not one of');
  });
});

// docketship#2744: the entries of a story body's `## Answered` section, which a brief's questions are matched against.
describe('answeredEntries', () => {
  it('returns each top-level bullet with its nested answer as one line, and stops at the next heading', () => {
    const body = '## Parked\n- open?\n\n## Answered\n- Which backoff?\n  - Answer: 2 s\n  - Why: polling\n- Cache on disk?\n\n## Related\n- #2: agrees\n'
    expect(answeredEntries(body)).toEqual(['Which backoff? Answer: 2 s Why: polling', 'Cache on disk?'])
  })

  it('takes prose before the first bullet as one entry', () => {
    expect(answeredEntries('## Answered\nWhich backoff? Answer: 2 s\n')).toEqual(['Which backoff? Answer: 2 s'])
  })

  it('returns an empty list when the body has no ## Answered section', () => {
    expect(answeredEntries('## Parked\n- open?\n')).toEqual([])
  })
})

// docketship#105: the page rows read three fields of each issue's classification (epic, ladder id, review screenshot). `ladderFacts` gives them without the lane work, so they must equal what `classify` gives.
describe('ladderFacts', () => {
  const pick = (rows: Classified[]) => rows.map((r) => ({ number: r.number, epic: r.epic, ladderId: r.ladderId, reviewScreenshotUrl: r.reviewScreenshotUrl }))
  const merged = (body: string) => [{ number: 9, state: 'MERGED' as const, baseRefName: 'develop', body }]

  it('equals classify on the recorded docketship page, with and without known epic prefixes', () => {
    const g = recordedVerbatim()
    expect(ladderFacts(g)).toEqual(pick(classify(g, {}, POLICY)))
    const known = new Map([[102, 'PICKER'], [10, 'TEAM']])
    expect(ladderFacts(g, { known })).toEqual(pick(classify(g, {}, POLICY, { known })))
  })

  it('equals classify for a closed issue, a merged PR with screenshots, a stub parent and a task under a story', () => {
    const g = recordedVerbatim()
    const withMerged = edit(edit(edit(g, 104, (i) => { i.prs = merged('Shipped.\n![before](https://x.test/a.png)\n![after](https://x.test/b.png)') }), 105, (i) => { i.state = 'CLOSED'; i.prs = merged('![gone](https://x.test/c.png)') }), 106, (i) => { i.parent = { number: 104, state: 'OPEN', labels: [] } })
    const facts = ladderFacts(withMerged)
    expect(facts).toEqual(pick(classify(withMerged, {}, POLICY)))
    expect(facts.find((f) => f.number === 104)?.reviewScreenshotUrl).toBe('https://x.test/b.png')
    expect(facts.find((f) => f.number === 105)?.reviewScreenshotUrl).toBeNull()
  })
})
