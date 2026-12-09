// docketship#5182: the launch runner writes `moscow-review` success from the result of the review thread it started, once per head, and never from a thread it did not start.
import { describe, expect, it } from 'vitest'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type GithubSnapshot, type LaunchRecord, type LedgerSnapshot, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { testRowFeed } from '../../helpers/hub-row-feed.js'
import { prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-12-03T12:00:00.000Z')
const REPO = 'acme/widgets'
const HEAD = 'c'.repeat(40)
const key: SubjectKey = `pr:${REPO}#9`
const text = (sha: string) => `Reviewed.\nMOSCOW REVIEW RESULT: ${sha} open-must=0 open-should=0\n`
const ended = (id: string, body: string): ThreadFacts =>
  threadFacts(id, { runs: [], messages: [{ id: `m-${id}`, role: 'assistant', createdAt: '2026-12-03T11:30:00.000Z', text: body, streaming: false, createdBy: null }] })
const launch = (threadId: string): LaunchRecord => ({
  threadId, subjectKey: key, kind: 'review', commandId: null, attempts: 1, branch: null, createdAt: '2026-12-03T11:00:05.000Z', attemptedAt: '2026-12-03T11:00:05.000Z', sentAt: '2026-12-03T11:00:06.000Z',
  step: 'thread', errorCode: null, errorText: null, dismissedAt: null, autostart: true,
})

function rig(world: { head: string; threads: ThreadFacts[]; launches: LaunchRecord[] }, post: (repo: string, sha: string, state: string, context: string) => Promise<void>) {
  const automation: AutomationRecord[] = [{ threadId: key, rule: 'moscow-review', key: HEAD, value: null, at: '2026-12-03T11:00:00.000Z' }]
  const github = (): GithubSnapshot => ({ issues: [], prs: [prSnapshot(REPO, 9, { headSha: world.head, checks: 'failure' })], envs: [], problem: null })
  const ledger = (): LedgerSnapshot => ({ launches: world.launches, snoozes: [], automation, adopted: {} })
  const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }) as never
  const rowFeed = testRowFeed({ github, threads: () => world.threads, ledger, policy }, () => NOW)
  const runner = createLaunchRunner({
    sources: { github, threads: () => world.threads, ledger, policy, rowFeed, startQueue: () => [], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => ({ 'settings:thread-limits': JSON.stringify({ total: { reserveSlots: 0 } }) }), autostartLaunches: () => [], settle: async () => undefined } as never,
    holds: async () => true,
    launch: async () => ({ queued: false }),
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
    machine: 'beta',
    maxThreads: 2,
    now: () => NOW,
    newId: () => `id-${automation.length}`,
    automation: { record: async (_id: string, rec: AutomationRecord) => void automation.push(rec) } as never,
    postMergeGh: { commitStatus: async (repo: string, sha: string, status: { state: string; context: string }) => post(repo, sha, status.state, status.context) } as never,
  })
  return { runner, automation }
}

describe('the hub writes moscow-review from the review thread it started (docketship#5182)', () => {
  it('writes success on the reviewed head once, and records it', async () => {
    const posts: string[][] = []
    const r = rig({ head: HEAD, threads: [ended('t-review', text(HEAD))], launches: [launch('t-review')] }, async (...args) => void posts.push(args))
    await r.runner.pass()
    await r.runner.pass()
    expect(posts).toEqual([[REPO, HEAD, 'success', 'moscow-review']])
    expect(r.automation.filter((a) => a.rule === 'moscow-status')).toMatchObject([{ key: HEAD, value: 'success' }])
  })

  it('writes no status for a result line from a thread the hub did not launch as the review', async () => {
    const posts: string[][] = []
    const r = rig({ head: HEAD, threads: [ended('t-author', text(HEAD))], launches: [launch('t-review')] }, async (...args) => void posts.push(args))
    await r.runner.pass()
    expect(posts).toEqual([])
  })

  it('writes no success on a head pushed after the review', async () => {
    const posts: string[][] = []
    const r = rig({ head: 'd'.repeat(40), threads: [ended('t-review', text(HEAD))], launches: [launch('t-review')] }, async (...args) => void posts.push(args))
    await r.runner.pass()
    expect(posts).toEqual([])
  })

  it('records a refused write as failed and does not retry the head', async () => {
    let attempts = 0
    const r = rig({ head: HEAD, threads: [ended('t-review', text(HEAD))], launches: [launch('t-review')] }, async () => {
      attempts += 1
      throw new Error('HTTP 403: Resource not accessible by integration')
    })
    await r.runner.pass()
    await r.runner.pass()
    expect(attempts).toBe(1)
    expect(r.automation.filter((a) => a.rule === 'moscow-status')).toMatchObject([{ key: HEAD, value: 'failed' }])
  })
})
