// docketship#3835: a red PR whose Fix and Fix retry both ended with no push gets one Fix on the escalation model, briefed with both earlier endings, before the row waits on its owner.
// No test spawns `gh` or reaches T3; the runners are injected.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type EnvSnapshot, type LaunchRecord, type RepoPolicy, type ThreadFacts } from '../../../src/core/model.js'
import { ownerName } from "../../../src/core/owner.js"
import { threadIdFor } from '../../../src/launch/ids.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { fixEndingNotes } from '../../../src/launch/fix-ending.js'
import { classifyFixNote } from '../../../src/core/red-card.js'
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
  launches?: LaunchRecord[]
  /** Runs in place of an accepted send, as a verb that throws would. */
  onLaunch?: () => never
  /** The effect claims of an earlier runner, for a pass by the same hub. */
  effects?: ReturnType<typeof createEffectClaims>
}

function rig(input: RigInput) {
  const automation: AutomationRecord[] = [...(input.automation ?? [])]
  const calls = { launch: [] as Array<{ key: string; op: string; flags: Record<string, unknown> | undefined }>, reruns: [] as Array<{ repo: string; sha: string }>, warnings: [] as string[] }
  let ids = 0
  const effects = input.effects ?? createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: input.issues ?? [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })], prs: input.prs, envs: input.envs ?? [], problem: null }),
      threads: () => input.threads,
      ledger: () => ({ launches: input.launches ?? [], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...(input.policy ?? AUTOSTART) } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async (key, op, flags) => {
      calls.launch.push({ key, op, flags: flags as Record<string, unknown> | undefined })
      input.onLaunch?.()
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

const fixLaunches = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.op === 'fix')
const rerunRecord = (sha: string, at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'fix-rerun', key: sha, value: null, at: iso(at) })
const baseRetryRecord = (sha: string, at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'fix-base-retry', key: sha, value: 'base-2', at: iso(at) })
const escalatedRecord = (sha: string, at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'fix-escalated', key: sha, value: null, at: iso(at) })
const FIRST = 'First Fix: the failing test needs a database the CI job does not start.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
const SECOND = 'Retry Fix: rebased on the new base, the same test still fails and I changed nothing.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
const THIRD = 'Escalated Fix: I could not reproduce the failure either.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'

const relaunchRecord = (sha: string, at: string): AutomationRecord => ({ threadId: prKey(50), rule: 'fix-relaunch', key: sha, value: null, at: iso(at) })

