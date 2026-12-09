// docketship#129: the issue refs a `blocked` marker's free-text reason names.
import { describe, expect, it } from 'vitest';
import { extractMarkerRefs, unresolvedMarkerRefs } from '../../../../src/producer/issue-graph/marker-refs.js';
import type { Graph, GraphIssue } from '../../../../src/producer/issue-graph/schema.js';

const keys = (reason: string): string[] => extractMarkerRefs(reason, 'o/r').map((r) => r.key);

describe('extractMarkerRefs', () => {
  it('batches a blocked marker\'s refs without re-reading known issues, and reads no ref from an after: line (#954)', () => {
    const issue = (number: number, body: string): GraphIssue => ({ number, title: '', state: 'OPEN', stateReason: null, body, url: '', updatedAt: '', labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [] });
    const marker = '<!-- conductor: {"status":"blocked","refs":["o/r#3","x/y#4"]} -->';
    const graph: Graph = { repo: 'o/r', defaultBranch: 'develop', issues: [issue(1, `${marker}\nafter: #2, #9\nnot after: #10`), issue(2, '')] };
    expect(unresolvedMarkerRefs(graph).map((r) => r.key)).toEqual(['o/r#3', 'x/y#4']);
  });
  it('reads a bare #N as a same-repo ref', () => {
    expect(keys('INBOX-6 (#25) is open')).toEqual(['o/r#25']);
  });

  it('reads owner/repo#N as a cross-repo ref and keeps the written label', () => {
    const refs = extractMarkerRefs('waiting on Acme/Widgets#7', 'o/r');
    expect(refs).toEqual([{ key: 'acme/widgets#7', repo: 'acme/widgets', number: 7, label: 'Acme/Widgets#7', sameRepo: false, explicit: true }]);
  });

  it('folds an owner/repo#N naming the story repo into a same-repo ref', () => {
    const refs = extractMarkerRefs('after O/R#9', 'o/r');
    expect(refs).toMatchObject([{ key: 'o/r#9', label: '#9', sameRepo: true }]);
  });

  it('reads several refs once each, in order', () => {
    expect(keys('#4, a/b#5 and #4 again, then #6')).toEqual(['o/r#4', 'a/b#5', 'o/r#6']);
  });

  it('ignores a # inside a word, a URL fragment, or with no digits', () => {
    expect(keys('abc#12 and page.html#14 and #top and C#')).toEqual([]);
  });

  it('reads no ref from a reason that names none', () => {
    expect(keys('waiting on the vendor')).toEqual([]);
  });

  it('reads a ref after a slash or a dash: #25/#26 and #25-#26 are two refs', () => {
    expect(keys('waiting on #25/#26')).toEqual(['o/r#25', 'o/r#26']);
    expect(keys('waiting on #25-#26')).toEqual(['o/r#25', 'o/r#26']);
  });

  it('keeps a bare #N beside an owner/repo#N with the same number, as two refs', () => {
    expect(keys('#4 and acme/widgets#4')).toEqual(['o/r#4', 'acme/widgets#4']);
    expect(keys('pingdotgg/t3code#8246 is OPEN, before a build carries #8246')).toEqual(['pingdotgg/t3code#8246', 'o/r#8246']);
  });

  it('marks a ref explicit only when some mention wrote the owner/repo', () => {
    const flags = (reason: string) => extractMarkerRefs(reason, 'o/r').map((r) => r.explicit);
    expect(flags('#4')).toEqual([false]);
    expect(flags('o/r#4')).toEqual([true]);
    expect(flags('#4 and o/r#4')).toEqual([true]);
  });

  it('keeps a bare #N whose number differs from every cross-repo ref', () => {
    expect(keys('a/b#5 then #6')).toEqual(['a/b#5', 'o/r#6']);
  });
});
