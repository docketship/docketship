// A red PR whose Fix thread settled saying done without a push gets one more automatic attempt from the hub's launch class: a checks-only head has its failed CI jobs rerun once,
// and a conflicting head gets one more Fix once the base branch has moved. The note on the row names what was tried. No test spawns `gh` or reaches T3; the runners are injected.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type EnvSnapshot, type RepoPolicy, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { fixEndingNotes } from '../../../src/launch/fix-ending.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { envSnapshot, issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const storyKey = (n: number) => `story:${REPO}#${n}`
const prKey = (n: number) => `pr:${REPO}#${n}`
const iso = (text: string): string => new Date(text).toISOString()
const UUID = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }
const SETTLE = 'Nothing to fix here.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'

/** A Fix thread on PR 50 that settled (completed run, settled) with `text` as its last message, created after the `fix` record at 11:00. */
const settledFix = (n: number, text: string, createdAt = '2026-10-09T11:00:30Z'): ThreadFacts =>
  threadFacts(threadIdFor(prKey(50), UUID(n)), {
    createdAt: iso(createdAt),
    updatedAt: iso(createdAt),
    settledAt: iso(createdAt),
    runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(createdAt), runId: null }],
    messages: [{ id: `m-${n}`, role: 'assistant', createdAt: iso(createdAt), text, streaming: false, createdBy: null }],
  })
const fixRecord = (sha: string, at = '2026-10-09T11:00:00Z'): AutomationRecord => ({ threadId: prKey(50), rule: 'fix', key: sha, value: null, at: iso(at) })

interface RigInput {
  prs: ReturnType<typeof prSnapshot>[]
  threads: ThreadFacts[]
  automation?: AutomationRecord[]
  envs?: EnvSnapshot[]
  /** Throws this message from the rerun, as `gh run rerun` failing would. */
  rerunFails?: string
  issues?: ReturnType<typeof issueFacts>[]
  policy?: Partial<RepoPolicy>
  /** Seeds the running threads, so the thread cap can be full. */
  maxThreads?: number
}

function rig(input: RigInput) {
  const automation: AutomationRecord[] = [...(input.automation ?? [])]
  const calls = { launch: [] as Array<{ key: string; op: string }>, reruns: [] as Array<{ repo: string; sha: string }>, warnings: [] as string[] }
  let ids = 0
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: input.issues ?? [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })], prs: input.prs, envs: input.envs ?? [], problem: null }),
      threads: () => input.threads,
      ledger: () => ({ launches: [], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...(input.policy ?? AUTOSTART) } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async (key, op) => {
      calls.launch.push({ key, op })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects,
    machine: 'beta',
    maxThreads: input.maxThreads ?? 4,
    now: () => NOW,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    ciRerun: {
      rerunFailed: async (repo, sha) => {
        if (input.rerunFails !== undefined) throw new Error(input.rerunFails)
        calls.reruns.push({ repo, sha })
      },
    },
    warn: (line) => void calls.warnings.push(line),
  })
  return { runner, calls, automation, threads: input.threads }
}

const ruleRecords = (r: ReturnType<typeof rig>, rule: string) => r.automation.filter((a) => a.rule === rule).map((a) => [a.threadId, a.key, a.value])
const noteOf = (r: ReturnType<typeof rig>, sha: string) => fixEndingNotes(r.threads, r.automation)(prKey(50) as never, sha)

