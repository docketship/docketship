// docketship#2053: packages/core keeps private copies of src/core helpers (thread-copies.ts). Each exported original is pinned here on a table of inputs.
// Six helpers have no export in src/core/work.ts (ms, iso, unseenSinceReply, resumedSince, nudgeDropped, newestLaunch); thread-equivalence.test.ts pins them through `work`.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { threadCopies as copy } from '../../../packages/core/src/index.ts'
import { configBlockOf, isConfigFault } from '../../../src/core/config-block.js'
import { messageSteps } from '../../../src/core/message-steps.js'
import { internalStepOf } from '../../../src/core/internal-failure.js'
import { DEFAULT_BUDGETS, NO_STORIES_HEADING, SUBAGENT_DONE_STATUSES, isSubagentDone, listedDeadlineMs, type ThreadFacts } from '../../../src/core/model.js'
import { quotaOf } from '../../../src/core/quota-error.js'
import { SETTLE_NOW, activeRun, currentThread, lastActivityAt, newestAssistantMessage, nudgeCount, nudgeCountOf, openSubagents, parkedDecision, work } from '../../../src/core/work.js'
import { evaluateThread } from '../../../packages/core/src/index.ts'
import { ago, facts, finishedWith, launch, msg, MIN, nudge, now, run, thread } from './helpers.ts'

