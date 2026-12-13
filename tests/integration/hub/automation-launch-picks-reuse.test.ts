// docketship#155: the launch rules computed each rule's picks again on every pass (about 4 s of a 300 s hub profile after #106). Two passes over unchanged inputs compute each rule's picks once, and a launch
// still rests on picks computed right before it. The pick functions are wrapped to count their calls; no test spawns `gh` or reaches T3, and the launch verb is recorded.
import { describe, expect, it, vi } from 'vitest'

const { calls, counted } = vi.hoisted(() => {
  const held = new Map<string, number>()
  const wrap = <F extends (...args: never[]) => unknown>(name: string, fn: F): F =>
    ((...args: Parameters<F>) => {
      held.set(name, (held.get(name) ?? 0) + 1)
      return fn(...args)
    }) as F
  return { calls: held, counted: wrap }
})
vi.mock('../../../src/core/brief-rewrite.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/brief-rewrite.ts')>(); return { ...m, pickBriefRewrites: counted('brief-rewrite', m.pickBriefRewrites) } })
vi.mock('../../../src/core/parked-answer.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/parked-answer.ts')>(); return { ...m, pickParkedAnswers: counted('parked-answer', m.pickParkedAnswers) } })
vi.mock('../../../src/core/adopt-orphans.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/adopt-orphans.ts')>(); return { ...m, pickAdoptOrphans: counted('adopt-orphan', m.pickAdoptOrphans) } })
vi.mock('../../../src/core/recommendation-write.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/recommendation-write.ts')>(); return { ...m, pickRecommendationWrites: counted('recommendation-write', m.pickRecommendationWrites) } })
vi.mock('../../../src/core/config-block.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/config-block.ts')>(); return { ...m, pickConfigRetries: counted('config-retry', m.pickConfigRetries) } })
vi.mock('../../../src/core/outage-retry.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/outage-retry.ts')>(); return { ...m, pickOutageRetries: counted('outage-retry', m.pickOutageRetries) } })
vi.mock('../../../src/core/review-relaunch.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/review-relaunch.ts')>(); return { ...m, pickReviewRelaunches: counted('review-relaunch', m.pickReviewRelaunches) } })
vi.mock('../../../src/core/internal-retry.ts', async (orig) => { const m = await orig<typeof import('../../../src/core/internal-retry.ts')>(); return { ...m, pickInternalRetries: counted('internal-retry', m.pickInternalRetries) } })
vi.mock('../../../src/launch/moscow-review.ts', async (orig) => { const m = await orig<typeof import('../../../src/launch/moscow-review.ts')>(); return { ...m, pickMoscowReviews: counted('moscow-review', m.pickMoscowReviews) } })
vi.mock('../../../src/launch/autostart.ts', async (orig) => {
  const m = await orig<typeof import('../../../src/launch/autostart.ts')>()
  return { ...m, pickRetries: counted('retry', m.pickRetries), fixDecisionsOf: counted('fix', m.fixDecisionsOf), pickFixRetries: counted('fix-retry', m.pickFixRetries), pickAiReviews: counted('ai-review', m.pickAiReviews), pickAiFixes: counted('ai-fix', m.pickAiFixes) }
})

import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type RepoPolicy } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts } from '../../helpers/row-feed.js'
import { PICKS_REUSE_MS } from '../../../packages/hub/src/launch-picks-memo.ts'

const NOW = new Date('2026-12-13T14:00:00.000Z')
const REPO = 'acme/widgets'
const STORY = `story:${REPO}#7`
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1000).toISOString()
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }

function rig(clock: { now: Date }, maxThreads: number) {
  const held = { policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } } as never }
  const snapshot = { launches: [], foreign: [], snoozes: [], automation: [], adopted: {} }
  const github = { issues: [issueFacts(REPO, 7, { labels: ['approved'], createdAt: ago(25 * 3600), updatedAt: ago(24 * 3600 + 60) })], prs: [], envs: [], problem: null }
  const launched: Array<{ key: string; op: string }> = []
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => github as never, threads: () => [], ledger: () => snapshot as never, policy: () => held.policy,
      startQueue: () => [], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => ({}), autostartLaunches: () => [], settle: async () => undefined,
    }, () => clock.now),
    holds: async () => true,
    launch: async (key, op) => {
      launched.push({ key, op })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => clock.now }),
    machine: 'beta',
    maxThreads,
    now: () => clock.now,
    automation: { record: async () => undefined, mark: async () => undefined },
    newId: () => 'id-1',
  })
  return { runner, launched, held }
}

const snapshotOfCalls = (): Map<string, number> => new Map(calls)

describe('docketship#155: the launch rules compute their picks once over unchanged inputs', () => {
  it('computes each rule\'s picks once over two passes with nothing changed between them', async () => {
    calls.clear()
    const clock = { now: NOW }
    const r = rig(clock, 0)
    await r.runner.pass()
    const first = snapshotOfCalls()
    expect([...first.keys()].sort()).toEqual(['adopt-orphan', 'ai-fix', 'ai-review', 'brief-rewrite', 'config-retry', 'fix', 'fix-retry', 'internal-retry', 'moscow-review', 'outage-retry', 'parked-answer', 'recommendation-write', 'retry', 'review-relaunch'].sort())
    clock.now = new Date(NOW.getTime() + 5_000)
    await r.runner.pass()
    expect(snapshotOfCalls()).toEqual(first)
  })

  it('computes the picks again when an input object changes', async () => {
    calls.clear()
    const clock = { now: NOW }
    const r = rig(clock, 0)
    await r.runner.pass()
    const first = snapshotOfCalls()
    clock.now = new Date(NOW.getTime() + 5_000)
    r.held.policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } } as never
    await r.runner.pass()
    for (const [name, count] of first) expect(calls.get(name), name).toBe(count * 2)
  })

  it('computes the picks again once the reuse window has passed', async () => {
    calls.clear()
    const clock = { now: NOW }
    const r = rig(clock, 0)
    await r.runner.pass()
    const first = snapshotOfCalls()
    clock.now = new Date(NOW.getTime() + PICKS_REUSE_MS + 1)
    await r.runner.pass()
    for (const [name, count] of first) expect(calls.get(name), name).toBe(count * 2)
  })

  it('still starts the launch a pass picks, and starts it once', async () => {
    calls.clear()
    const clock = { now: NOW }
    const r = rig(clock, 4)
    await r.runner.pass()
    clock.now = new Date(NOW.getTime() + 5_000)
    await r.runner.pass()
    expect(r.launched).toEqual([{ key: STORY, op: 'start' }])
  })
})
