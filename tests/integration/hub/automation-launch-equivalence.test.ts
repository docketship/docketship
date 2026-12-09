// docketship#2703: a launch pick over the candidate pool's rows, with the maintained running counts, makes the choice it makes over every row.
// The world has two repos, a running story, a failed launch, a red PR, Draft stories and 60 closed stories; each pick runs both ways and the lists must match.
import { describe, expect, it } from 'vitest'
import { createLaunchPool } from '../../../packages/hub/src/launch-pool.ts'
import { DEFAULT_REPO_POLICY, type GithubSnapshot, type IssueFacts, type LaunchRecord, type LedgerSnapshot, type Row, type ThreadFacts } from '../../../src/core/model.js'
import { gatedPolicy } from '../../../src/launch/autostart-pick.ts'
import { pickAutostartOps, pickCleanups } from '../../../src/launch/autostart.ts'
import { threadIdFor } from '../../../src/launch/ids.js'
import { runningThreadCount } from '../../../src/launch/start-queue.ts'
import { testRowFeed } from '../../helpers/hub-row-feed.js'
import { issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const A = 'acme/widgets'
const B = 'acme/gadgets'
const keyOf = (repo: string, n: number) => `story:${repo}#${n}` as const
const at = '2026-10-09T09:00:00.000Z'
const failedLaunch = (repo: string, n: number): LaunchRecord => ({
  threadId: `thr-failed-${n}`, subjectKey: keyOf(repo, n), kind: 'start', commandId: null, attempts: 1, branch: null, args: {}, createdAt: at, attemptedAt: at, sentAt: at, step: 'thread', errorCode: 'internal', errorText: 'it failed', dismissedAt: null,
})
const ready = (repo: string, n: number, day: number): IssueFacts => issueFacts(repo, n, { labels: ['approved'], createdAt: `2026-10-${String(day).padStart(2, '0')}T00:00:00Z` })

function world() {
  const issues: IssueFacts[] = [
    ready(A, 1, 1), // running
    ready(A, 2, 2), ready(A, 3, 3), ready(A, 4, 4), // ready in a repo that allows 3
    ready(B, 1, 1), ready(B, 2, 2), // ready in a repo that allows 1
    ready(A, 5, 5), // failed launch: a retry
    issueFacts(A, 6, { labels: ['approved'], hasDoneWhen: false, createdAt: '2026-10-06T00:00:00Z' }), // Draft with no Done-when
    issueFacts(A, 7, { hasDoneWhen: false, lint: ['no ## Won\'t'], createdAt: '2026-10-07T00:00:00Z' }), // Draft with lint: a cleanup covers it
    ...Array.from({ length: 60 }, (_, i) => issueFacts(A, 100 + i, { state: 'closed', stateReason: 'completed', closedAt: '2026-10-08T00:00:00Z' })),
  ]
  const threads: ThreadFacts[] = [threadFacts(threadIdFor(keyOf(A, 1), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))]
  const github: GithubSnapshot = { issues, prs: [prSnapshot(A, 50, { checks: 'failure', createdAt: '2026-10-08T00:00:00Z' })], envs: [], problem: null }
  const ledger: LedgerSnapshot = { launches: [failedLaunch(A, 5)], snoozes: [], automation: [], adopted: {} }
  const policy = {
    repos: {
      [A]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: ['approved'] } },
      [B]: { ...DEFAULT_REPO_POLICY, autostart: { max: 1, labels: ['approved'] } },
    },
  } as never
  return { github, ledger, policy, threads }
}

describe('a launch pick over the pool makes the choice it makes over every row (docketship#2703)', () => {
  it('matches the whole-world picks and counts', async () => {
    const w = world()
    const feed = testRowFeed({ github: () => w.github, threads: () => w.threads, ledger: () => w.ledger, policy: () => w.policy }, () => NOW)
    const pool = createLaunchPool(feed, 'launch')
    await pool.refresh()
    // The whole world: every row the test feed derived (the feed's seed names each stored row).
    const every = (await feed.take('whole')).subjects
    const all = [...every].map((key) => feed.rowOf(key)).filter((row): row is Row => row !== undefined)
    expect(all.length).toBeGreaterThan(60)

    const off = new Set<string>()
    const candidates = pool.rows()
    expect(candidates.length).toBeLessThan(all.length / 2)
    const counts = pool.counts(off)
    expect(counts.all).toBe(runningThreadCount(all))
    expect(counts.reachable).toBe(runningThreadCount(all))
    for (const repo of [A, B]) expect(counts.inRepo(repo)).toBe(runningThreadCount(all.filter((r) => r.repo === repo)))
    expect(counts.inRepo(A.toUpperCase())).toBe(counts.inRepo(A))

    const policyOf = gatedPolicy(w.policy, null)
    const autostart = (rows: Row[], extra: object) => pickAutostartOps({ rows, issues: w.github.issues, policyOf, maxThreads: 4, queued: () => false, automation: [], launches: w.ledger.launches, now: NOW, ...extra })
    const wholeStarts = autostart(all, {})
    // One thread runs, so 3 of the cap's 4 slots are free: the three oldest ready stories across both repos.
    expect(wholeStarts.map((p) => p.key)).toEqual([keyOf(B, 1), keyOf(A, 2), keyOf(A, 3)])
    expect(autostart(candidates, { running: { total: counts.reachable, inRepo: counts.inRepo } })).toEqual(wholeStarts)
    // A tighter thread cap changes which picks fit, and the maintained count must move them the same way.
    expect(autostart(candidates, { maxThreads: 2, running: { total: counts.reachable, inRepo: counts.inRepo } })).toEqual(autostart(all, { maxThreads: 2 }))

    const cleanup = (rows: Row[], extra: object) => pickCleanups({ rows, issues: w.github.issues, policyOf, maxThreads: 4, queued: () => false, automation: [], launches: w.ledger.launches, now: NOW, isCleanupThread: () => false, coversOf: () => [], ...extra })
    const wholeCleanups = cleanup(all, {})
    expect(wholeCleanups.length).toBeGreaterThan(0)
    expect(cleanup(candidates, { running: { total: counts.reachable, inRepo: counts.inRepo } })).toEqual(wholeCleanups)
  })
})
