// #897: setStoryStatus writes the story's `docketship:status` comment and never PATCHes the issue body.
import { describe, expect, it } from 'vitest';
import { commentsOfGhOutput, issueCommentsArgs, setCancelledStoryReady, setStoryStatus, setStoryStatusAsync } from '../../../../src/producer/picker/issue-marker-write.js';
import { storyMarkerOf } from '../../../../src/producer/common/status-comment.js';
import { FakeIssuesGithub } from '../../../helpers/fake-issues-gh.js';

const REPO = 'o/r';
const M = { status: 'active' as const };

it('keeps comment author, type, and creation time in the existing REST read', () => {
  expect(issueCommentsArgs(REPO, 7).join(' ')).toContain('user: .user.login');
  const lines = [
    { id: 1, body: 'human', user: 'Alice', userType: 'User', createdAt: '2026-10-09T12:00:00Z' },
    { id: 2, body: null, user: 'app[bot]', userType: 'Bot', createdAt: '2026-10-09T12:01:00Z' },
    { id: 3, body: '', user: null, userType: null, createdAt: '2026-10-09T12:02:00Z' },
  ];
  expect(commentsOfGhOutput(lines.map((line) => JSON.stringify(line)).join('\n'))).toEqual([
    lines[0], { ...lines[1], body: '' }, lines[2],
  ]);
});

function setup(body = 'hello\n', comments: Array<{ id: number; body: string }> = []) {
  const github = new FakeIssuesGithub();
  const issue = github.add({ repo: REPO, number: 7, state: 'open', stateReason: null, body, comments });
  return { github, issue };
}

describe('setStoryStatus', () => {
  it('reads the body and the comments, then posts one status comment with the text on argv, and leaves the body alone', () => {
    const { github, issue } = setup();
    const write = setStoryStatus(REPO, 7, M, github.gh);
    expect(write.kind).toBe('create');
    expect(github.calls.map((c) => c.slice(0, 3).join(' '))).toEqual(['api repos/o/r/issues/7 --jq', 'api --paginate repos/o/r/issues/7/comments', 'api repos/o/r/issues/7/comments -f']);
    expect(issue.body).toBe('hello\n');
    expect(github.statusComments(REPO, 7)).toHaveLength(1);
    expect(github.statusComments(REPO, 7)[0]).toMatch(/^<!-- docketship:status \{"status":"active"\} -->\n/);
  });

  it('writes nothing when the status comment already says it', () => {
    const { github } = setup();
    setStoryStatus(REPO, 7, M, github.gh);
    const writes = github.writes.length;
    expect(setStoryStatus(REPO, 7, M, github.gh).kind).toBe('noop');
    expect(github.writes).toHaveLength(writes);
  });

  it('edits the status comment in place while it is among the last ten comments', () => {
    const { github, issue } = setup();
    setStoryStatus(REPO, 7, M, github.gh);
    for (let i = 0; i < 9; i++) issue.comments!.push({ id: 100 + i, body: `chatter ${i}` });
    const id = issue.comments![0]!.id;
    expect(setStoryStatus(REPO, 7, { status: 'blocked', reason: 'after #4' }, github.gh)).toMatchObject({ kind: 'update', id });
    expect(github.statusComments(REPO, 7)).toHaveLength(1);
  });

  it('posts the status again, then deletes the old one, once ten comments sit after it (the graph reads only the last 20)', () => {
    const { github, issue } = setup();
    setStoryStatus(REPO, 7, M, github.gh);
    for (let i = 0; i < 10; i++) issue.comments!.push({ id: 100 + i, body: `chatter ${i}` });
    expect(setStoryStatus(REPO, 7, { status: 'blocked', reason: 'after #4' }, github.gh).kind).toBe('repost');
    expect(github.statusComments(REPO, 7)).toHaveLength(1);
    expect(issue.comments!.at(-1)!.body).toContain('"status":"blocked"');
  });

  it('carries the confirmedAt a legacy body marker holds through a write that gives none (INBOX-5)', () => {
    const { github, issue } = setup('b\n<!-- conductor: {"status":"ready","confirmedAt":"2026-10-08T12:00:00Z"} -->\n');
    setStoryStatus(REPO, 7, { status: 'blocked', reason: 'after #4' }, github.gh);
    expect(storyMarkerOf(issue.body, issue.comments!.map((c) => c.body))).toMatchObject({ status: 'blocked', confirmedAt: '2026-10-08T12:00:00Z' });
  });

  it('replaces the existing confirmedAt when the write gives one (INBOX-5)', () => {
    const { github, issue } = setup();
    setStoryStatus(REPO, 7, { status: 'ready', confirmedAt: '2026-10-01T00:00:00Z' }, github.gh);
    setStoryStatus(REPO, 7, { status: 'ready', confirmedAt: '2026-10-08T12:00:00Z' }, github.gh);
    expect(storyMarkerOf(issue.body, issue.comments!.map((c) => c.body))).toMatchObject({ confirmedAt: '2026-10-08T12:00:00Z' });
  });

  it('a --confirm of a blocked status keeps its refs; another status drops them (docketship#313)', () => {
    const { github, issue } = setup();
    const read = () => storyMarkerOf(issue.body, issue.comments!.map((c) => c.body));
    setStoryStatus(REPO, 7, { status: 'blocked', refs: ['o/r#4'] }, github.gh);
    setStoryStatus(REPO, 7, { status: 'blocked', confirmedAt: '2026-10-08T12:00:00Z' }, github.gh);
    expect(read()).toMatchObject({ status: 'blocked', refs: ['o/r#4'] });
    setStoryStatus(REPO, 7, { status: 'active' }, github.gh);
    expect(read()).toMatchObject({ status: 'active' });
    expect((read() as { refs?: string[] }).refs).toBeUndefined();
  });

  it('keeps a reason that holds --> from ending the comment early', () => {
    const { github, issue } = setup();
    setStoryStatus(REPO, 7, { status: 'needs-input', reason: 'which of a --> b?' }, github.gh);
    expect(storyMarkerOf(issue.body, issue.comments!.map((c) => c.body))).toMatchObject({ status: 'needs-input', reason: 'which of a --> b?' });
  });

  it('the async twin writes the same comment', async () => {
    const { github } = setup();
    expect((await setStoryStatusAsync(REPO, 7, M, github.gh)).kind).toBe('create');
    expect(github.statusComments(REPO, 7)).toHaveLength(1);
  });
});

