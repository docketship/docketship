// An API-outage Fix failure retries once via `start-new` (not `retry`, which is only offered for failed launches, not ended runs).
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type RepoPolicy, type ThreadFacts } from '../../../src/core/model.js'
import { OUTAGE_RETRY_RULE, OUTAGE_WINDOW_MS } from '../../../src/core/outage-retry.js'
import { threadIdFor } from '../../../src/core/work.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts, prSnapshot } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const storyKey = (n: number) => `story:${REPO}#${n}`
const prKey = (n: number) => `pr:${REPO}#${n}`
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }
const SHA = 'sha-outage-1'
const OUTAGE_ERROR = 'Claude sent nothing for 10 minutes. The API or a gateway in front of it is not responding.'
const THREAD = threadIdFor(prKey(50), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')

function erroredFixThread(agoMs: number): ThreadFacts {
  const at = new Date(NOW.getTime() - agoMs).toISOString()
  return {
    threadId: THREAD,
    title: 'Fix PR #50',
    projectId: 'p1',
    createdAt: at,
    updatedAt: at,
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    branch: 'story/1',
    worktreePath: '/tmp/wt',
    parentThreadId: null,
    relationshipToParent: null,
    pullRequests: [],
    runs: [{ runId: 'r1', ordinal: 1, status: 'failed', requestedAt: at, completedAt: at, error: OUTAGE_ERROR }],
    messages: [],
    openUserInput: null,
    cancelledUserInput: null,
    subagents: [],
    scheduledTasks: [],
    lastVisitedAt: null,
  } as unknown as ThreadFacts
}

function fixLaunch(agoMs: number): LaunchRecord {
  const at = new Date(NOW.getTime() - agoMs).toISOString()
  return {
    threadId: THREAD,
    subjectKey: prKey(50),
    kind: 'fix',
    commandId: 'cmd-1',
    attempts: 1,
    branch: 'story/1',
    args: {},
    createdAt: at,
    attemptedAt: at,
    sentAt: at,
    step: 'thread',
    errorCode: null,
    errorText: null,
    dismissedAt: null,
    autostart: true,
  } as LaunchRecord
}

describe('hub outage retry of a Fix run that failed in an API outage', () => {
  it('uses start-new (offered on the ended PR row) instead of retry (which would 409) and runs once', async () => {
    const agoMs = OUTAGE_WINDOW_MS + 60_000
    const automation: AutomationRecord[] = []
    const calls: Array<{ key: string; op: string }> = []
    let ids = 0
    const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
    const sources = withRowFeed({
      github: () => ({
        issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
        prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [storyKey(1)] })],
        envs: [],
        problem: null,
      }),
      threads: () => [erroredFixThread(agoMs)],
      ledger: () => ({ launches: [fixLaunch(agoMs)], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW)

    await sources.rowFeed.settle()
    const row = sources.rowFeed.rowOf(prKey(50))
    const actions = row?.presentation.actions.map((a) => a.op) ?? []
    expect(actions).toContain('start-new')
    expect(actions).not.toContain('retry')

    const runner = createLaunchRunner({
      sources,
      holds: async () => true,
      launch: async (key, op) => {
        // Mirror row-launch-verbs.ts admission: refuse ops not available on the derived row.
        await sources.rowFeed.settle()
        const current = sources.rowFeed.rowOf(key)
        if (!current?.presentation.actions.some((a) => a.op === op)) throw new Error(`${op} is not available on this row`)
        calls.push({ key, op })
        return { queued: false }
      },
      admits: async () => undefined,
      startNow: async () => undefined,
      effects,
      machine: 'beta',
      maxThreads: 4,
      now: () => NOW,
      automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
      newId: () => `id-${(ids += 1)}`,
      warn: () => undefined,
    })

    await runner.pass()
    expect(calls).toEqual([{ key: prKey(50), op: 'start-new' }])
    expect(automation.filter((a) => a.rule === OUTAGE_RETRY_RULE).map((a) => [a.threadId, a.key, a.value])).toEqual([[THREAD, prKey(50), null]])

    await runner.pass()
    expect(calls).toHaveLength(1)
  })
})
