import { describe, expect, it } from 'vitest'
import { pickCauseClearedRetries, type CauseClearedInput } from '../../src/core/cause-cleared.js'
import type { AutomationRecord, IssueFacts, LaunchFailureCode, LaunchRecord, Row } from '../../src/core/model.js'

// docketship#1932: a failed launch whose cause no longer holds retries once on the next reconcile tick, after the ordinary retry (docketship#839) is spent.
const NOW = Date.parse('2026-11-06T12:00:00.000Z')
const REPO = 'o/r'
const KEY = `story:${REPO}#7`
const THREAD = 'thread-7'
const BLOCK_TEXT = 'T3 RPC call failed: Provider instance "claudeAgent_example-org" is disabled for project proj-1.'

const record = (over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId: THREAD,
  subjectKey: KEY,
  kind: 'start',
  commandId: null,
  attempts: 2,
  branch: null,
  args: {},
  createdAt: '2026-11-05T10:00:00.000Z',
  attemptedAt: '2026-11-05T11:00:00.000Z',
  sentAt: null,
  step: 'worktree',
  errorCode: 't3-rejected',
  errorText: 'T3 said no',
  dismissedAt: null,
  failedBuild: null,
  ...over,
})

const rowFailed = (why: LaunchFailureCode): Row =>
  ({ kind: 'story', key: KEY, repo: REPO, state: { kind: 'busy', work: { kind: 'failed', why, launch: { threadId: THREAD, kind: 'start' }, at: '2026-11-05T11:00:00.000Z' } } }) as unknown as Row

const issue = (over: Partial<IssueFacts> = {}): IssueFacts =>
  ({ key: KEY, repo: REPO, number: 7, state: 'open', labels: [], parked: [], closingPrs: [], createdAt: '2026-11-01T00:00:00.000Z', ...over }) as unknown as IssueFacts

const retrySpent: AutomationRecord = { threadId: THREAD, rule: 'retry', key: KEY, value: null, at: '2026-11-05T10:30:00.000Z' } as AutomationRecord
const healOf = (cause: string): AutomationRecord => ({ threadId: KEY, rule: 'heal:cause-cleared', key: cause, value: null, at: '2026-11-05T12:00:00.000Z' }) as AutomationRecord

/** A row that failed with `code`, its ordinary retry spent, and every cause cleared; each case breaks one thing. */
function input(code: LaunchFailureCode, over: Partial<CauseClearedInput> = {}, launchOver: Partial<LaunchRecord> = {}): CauseClearedInput {
  return {
    rows: [rowFailed(code)],
    launches: [record({ errorCode: code, ...launchOver })],
    automation: [retrySpent],
    issues: [issue()],
    policyOf: () => ({ autostart: { labels: ['approved'] } }) as never,
    nowMs: NOW,
    queued: () => false,
    probes: { instanceEnabled: () => true, projectResolves: () => true, worktreeClear: new Set([THREAD]), buildId: 'build-2' },
    ...over,
  }
}

describe('pickCauseClearedRetries: a config cause', () => {
  it('retries a t3-rejected failure when the registry resolves the project', () => {
    expect(pickCauseClearedRetries(input('t3-rejected'))).toEqual([{ key: KEY, threadId: THREAD, cause: 't3-rejected' }])
  })

  it('retries a config-blocked failure when T3 lists the named instance enabled and the registry resolves the project', () => {
    const seen: string[] = []
    const picks = pickCauseClearedRetries(
      input('config-blocked', { probes: { instanceEnabled: (id) => (seen.push(id), true), projectResolves: () => true, worktreeClear: new Set(), buildId: 'b' } }, { errorText: BLOCK_TEXT }),
    )
    expect(picks).toEqual([{ key: KEY, threadId: THREAD, cause: 'config-blocked' }])
    expect(seen).toEqual(['claudeAgent_example-org'])
  })

  it('waits while T3 does not list the named instance enabled', () => {
    const picks = pickCauseClearedRetries(input('config-blocked', { probes: { instanceEnabled: () => false, projectResolves: () => true, worktreeClear: new Set(), buildId: 'b' } }, { errorText: BLOCK_TEXT }))
    expect(picks).toEqual([])
  })

  it('waits while the registry does not resolve the project', () => {
    const picks = pickCauseClearedRetries(input('no-project', { probes: { instanceEnabled: () => true, projectResolves: () => false, worktreeClear: new Set(), buildId: 'b' } }))
    expect(picks).toEqual([])
  })

  it('does not retry a row whose config-retry sweep already spent the one retry', () => {
    const swept = { threadId: THREAD, rule: 'config-retry', key: KEY, value: null, at: '2026-11-05T12:00:00.000Z' } as AutomationRecord
    expect(pickCauseClearedRetries(input('config-blocked', { automation: [swept] }, { errorText: BLOCK_TEXT }))).toEqual([])
  })

  it('retries a config-blocked row that no sweep has retried yet, with no ordinary retry record', () => {
    expect(pickCauseClearedRetries(input('config-blocked', { automation: [] }, { errorText: BLOCK_TEXT }))).toEqual([{ key: KEY, threadId: THREAD, cause: 'config-blocked' }])
  })
})