describe('setCancelledStoryReady (#977)', () => {
  it('records who cancelled in the visible ready status comment without changing the issue body', async () => {
    const { github, issue } = setup();
    await setCancelledStoryReady(REPO, 7, 'James', github.gh);
    expect(issue.body).toBe('hello\n');
    expect(storyMarkerOf(issue.body, issue.comments!.map((c) => c.body))).toMatchObject({ status: 'ready', reason: 'run cancelled by James' });
    expect(github.statusComments(REPO, 7)[0]).toContain('Story status: ready: run cancelled by James.');
    expect(github.patches).toEqual([]);
  });

  it('does not change a closed or intentionally dropped story', async () => {
    const closed = setup();
    closed.issue.state = 'closed';
    closed.issue.stateReason = 'not_planned';
    await setCancelledStoryReady(REPO, 7, 'James', closed.github.gh);
    expect(closed.github.writes).toEqual([]);

    const dropped = setup('hello\n<!-- conductor: {"status":"dropped"} -->\n');
    await setCancelledStoryReady(REPO, 7, 'James', dropped.github.gh);
    expect(dropped.github.writes).toEqual([]);
  });

  it('does not erase a newer manual hold', async () => {
    const held = setup('hello\n<!-- conductor: {"status":"blocked","reason":"wait for James"} -->\n');
    await setCancelledStoryReady(REPO, 7, 'unknown', held.github.gh);
    expect(held.github.writes).toEqual([]);
  });

  it('leaves the same status comment in place on a repeated delivery', async () => {
    const { github } = setup();
    await setCancelledStoryReady(REPO, 7, 'unknown', github.gh);
    const writes = github.writes.length;
    expect((await setCancelledStoryReady(REPO, 7, 'unknown', github.gh))?.kind).toBe('noop');
    expect(github.writes).toHaveLength(writes);
    expect(github.statusComments(REPO, 7)).toHaveLength(1);
  });
});