describe('private copies in packages/core match src/core', () => {
  it('NO_STORIES_HEADING', () => {
    expect(copy.NO_STORIES_HEADING).toBe(NO_STORIES_HEADING)
  })

  it('isSubagentDone: every done status, every other status, and a few strangers', () => {
    for (const s of [...SUBAGENT_DONE_STATUSES, 'running', 'queued', 'pending', '', 'COMPLETED', 'rolled_back']) expect(copy.isSubagentDone(s), s).toBe(isSubagentDone(s))
  })

  it('listedDeadlineMs: sent and unsent launches', () => {
    for (const l of [launch(), launch({ sentAt: ago(30_000) }), launch({ attemptedAt: ago(10 * MIN) }), launch({ attemptedAt: ago(10 * MIN), sentAt: ago(9 * MIN) })]) {
      expect(copy.listedDeadlineMs(l, DEFAULT_BUDGETS)).toBe(listedDeadlineMs(l, DEFAULT_BUDGETS))
    }
  })

  it('configBlockOf and isConfigFault', () => {
    for (const t of ['Provider instance "x" is disabled for project p', 'Provider instance "a b" is disabled for project /tmp/p q', 'nope', '', null, undefined, 'Provider instance "" is disabled for project p']) {
      expect(copy.configBlockOf(t), String(t)).toEqual(configBlockOf(t))
    }
    for (const c of ['t3-rejected', 't3-unreachable', 'no-project', 'config-blocked', 'internal', 'worktree', 'not-listed', '', null, undefined]) expect(copy.isConfigFault(c), String(c)).toBe(isConfigFault(c))
  })

  it('messageSteps is the src/core function itself, not a copy', () => {
    expect(copy.messageSteps).toBe(messageSteps)
    expect(readFileSync(new URL('../../../packages/core/src/thread-copies.ts', import.meta.url), 'utf8')).not.toMatch(/STEP_FENCE|function messageSteps/)
  })

  it('messageSteps: fenced shell blocks, other fences, paths, links, and plain prose', () => {
    const fence = '```'
    for (const t of ['See /private/tmp/claude-1/x/scratchpad/evidence.md and /tmp/out.log and /home/ci/a.md.', 'Read /var/tmp/a.txt, /scratchpad/b.md and /srv/app/tmpfile.ts', `${fence}bash\nls -la\n${fence}`, `${fence}json\n{}\n${fence}`, 'See /srv/app/a.ts:4, /srv/app/a.ts and and/or. https://x.test/a/b, https://x.test/a/b.', '[n](/srv/app/n.md) (https://x.test/y)', 'Please merge it.', '', `${fence}sh\n${fence}\nWAITING ON OWNER: x`, 'Walk `docs/tutorial.md` once, then `./docs/a.md#top`, `packages/hub/src/app.ts:42:7` and `~/x/a.md`, `../a/b.md`, `docs/dir`, `pnpm build`.', 'Follow [the tutorial](docs/tutorial.md#step-1) and [abs](/srv/app/n.md) and [site](https://x.test/a/b.md).', 'Files:\n- `docs/tutorial.md`\n- [t](docs/other.md)']) {
      expect(copy.messageSteps(t), t).toEqual(messageSteps(t))
    }
  })

  it('internalStepOf', () => {
    for (const t of ['step worktree: Error: x', 'step a-b1: y', 'step : y', 'step Worktree: y', 'x', '', null, undefined]) expect(copy.internalStepOf(t), String(t)).toBe(internalStepOf(t))
  })

  it('quotaOf: openrouter, claude, clock and ISO resets, and non-quota text', () => {
    const texts = [
      'requires more credits', 'would exceed your available credits resets 2026-10-10T08:00:00Z', 'key limit exceeded', 'usage limit reached', 'You hit your weekly limit', 'You hit your 5-hour limit. resets 8am',
      'You hit your session limit resets 11:30pm', 'You hit your usage limit resets 12am', 'You hit your usage limit resets 12:15 PM', 'Claude usage limit reached. resets 2026-10-10T08:00:00Z', 'claude api rate limit reached',
      'weekly limit reached', 'boom', '', 'rate limit', 'You hit your weekly limit. resets 8am. resets 2026-10-10T08:00:00Z',
    ]
    for (const at of [now, new Date('2026-10-09T07:59:00.000Z'), new Date('2026-10-09T23:30:00.000Z'), new Date('not a date')]) {
      for (const t of texts) expect(copy.quotaOf(t, at), t).toEqual(quotaOf(t, at))
    }
  })

  it('run, thread and message reads: activeRun, openSubagents, currentThread, lastActivityAt, newestAssistantMessage', () => {
    const child = finishedWith('child says', { threadId: 'child', messages: [msg({ createdAt: ago(MIN) })] })
    const threads: ThreadFacts[] = [
      thread(), thread({ runs: [run('queued', { ordinal: 2 }), run('queued', { ordinal: 1 })] }), thread({ runs: [run('completed', { ordinal: 1 }), run('running', { ordinal: 3 }), run('queued', { ordinal: 2 })] }),
      thread({ runs: [run('failed')], messages: [msg({ streaming: true }), msg({ createdAt: ago(5 * MIN) }), msg({ role: 'user' })] }),
      thread({ messages: [msg({ createdAt: ago(9 * MIN) })], subagents: [{ status: 'running', childThreadId: 'child' }, { status: 'completed', childThreadId: 'child' }, { status: 'running', childThreadId: 'gone' }, { status: 'queued', childThreadId: null }] }),
      thread({ settledAt: ago(MIN) }), thread({ archivedAt: ago(MIN) }), thread({ deletedAt: ago(MIN) }), thread({ updatedAt: '' }),
    ]
    const byId = new Map<string, ThreadFacts>([['child', child]])
    for (const t of threads) {
      expect(copy.activeRun(t)).toEqual(activeRun(t))
      expect(copy.openSubagents(t)).toEqual(openSubagents(t))
      expect(copy.lastActivityAt(t, byId)).toBe(lastActivityAt(t, byId))
      expect(copy.lastActivityAt(t, new Map())).toBe(lastActivityAt(t, new Map()))
      for (const streaming of [true, false]) expect(copy.newestAssistantMessage(t, streaming)).toEqual(newestAssistantMessage(t, streaming))
    }
    for (const list of [[], threads, [...threads].reverse(), threads.slice(5)]) expect(copy.currentThread(list)).toEqual(currentThread(list))
  })

  it('nudgeCount and nudgeCountOf: nudges before and after a user message, docketship-authored turns, and other threads', () => {
    const t = thread({
      messages: [msg({ role: 'user', createdAt: ago(20 * MIN), id: 'u1' }), msg({ role: 'user', createdAt: ago(10 * MIN), id: 'u2', createdBy: 'docketship' }), msg({ role: 'user', createdAt: ago(5 * MIN), id: 'u3' })],
    })
    const records = [
      nudge(t.threadId, ago(30 * MIN)), nudge(t.threadId, ago(15 * MIN)), { ...nudge(t.threadId, ago(4 * MIN)), messageId: 'u3' }, nudge(t.threadId, ago(3 * MIN)), nudge('other', ago(MIN)),
      { ...nudge(t.threadId, ago(2 * MIN)), rule: 'goal' as const },
    ]
    for (const own of [[], records.slice(0, 1), records.slice(0, 3), records]) {
      expect(copy.nudgeCount(t, own)).toBe(nudgeCount(t, own))
      expect(copy.nudgeCountOf(t, own)).toBe(nudgeCountOf(t, own))
    }
    expect(copy.nudgeCount(thread(), records)).toBe(nudgeCount(thread(), records))
  })

  it('parkedDecision: label and bullet combinations', () => {
    for (const issue of [null, undefined, { parked: [], labels: [] }, { parked: ['q'], labels: [] }, { parked: ['q'], labels: ['needs-decision'] }, { parked: ['', ' ', 'second'], labels: ['needs-decision'] }, { parked: [], labels: ['needs-decision'] }]) {
      expect(copy.parkedDecision(issue)).toBe(parkedDecision(issue))
    }
  })

  it('SETTLE_NOW equals the exported original', () => {
    expect(copy.SETTLE_NOW.source).toBe(SETTLE_NOW.source)
    expect(copy.SETTLE_NOW.flags).toBe(SETTLE_NOW.flags)
  })

  // The wait regexes, parseWait, lastWaitingLine, firstPrRef, lastParagraph and EXIT_DONE are not exported from src/core/work.ts (and src/ stays untouched), so each is pinned
  // through `work()`: the same ending text must give the same Work from the table and from `work`, with and without PR snapshots and links.
  const ENDING_TEXTS = [
    'WAITING ON JAMES: the choice', 'WAITING ON CHECKS: #5', 'WAITING ON CHECKS: o/r#5', 'WAITING ON CHECKS: https://github.com/O/R/pull/5 and more', 'WAITING ON CHECKS: none', 'WAITING ON CHECKS: the other thread',
    'WAITING ON CHECKS: another thread\u2019s PR', 'WAITING ON CHECKS: waiting', 'WAITING ON #children', 'WAITING ON #children: why', 'waiting on #CHILDREN', 'WAITING ON MERGE o/r#3: later', 'WAITING ON #3', 'WAITING ON o/r#3: why',
    'WAITING ON PERSON @bob: review', 'WAITING ON PERSON @release-bot[bot]: ship it', 'waiting on person @Bob: x', 'WAITING ON PERSON @bob', 'WAITING ON UNTIL 2026-11-01: window', 'WAITING ON UNTIL 2026-11-01T08:00:00Z: window',
    'WAITING ON UNTIL 2026-11-01T08:00:00+02:00: offset', 'WAITING ON UNTIL 2026-11-01T08:00:00-0530: offset', 'WAITING ON UNTIL 2026-11-01T08:00: no zone', 'WAITING ON UNTIL tomorrow: x', 'WAITING ON SOMETHING', 'WAITING ON',
    '  WAITING ON JAMES: indented', 'WAITING ON JAMES: x   ', 'earlier\nWAITING ON JAMES: x\nlater', 'WAITING ON JAMES: first\nWAITING ON PERSON @a: second', 'WAITING ON JAMES: first\nWAITING ON SOMETHING', 'not WAITING ON JAMES: x',
    'YOU CAN SETTLE THIS ISSUE NOW', 'text\n  you can settle this issue now', 'EXIT: done', 'EXIT:done', 'exit: DONE', 'EXIT: done-ish', 'EXIT: donefoo', 'x EXIT: done',
    'Shall it go on?', 'first paragraph\n\nsecond paragraph?', 'one\n\n\n  \n\ntwo ?\n', 'ok', '',
    'Claude recommends:\nApprove the spec. It passes checks.\n\nWAITING ON JAMES: approve',
    'The open questions bullet now reads "Claude recommends option A, because it is cheaper."\nWAITING ON JAMES: approve',
    'The sentence reads: "Claude recommends you run both commands first."\n\nWAITING ON JAMES: run them',
    'Claude recommends waiting a week. The window is closed.\nWAITING ON JAMES: wait?',
    'Done. Claude recommends the second option.\nWAITING ON JAMES: pick',
    'See https://example.test/a. Claude recommends merging.\nWAITING ON JAMES: merge',
  ]
  const checkRepoVariants: Array<[string, Partial<ReturnType<typeof facts>>, Partial<Parameters<typeof thread>[0]>]> = [
    ['no snapshots', {}, {}],
    ['snapshot, same branch', { prs: [{ repo: 'o/r', number: 5, headRef: 'feat' }] }, { branch: 'feat' }],
    ['snapshot, other branch', { prs: [{ repo: 'o/r', number: 5, headRef: 'feat' }] }, { branch: 'other' }],
    ['snapshot, other branch, linked', { prs: [{ repo: 'o/r', number: 5, headRef: 'feat' }] }, { branch: 'other', pullRequests: [{ repo: 'o/r', number: 5, source: 'created' }] }],
    ['snapshot, other branch, branch link', { prs: [{ repo: 'o/r', number: 5, headRef: 'feat' }] }, { branch: 'other', pullRequests: [{ repo: 'o/r', number: 5, source: 'branch' }] }],
  ]

  it('ending texts (40 or more) give the same Work from the table and from work(), whatever the PR snapshots and links', () => {
    expect(ENDING_TEXTS.length).toBeGreaterThanOrEqual(40)
    for (const text of ENDING_TEXTS) {
      for (const [name, over, threadOver] of checkRepoVariants) {
        const input = facts([finishedWith(text, threadOver)], over)
        expect(evaluateThread(input, now).work, `${name}: ${JSON.stringify(text)}`).toEqual(work({ ...input, now }))
      }
    }
  })
})
