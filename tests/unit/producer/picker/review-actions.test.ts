// New (PICKER-35 follow-up), #903: acceptReviewItem marks one James: item accepted in an issue comment (no body write);
// fileFollowUpStory files a new issue for a review item James wants tracked separately, without
// touching the original item's accepted state. Both shell out through an injected fake `gh`,
// never the real CLI.
import { describe, expect, it } from 'vitest';
import type { ActionTarget as WorkOption } from '../../../../packages/hub/src/rows/action-target.js';
import { acceptReviewItem, fileFollowUpStory } from '../../../../src/producer/picker/review-actions.js';
import { isReviewItemAccepted } from '../../../../src/core/review-items.js';
import { fakeGitHub } from '../../../helpers/fakes/github.js';
import { FakeFilingGh } from '../../../helpers/fake-filing-gh.js';
import { REVIEW_FOLLOW_UPS_EPIC } from '../../../../src/github-writes/story-epics.js';

const option = (over: Partial<WorkOption> = {}): WorkOption => ({
  id: 'example-org/example-app#125',
  project: '/p',
  rung: 'story',
  parentId: 'example-org/example-app#124',
  title: 'the handoff carries',
  status: 'blocked',
  goal: null,
  blockedBy: [],
  url: 'https://github.com/example-org/example-app/issues/125',
  ...over,
});

/** Answers `gh issue create` with `createStdout`, and the issue reads the filing makes around it. */
const filingAnswer = (args: readonly string[], createStdout: string): string => (args[0] === 'issue' ? createStdout : '{"id":1}');
const createOf = (calls: string[][]): string[] => calls.find((c) => c[0] === 'issue' && c[1] === 'create')!;

describe('acceptReviewItem', () => {
  it('records the acceptance in an issue comment and never reads or PATCHes the issue body (#903)', async () => {
    const calls: string[][] = [];
    const runGh = (args: readonly string[]): string => {
      calls.push([...args]);
      return '{}';
    };
    await acceptReviewItem(option(), 'confirms the colors by eye', fakeGitHub({ run: runGh }));
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.slice(0, 2)).toEqual(['api', 'repos/example-org/example-app/issues/125/comments']);
    expect(call).not.toContain('PATCH');
    expect(call).not.toContain('-X');
    const field = call.find((a) => a.startsWith('body='));
    expect(field).toBeDefined();
    expect(isReviewItemAccepted('# Title\n', 'confirms the colors by eye', [field!.slice('body='.length)])).toBe(true);
  });

  it('posts a comment for each item, so two accepted items both read back', async () => {
    const comments: string[] = [];
    const runGh = (args: readonly string[]): string => {
      comments.push(args.find((a) => a.startsWith('body='))!.slice('body='.length));
      return '{}';
    };
    await acceptReviewItem(option(), 'first item', fakeGitHub({ run: runGh }));
    await acceptReviewItem(option(), 'second item', fakeGitHub({ run: runGh }));
    expect(isReviewItemAccepted('', 'first item', comments)).toBe(true);
    expect(isReviewItemAccepted('', 'second item', comments)).toBe(true);
  });

  it('rejects when gh fails, so the route answers an error', async () => {
    const runGh = (): string => {
      throw new Error('HTTP 502');
    };
    await expect(acceptReviewItem(option(), 'confirms the colors by eye', fakeGitHub({ run: runGh }))).rejects.toThrow('HTTP 502');
  });

  it('throws naming the option id when the option has no issue URL', async () => {
    await expect(acceptReviewItem(option({ url: undefined }), 'confirms the colors by eye', fakeGitHub())).rejects.toThrow(/example-org\/example-app#125/);
  });
});

