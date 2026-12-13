// docketship#106: the launch runner read every launch record for promote threads on each of about 6 reads a second (2.4 s of a 300 s hub profile). Two passes over an unchanged ledger scan
// the launch records for promote threads once; the slot a live promote thread holds stays counted. No test spawns `gh` or reaches T3: the launch verb is recorded.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type LaunchRecord, type RepoPolicy, type ThreadFacts } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-12-04T14:57:36.000Z')
const REPO = 'acme/widgets'
const STORY = `story:${REPO}#7`
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1000).toISOString()
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }

/** An array that counts the `filter` scans made over it; `Symbol.species` keeps a filtered copy a plain array. */
class RecordingArray<T> extends Array<T> {
  static get [Symbol.species](): ArrayConstructor {
    return Array
  }
  scans = 0
  override filter(...args: Parameters<Array<T>['filter']>): T[] {
    this.scans += 1
    return super.filter(...args)
  }
}
const recording = <T>(items: T[]): RecordingArray<T> => {
  const list = new RecordingArray<T>()
  list.push(...items)
  return list
}

const promote = (threadId: string): LaunchRecord =>
  ({ threadId, subjectKey: 'lesson:abc', kind: 'promote', commandId: null, attempts: 1, branch: null, args: {}, createdAt: NOW.toISOString(), attemptedAt: NOW.toISOString(), sentAt: NOW.toISOString(), step: 'sent', errorCode: null, errorText: null, dismissedAt: null }) as unknown as LaunchRecord

function rig(world: { launches: LaunchRecord[]; threads: ThreadFacts[]; maxThreads: number }) {
  const launches = recording(world.launches)
  const foreign = recording<LaunchRecord>([])
  // One snapshot object until the ledger changes, as `createHubLedger` serves it.
  const snapshot = { launches, foreign, snoozes: [], automation: [], adopted: {} }
  const launched: Array<{ key: string; op: string }> = []
  const pressed: string[] = []
  const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } }) as never
  const github = () => ({ issues: [issueFacts(REPO, 7, { labels: ['approved'], createdAt: ago(25 * 3600), updatedAt: ago(24 * 3600 + 60) })], prs: [], envs: [], problem: null })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github, threads: () => world.threads, ledger: () => snapshot as never, policy,
      startQueue: () => [STORY], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => ({}), autostartLaunches: () => [], settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async (key, op) => {
      launched.push({ key, op })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async (key) => void pressed.push(key),
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
    machine: 'beta',
    maxThreads: world.maxThreads,
    now: () => NOW,
    automation: { record: async () => undefined, mark: async () => undefined },
    newId: () => 'id-1',
  })
  return { runner, pressed, launches, foreign }
}

describe('docketship#106: the launch runner scans the launch records for promote threads once per ledger snapshot', () => {
  it('scans the launch records once over two passes on an unchanged ledger', async () => {
    const r = rig({ launches: [promote('thr-promote')], threads: [threadFacts('thr-promote')], maxThreads: 4 })
    await r.runner.pass()
    await r.runner.pass()
    expect(r.launches.scans).toBe(1)
    expect(r.foreign.scans).toBe(1)
  })

  it('counts a live promote thread against the thread cap, as before', async () => {
    const r = rig({ launches: [promote('thr-promote')], threads: [threadFacts('thr-promote')], maxThreads: 1 })
    await r.runner.pass()
    await r.runner.pass()
    expect(r.pressed).toEqual([])
  })

  it('counts a settled promote thread for nothing, as before', async () => {
    const r = rig({ launches: [promote('thr-promote')], threads: [threadFacts('thr-promote', { settledAt: NOW.toISOString() })], maxThreads: 1 })
    await r.runner.pass()
    expect(r.pressed).toEqual([STORY])
  })
})
