// docketship#2273: `runningThreadCount` decides how many run slots the rows hold, for the Start cap on the bridge and the hub. One thread counts once.
import { describe, expect, it } from 'vitest'
import type { BusyWork, Row, ThreadFacts } from '../../src/core/model.js'
import { DEFAULT_BUDGETS, DEFAULT_REPO_POLICY } from '../../src/core/model.js'
import { work } from '../../src/core/work.js'
import { runningThreadCount } from '../../src/launch/start-queue.js'

const row = (key: string, work: BusyWork): Row => ({
  key, kind: key.startsWith('pr:') ? 'pr' : 'story', repo: 'acme/widgets', title: key, url: 'https://github.com/acme/widgets/issues/1',
  state: { kind: 'busy', work, facts: { kind: 'ready' } },
  presentation: { section: 'running', label: 'x', actions: [] },
  annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
  hidden: false,
})
const working = (threadId: string): BusyWork => ({ kind: 'working', thread: { threadId }, lastActivityAt: '2026-10-09T12:00:00.000Z' })
const ended = (threadId: string, over: Partial<Extract<BusyWork, { kind: 'ended' }>> = {}): BusyWork => ({ kind: 'ended', thread: { threadId }, ending: { kind: 'claims-done' }, draining: false, ...over })

const thread = (over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId: 't-bg',
  createdAt: '2026-10-09T10:00:00.000Z',
  updatedAt: '2026-10-09T10:05:00.000Z',
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  lastVisitedAt: null,
  branch: 'story/1-test',
  relationshipToParent: null,
  parentThreadId: null,
  pullRequests: [],
  runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-10-09T10:00:00.000Z', runId: 'r-1' }],
  messages: [{ id: 'm-1', role: 'assistant', createdAt: '2026-10-09T10:05:00.000Z', text: 'WAITING ON CHECKS: preflight (t3_background_wait b1)', streaming: false, createdBy: null }],
  openUserInput: null,
  subagents: [],
  ...over,
})

describe('runningThreadCount', () => {
  it('counts each busy row that is working', () => {
    expect(runningThreadCount([row('story:acme/widgets#1', working('t-1')), row('story:acme/widgets#2', working('t-2'))])).toBe(2)
  })

  it('does not count a thread whose run has finished', () => {
    expect(runningThreadCount([row('story:acme/widgets#1', ended('t-1')), row('story:acme/widgets#2', working('t-2'))])).toBe(1)
  })

  it('counts an ended thread that is still waiting on local background tasks', () => {
    expect(runningThreadCount([row('story:acme/widgets#1', ended('t-1', { backgroundTasks: true })), row('story:acme/widgets#2', ended('t-2'))])).toBe(1)
  })

  it('counts one thread once when a PR row takes the work of the story it closes', () => {
    expect(runningThreadCount([row('story:acme/widgets#1', working('t-1')), row('pr:acme/widgets#9', working('t-1'))])).toBe(1)
  })

  it('marks ended work with backgroundTasks when the thread has local pendingBackgroundTasks, without stalling it', () => {
    const t = thread({ pendingBackgroundTasks: 1 })
    const derived = work({
      subject: 'story:acme/widgets#1',
      bound: [t],
      allThreads: new Map([[t.threadId, t]]),
      launches: [],
      automation: [],
      budgets: DEFAULT_BUDGETS,
      policy: DEFAULT_REPO_POLICY,
      t3Problem: null,
      now: new Date('2026-10-09T12:00:00.000Z'),
    })
    expect(derived).toMatchObject({ kind: 'ended', backgroundTasks: true })
    expect(runningThreadCount([row('story:acme/widgets#1', derived as BusyWork)])).toBe(1)
  })
})