describe('fileFollowUpStory', () => {
  it('files an issue in the option\'s repo, titled from the passed item text, body carries the item, the typed text, and the back-reference', async () => {
    const calls: string[][] = [];
    const runGh = (args: readonly string[]): string => {
      calls.push([...args]);
      return filingAnswer(args, 'https://github.com/example-org/example-app/issues/901\n');
    };
    const result = await fileFollowUpStory(option(), 'confirms the colors by eye', 'Worth a design pass before shipping.', fakeGitHub({ run: runGh }));
    expect(result).toEqual({ issueUrl: 'https://github.com/example-org/example-app/issues/901' });
    const call = createOf(calls);
    expect(call.slice(0, 4)).toEqual(['issue', 'create', '--repo', 'example-org/example-app']);
    const titleIdx = call.indexOf('--title');
    expect(call[titleIdx + 1]).toBe('confirms the colors by eye');
    const bodyIdx = call.indexOf('--body');
    const body = call[bodyIdx + 1]!;
    expect(body).toContain('confirms the colors by eye');
    expect(body).toContain('Worth a design pass before shipping.');
    expect(body).toContain('Filed as a review follow-up on #125');
  });

  it('uses the passed item text for a 2-item row, not the first item\'s', async () => {
    const calls: string[][] = [];
    const runGh = (args: readonly string[]): string => {
      calls.push([...args]);
      return filingAnswer(args, 'https://github.com/example-org/example-app/issues/901\n');
    };
    await fileFollowUpStory(option(), 'checks the layout on mobile', 'text', fakeGitHub({ run: runGh }));
    const call = createOf(calls);
    const titleIdx = call.indexOf('--title');
    expect(call[titleIdx + 1]).toBe('checks the layout on mobile');
    const bodyIdx = call.indexOf('--body');
    expect(call[bodyIdx + 1]).toContain('checks the layout on mobile');
  });

  it('truncates a long item text to 60 characters for the title', async () => {
    const longText = 'a'.repeat(80);
    const calls: string[][] = [];
    const runGh = (args: readonly string[]): string => {
      calls.push([...args]);
      return filingAnswer(args, 'https://github.com/example-org/example-app/issues/902\n');
    };
    await fileFollowUpStory(option(), longText, 'text', fakeGitHub({ run: runGh }));
    const create = createOf(calls);
    const titleIdx = create.indexOf('--title');
    expect(create[titleIdx + 1]!.length).toBeLessThanOrEqual(60);
  });

  it('throws naming the option id when gh prints no parseable issue reference', async () => {
    await expect(fileFollowUpStory(option(), 'confirms the colors by eye', 'text', fakeGitHub({ run: () => 'no url here\n' }))).rejects.toThrow(/example-org\/example-app#125/);
  });

  it('returns the matched issue URL, not the whole stdout, when gh prints a leading notice line', async () => {
    const stdout = 'Note: something\nhttps://github.com/o/r/issues/9\n';
    const result = await fileFollowUpStory(option(), 'confirms the colors by eye', 'text', fakeGitHub({ run: (args) => filingAnswer(args, stdout) }));
    expect(result).toEqual({ issueUrl: 'https://github.com/o/r/issues/9' });
  });

  it('throws naming the option id when the option has no issue URL', async () => {
    await expect(fileFollowUpStory(option({ url: undefined }), 'confirms the colors by eye', 'text', fakeGitHub())).rejects.toThrow(/example-org\/example-app#125/);
  });

  it('links the follow-up under the epic number when parentId is an owner/repo#N epic reference', async () => {
    const calls: string[][] = [];
    const runGh = (args: readonly string[]): string => {
      calls.push([...args]);
      return filingAnswer(args, 'https://github.com/example-org/example-app/issues/901\n');
    };
    await fileFollowUpStory(option({ parentId: 'example-org/example-app#4' }), 'confirms the colors by eye', 'text', fakeGitHub({ run: runGh }));
    expect(calls).toContainEqual(['api', 'repos/example-org/example-app/issues/4/sub_issues', '-X', 'POST', '-F', 'sub_issue_id=1']);
  });

  it('files under the review follow-ups epic when parentId is null (no epic), and creates no new epic', async () => {
    const gh = new FakeFilingGh('example-org/example-app');
    const epic = gh.seedEpic(REVIEW_FOLLOW_UPS_EPIC.title, 77);
    await fileFollowUpStory(option({ parentId: null }), 'confirms the colors by eye', 'text', gh.port);
    expect(gh.creates()).toHaveLength(1);
    expect(gh.issues[0]?.parent).toBe(epic.number);
    expect(gh.issues[0]?.body).toMatch(/\n## Related\n/);
  });

  it('creates the review follow-ups epic when a vision id names none and no such epic is open', async () => {
    const gh = new FakeFilingGh('example-org/example-app');
    await fileFollowUpStory(option({ parentId: 'claude-conductor:vision' }), 'confirms the colors by eye', 'text', gh.port);
    expect(gh.creates()).toHaveLength(2);
    expect(gh.epics[0]).toMatchObject({ title: REVIEW_FOLLOW_UPS_EPIC.title, labels: ['epic', 'thread-filed'] });
    expect(gh.issues[0]?.parent).toBe(gh.epics[0]?.number);
  });

  it('files the follow-up with a Related section under the epic the option names', async () => {
    const gh = new FakeFilingGh('example-org', 400);
    gh.seedEpic('EPIC: named', 4);
    await fileFollowUpStory(option({ parentId: 'example-org/example-app#4' }), 'confirms the colors by eye', 'text', gh.port);
    expect(gh.issues[0]?.parent).toBe(4);
    expect(gh.issues[0]?.body).toMatch(/## Done when/);
    expect(gh.issues[0]?.body).toMatch(/\n## Related\n/);
  });
});