describe('pickCauseClearedRetries: a worktree cause', () => {
  it('retries when the worktree path holds no unregistered directory', () => {
    expect(pickCauseClearedRetries(input('worktree'))).toEqual([{ key: KEY, threadId: THREAD, cause: 'worktree' }])
  })

  it('waits while the worktree path still holds an unregistered directory', () => {
    const picks = pickCauseClearedRetries(input('worktree', { probes: { instanceEnabled: () => true, projectResolves: () => true, worktreeClear: new Set(), buildId: 'b' } }))
    expect(picks).toEqual([])
  })
})

describe('pickCauseClearedRetries: an internal cause', () => {
  it('retries when the bridge build differs from the build that recorded the failure', () => {
    expect(pickCauseClearedRetries(input('internal', {}, { failedBuild: 'build-1' }))).toEqual([{ key: KEY, threadId: THREAD, cause: 'internal' }])
  })

  it('waits while the bridge still runs the build that recorded the failure', () => {
    expect(pickCauseClearedRetries(input('internal', {}, { failedBuild: 'build-2' }))).toEqual([])
  })

  it('reads a failure with no recorded build as older than the running build', () => {
    expect(pickCauseClearedRetries(input('internal', {}, { failedBuild: null }))).toEqual([{ key: KEY, threadId: THREAD, cause: 'internal' }])
  })
})

describe('pickCauseClearedRetries: the cap and the Won\'t lines', () => {
  it('retries once: a heal:cause-cleared record for the same cause sends a second failure to James', () => {
    expect(pickCauseClearedRetries(input('worktree', { automation: [retrySpent, healOf('worktree')] }))).toEqual([])
  })

  it('a heal record for another cause does not spend this cause', () => {
    expect(pickCauseClearedRetries(input('worktree', { automation: [retrySpent, healOf('internal')] }))).toEqual([{ key: KEY, threadId: THREAD, cause: 'worktree' }])
  })

  it('leaves a row whose ordinary retry has not run to the ordinary retry', () => {
    expect(pickCauseClearedRetries(input('worktree', { automation: [] }))).toEqual([])
  })

  it('leaves a row whose ordinary retry is still in flight (the launch has not failed since the retry record)', () => {
    const inFlight = { ...retrySpent, at: '2026-11-05T11:30:00.000Z' } as AutomationRecord
    expect(pickCauseClearedRetries(input('internal', { automation: [inFlight] }, { failedBuild: 'build-1' }))).toEqual([])
  })

  it('retries a config fault as soon as its cause clears, with no ordinary retry record at all', () => {
    expect(pickCauseClearedRetries(input('no-project', { automation: [] }))).toEqual([{ key: KEY, threadId: THREAD, cause: 'no-project' }])
  })

  it('does not retry a not-listed failure', () => {
    expect(pickCauseClearedRetries(input('not-listed'))).toEqual([])
  })

  it('does not retry a story with an open closing PR or a parked bullet', () => {
    expect(pickCauseClearedRetries(input('worktree', { issues: [issue({ closingPrs: [12] as never })] }))).toEqual([])
    expect(pickCauseClearedRetries(input('worktree', { issues: [issue({ parked: ['a question'] as never })] }))).toEqual([])
  })

  it('does not retry a row that already has a launch queued', () => {
    expect(pickCauseClearedRetries(input('worktree', { queued: () => true }))).toEqual([])
  })

  it('does not retry a failure whose record this bridge does not hold (another bridge owns it)', () => {
    expect(pickCauseClearedRetries(input('worktree', { launches: [] }))).toEqual([])
  })

  it('respects the hourly slot budget, oldest story first', () => {
    const second = { ...rowFailed('worktree'), key: 'story:o/r#8' } as unknown as Row
    const secondLaunch = record({ threadId: 'thread-8', subjectKey: 'story:o/r#8', errorCode: 'worktree' })
    const secondRow = { ...second, state: { kind: 'busy', work: { kind: 'failed', why: 'worktree', launch: { threadId: 'thread-8', kind: 'start' }, at: '2026-11-05T11:00:00.000Z' } } } as unknown as Row
    const retry8 = { ...retrySpent, threadId: 'thread-8', key: 'story:o/r#8' } as AutomationRecord
    const picks = pickCauseClearedRetries(
      input('worktree', {
        rows: [rowFailed('worktree'), secondRow],
        launches: [record({ errorCode: 'worktree' }), secondLaunch],
        automation: [retrySpent, retry8],
        issues: [issue(), issue({ key: 'story:o/r#8', number: 8, createdAt: '2026-10-01T00:00:00.000Z' })],
        probes: { instanceEnabled: () => true, projectResolves: () => true, worktreeClear: new Set([THREAD, 'thread-8']), buildId: 'b' },
        slotBudget: 1,
      }),
    )
    expect(picks).toEqual([{ key: 'story:o/r#8', threadId: 'thread-8', cause: 'worktree' }])
  })
})
