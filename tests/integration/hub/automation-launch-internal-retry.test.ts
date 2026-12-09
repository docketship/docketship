// A Fix launch that failed with an `internal` error retries once, 10 minutes after the failure, on the build that recorded it (reqts/internal-error-retry.md).
// The hub's launch class does it for a `pr:` row with an `internal-retry` record. No test spawns `gh` or reaches T3; the runners are injected.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type RepoPolicy } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts, prSnapshot } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const storyKey = (n: number) => `story:${REPO}#${n}`
const prKey = (n: number) => `pr:${REPO}#${n}`
const iso = (text: string): string => new Date(text).toISOString()
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }
const SHA = 'sha-1-a'
const MIN = 60_000

/** A launch that failed with `internal` `agoMs` before NOW, on `build`. */
const internalFailure = (threadId: string, subjectKey: string, agoMs: number, over: Partial<LaunchRecord> = {}): LaunchRecord => {
  const at = new Date(NOW.getTime() - agoMs).toISOString()
  return { threadId, subjectKey, kind: 'fix', commandId: null, attempts: 1, branch: null, args: {}, createdAt: at, attemptedAt: at, sentAt: at, step: 'thread', errorCode: 'internal', errorText: 'TypeError: x is undefined', dismissedAt: null, failedBuild: 'build-same', ...over } as LaunchRecord
}

interface RigInput {
  prs?: ReturnType<typeof prSnapshot>[]
  launches: LaunchRecord[]
  automation?: AutomationRecord[]
  policy?: Partial<RepoPolicy>
  issues?: ReturnType<typeof issueFacts>[]
  now?: Date
}

function rig(input: RigInput) {
  const automation: AutomationRecord[] = [...(input.automation ?? [])]
  const calls = { launch: [] as Array<{ key: string; op: string }> }
  let ids = 0
  const now = input.now ?? NOW
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => now })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: input.issues ?? [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })], prs: input.prs ?? [], envs: [], problem: null }),
      threads: () => [],
      ledger: () => ({ launches: [...input.launches], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...(input.policy ?? AUTOSTART) } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => now),
    holds: async () => true,
    launch: async (key, op) => {
      calls.launch.push({ key, op })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects,
    machine: 'beta',
    maxThreads: 4,
    now: () => now,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    warn: () => undefined,
  })
  return { runner, calls, automation }
}

const ruleRecords = (r: ReturnType<typeof rig>, rule: string) => r.automation.filter((a) => a.rule === rule).map((a) => [a.threadId, a.key, a.value])
const red = (over: Partial<ReturnType<typeof prSnapshot>> = {}) => prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [storyKey(1)], ...over })
const fixRecord = (value: string | null = null): AutomationRecord => ({ threadId: prKey(50), rule: 'fix', key: SHA, value, at: iso('2026-10-09T09:00:00Z') })

describe('hub retry of a Fix launch that failed with an internal error', () => {
  it('relaunches a failed Fix once, 10 minutes after the failure and on the same build, and writes the fix and internal-retry records', async () => {
    const r = rig({ prs: [red()], launches: [internalFailure('thr-f', prKey(50), 10 * MIN)], automation: [fixRecord('failed: internal')] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([{ key: prKey(50), op: 'retry' }])
    expect(ruleRecords(r, 'internal-retry')).toEqual([['thr-f', prKey(50), null]])
    expect(ruleRecords(r, 'fix')).toEqual([[prKey(50), SHA, 'failed: internal'], [prKey(50), SHA, null]])
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.launch).toHaveLength(1)
  })

  it('waits until 10 minutes have passed on the injected clock', async () => {
    const early = rig({ prs: [red()], launches: [internalFailure('thr-f', prKey(50), 10 * MIN - 1)], automation: [fixRecord('failed: internal')] })
    await early.runner.pass()
    expect(early.calls.launch).toEqual([])
    expect(ruleRecords(early, 'internal-retry')).toEqual([])
    const later = rig({ prs: [red()], launches: [internalFailure('thr-f', prKey(50), 10 * MIN - 1)], automation: [fixRecord('failed: internal')], now: new Date(NOW.getTime() + 1) })
    await later.runner.pass()
    expect(later.calls.launch).toEqual([{ key: prKey(50), op: 'retry' }])
  })

  it('does not retry a second internal failure of the same row within 24 hours, even under a new thread id', async () => {
    const spent: AutomationRecord = { threadId: 'thr-first', rule: 'internal-retry', key: prKey(50), value: null, at: iso('2026-10-09T11:30:00Z') }
    const r = rig({ prs: [red()], launches: [internalFailure('thr-second', prKey(50), 20 * MIN)], automation: [fixRecord('failed: internal'), spent] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })

  it('leaves a Fix whose repo has no autostart', async () => {
    const r = rig({ prs: [red()], policy: {}, launches: [internalFailure('thr-f', prKey(50), 30 * MIN)], automation: [fixRecord('failed: internal')] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
  })

  it('leaves a launch that failed with any other code', async () => {
    const r = rig({ prs: [red()], launches: [internalFailure('thr-f', prKey(50), 30 * MIN, { errorCode: 'worktree' })], automation: [fixRecord('failed: worktree')] })
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'retry')).toEqual([])
    expect(ruleRecords(r, 'internal-retry')).toEqual([])
  })

  it('leaves a story whose launch failed internal to the ordinary retry and the build-change heal', async () => {
    const retrySpent: AutomationRecord = { threadId: 'thr-s', rule: 'retry', key: storyKey(1), value: null, at: iso('2026-10-09T08:00:00Z') }
    const r = rig({ issues: [issueFacts(REPO, 1, { labels: ['approved'] })], launches: [internalFailure('thr-s', storyKey(1), 30 * MIN, { kind: 'start' })], automation: [retrySpent] })
    await r.runner.pass()
    expect(r.calls.launch).toEqual([])
    expect(ruleRecords(r, 'internal-retry')).toEqual([])
  })
})
