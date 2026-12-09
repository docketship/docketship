import { describe, expect, it } from 'vitest'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type LaunchRecord, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { cleanupHold, cleanupProblemOf, CLEANUP_RAN_ONCE, CLEANUP_RAN_TWICE } from '../../../src/core/retry.js'

const NOW = new Date('2026-11-27T12:00:00.000Z')
const REPO = 'acme/app'
const KEY = `story:${REPO}#7` as const
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()
const MIN = 60_000
const DAY = 24 * 60 * MIN

describe('cleanupHold (docketship#4313)', () => {
  const at = iso(-60 * MIN)
  const edited = iso(-30 * MIN)
  const unedited = iso(-2 * DAY)

  it('is open for a row no cleanup covered', () => {
    expect(cleanupHold([], 'no Done-when', unedited)).toBe('open')
  })

  it('holds a row covered once for the problem it still shows, while the issue is unedited', () => {
    expect(cleanupHold([{ movedAt: at, problem: 'no Done-when' }], 'no Done-when', unedited)).toBe('ran-once')
  })

  it('is open again when the issue was edited after the newest cover', () => {
    expect(cleanupHold([{ movedAt: at, problem: 'no Done-when' }], 'no Done-when', edited)).toBe('open')
  })

  it('is open when the unedited row now shows a different problem', () => {
    expect(cleanupHold([{ movedAt: at, problem: 'no Done-when' }], 'no ## Related', unedited)).toBe('open')
  })

  it('reads a problem covered twice, with no edit since, as waiting on the owner', () => {
    const covers = [{ movedAt: iso(-90 * MIN), problem: 'no ## Related' }, { movedAt: at, problem: 'no ## Related' }]
    expect(cleanupHold(covers, 'no ## Related', unedited)).toBe('owner')
  })

  it('stops a problem that returns after another one: A, B, A is not covered a third time', () => {
    const covers = [{ movedAt: iso(-120 * MIN), problem: 'A' }, { movedAt: iso(-90 * MIN), problem: 'B' }, { movedAt: at, problem: 'A' }]
    expect(cleanupHold(covers, 'A', unedited)).toBe('owner')
  })

  it('strips the label prefixes the row adds, so a recorded problem matches the bare one', () => {
    expect(cleanupProblemOf(`${CLEANUP_RAN_ONCE}no Done-when`)).toBe('no Done-when')
    expect(cleanupProblemOf(`${CLEANUP_RAN_TWICE}no Done-when`)).toBe('no Done-when')
    expect(cleanupProblemOf('no Done-when')).toBe('no Done-when')
  })
})

describe('the row label after a cleanup (docketship#4313)', () => {
  const issue = (over: Partial<IssueFacts> = {}): IssueFacts => ({
    key: KEY, repo: REPO, number: 7, kind: 'story', title: 'Story 7', url: `https://github.com/${REPO}/issues/7`, state: 'open', stateReason: null,
    createdAt: iso(-10 * DAY), updatedAt: iso(-1 * DAY), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: false, lint: [], parked: [],
    questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
  })
  const launch = (threadId: string, problem: string): LaunchRecord => ({
    threadId, subjectKey: KEY, kind: 'cleanup', commandId: threadId, attempts: 1, branch: null, createdAt: iso(-3 * 60 * MIN), attemptedAt: iso(-3 * 60 * MIN), sentAt: iso(-3 * 60 * MIN),
    step: 'thread', errorCode: null, errorText: null, dismissedAt: null, autostart: true, covers: [KEY], coverProblems: [problem],
  })
  /** A cleanup thread that ended and was settled, so the story's row is idle again. */
  const settledThread = (threadId: string, movedAt: string): ThreadFacts => ({
    threadId, createdAt: iso(-4 * 60 * MIN), updatedAt: movedAt, settledAt: movedAt, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null,
    parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-4 * 60 * MIN), runId: null }],
    messages: [{ id: 'm1', role: 'assistant', createdAt: movedAt, text: 'Cleaned the record.', streaming: false, createdBy: null }], openUserInput: null, subagents: [],
  })
  const labelOf = (launches: LaunchRecord[]): string => {
    const sources: Sources = {
      github: { issues: [issue()], prs: [], envs: [], problem: null },
      t3: { threads: launches.map((l, i) => settledThread(l.threadId, iso(-(120 - i) * MIN))), problem: null },
      ledger: { launches, adopted: {}, snoozes: [], automation: [] },
      policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' as const } } },
    }
    return deriveRows(sources, NOW).rows.find((r) => r.key === KEY)!.presentation.label
  }
  const bare = cleanupProblemOf(labelOf([]))

  it('reads the problem plain when the row shows a problem no cleanup was sent for', () => {
    expect(labelOf([launch('t1', 'a problem the row no longer shows')])).toBe(bare)
  })

  it('says the cleanup ran once while the row still shows the problem it was sent for', () => {
    expect(labelOf([launch('t1', bare)])).toBe(`${CLEANUP_RAN_ONCE}${bare}`)
  })

  it('names the problem as waiting on the owner after two covers for it', () => {
    expect(labelOf([launch('t1', bare), launch('t2', bare)])).toBe(`${CLEANUP_RAN_TWICE}${bare}`)
  })
})
