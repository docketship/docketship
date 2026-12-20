// docketship#2610 (reqts/self-healing.md) invariant `merge-stalled`: rows sat past "Auto-merges at" for four hours while a stuck claim held the lane. Each `auto` PR row gets one deadline at
// `mergesAt` + 15 minutes. When it fires and the PR is still open and still `auto`, the hub names the blocker in a fixed order (held merge claim, github lease, checks, conflict), releases a stale claim,
// and otherwise escalates the row with that reason. The test drives a manual scheduler and a fake clock, so no timer runs and no row is scanned.
import { describe, expect, it } from 'vitest'
import { claimStuckHook } from '../../../packages/hub/src/claim-stuck.ts'
import { createMergeStalled, stalledMergesOf } from '../../../packages/hub/src/merge-stalled.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import { batchRecord, type BatchState } from '../../../src/core/batch-state.ts'
import { deriveRows } from '../../../src/core/derive.ts'
import { staleNoteOf } from '../../../src/core/heal.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type PolicySnapshot, type PrSnapshot, type Row } from '../../../src/core/model.ts'
import { createEffectClaims, effectKey, type EffectRef } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { iso, MIN, pr, REPO, T0 } from '../../helpers/runtime-fixtures.ts'

const HEAD = 'a'.repeat(40)
const HOLDER = 'hub-alpha'
const PR_SUBJECT = `pr:${REPO}#7`
const MERGE: EffectRef = { subject: PR_SUBJECT, kind: 'merge', instance: `${REPO.toLowerCase()}#7:${HEAD}` }
const DAY = 24 * 60 * MIN
const POLICY = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } }

async function rig(over: { prs?: PrSnapshot[]; holds?: boolean; lane?: { records: () => AutomationRecord[]; policy: () => PolicySnapshot; autostartRepos?: () => readonly string[] | null }; records?: AutomationRecord[]; policy?: PolicySnapshot } = {}) {
  const clock = { at: T0 }
  const lease = { held: over.holds ?? true }
  const records = over.records ?? []
  const heal = await healRig()
  const store = createMemoryStateStore(() => clock.at)
  const claims = createEffectClaims({ store, holder: HOLDER, warn: () => undefined, now: () => new Date(clock.at), onHeld: claimStuckHook(heal.heal) })
  const timers: Array<{ fire: () => void; ms: number; cancelled: boolean }> = []
  const deadlines = createRowDeadlines({
    now: () => clock.at,
    schedule: (fire, ms) => {
      const timer = { fire, ms, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  })
  let prs = over.prs ?? [pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN) })]
  const rowsNow = (): Row[] => [...deriveRows({ github: { issues: [], prs, envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: over.policy ?? POLICY }, new Date(clock.at)).rows.values()]
  // The rows are the ones the last pass derived (the github runner's `onRows`), the PRs are read fresh when the deadline fires: a PR that went red since then is the checks blocker.
  let lastRows: Row[] = []
  const stalled = createMergeStalled({
    heal: heal.heal,
    deadlines,
    read: async () => ({ rows: lastRows, prs }),
    claims,
    releaseClaim: claimStuckHook(heal.heal),
    holds: async () => lease.held,
    now: () => clock.at,
    recordsOf: (subject) => records.filter((r) => r.threadId === subject),
    ...(over.lane === undefined ? {} : { lane: over.lane }),
  })
  const live = (): Array<{ fire: () => void; ms: number }> => timers.filter((t) => !t.cancelled)
  const sync = (): void => {
    lastRows = rowsNow()
    stalled.sync(lastRows)
  }
  return { clock, lease, heal, store, claims, stalled, rowsNow, live, timers, sync, setPrs: (next: PrSnapshot[]) => void (prs = next), mergesAt: (): number => Date.parse((rowsNow()[0]?.state.facts as { mergesAt: string }).mergesAt) }
}

const STALL = 15 * MIN

