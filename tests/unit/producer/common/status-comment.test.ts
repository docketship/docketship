// #897: the status comment's reader and planner.
import { describe, expect, it } from 'vitest';
import { parseStatusComment, planClearWrite, planStatusWrite, statusCommentText, storyMarkerOf } from '../../../../src/producer/common/status-comment.js';

const LEGACY = (status: string): string => `body\n<!-- conductor: {"status":"${status}"} -->\n`;

describe('storyMarkerOf', () => {
  it('takes the newest status comment over an older one and over the legacy body marker', () => {
    const comments = [statusCommentText({ status: 'blocked', reason: 'old' }), 'chatter', statusCommentText({ status: 'active' })];
    expect(storyMarkerOf(LEGACY('ready'), comments)).toMatchObject({ kind: 'valid', status: 'active' });
  });

  it('falls back to the legacy body marker when no comment is a status comment', () => {
    expect(storyMarkerOf(LEGACY('ready'), ['chatter'])).toMatchObject({ kind: 'valid', status: 'ready' });
    expect(storyMarkerOf('body\n', [])).toEqual({ kind: 'missing' });
  });

  it('ignores a status comment quoted inside a reply', () => {
    const quoted = `> ${statusCommentText({ status: 'blocked' }).split('\n')[0]}\nI disagree.`;
    expect(parseStatusComment(quoted)).toBeNull();
    expect(storyMarkerOf('body\n', [quoted])).toEqual({ kind: 'missing' });
  });

  it('reads a cleared status comment as no status, even over a legacy body marker', () => {
    const cleared = planClearWrite(LEGACY('done'), []);
    expect(cleared.kind).toBe('create');
    expect(storyMarkerOf(LEGACY('done'), [cleared.text])).toEqual({ kind: 'missing' });
  });

  it('reports an unreadable newest status comment as invalid', () => {
    expect(storyMarkerOf('body\n', ['<!-- docketship:status {nope -->'])).toMatchObject({ kind: 'invalid' });
  });
});

describe('planClearWrite', () => {
  it('does nothing for a story with no status', () => {
    expect(planClearWrite('body\n', []).kind).toBe('noop');
  });
});

describe('planStatusWrite', () => {
  it('creates a comment, then no-ops on the same status', () => {
    const first = planStatusWrite('body\n', [], { status: 'active' });
    expect(first.kind).toBe('create');
    expect(planStatusWrite('body\n', [{ id: 1, body: first.text }], { status: 'active' }).kind).toBe('noop');
  });
});