describe('escalated Fix, checks only (the retry was the relaunch of the settled Fix)', () => {
  const red = (sha: string) => prSnapshot(REPO, 50, { checks: 'failure', headSha: sha, closes: [storyKey(1)] })
  const seeded = (extra: Partial<RigInput> = {}) =>
    rig({
      prs: [red('sha-1-a')],
      threads: [settledFix(1, FIRST), settledFix(2, SECOND, '2026-10-09T11:20:30Z')],
      automation: [fixRecord('sha-1-a'), rerunRecord('sha-1-a', '2026-10-09T11:10:00Z'), relaunchRecord('sha-1-a', '2026-10-09T11:20:00Z'), fixRecord('sha-1-a', '2026-10-09T11:20:00Z')],
      ...extra,
    })

  it('launches one Fix with the escalation flag once the relaunched Fix also ended with no push, and not a second', async () => {
    const r = seeded()
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
    expect(String(fixLaunches(r)[0]?.flags?.escalation)).toContain('First Fix: the failing test needs a database')
    expect(String(fixLaunches(r)[0]?.flags?.escalation)).toContain('Retry Fix: rebased on the new base')
    expect(ruleRecords(r, 'fix-escalated')).toEqual([[prKey(50), 'sha-1-a', null]])
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
  })

  it('launches nothing while the relaunched Fix has not ended', async () => {
    const r = seeded({ threads: [settledFix(1, FIRST)] })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('launches no escalated Fix when the first Fix ended on a question', async () => {
    const r = seeded({ threads: [settledFix(1, 'Which schema do you want?'), settledFix(2, SECOND, '2026-10-09T11:20:30Z')] })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('launches no escalated Fix for a PR a merge hold keeps for its owner', async () => {
    const r = seeded({ prs: [{ ...red('sha-1-a'), files: ['db/migrations/001.sql'] }], policy: { ...AUTOSTART, mergeHold: { hold: [], holdPaths: ['db/**'], labels: [] } } })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
    expect(ruleRecords(r, 'fix-escalated')).toEqual([])
  })

  it('launches no escalated Fix for a promotion PR into main', async () => {
    const r = seeded({ prs: [{ ...red('sha-1-a'), baseRef: 'main', headRef: 'develop' }] })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })
})

describe('escalated Fix, conflict (the retry was a Fix on a moved base)', () => {
  const conflicting = (sha: string) => prSnapshot(REPO, 50, { checks: 'failure', mergeable: 'CONFLICTING', headSha: sha, closes: [storyKey(1)] })
  const seeded = (extra: Partial<RigInput> = {}) =>
    rig({
      prs: [conflicting('sha-1-a')],
      threads: [settledFix(1, FIRST), settledFix(2, SECOND, '2026-10-09T11:20:30Z')],
      automation: [fixRecord('sha-1-a'), baseRetryRecord('sha-1-a', '2026-10-09T11:20:00Z')],
      envs: [envSnapshot(REPO, 'develop', { sha: 'base-2' })],
      ...extra,
    })

  it('quotes the final message of both earlier threads in the brief and sends the escalation flag', async () => {
    const r = seeded()
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
    const brief = String(fixLaunches(r)[0]?.flags?.escalation)
    expect(brief).toContain('First Fix: the failing test needs a database')
    expect(brief).toContain('Retry Fix: rebased on the new base')
  })

  it('quotes at most the last 1500 characters of a long final message', async () => {
    const long = `HEAD-MARKER ${'x'.repeat(3000)} TAIL-MARKER`
    const r = seeded({ threads: [settledFix(1, `${long}\n${SETTLE}`), settledFix(2, SECOND, '2026-10-09T11:20:30Z')] })
    await r.runner.pass()
    const brief = String(fixLaunches(r)[0]?.flags?.escalation)
    expect(brief).not.toContain('HEAD-MARKER')
    expect(brief).toContain('YOU CAN SETTLE THIS ISSUE NOW.')
  })

  it('launches nothing while the retry Fix has not ended', async () => {
    const r = seeded({ threads: [settledFix(1, FIRST)] })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('moves the row to its owner with the three attempts summarized once the escalated Fix also ended with no push, and launches no more on that sha', async () => {
    const r = seeded({
      threads: [settledFix(1, FIRST), settledFix(2, SECOND, '2026-10-09T11:20:30Z'), settledFix(3, THIRD, '2026-10-09T11:50:30Z')],
      automation: [fixRecord('sha-1-a'), baseRetryRecord('sha-1-a', '2026-10-09T11:20:00Z'), escalatedRecord('sha-1-a', '2026-10-09T11:50:00Z')],
    })
    await r.runner.pass()
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
    expect(fixNoteText(noteOf(r, 'sha-1-a'))).toBe('Fix attempts: Fix settled with no push; Fix retried on new base, no push; Escalated Fix settled with no push')
  })

  it('names how the escalated Fix ended when it ended any other way', async () => {
    const r = seeded({
      threads: [settledFix(1, FIRST), settledFix(2, SECOND, '2026-10-09T11:20:30Z'), settledFix(3, `WAITING ON ${ownerName().toUpperCase()}: approve the schema change`, '2026-10-09T11:50:30Z')],
      automation: [fixRecord('sha-1-a'), baseRetryRecord('sha-1-a', '2026-10-09T11:20:00Z'), escalatedRecord('sha-1-a', '2026-10-09T11:50:00Z')],
    })
    expect(fixNoteText(noteOf(r, 'sha-1-a'))).toBe(`Fix attempts: Fix settled with no push; Fix retried on new base, no push; Fix ended WAITING ON ${ownerName().toLowerCase()}: approve the schema change`)
  })

  it('counts a new head sha afresh: the escalated sha leaves no escalation on the next one, whose first Fix then gets its own retry', async () => {
    const r = rig({
      prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: 'sha-1-b', closes: [storyKey(1)] })],
      threads: [settledFix(1, FIRST), settledFix(2, SETTLE, '2026-10-09T11:40:30Z')],
      automation: [fixRecord('sha-1-a'), relaunchRecord('sha-1-a', '2026-10-09T11:10:00Z'), escalatedRecord('sha-1-a', '2026-10-09T11:20:00Z'), fixRecord('sha-1-b', '2026-10-09T11:40:00Z')],
    })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
    expect(r.calls.reruns).toEqual([{ repo: REPO, sha: 'sha-1-b' }])
    expect(ruleRecords(r, 'fix-escalated')).toEqual([[prKey(50), 'sha-1-a', null]])
  })
})

// docketship#4781: the escalated Fix's launch never reached T3, so the row reads busy on `failed: not-listed`. The head's shared relaunch was already spent on a Fix that settled with no push.
describe('escalated Fix whose launch T3 never listed', () => {
  const SHA = 'sha-1-a'
  const lost = (attemptedAt = '2026-10-09T10:40:05Z'): LaunchRecord => ({
    threadId: threadIdFor(prKey(50), UUID(9)), subjectKey: prKey(50) as LaunchRecord['subjectKey'], kind: 'fix', commandId: UUID(90), attempts: 1, branch: null, args: {},
    createdAt: iso(attemptedAt), attemptedAt: iso(attemptedAt), sentAt: iso(attemptedAt), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
  })
  const earlier = () => [settledFix(1, FIRST, '2026-10-09T10:00:30Z'), settledFix(2, SECOND, '2026-10-09T10:20:30Z')]
  const relaunched = () => [fixRecord(SHA, '2026-10-09T10:00:00Z'), rerunRecord(SHA, '2026-10-09T10:10:00Z'), relaunchRecord(SHA, '2026-10-09T10:20:00Z'), fixRecord(SHA, '2026-10-09T10:20:00Z'), escalatedRecord(SHA, '2026-10-09T10:40:00Z')]
  const seeded = (extra: Partial<RigInput> = {}) =>
    rig({ prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [storyKey(1)] })], threads: earlier(), automation: relaunched(), launches: [lost()], ...extra })
  /** The claims the hub holds after it sent the head's relaunch and its escalated Fix. */
  const spentClaims = async () => {
    const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
    for (const instance of [SHA, `${SHA}:relaunch`, `${SHA}:escalated`]) {
      const claim = await effects.claim({ subject: prKey(50), kind: 'fix', instance })
      if (!claim.claimed) throw new Error(claim.detail)
      await effects.confirm(claim.claim, { done: NOW.toISOString() })
    }
    return effects
  }

  it('launches the escalated Fix once more, with its brief, after the head spent its relaunch on a Fix with no push', async () => {
    const effects = await spentClaims()
    const r = seeded({ effects })
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
    expect(fixLaunches(r)[0]?.flags?.unsettled).toBe(true)
    const brief = String(fixLaunches(r)[0]?.flags?.escalation)
    expect(brief).toContain('First Fix: the failing test needs a database')
    expect(brief).toContain('Retry Fix: rebased on the new base')
    expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null], [prKey(50), SHA, 'escalated']])
  })

  it('launches it no third time: the record stops a hub that holds no claim, while the row still reads not-listed', async () => {
    const first = seeded()
    await first.runner.pass()
    expect(fixLaunches(first)).toHaveLength(1)
    // The relaunch went out at NOW and T3 listed nothing for it either; the row is read again with its deadline long past.
    const again = seeded({ automation: first.automation.map((a) => ({ ...a, at: a.at === NOW.toISOString() ? iso('2026-10-09T10:50:00Z') : a.at })), launches: [{ ...lost('2026-10-09T10:50:05Z'), attempts: 2 }] })
    await again.runner.pass()
    expect(fixLaunches(again)).toEqual([])
  })

  it('sends the escalation brief when the retry was a Fix on a moved base and the head has had no relaunch', async () => {
    const r = seeded({
      prs: [prSnapshot(REPO, 50, { checks: 'failure', mergeable: 'CONFLICTING', headSha: SHA, closes: [storyKey(1)] })],
      automation: [fixRecord(SHA, '2026-10-09T10:00:00Z'), baseRetryRecord(SHA, '2026-10-09T10:20:00Z'), escalatedRecord(SHA, '2026-10-09T10:40:00Z')],
      envs: [envSnapshot(REPO, 'develop', { sha: 'base-2' })],
    })
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
    expect(String(fixLaunches(r)[0]?.flags?.escalation)).toContain('Retry Fix: rebased on the new base')
    expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, 'escalated']])
  })

  it('waits 30 minutes after the launch read not-listed', async () => {
    const r = seeded({ launches: [lost('2026-10-09T11:45:00Z')] })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('relaunches nothing for a PR a merge hold now keeps for its owner', async () => {
    const r = seeded({
      prs: [{ ...prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [storyKey(1)] }), files: ['db/migrations/001.sql'] }],
      policy: { ...AUTOSTART, mergeHold: { hold: [], holdPaths: ['db/**'], labels: [] } },
    })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
    expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null]])
  })
})

