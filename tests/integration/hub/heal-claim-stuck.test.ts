// docketship#2610 (reqts/self-healing.md) invariant `claim-stuck`: a merge claim on PR #2507 outlived a Redis drop (its release failed, its ttl was 24 h) and the merge lane stalled nine PRs.
// The event is a claim call that returns `held` for a claim this hub owns, with no confirm, older than the in-flight ttl. The hub releases it through the heal runner (one repair per PR per 24 h)
// and the same call takes the claim, so the merge lane merges that PR in the same pass. No test reaches `gh`, git or T3.
import { describe, expect, it } from 'vitest'
import { createGithubRunner } from '../../../packages/hub/src/automation-github.ts'
import { testRowFeed } from '../../helpers/hub-row-feed.ts'
import { claimStuckHook } from '../../../packages/hub/src/claim-stuck.ts'
import { DEFAULT_REPO_POLICY, type PrSnapshot } from '../../../src/core/model.ts'
import { createEffectClaims, effectKey, type EffectRef } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { isMergeChecksRead, mergeChecksResponse } from '../../helpers/merge-checks-gh.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { iso, MIN, pr, REPO, T0 } from '../../helpers/runtime-fixtures.ts'

const HEAD = 'a'.repeat(40)
const HOLDER = 'hub-alpha'
const PR_SUBJECT = `pr:${REPO}#7`
const MERGE: EffectRef = { subject: PR_SUBJECT, kind: 'merge', instance: `${REPO.toLowerCase()}#7:${HEAD}` }
const DAY = 24 * 60 * MIN
const GREEN: PrSnapshot = pr({ checks: 'success', createdAt: iso(-7 * 60 * MIN) })

async function rig() {
  const clock = { at: T0 }
  const heal = await healRig()
  const store = createMemoryStateStore(() => clock.at)
  const warns: string[] = []
  const claims = createEffectClaims({ store, holder: HOLDER, warn: (m) => void warns.push(m), now: () => new Date(clock.at), onHeld: claimStuckHook(heal.heal) })
  const ghCalls: string[][] = []
  const gh = {
    run: async (args: string[]) => {
      ghCalls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' }
      if (isMergeChecksRead(args)) return { stdout: mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }]), stderr: '' }
      if (args[0] === 'repo' && args[1] === 'view') return { stdout: JSON.stringify({ defaultBranchRef: { name: 'develop' } }), stderr: '' }
      return { stdout: '', stderr: '' }
    },
  }
  const world = { github: { issues: [], prs: [GREEN], envs: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } } }
  const runner = createGithubRunner({
    rowFeed: testRowFeed({ github: () => world.github, threads: () => [], ledger: () => world.ledger, policy: () => world.policy }, () => new Date(clock.at)),
    threads: { list: async () => [], command: async () => ({}) },
    github: () => ({ github: world.github, graphs: [] }),
    ledger: () => world.ledger,
    policy: () => world.policy,
    automation: heal.writer,
    claims,
    holds: async () => true,
    gh,
    reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
    repoFile: async () => null,
    readBack: async () => ({ failed: [] }),
    inputs: { pendingRequests: () => new Set(), writableEpicIds: () => false, knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined },
    now: () => new Date(clock.at),
    newId: () => `cmd-${ghCalls.length}-${Math.random()}`,
    warn: (m) => void warns.push(m),
  })
  const merges = (): string[][] => ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'merge')
  /** A claim a pre-#2608 hub left behind: 24 h ttl, no confirm, granted `agoMs` before now. */
  const leftBehind = async (ref: EffectRef, agoMs: number, holder = HOLDER): Promise<void> => {
    const now = clock.at
    clock.at = now - agoMs
    await store.claimFenced(effectKey(ref), holder, DAY)
    clock.at = now
  }
  return { clock, heal, store, claims, runner, merges, leftBehind, warns }
}

describe('claim-stuck (docketship#2610)', () => {
  it('releases a held, unconfirmed claim older than the in-flight ttl once, and the merge lane merges that PR in the same pass', async () => {
    const r = await rig()
    await r.leftBehind(MERGE, 11 * MIN)
    await r.runner.pass()
    expect(r.merges()).toEqual([['pr', 'merge', '7', '--repo', REPO, '--squash', '--match-head-commit', HEAD]])
    const heals = await r.heal.heals('claim-stuck')
    expect(heals).toHaveLength(1)
    expect(heals[0]).toMatchObject({ threadId: PR_SUBJECT, key: effectKey(MERGE) })
    expect(heals[0]?.value).toEqual(expect.any(String))
  })

  it('releases a claim written before claims carried a grant time, as one older than the ttl', async () => {
    const r = await rig()
    await r.store.set(effectKey(MERGE), { holder: HOLDER, epoch: 1 })
    expect(await r.claims.claim(MERGE)).toMatchObject({ claimed: true })
    expect(await r.heal.heals('claim-stuck')).toHaveLength(1)
  })

  it('makes no second repair of one PR inside 24 h', async () => {
    const r = await rig()
    await r.leftBehind(MERGE, 11 * MIN)
    expect(await r.claims.claim(MERGE)).toMatchObject({ claimed: true })
    await r.store.delete(effectKey(MERGE))
    await r.leftBehind(MERGE, 12 * MIN)
    r.clock.at += 3 * 60 * MIN
    expect(await r.claims.claim(MERGE)).toMatchObject({ claimed: false, reason: 'held' })
    expect(await r.heal.heals('claim-stuck')).toHaveLength(1)
    expect(await r.store.get(effectKey(MERGE))).toBeDefined()
  })

  it.each([
    ['younger than the in-flight ttl', async (x: Awaited<ReturnType<typeof rig>>) => x.leftBehind(MERGE, 5 * MIN)],
    ['held by another holder', async (x: Awaited<ReturnType<typeof rig>>) => x.leftBehind(MERGE, 11 * MIN, 'bridge-beta')],
    ['confirmed done', async (x: Awaited<ReturnType<typeof rig>>) => {
      await x.leftBehind(MERGE, 11 * MIN)
      const held = (await x.store.get(effectKey(MERGE))) as { epoch: number }
      await x.store.writeFenced(effectKey(MERGE), held.epoch, { done: true }, DAY)
    }],
  ])('leaves a claim alone when it is %s', async (_name, seed) => {
    const r = await rig()
    await seed(r)
    expect(await r.claims.claim(MERGE)).toMatchObject({ claimed: false, reason: 'held' })
    expect(await r.heal.heals('claim-stuck')).toEqual([])
  })

  it('leaves a done-check claim alone: it keeps its 24 h ttl without a confirm on purpose', async () => {
    const r = await rig()
    const check: EffectRef = { subject: PR_SUBJECT, kind: 'check', instance: HEAD }
    const first = await r.claims.claim(check, { ttlMs: DAY })
    expect(first).toMatchObject({ claimed: true })
    r.clock.at += 20 * MIN
    expect(await r.claims.claim(check, { ttlMs: DAY })).toMatchObject({ claimed: false, reason: 'held' })
    expect(await r.heal.heals('claim-stuck')).toEqual([])
  })
})
