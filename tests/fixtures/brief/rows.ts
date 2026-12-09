import type { History } from '../../../src/templates/context-bundle.js'
import type { ActionTarget as WorkOption } from '../../../packages/hub/src/rows/action-target.js'

// BRIEF-1 (#103): one row per message shape the builders branch on. The golden files beside this
// one hold what src/launch/start.ts built for each row before the builders moved to template files.
const base: WorkOption = {
  id: 'docketship:BRIEF:BRIEF-1',
  project: '/Users/owner/Sites/system/docketship',
  rung: 'story',
  parentId: 'example-owner/docketship#102',
  title: 'Each action renders its first message from a template file',
  status: 'ready',
  goal: null,
  blockedBy: [],
}
const issue = { url: 'https://github.com/example-owner/docketship/issues/103' }

export const ROWS = {
  'start-goal-issue': { ...base, ...issue, goal: '- test: the golden test passes' },
  'start-issue': { ...base, ...issue },
  'answer-issue': { ...base, ...issue, questions: ['Which directory holds the templates?', 'Does Wake need a PR URL?'] },
  'review-issue': { ...base, ...issue, prUrl: 'https://github.com/example-owner/docketship/pull/130' },
  'define-issue': { ...base, ...issue },
  'approve-issue': { ...base, ...issue },
  'approve-issue-lint': { ...base, ...issue, lint: ['Done when is a bold line ("**Done when**" on line 4), not a "## Done when" heading'] },
  'unblock-issue': { ...base, ...issue, blockedReason: 'INBOX-11 (#30) is open' },
  'start-issue-no-parent': { ...base, ...issue, parentId: null },
  // docketship#4073: the hub matched two active lessons for this Start, so the brief ends with one line for each.
  'start-issue-lessons': { ...base, ...issue, lessons: [{ id: 'L-41', title: 'Run vitest with --maxWorkers=2 on this machine' }, { id: 'L-87', title: 'Brief goldens: regenerate with -u and read the diff' }] },
  'review-issue-no-pr': { ...base, ...issue, },
  'unblock-issue-no-reason': { ...base, ...issue },
  'start-goal-special': { ...base, ...issue, goal: 'a {{title}} and $& stay literal' },
} satisfies Record<string, WorkOption>

const settled = (n: number) => ({ threadId: `t-${n}`, title: `Settled thread ${n}`, finalText: 'Done. '.repeat(80) })

const parts = {
  what: 'Pick the retry cap for Login retry.',
  why: 'The cap changes what users see, and no spec sets it.',
  evidence: 'CI is green at 6bb6a3f; no test covers the cap.',
  recommendation: 'Cap it at 3, because the API allows 5 requests a minute.',
  options: 'Cap at 3 (Recommended): the story builds with 3. Cap at 5: the story builds with 5.',
}

/** docketship#3266: Discuss in T3 rows, one per branch discussMessage takes (a story card with a brief, a held PR card with hub facts and a last thread, a card with no brief and no issue link). */
export const DISCUSS_CASES: Record<string, [WorkOption, History]> = {
  'discuss-story-brief': [{ ...base, ...issue, status: 'needs-input', decision: { question: 'Which retry cap does Login retry use?', why: 'The story is marked as needing your input before work continues.', options: [], brief: parts } }, []],
  'discuss-pr-facts': [
    {
      ...base, kind: 'pr', id: 'pr:example-owner/docketship#130', prNumber: 130, prUrl: 'https://github.com/example-owner/docketship/pull/130', checks: 'success', holdReason: 'touches infra/**',
      closes: [{ id: 'example-owner/docketship#103', title: base.title }],
      decision: {
        question: 'Review this PR and let it merge? It touches infra/**.', why: 'A merge hold stops it from merging itself, so it waits for your look.', options: [], brief: parts,
        facts: { ci: { state: 'success', sha: '6bb6a3f0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6' }, heldFiles: [{ path: 'infra/db.tf', added: 12, removed: 3 }], size: { files: 4, added: 40, removed: 9, truncated: false }, createdAt: '2026-11-10T09:00:00Z', closes: ['example-owner/docketship#103'] },
      },
    },
    [settled(1)],
  ],
  'discuss-no-brief': [{ ...base, kind: 'env', decision: { question: 'main is red at abcdef0. Fix it?', why: 'This row waits on you.', options: [], noBrief: 'No brief for abcdef0: Start review writes one' } }, { unavailable: 'the thread record could not be read' }],
}

/** BRIEF-1: Thread on this rows, one per branch threadMessage takes (no history, unavailable history, trimmed history, capped fields). */
export const THREAD_CASES: Record<string, [WorkOption, History]> = {
  'thread-no-history': [{ ...base, ...issue }, []],
  'thread-unavailable': [{ ...base, kind: 'pr' }, { unavailable: 'the thread record could not be read' }],
  'thread-trimmed-history': [{ ...base, ...issue }, [1, 2, 3, 4].map(settled)],
  'thread-long-fields': [{ ...base, kind: 'env', title: 'A very long title '.repeat(40), blockedReason: 'reason '.repeat(60) }, [1, 2].map(settled)],
}