// docketship#4807: the escalated Fix's launch failed on a config fault, so no thread ran. It gets the same one relaunch as a launch T3 never listed.
describe('escalated Fix whose launch failed on a config fault', () => {
  const SHA = 'sha-1-a'
  const faulted = (errorCode: LaunchRecord['errorCode'], attemptedAt = '2026-10-09T10:40:05Z', attempts = 1): LaunchRecord => ({
    threadId: threadIdFor(prKey(50), UUID(9)), subjectKey: prKey(50) as LaunchRecord['subjectKey'], kind: 'fix', commandId: UUID(90), attempts, branch: null, args: {},
    createdAt: iso('2026-10-09T10:40:05Z'), attemptedAt: iso(attemptedAt), sentAt: null, step: 'thread', errorCode, errorText: 'the launch failed', dismissedAt: null,
  })
  const earlier = () => [settledFix(1, FIRST, '2026-10-09T10:00:30Z'), settledFix(2, SECOND, '2026-10-09T10:20:30Z')]
  const escalated = () => [fixRecord(SHA, '2026-10-09T10:00:00Z'), rerunRecord(SHA, '2026-10-09T10:10:00Z'), relaunchRecord(SHA, '2026-10-09T10:20:00Z'), fixRecord(SHA, '2026-10-09T10:20:00Z'), escalatedRecord(SHA, '2026-10-09T10:40:00Z')]
  const red = () => prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [storyKey(1)] })
  const seeded = (extra: Partial<RigInput> = {}) => rig({ prs: [red()], threads: earlier(), automation: escalated(), launches: [faulted('t3-unreachable')], ...extra })

  it.each(['t3-unreachable', 't3-rejected', 'no-project', 'config-blocked'] as const)('launches the escalated Fix once more, with its brief, 30 minutes after the launch failed on %s', async (code) => {
    const r = seeded({ launches: [faulted(code)] })
    await r.runner.pass()
    expect(fixLaunches(r)).toHaveLength(1)
    expect(fixLaunches(r)[0]?.flags?.unsettled).toBe(true)
    expect(String(fixLaunches(r)[0]?.flags?.escalation)).toContain('Retry Fix: rebased on the new base')
    expect(ruleRecords(r, 'fix-relaunch')).toEqual([[prKey(50), SHA, null], [prKey(50), SHA, 'escalated']])
  })

  it('waits 30 minutes after the launch failed', async () => {
    const r = seeded({ launches: [faulted('t3-unreachable', '2026-10-09T11:45:00Z')] })
    await r.runner.pass()
    expect(fixLaunches(r)).toEqual([])
  })

  it('launches nothing more on the head sha once the relaunch also failed on a config fault, with every claim lapsed, and the note is one fix-clear counts as gated', async () => {
    const launches = [faulted('t3-unreachable')]
    const first = seeded({
      launches,
      onLaunch: () => {
        launches[0] = faulted('t3-unreachable', NOW.toISOString(), 2)
        throw new Error('connect ECONNREFUSED')
      },
    })
    await first.runner.pass()
    expect(fixLaunches(first)).toHaveLength(1)
    expect(ruleRecords(first, 'fix').at(-1)).toEqual([prKey(50), SHA, 'failed:t3-unreachable'])
    // A later hub: no claim is held, and the failed relaunch is 30 minutes old.
    const automation = first.automation.map((a) => ({ ...a, at: a.at === NOW.toISOString() ? iso('2026-10-09T10:50:00Z') : a.at }))
    const again = seeded({ automation, launches: [faulted('t3-unreachable', '2026-10-09T10:50:05Z', 2)] })
    await again.runner.pass()
    await again.runner.pass()
    expect(fixLaunches(again)).toEqual([])
    expect(classifyFixNote(noteOf(again, SHA)).kind).toBe('attempts-spent')
  })
})