describe('hub retry of a Fix that settled with no push, checks only', () => {
  const red = (sha: string) => prSnapshot(REPO, 50, { checks: 'failure', headSha: sha, closes: [storyKey(1)] })

  it('reruns the failed jobs of the head once, with a `fix-rerun` record, and launches no second Fix', async () => {
    const r = rig({ prs: [red('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')] })
    await r.runner.pass()
    expect(r.calls.reruns).toEqual([{ repo: REPO, sha: 'sha-1-a' }])
    expect(ruleRecords(r, 'fix-rerun')).toEqual([[prKey(50), 'sha-1-a', null]])
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.reruns).toHaveLength(1)
  })

  it('gives the next head sha its own rerun once that head also has a Fix that settled with no push', async () => {
    const r = rig({
      prs: [red('sha-1-b')],
      threads: [settledFix(1, SETTLE), settledFix(2, SETTLE, '2026-10-09T11:30:30Z')],
      automation: [fixRecord('sha-1-a'), fixRecord('sha-1-b', '2026-10-09T11:30:00Z'), { threadId: prKey(50), rule: 'fix-rerun', key: 'sha-1-a', value: null, at: iso('2026-10-09T11:10:00Z') }],
    })
    await r.runner.pass()
    expect(r.calls.reruns).toEqual([{ repo: REPO, sha: 'sha-1-b' }])
  })

  it('reruns nothing when the Fix ended any other way (a question it asked)', async () => {
    const r = rig({ prs: [red('sha-1-a')], threads: [settledFix(1, 'Which of the two schemas do you want?')], automation: [fixRecord('sha-1-a')] })
    await r.runner.pass()
    expect(r.calls.reruns).toEqual([])
    expect(ruleRecords(r, 'fix-rerun')).toEqual([])
  })

  it('reruns nothing while no Fix has run on the head, and the ordinary Fix launches instead', async () => {
    const r = rig({ prs: [red('sha-1-a')], threads: [] })
    await r.runner.pass()
    expect(r.calls.reruns).toEqual([])
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
  })

  it('reruns nothing for a story that waits on James (needs-decision), or a PR stacked on another PR', async () => {
    const held = rig({
      prs: [red('sha-1-a')],
      threads: [settledFix(1, SETTLE)],
      automation: [fixRecord('sha-1-a')],
      issues: [issueFacts(REPO, 1, { labels: ['approved', 'needs-decision'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
    })
    await held.runner.pass()
    expect(held.calls.reruns).toEqual([])
    const stacked = rig({ prs: [prSnapshot(REPO, 49, { headRef: 'story/base-pr', headSha: 'base-pr' }), { ...red('sha-1-a'), baseRef: 'story/base-pr' }], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')] })
    await stacked.runner.pass()
    expect(stacked.calls.reruns).toEqual([])
  })

  it('does not rerun a head that already had its three Fix launches', async () => {
    const r = rig({
      prs: [red('sha-1-c')],
      threads: [settledFix(3, SETTLE, '2026-10-09T11:40:30Z')],
      automation: [fixRecord('sha-1-a'), fixRecord('sha-1-b', '2026-10-09T11:20:00Z'), fixRecord('sha-1-c', '2026-10-09T11:40:00Z')],
    })
    await r.runner.pass()
    expect(r.calls.reruns).toEqual([])
  })

  it('spends the try when gh fails, so the failed rerun is not repeated every pass, and the note says the rerun did not start', async () => {
    const r = rig({ prs: [red('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], rerunFails: 'no failed run on sha-1-a' })
    await r.runner.pass()
    await r.runner.pass()
    expect(ruleRecords(r, 'fix-rerun')).toEqual([[prKey(50), 'sha-1-a', null], [prKey(50), 'sha-1-a', 'failed']])
    expect(r.calls.warnings.filter((w) => w.includes('rerun'))).toHaveLength(1)
    expect(fixNoteText(noteOf(r, 'sha-1-a'))).toBe('checks rerun failed to start')
  })

  it('words the note "checks rerun once, still red" once the head has been rerun', async () => {
    const r = rig({ prs: [red('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')] })
    expect(fixNoteText(noteOf(r, 'sha-1-a'))).toBe('Fix settled with no push')
    await r.runner.pass()
    expect(fixNoteText(noteOf(r, 'sha-1-a'))).toBe('checks rerun once, still red')
  })
})

describe('hub retry of a Fix that settled with no push, conflict', () => {
  const conflicting = (sha: string, checks: 'success' | 'failure' = 'success') => prSnapshot(REPO, 50, { checks, mergeable: 'CONFLICTING', headSha: sha, closes: [storyKey(1)] })
  const develop = (sha: string) => envSnapshot(REPO, 'develop', { sha })

  it('records the base head it saw, launches no Fix while the base has not moved, and does not record twice', async () => {
    const envs = [develop('base-1')]
    const r = rig({ prs: [conflicting('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], envs })
    await r.runner.pass()
    await r.runner.pass()
    expect(ruleRecords(r, 'fix-noop-base')).toEqual([[prKey(50), 'sha-1-a', 'base-1']])
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
    expect(r.calls.reruns).toEqual([])
  })

  it('launches one more Fix, with a `fix-base-retry` record, once the base head moved, and not again', async () => {
    const envs = [develop('base-1')]
    const r = rig({ prs: [conflicting('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], envs })
    await r.runner.pass()
    envs[0] = develop('base-2')
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([{ key: prKey(50), op: 'fix' }])
    expect(ruleRecords(r, 'fix-base-retry')).toEqual([[prKey(50), 'sha-1-a', 'base-2']])
    await r.runner.pass()
    envs[0] = develop('base-3')
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
  })

  it('retries a head that is red on checks and conflicts too, with a Fix and no rerun', async () => {
    const envs = [develop('base-1')]
    const r = rig({ prs: [conflicting('sha-1-a', 'failure')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], envs })
    await r.runner.pass()
    envs[0] = develop('base-2')
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
    expect(r.calls.reruns).toEqual([])
  })

  it('reads nothing as a move when the hub holds no head for the PR\'s base branch', async () => {
    const r = rig({ prs: [conflicting('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], envs: [envSnapshot(REPO, 'main', { sha: 'main-1' })] })
    await r.runner.pass()
    await r.runner.pass()
    expect(ruleRecords(r, 'fix-noop-base')).toEqual([])
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
  })

  it('launches no retry Fix while the thread cap is full', async () => {
    const envs = [develop('base-1')]
    const r = rig({ prs: [conflicting('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], envs, maxThreads: 0 })
    await r.runner.pass()
    envs[0] = develop('base-2')
    await r.runner.pass()
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
    expect(ruleRecords(r, 'fix-base-retry')).toEqual([])
  })

  it('words the note "Fix retried on new base, no push" after the retry Fix settled with no push too', async () => {
    const envs = [develop('base-1')]
    const r = rig({ prs: [conflicting('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], envs })
    await r.runner.pass()
    envs[0] = develop('base-2')
    await r.runner.pass()
    // The retry Fix thread, created after the `fix-base-retry` record, settles without a push.
    r.threads.push(settledFix(2, SETTLE, '2026-10-09T12:10:00Z'))
    expect(fixNoteText(noteOf(r, 'sha-1-a'))).toBe('Fix retried on new base, no push')
  })

  it('names how the retry Fix ended when it ended any other way', async () => {
    const envs = [develop('base-1')]
    const r = rig({ prs: [conflicting('sha-1-a')], threads: [settledFix(1, SETTLE)], automation: [fixRecord('sha-1-a')], envs })
    await r.runner.pass()
    envs[0] = develop('base-2')
    await r.runner.pass()
    r.threads.push(settledFix(2, 'WAITING ON JAMES: approve the schema change', '2026-10-09T12:10:00Z'))
    expect(fixNoteText(noteOf(r, 'sha-1-a'))).toBe('Fix ended WAITING ON james: approve the schema change')
  })

  describe('docketship#4542: the base the Fix launched on is the one it saw', () => {
    /** The hub launches the Fix itself on `base-1`, and the thread settles with no push. The later passes run on a new runner over the same records, so the hub no longer counts the launch as one its rows do not show yet. */
    async function launchedOnBase1() {
      const first = rig({ prs: [conflicting('sha-1-a')], threads: [], envs: [develop('base-1')] })
      await first.runner.pass()
      expect(first.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
      const later = (base: string) => rig({ prs: [conflicting('sha-1-a')], threads: [settledFix(1, SETTLE, '2026-10-09T12:00:30Z')], automation: first.automation, envs: [develop(base)] })
      return { first, later }
    }

    it('records the base head at the launch, so a base move that lands before the Fix settles earns the retry', async () => {
      const { first, later } = await launchedOnBase1()
      expect(ruleRecords(first, 'fix-noop-base')).toEqual([[prKey(50), 'sha-1-a', 'base-1']])
      const r = later('base-2')
      await r.runner.pass()
      expect(ruleRecords(r, 'fix-base-retry')).toEqual([[prKey(50), 'sha-1-a', 'base-2']])
      expect(r.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
    })

    it('launches no second Fix while the base still sits where the Fix launched', async () => {
      const { later } = await launchedOnBase1()
      const r = later('base-1')
      await r.runner.pass()
      await r.runner.pass()
      expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
      expect(ruleRecords(r, 'fix-base-retry')).toEqual([])
    })
  })
})

describe('docketship#4679: the hub sends one more Fix to an exhausted PR once its base moves', () => {
  const red = (sha: string) => prSnapshot(REPO, 50, { checks: 'failure', headSha: sha, closes: [storyKey(1)] })
  const develop = (sha: string) => envSnapshot(REPO, 'develop', { sha })
  const base = (sha: string, at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'fix-noop-base', key: sha, value: 'base-1', at: iso(at) })
  const spent: AutomationRecord[] = [
    fixRecord('sha-1-a'), base('sha-1-a', '2026-10-09T11:00:00Z'),
    fixRecord('sha-1-b', '2026-10-09T11:10:00Z'), base('sha-1-b', '2026-10-09T11:10:00Z'),
    fixRecord('sha-1-c', '2026-10-09T11:20:00Z'), base('sha-1-c', '2026-10-09T11:20:00Z'),
  ]
  const fixLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'fix')

  it('records the base tip on fix-exhausted, then launches one Fix after develop moves, and no second one on that tip', async () => {
    const envs = [develop('base-1')]
    const r = rig({ prs: [red('sha-1-d')], threads: [], automation: [...spent], envs })
    await r.runner.pass()
    await r.runner.pass()
    expect(ruleRecords(r, 'fix-exhausted')).toEqual([[prKey(50), 'sha-1-d', 'base-1']])
    expect(fixLaunches(r)).toEqual([])
    envs[0] = develop('base-2')
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(50), op: 'fix' }])
    expect(ruleRecords(r, 'fix').at(-1)).toEqual([prKey(50), 'sha-1-d', null])
    expect(ruleRecords(r, 'fix-noop-base').at(-1)).toEqual([prKey(50), 'sha-1-d', 'base-2'])
    await r.runner.pass()
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
  })

  // The base-move retry writes no `fix` record, so the head's `settled` read still describes the first thread.
  it('launches nothing over a base-move retry that asked a question', async () => {
    const envs = [develop('base-2')]
    const retried: AutomationRecord = { threadId: prKey(50), rule: 'fix-base-retry', key: 'sha-1-c', value: 'base-2', at: iso('2026-10-09T11:40:00Z') }
    const threads = [settledFix(3, SETTLE, '2026-10-09T11:20:30Z'), settledFix(4, 'Which of the two schemas do you want?', '2026-10-09T11:40:30Z')]
    const r = rig({ prs: [prSnapshot(REPO, 50, { checks: 'failure', mergeable: 'CONFLICTING', headSha: 'sha-1-c', closes: [storyKey(1)] })], threads, automation: [...spent, retried], envs })
    await r.runner.pass()
    envs[0] = develop('base-3')
    await r.runner.pass()
    expect(ruleRecords(r, 'fix-exhausted')).toEqual([])
    expect(fixLaunches(r)).toEqual([])
  })

  it('sends the base-move retry of another PR before an extra Fix when one thread slot is free', async () => {
    const exhausted: AutomationRecord = { threadId: prKey(50), rule: 'fix-exhausted', key: 'sha-1-d', value: 'base-1', at: iso('2026-10-09T11:30:00Z') }
    const other: AutomationRecord[] = [
      { threadId: prKey(51), rule: 'fix', key: 'sha-51', value: null, at: iso('2026-10-09T11:00:00Z') },
      { threadId: prKey(51), rule: 'fix-noop-base', key: 'sha-51', value: 'base-1', at: iso('2026-10-09T11:00:00Z') },
    ]
    const done = threadFacts(threadIdFor(prKey(51), UUID(51)), { createdAt: iso('2026-10-09T11:00:30Z'), updatedAt: iso('2026-10-09T11:00:30Z'), settledAt: iso('2026-10-09T11:00:30Z'), runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-10-09T11:00:30Z'), runId: null }], messages: [{ id: 'm-51', role: 'assistant', createdAt: iso('2026-10-09T11:00:30Z'), text: SETTLE, streaming: false, createdBy: null }] })
    const r = rig({
      prs: [red('sha-1-d'), prSnapshot(REPO, 51, { checks: 'success', mergeable: 'CONFLICTING', headSha: 'sha-51' })],
      threads: [done],
      automation: [...spent, exhausted, ...other],
      envs: [develop('base-2')],
      // One slot: the hub reserves two of the three.
      maxThreads: 3,
    })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([{ key: prKey(51), op: 'fix' }])
  })

  it('claims each base tip apart, so a head that already had a Fix gets one on the next tip too', async () => {
    const envs = [develop('base-1')]
    const settled = settledFix(3, SETTLE, '2026-10-09T11:20:30Z')
    const r = rig({ prs: [red('sha-1-c')], threads: [settled], automation: [...spent], envs })
    await r.runner.pass()
    expect(ruleRecords(r, 'fix-exhausted')).toEqual([[prKey(50), 'sha-1-c', 'base-1']])
    for (const tip of ['base-2', 'base-3']) {
      envs[0] = develop(tip)
      // A new runner over the same records: the hub no longer counts the earlier launch as one its rows do not show yet.
      const next = rig({ prs: [red('sha-1-c')], threads: [settled], automation: r.automation, envs })
      await next.runner.pass()
      await next.runner.pass()
      expect(fixLaunches(next)).toHaveLength(1)
      r.automation.splice(0, r.automation.length, ...next.automation)
    }
  })
})

describe('docketship#4330: a head whose only failing run was cancelled', () => {
  const cancelledHead = (failingChecks: Array<{ name: string; signature: string }>) => prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-c', closes: [storyKey(1)], failingChecks })

  it('gets one rerun of the run and no Fix launch, before any Fix counts', async () => {
    const r = rig({ prs: [cancelledHead([{ name: 'comment-present', signature: 'CANCELLED' }])], threads: [] })
    await r.runner.pass()
    await r.runner.pass()
    expect(r.calls.reruns).toEqual([{ repo: REPO, sha: 'sha-c' }])
    expect(ruleRecords(r, 'fix-rerun')).toEqual([[prKey(50), 'sha-c', null]])
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toEqual([])
    expect(ruleRecords(r, 'fix')).toEqual([])
  })

  it('launches the Fix, and no rerun, when a failure run sits beside the cancelled one', async () => {
    const r = rig({ prs: [cancelledHead([{ name: 'comment-present', signature: 'CANCELLED' }, { name: 'test', signature: 'FAILURE' }])], threads: [] })
    await r.runner.pass()
    expect(r.calls.reruns).toEqual([])
    expect(r.calls.launch.filter((l) => l.op === 'fix')).toHaveLength(1)
  })
})
