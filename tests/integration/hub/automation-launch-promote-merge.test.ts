// docketship#106: the hub merges its ledger about 4 times a second (77 `mergeLedger` runs in a 20 s profile), so every pass reads fresh launch lists and an identity memo on them never hits.
// A ledger merged again from the same reports reads no report launch for its kind: the promote launches of each report are found once, when the report is parsed.
// No test spawns `gh` or reaches T3: the launch verb is recorded.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { mergeLedger } from '../../../packages/hub/src/ledger-sync.ts'
import { promoteLaunches } from '../../../packages/hub/src/launch-lists.ts'
import { DEFAULT_REPO_POLICY, type RepoPolicy } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-12-04T14:57:36.000Z')
const REPO = 'acme/widgets'
const STORY = `story:${REPO}#7`
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1000).toISOString()
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }

const record = (threadId: string, kind: string): Record<string, unknown> => ({
  threadId, subjectKey: kind === 'promote' ? 'lesson:abc' : `story:${REPO}#${threadId.length}`, kind, commandId: null, attempts: 1, branch: null,
  createdAt: NOW.toISOString(), attemptedAt: NOW.toISOString(), sentAt: NOW.toISOString(), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
})

/** A reported launch whose `kind` reads are counted into `reads`. */
const counted = (threadId: string, kind: string, reads: { n: number }): Record<string, unknown> => {
  const raw = record(threadId, kind)
  delete raw.kind
  Object.defineProperty(raw, 'kind', { enumerable: true, get: () => { reads.n += 1; return kind } })
  return raw
}

function rig(reported: Array<Record<string, unknown>>, threadIds: string[], maxThreads: number) {
  // The report object stays the same between reads, as the agent link keeps one object per report until the machine sends a different one.
  const report = { launches: reported, adopted: {}, snoozes: [], automation: [] }
  const pressed: string[] = []
  const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } }) as never
  const github = () => ({ issues: [issueFacts(REPO, 7, { labels: ['approved'], createdAt: ago(25 * 3600), updatedAt: ago(24 * 3600 + 60) })], prs: [], envs: [], problem: null })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github, threads: () => threadIds.map((id) => threadFacts(id)),
      // A new merge on every read, as `createHubLedger` serves while reports and shared reads keep arriving.
      ledger: () => mergeLedger([report], undefined, () => undefined),
      policy, startQueue: () => [STORY], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => ({}), autostartLaunches: () => [], settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async () => ({ queued: false }),
    admits: async () => undefined,
    startNow: async (key) => void pressed.push(key),
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
    machine: 'beta',
    maxThreads,
    now: () => NOW,
    automation: { record: async () => undefined, mark: async () => undefined },
    newId: () => 'id-1',
  })
  return { runner, pressed }
}

describe('docketship#106: a pass over a ledger merged again from the same reports reads no launch for its kind', () => {
  it('reads the kind of no report launch when a ledger is merged again from the same report', () => {
    const reads = { n: 0 }
    const report = { launches: [counted('thr-promote', 'promote', reads), ...Array.from({ length: 50 }, (_, i) => counted(`thr-start-${i}`, 'start', reads))], adopted: {}, snoozes: [], automation: [] }
    const first = mergeLedger([report], undefined, () => undefined)
    expect(promoteLaunches(first).local.map((l) => l.threadId)).toEqual(['thr-promote'])
    const afterFirst = reads.n
    const again = mergeLedger([report], undefined, () => undefined)
    expect(again.launches).not.toBe(first.launches)
    expect(promoteLaunches(again).local.map((l) => l.threadId)).toEqual(['thr-promote'])
    expect(reads.n - afterFirst).toBe(0)
  })

  it('finds the promote launches of a shared read as a scan of the merged lists would', () => {
    const shared = (threadId: string, owner: string, kind: string, errorCode: string | null) => ({ ...record(threadId, kind), owner, machine: 'm', errorCode })
    const read = { launches: [shared('hub-promote', 'hub:alpha', 'promote', null), shared('hub-failed', 'hub:alpha', 'promote', 'thread-launch-failed'), shared('bridge-promote', 'bridge:beta', 'promote', null), shared('bridge-start', 'bridge:beta', 'start', null), shared('mine-promote', 'bridge:beta', 'promote', null)], snoozes: [], automation: [], adopted: {} }
    const reported = { launches: [record('mine-promote', 'promote'), record('mine-start', 'start')], adopted: {}, snoozes: [], automation: [] }
    const warns: string[] = []
    const merged = mergeLedger([reported], read as never, (w) => warns.push(w))
    const scanLocal = merged.launches.filter((l) => l.kind === 'promote').map((l) => l.threadId).sort()
    const scanForeign = (merged.foreign ?? []).filter((l) => l.kind === 'promote').map((l) => l.threadId).sort()
    expect(warns).toEqual([])
    expect(scanLocal).toEqual(['hub-failed', 'hub-promote', 'mine-promote'])
    expect(scanForeign).toEqual(['bridge-promote'])
    expect(promoteLaunches(merged).local.map((l) => l.threadId).sort()).toEqual(scanLocal)
    expect(promoteLaunches(merged).foreign.map((l) => l.threadId).sort()).toEqual(scanForeign)
  })

  it('counts a live promote thread against the thread cap on a freshly merged ledger', async () => {
    const r = rig([record('thr-promote', 'promote')], ['thr-promote'], 1)
    await r.runner.pass()
    await r.runner.pass()
    expect(r.pressed).toEqual([])
  })

  it('counts no promote thread that has no live thread', async () => {
    const r = rig([record('thr-promote', 'promote')], [], 1)
    await r.runner.pass()
    expect(r.pressed).toEqual([STORY])
  })
})