describe('merge-stalled (docketship#2610)', () => {
  it('registers one deadline per auto PR row at mergesAt plus 15 minutes, and none for a row that is not auto', async () => {
    const r = await rig()
    r.sync()
    expect(r.live()).toHaveLength(1)
    expect(r.live()[0]?.ms).toBe(r.mergesAt() + STALL - T0)
    r.sync()
    expect(r.live()).toHaveLength(1)
    const draft = await rig({ prs: [pr({ isDraft: true, createdAt: iso(-2 * 60 * MIN) })] })
    draft.sync()
    expect(draft.live()).toEqual([])
  })

  it('cancels the deadline when the row stops being auto, and a cancelled deadline repairs nothing', async () => {
    const r = await rig()
    r.sync()
    r.setPrs([])
    r.sync()
    expect(r.live()).toEqual([])
    expect(await r.heal.heals('merge-stalled')).toEqual([])
  })

  it('repairs a stale merge claim when it blocks the PR, once, and sees no second repair inside 24 h', async () => {
    const r = await rig()
    r.clock.at = r.mergesAt() - 20 * MIN
    await r.store.claimFenced(effectKey(MERGE), HOLDER, DAY)
    r.clock.at = T0
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.store.get(effectKey(MERGE))).toBeUndefined()
    const stalledRecords = await r.heal.heals('merge-stalled')
    expect(stalledRecords).toHaveLength(1)
    expect(stalledRecords[0]).toMatchObject({ threadId: PR_SUBJECT, key: expect.stringContaining('merge claim held by hub-alpha') })
    expect(await r.heal.heals('claim-stuck')).toHaveLength(1)
    // The same PR stalls again inside 24 h (a new claim): no second repair of either invariant.
    await r.store.claimFenced(effectKey(MERGE), HOLDER, DAY)
    r.clock.at += 40 * MIN
    await r.stalled.check(PR_SUBJECT)
    expect(await r.heal.heals('merge-stalled')).toHaveLength(1)
    expect(await r.heal.heals('claim-stuck')).toHaveLength(1)
    expect(await r.store.get(effectKey(MERGE))).toBeDefined()
  })

  // docketship#5098: the deadline reads the PRs fresh beside the rows of the last pass. #5070 and a PR of another repo wrote `checks not green` 19 s and 36 s after `docketship/done-when`
  // posted failure, and #5094 8 s after a check re-ran: the derive never reads `auto` for red, pending or conflicting checks, so the row was behind the snapshot. The next derive moves the row off `auto`.
  it.each([
    ['red', { checks: 'failure' as const }],
    ['pending', { checks: 'pending' as const }],
    ['conflicting', { mergeable: 'CONFLICTING' as const }],
  ])('records nothing for a PR whose checks went %s after the last derive, and the next derive cancels its deadline', async (_, change) => {
    const r = await rig()
    r.sync()
    const due = r.mergesAt() + STALL
    r.setPrs([pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN), ...change })])
    r.clock.at = due
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    const again = r.timers.at(-1)
    expect(again?.cancelled).toBe(false)
    expect(again?.ms).toBe(5 * MIN)
    r.clock.at += 20_000
    r.sync()
    expect(again?.cancelled).toBe(true)
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    expect(staleNoteOf(r.heal.heal.all(), PR_SUBJECT)).toBeNull()
  })

  it('escalates the row with "checks not green on <sha>" when a second look 5 minutes on still finds the row auto and the checks red', async () => {
    const r = await rig()
    r.sync()
    const due = r.mergesAt() + STALL
    r.setPrs([pr({ checks: 'failure', createdAt: iso(-2 * 60 * MIN) })])
    r.clock.at = due
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    r.clock.at += 5 * MIN
    r.timers.at(-1)?.fire()
    await r.stalled.settled()
    const records = await r.heal.heals('merge-stalled')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ threadId: PR_SUBJECT, key: `checks not green on ${HEAD}` })
    expect(staleNoteOf(r.heal.heal.all(), PR_SUBJECT)).toBe(`merge stalled: checks not green on ${HEAD}`)
    expect(await r.heal.heals('claim-stuck')).toEqual([])
  })

  // `afterPr: none` reads a red head `auto` in the derive, and the lane never merges it (`mergeCandidate` wants green checks): the row is current, so the first look names it.
  it('escalates a red PR under afterPr: none at the first look, since the derive reads it auto and the lane never merges it', async () => {
    const policy = { repos: { [REPO]: { ...POLICY.repos[REPO]!, afterPr: 'none' as const } } }
    const r = await rig({ prs: [pr({ checks: 'failure', createdAt: iso(-2 * 60 * MIN) })], policy, lane: { records: () => [], policy: () => policy } })
    r.sync()
    expect(r.live()).toHaveLength(1)
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect((await r.heal.heals('merge-stalled'))[0]).toMatchObject({ threadId: PR_SUBJECT, key: `checks not green on ${HEAD}` })
  })

  // docketship#5409: one look on 2026-12-03T20:01:58Z found the lease not held for #5270 and #5272 within 1.4 s, and the 24 h repair cap kept that note on both rows while a failed batch held them.
  it('writes nothing when a first look finds the hub without the github lease, and names the lease before the checks on a second look 5 minutes on', async () => {
    const r = await rig({ holds: false })
    r.sync()
    const due = r.mergesAt() + STALL
    r.setPrs([pr({ checks: 'failure', createdAt: iso(-2 * 60 * MIN) })])
    r.clock.at = due
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    const again = r.timers.at(-1)
    expect(again?.cancelled).toBe(false)
    expect(again?.ms).toBe(5 * MIN)
    r.clock.at += 5 * MIN
    again?.fire()
    await r.stalled.settled()
    expect((await r.heal.heals('merge-stalled'))[0]?.key).toBe('the hub does not hold the github lease')
  })

  it('writes nothing when the hub holds the lease again by the second look and the lane is working on the PR', async () => {
    const r = await rig({ holds: false })
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    r.lease.held = true
    await r.store.claimFenced(effectKey(MERGE), HOLDER, DAY)
    r.clock.at += 5 * MIN
    r.timers.at(-1)?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
  })

  it('names a merge conflict when nothing earlier blocks', async () => {
    const r = await rig()
    expect((await r.stalled.blockerOf(pr({ checks: 'success', mergeable: 'CONFLICTING' })))?.reason).toBe('the PR conflicts with develop')
  })

  it('names the merge lane itself when no blocker is found on a second look 5 minutes after the first', async () => {
    const r = await rig()
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    const again = r.timers.at(-1)
    expect(again?.cancelled).toBe(false)
    expect(again?.ms).toBe(5 * MIN)
    r.clock.at += 5 * MIN
    again?.fire()
    await r.stalled.settled()
    expect((await r.heal.heals('merge-stalled'))[0]?.key).toContain('no blocker found')
  })

  // docketship#3043: the four records written after #2656 (#2724, #2799, #3036, #3034) each preceded the PR's merge by 4 s to 3 min. The check ran when the PR reached the head of the queue, one lane tick before the merge.
  it('records nothing for a PR that heads the queue and merges before the second look', async () => {
    const r = await rig()
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    const again = r.timers.at(-1)
    r.clock.at += 4_000
    r.setPrs([])
    r.sync()
    expect(again?.cancelled).toBe(true)
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    expect(staleNoteOf(r.heal.heal.all(), PR_SUBJECT)).toBeNull()
  })

  it('starts the second look over when the PR is queued behind another PR between two looks', async () => {
    const r = await rig()
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    const firstLook = r.clock.at
    r.setPrs([pr({ checks: 'success', createdAt: iso(-120 * MIN) }), pr({ key: `pr:${REPO}#8`, number: 8, headRef: 'story/6', headSha: 'b'.repeat(40), checks: 'success', createdAt: iso(-130 * MIN) })])
    r.clock.at = firstLook + 5 * MIN
    r.sync()
    await r.stalled.check(PR_SUBJECT)
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    r.setPrs([pr({ checks: 'success', createdAt: iso(-120 * MIN) })])
    r.sync()
    r.clock.at += 5 * MIN
    await r.stalled.check(PR_SUBJECT)
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    r.clock.at += 5 * MIN
    await r.stalled.check(PR_SUBJECT)
    expect(await r.heal.heals('merge-stalled')).toHaveLength(1)
  })

  // docketship#2656: the hub filed `merge-stalled` three times in a week for PRs the lane was merging: it merges one PR per repo per tick, so a PR can wait behind others past mergesAt + 15 min, and its claim reads "held for 0 min" when its turn comes.
  it('records nothing while the lane holds an in-flight claim on the PR, checks again later, and repairs the claim once it is stuck', async () => {
    const r = await rig()
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    await r.store.claimFenced(effectKey(MERGE), HOLDER, DAY)
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    expect(await r.store.get(effectKey(MERGE))).toBeDefined()
    const again = r.timers.at(-1)
    expect(again?.cancelled).toBe(false)
    expect(again?.ms).toBe(5 * MIN)
    r.clock.at += 11 * MIN
    again?.fire()
    await r.stalled.settled()
    const records = await r.heal.heals('merge-stalled')
    expect(records).toHaveLength(1)
    expect(records[0]?.key).toContain('merge claim held by hub-alpha')
    expect(await r.heal.heals('claim-stuck')).toHaveLength(1)
    expect(await r.store.get(effectKey(MERGE))).toBeUndefined()
  })

  it('records nothing for a PR queued behind another PR of the repo (one merge per repo per tick), and escalates the PR at the head of the queue that nothing merges', async () => {
    const head = pr({ checks: 'success', createdAt: iso(-120 * MIN) })
    const queued = pr({ key: `pr:${REPO}#8`, number: 8, headRef: 'story/6', headSha: 'b'.repeat(40), checks: 'success', createdAt: iso(-110 * MIN) })
    const r = await rig({ prs: [head, queued] })
    r.sync()
    expect(r.live()).toHaveLength(2)
    const [first, second] = [...r.live()].sort((a, b) => a.ms - b.ms)
    r.clock.at = T0 + (second?.ms ?? 0)
    second?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
    first?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    r.clock.at += 5 * MIN
    r.timers.at(-1)?.fire()
    await r.stalled.settled()
    const records = await r.heal.heals('merge-stalled')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ threadId: PR_SUBJECT, key: expect.stringContaining('no blocker found') })
  })

  // docketship#5280: a PR held behind the PR whose branch the lane updated is waiting, not stalled, until that head's checks end, an hour passes, or the PR is 30 minutes past its merge time (docketship#138).
  it('records nothing for a PR the lane holds behind a lane-updated PR whose checks are running', async () => {
    const waiting = pr({ checks: 'success', createdAt: iso(-120 * MIN) })
    const updating = pr({ key: `pr:${REPO}#8`, number: 8, headRef: 'story/6', headSha: 'b'.repeat(40), checks: 'pending', createdAt: iso(-110 * MIN) })
    // The lane updated the branch 2 minutes before each look, so the hour-long hold is in force whenever the check reads it.
    let clock: { at: number } = { at: T0 }
    const updated = (): AutomationRecord => ({ threadId: updating.key, rule: 'merge-updated', key: 'c'.repeat(40), value: null, at: new Date(clock.at - 2 * MIN).toISOString() })
    const r = await rig({ prs: [waiting, updating], lane: { records: () => [updated()], policy: () => POLICY } })
    clock = r.clock
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    // docketship#138: the hold is named 30 minutes past "Auto-merges at", so the looks at 20 and 25 minutes still wait.
    for (let look = 0; look < 2; look += 1) {
      expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
      r.clock.at += 5 * MIN
      r.timers.at(-1)?.fire()
      await r.stalled.settled()
    }
    expect(await r.heal.heals('merge-stalled')).toEqual([])
  })

  // docketship#138: from 2026-12-12T23:31Z to 2026-12-13T18:10Z seven green PRs sat at "Auto-merges at" because the lane held each one as "stacks on #52" (docketship#68), and `merge-stalled` read the hold as waiting.
  // A hold `dueCandidates` names waits 30 minutes past "Auto-merges at"; after that the row's note carries the hold's reason.
  describe('a PR the lane holds 30 minutes past its merge time (docketship#138)', () => {
    const HOLD_MS = 30 * MIN
    const parent = pr({ key: `pr:${REPO}#8`, number: 8, headRef: 'story/6', headSha: 'e'.repeat(40), checks: 'pending', createdAt: iso(-200 * MIN) })

    it('records nothing for a stacked PR before the 30 minutes, then names the base PR it stacks on', async () => {
      const r = await rig({ prs: [parent, pr({ baseRef: 'story/6', checks: 'success', createdAt: iso(-2 * 60 * MIN) })] })
      r.sync()
      r.clock.at = r.mergesAt() + STALL
      await r.stalled.check(PR_SUBJECT)
      r.clock.at = r.mergesAt() + HOLD_MS - MIN
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toEqual([])
      expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
      r.clock.at = r.mergesAt() + HOLD_MS
      await r.stalled.check(PR_SUBJECT)
      const records = await r.heal.heals('merge-stalled')
      expect(records).toEqual([expect.objectContaining({ threadId: PR_SUBJECT, key: 'it stacks on #8, which has not merged' })])
      expect(staleNoteOf(r.heal.heal.all(), PR_SUBJECT)).toBe('merge stalled: it stacks on #8, which has not merged')
    })

    // docketship#299: a hub restart empties `registered`, so `sync` re-arms the passed deadline and the check runs at once. prediction#3868 got `it stacks on #3863, which has not merged` at
    // 2026-12-19T01:42Z and again at 2026-12-20T18:25Z, once the 24 h cap had lapsed, and two records of one subject in 7 days filed a self-heal story for one unchanged hold.
    it('writes no second record when the check runs again 25 h later on the same hold and the same merge time, and files no story', async () => {
      const r = await rig({ prs: [parent, pr({ baseRef: 'story/6', checks: 'success', createdAt: iso(-2 * 60 * MIN) })] })
      r.sync()
      r.clock.at = r.mergesAt() + HOLD_MS
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toHaveLength(1)
      r.clock.at += 25 * 60 * MIN
      r.heal.clock.now = new Date(r.heal.clock.now.getTime() + 25 * 60 * MIN)
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toHaveLength(1)
      expect(r.heal.gh.issues).toEqual([])
      expect(staleNoteOf(r.heal.heal.all(), PR_SUBJECT)).toBe('merge stalled: it stacks on #8, which has not merged')
    })

    it('writes a new record when the blocker changes within the same merge time', async () => {
      const stacked = pr({ baseRef: 'story/6', checks: 'success', createdAt: iso(-2 * 60 * MIN) })
      const r = await rig({ prs: [parent, stacked] })
      r.sync()
      r.clock.at = r.mergesAt() + HOLD_MS
      await r.stalled.check(PR_SUBJECT)
      r.setPrs([parent, { ...stacked, mergeable: 'CONFLICTING' }])
      r.clock.at += 25 * 60 * MIN
      r.heal.clock.now = new Date(r.heal.clock.now.getTime() + 25 * 60 * MIN)
      await r.stalled.check(PR_SUBJECT)
      r.clock.at += 5 * MIN
      await r.stalled.check(PR_SUBJECT)
      expect((await r.heal.heals('merge-stalled')).map((x) => x.key)).toEqual(['it stacks on #8, which has not merged', 'the PR conflicts with story/6'])
    })

    it('lists the stalled row with its hold reason for the readiness run, and drops it once the row leaves auto or the record predates its merge time', async () => {
      const r = await rig({ prs: [parent, pr({ baseRef: 'story/6', checks: 'success', createdAt: iso(-2 * 60 * MIN) })] })
      r.sync()
      r.clock.at = r.mergesAt() + HOLD_MS - MIN
      await r.stalled.check(PR_SUBJECT)
      expect(stalledMergesOf(r.rowsNow(), r.heal.heal.all())).toEqual([])
      r.clock.at = r.mergesAt() + HOLD_MS
      await r.stalled.check(PR_SUBJECT)
      const listed = stalledMergesOf(r.rowsNow(), r.heal.heal.all())
      expect(listed).toEqual([{ subject: PR_SUBJECT, reason: 'it stacks on #8, which has not merged', at: expect.any(String) }])
      // A record written before the row's current "Auto-merges at" belongs to an earlier episode of the row.
      expect(stalledMergesOf(r.rowsNow(), [{ threadId: PR_SUBJECT, rule: 'heal:merge-stalled', key: 'old reason', value: null, at: new Date(r.mergesAt() - MIN).toISOString() }])).toEqual([])
      // A merged PR has no auto row, so its record is history.
      expect(stalledMergesOf([], r.heal.heal.all())).toEqual([])
    })

    it('names the PR whose updated branch holds the base 30 minutes past the merge time', async () => {
      const waiting = pr({ checks: 'success', createdAt: iso(-120 * MIN) })
      const updating = pr({ key: `pr:${REPO}#8`, number: 8, headRef: 'story/6', headSha: 'b'.repeat(40), checks: 'pending', createdAt: iso(-110 * MIN) })
      let clock: { at: number } = { at: T0 }
      const updated = (): AutomationRecord => ({ threadId: updating.key, rule: 'merge-updated', key: 'c'.repeat(40), value: null, at: new Date(clock.at - 2 * MIN).toISOString() })
      const r = await rig({ prs: [waiting, updating], lane: { records: () => [updated()], policy: () => POLICY } })
      clock = r.clock
      r.sync()
      r.clock.at = r.mergesAt() + HOLD_MS
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toEqual([expect.objectContaining({ threadId: PR_SUBJECT, key: '#8 has an updated branch whose checks are running; one branch update at a time' })])
    })

    it('still records nothing for a PR queued behind another PR of the repo, however long past its merge time', async () => {
      const head = pr({ checks: 'success', createdAt: iso(-120 * MIN) })
      const queued = pr({ key: `pr:${REPO}#8`, number: 8, headRef: 'story/6', headSha: 'b'.repeat(40), checks: 'success', createdAt: iso(-110 * MIN) })
      const r = await rig({ prs: [head, queued] })
      r.sync()
      r.clock.at = Date.parse((r.rowsNow().find((row) => row.key === `pr:${REPO}#8`)?.state.facts as { mergesAt: string }).mergesAt) + 2 * HOLD_MS
      await r.stalled.check(`pr:${REPO}#8`)
      expect(await r.heal.heals('merge-stalled')).toEqual([])
    })
  })

  // docketship#4084: a PR a merge batch holds is waiting on the batch; one in a failed batch has nothing that will merge it, so the row says so.
  const BATCH_POLICY = { repos: { [REPO]: { ...POLICY.repos[REPO]!, checks: { batch: ['integration'] }, mergeBatch: { max: 4, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN } } } }
  const batchAt = (state: BatchState): AutomationRecord => batchRecord(REPO, 'develop', 'b-1', state, new Date(T0).toISOString())

  it('records nothing for a PR waiting on an open merge batch inside its time, and names a batch 15 minutes past its deadline', async () => {
    const testing: BatchState = { kind: 'testing', prs: [{ number: 8, headSha: 'b'.repeat(40) }, { number: 9, headSha: 'c'.repeat(40) }], baseSha: 'base', branch: 'docketship/batch/b-1', candidateSha: 'cand', probe: { prefix: 2 }, testBy: new Date(T0 + 24 * 60 * MIN).toISOString() }
    const r = await rig({ lane: { records: () => [batchAt(testing)], policy: () => BATCH_POLICY } })
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    await r.stalled.check(PR_SUBJECT)
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    expect(await r.stalled.blockerOf((await Promise.resolve(pr({ checks: 'success', headSha: HEAD }))))).toEqual({ reason: 'merge batch b-1 on develop is testing', waiting: true })
    r.clock.at = Date.parse(testing.testBy) + 16 * MIN
    await r.stalled.check(PR_SUBJECT)
    expect(await r.heal.heals('merge-stalled')).toEqual([expect.objectContaining({ key: 'merge batch b-1 on develop is testing' })])
  })

  // docketship#5409: #5270 and #5272 each sat a day after one red batch ran out of time bisecting, and merge-stalled named them every 24 h. A timeout blames no PR, so the lane re-forms the PR once at that head.
  it('writes nothing for a PR whose only batch at this head failed and ran out of time bisecting, while the lane re-forms it', async () => {
    const failed: BatchState = { kind: 'abandoned', reason: 'ci-timeout', red: true, prs: [{ number: 7, headSha: HEAD }, { number: 8, headSha: 'b'.repeat(40) }] }
    const lane: AutomationRecord[] = [batchAt(failed)]
    const r = await rig({ lane: { records: () => lane, policy: () => BATCH_POLICY } })
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
    // The lane's next pass forms a new batch with the PR at the same head.
    lane.push(batchRecord(REPO, 'develop', 'b-2', { kind: 'forming', prs: [{ number: 7, headSha: HEAD }], formedBy: new Date(r.clock.at + 10 * MIN).toISOString() }, new Date(r.clock.at).toISOString()))
    r.clock.at += 5 * MIN
    r.timers.at(-1)?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
  })

  it('names the failed batch on a PR whose second batch at this head also ran out of time bisecting', async () => {
    const failed = (id: string): AutomationRecord => batchRecord(REPO, 'develop', id, { kind: 'abandoned', reason: 'ci-timeout', red: true, prs: [{ number: 7, headSha: HEAD }] }, new Date(T0).toISOString())
    const r = await rig({ lane: { records: () => [failed('b-1'), failed('b-2')], policy: () => BATCH_POLICY } })
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    await r.stalled.check(PR_SUBJECT)
    expect(await r.heal.heals('merge-stalled')).toEqual([expect.objectContaining({ key: expect.stringContaining('batch b-2, which failed its checks and ran out of time bisecting') })])
  })

  // docketship#4082: a pause or a freeze window holds the lane on purpose, so the PR is waiting, not stalled.
  it('records nothing for a PR the owner paused or a freeze window holds, and looks again 5 minutes later each time', async () => {
    const pause: AutomationRecord = { threadId: `lane:${REPO.toLowerCase()}`, rule: 'merge-pause', key: null, value: 'registry outage', at: iso(-60 * MIN) }
    const r = await rig({ lane: { records: () => [pause], policy: () => POLICY } })
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    // docketship#138: the hold is named 30 minutes past "Auto-merges at", so the looks at 20 and 25 minutes still wait.
    for (let look = 0; look < 2; look += 1) {
      expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
      r.clock.at += 5 * MIN
      r.timers.at(-1)?.fire()
      await r.stalled.settled()
    }
    expect(await r.heal.heals('merge-stalled')).toEqual([])

    const frozen = await rig({ lane: { records: () => [], policy: () => ({ repos: { [REPO]: { ...POLICY.repos[REPO]!, mergeFreeze: [{ from: iso(-24 * 60 * MIN), to: iso(24 * 60 * MIN), reason: 'holiday' }] } } }) } })
    frozen.sync()
    frozen.clock.at = frozen.mergesAt() + STALL
    frozen.live()[0]?.fire()
    await frozen.stalled.settled()
    frozen.clock.at += 5 * MIN
    frozen.timers.at(-1)?.fire()
    await frozen.stalled.settled()
    expect(await frozen.heal.heals('merge-stalled')).toEqual([])
  })

  describe('a PR that waits for its done-check (docketship#4702)', () => {
    const GATED: PolicySnapshot = { repos: { [REPO]: { ...POLICY.repos[REPO]!, autostart: { max: 1, labels: [] } } } }
    const doneCheck = (value: string | null, at: number): AutomationRecord => ({ threadId: PR_SUBJECT, rule: 'done-check', key: HEAD, value, at: new Date(at).toISOString() })

    it('records nothing while a run can still report back, and names the done-check once none can', async () => {
      const records: AutomationRecord[] = []
      const r = await rig({ lane: { records: () => records, policy: () => GATED } })
      r.sync()
      r.clock.at = r.mergesAt() + STALL
      records.push(doneCheck(null, r.clock.at - 5 * MIN))
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toEqual([])
      expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
      // docketship#4770: a lost run with fewer than three starts is run again by the hub's pick, so the PR still waits.
      r.clock.at += 30 * MIN
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toEqual([])
      records.push(doneCheck(null, r.clock.at - 60 * MIN), doneCheck(null, r.clock.at - 30 * MIN))
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toEqual([expect.objectContaining({ key: 'done-check left no result at aaaaaaa after 3 runs; only a Merge press merges it' })])
    })

    // docketship#4770: the hub runs one done-check per agent machine at a time (#4742), so green heads queue for their first run. Between 2026-11-29T06:55Z and 10:07Z seven PRs that
    // waited in that queue were recorded as `waiting for done-check to finish`, and each merged once its run finished.
    it('records nothing for a head queued for its first done-check run, and looks again 5 minutes later', async () => {
      const r = await rig({ lane: { records: () => [], policy: () => GATED } })
      r.sync()
      r.clock.at = r.mergesAt() + STALL
      await r.stalled.check(PR_SUBJECT)
      r.clock.at += 60 * MIN
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toEqual([])
      expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
    })

    it('records nothing for a head whose body-edit rerun has not started, however long it queues', async () => {
      const at = T0 + 4 * 60 * MIN
      const finished: AutomationRecord = { threadId: PR_SUBJECT, rule: 'done-check-finished', key: HEAD, value: null, at: new Date(at - 50 * MIN).toISOString() }
      const edited = pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN), bodyEdit: { at: new Date(at - 40 * MIN).toISOString(), editor: { login: 'owner', isBot: false } } })
      const r = await rig({ prs: [edited], lane: { records: () => [doneCheck(null, at - 60 * MIN), finished], policy: () => GATED } })
      r.sync()
      r.clock.at = at
      await r.stalled.check(PR_SUBJECT)
      expect(await r.heal.heals('merge-stalled')).toEqual([])
      expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
    })

    it('does not read a PR as queued behind one that waits for its done-check', async () => {
      const older = pr({ checks: 'success', createdAt: iso(-130 * MIN) })
      const newer = pr({ key: `pr:${REPO}#8`, number: 8, headRef: 'story/6', headSha: 'b'.repeat(40), checks: 'success', createdAt: iso(-120 * MIN) })
      const finished: AutomationRecord = { threadId: `pr:${REPO}#8`, rule: 'done-check-finished', key: 'b'.repeat(40), value: null, at: new Date(T0).toISOString() }
      const r = await rig({ prs: [older, newer], lane: { records: () => [finished], policy: () => GATED } })
      r.sync()
      r.clock.at = r.mergesAt() + STALL
      expect(await r.stalled.blockerOf(newer)).toBeNull()
    })

    it('waits for no done-check in a repo the autostart allowlist leaves out', async () => {
      const r = await rig({ lane: { records: () => [], policy: () => GATED, autostartRepos: () => [] } })
      r.sync()
      r.clock.at = r.mergesAt() + STALL
      expect(await r.stalled.blockerOf(pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN) }))).toBeNull()
    })
  })

  // docketship#4545: the lane tried to merge docketship/docketship#4537 13 times and acme/widgets#2148 11 times, and GitHub refused each with "checks still running" (retryable: the claim is
  // released and no record is written). The check saw no claim, green snapshot checks and no queue, and wrote `no blocker found` 3.5 min and 41 s before each merge.
  it('records nothing while the lane retries a merge GitHub refused as retryable at the PR head, and looks again 5 minutes later', async () => {
    const r = await rig()
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.live()[0]?.fire()
    await r.stalled.settled()
    r.clock.at += 4 * MIN
    r.stalled.noteRefused(PR_SUBJECT, HEAD, '#7 has checks still running')
    r.clock.at += MIN
    r.timers.at(-1)?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    const again = r.timers.at(-1)
    expect(again?.cancelled).toBe(false)
    expect(again?.ms).toBe(5 * MIN)
    expect((await r.stalled.blockerOf(pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN) })))?.reason).toBe('GitHub refused the merge and the lane tries again: #7 has checks still running')
  })

  it('writes `no blocker found` when the newest retryable refusal is older than 5 minutes or names another head sha', async () => {
    const r = await rig()
    r.sync()
    r.clock.at = r.mergesAt() + STALL
    r.stalled.noteRefused(PR_SUBJECT, 'c'.repeat(40), '#7 has checks still running')
    r.live()[0]?.fire()
    await r.stalled.settled()
    r.clock.at += 5 * MIN
    r.timers.at(-1)?.fire()
    await r.stalled.settled()
    expect((await r.heal.heals('merge-stalled'))[0]?.key).toContain('no blocker found')

    const old = await rig()
    old.sync()
    old.clock.at = old.mergesAt() + STALL - 5 * MIN
    old.stalled.noteRefused(PR_SUBJECT, HEAD, '#7 has checks still running')
    old.clock.at += 5 * MIN
    old.live()[0]?.fire()
    await old.stalled.settled()
    old.clock.at += 5 * MIN
    old.timers.at(-1)?.fire()
    await old.stalled.settled()
    expect((await old.heal.heals('merge-stalled'))[0]?.key).toContain('no blocker found')
  })

  // docketship#4545: the lane queued acme/widgets#2224, #2625 and #2624 with `gh pr merge --auto` and confirmed its claim; the check then wrote `merge claim held ... confirmed done`
  // while each PR sat in, or had just left, GitHub's merge queue. `queue-ejected` names a PR the queue dropped.
  it('records nothing for a PR whose confirmed merge claim queued it at its head, with no merge-landed record after', async () => {
    const queued: AutomationRecord = { threadId: PR_SUBJECT, rule: 'merge-queued', key: `${REPO.toLowerCase()}#7`, value: JSON.stringify({ headSha: HEAD, via: 'lane' }), at: iso(-1 * MIN) }
    const r = await rig({ records: [queued] })
    r.sync()
    const taken = await r.claims.claim(MERGE)
    if (!taken.claimed) throw new Error('claim not taken')
    expect(await r.claims.confirm(taken.claim, { done: iso(0) })).toBe('ok')
    r.clock.at = r.mergesAt() + STALL + 20 * MIN
    r.live()[0]?.fire()
    await r.stalled.settled()
    expect(await r.heal.heals('merge-stalled')).toEqual([])
    expect(r.timers.at(-1)?.ms).toBe(5 * MIN)
    expect((await r.stalled.blockerOf(pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN) })))?.waiting).toBe(true)
  })

  it('still names a confirmed merge claim when the PR has no merge-queued record at its head', async () => {
    const other: AutomationRecord = { threadId: PR_SUBJECT, rule: 'merge-queued', key: `${REPO.toLowerCase()}#7`, value: JSON.stringify({ headSha: 'c'.repeat(40), via: 'lane' }), at: iso(-1 * MIN) }
    const r = await rig({ records: [other] })
    const taken = await r.claims.claim(MERGE)
    if (!taken.claimed) throw new Error('claim not taken')
    await r.claims.confirm(taken.claim, { done: iso(0) })
    r.clock.at += 20 * MIN
    expect((await r.stalled.blockerOf(pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN) })))?.reason).toBe('merge claim held by hub-alpha for 20 min, confirmed done')
  })
})
