// docketship#3983: invariant `queue-ejected`. A PR row that reads `mergeable` (not queued) or `auto` and has a `merge-queued` record at its head sha, with no `merge-landed` record, gets one deadline at the
// record's time plus 3 minutes. When it fires, one live single-PR read decides: open at the same head and out of the queue writes one `heal:queue-ejected` record keyed at the head sha, and the row reads red.
// The test drives a manual scheduler, a fake clock and a fake live read, so no timer runs and no row is scanned.
import { describe, expect, it } from 'vitest'
import { createQueueEjected, type LivePr } from '../../../packages/hub/src/queue-ejected.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import { deriveRows } from '../../../src/core/derive.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type PrSnapshot, type Row } from '../../../src/core/model.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { iso, MIN, pr, REPO, T0 } from '../../helpers/runtime-fixtures.ts'

const HEAD = 'a'.repeat(40)
const MOVED = 'b'.repeat(40)
const PR_SUBJECT = `pr:${REPO}#7`
const GRACE = 3 * MIN
const policyOf = (autoMerge: boolean) => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge, risk: 'low' as const } } })
const record = (rule: 'merge-queued' | 'merge-landed', over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId: PR_SUBJECT, rule, key: `${REPO}#7`, value: null, at: new Date(T0).toISOString(), messageId: null, status: 'sent', ...over })
/** The record `merge-queued` writes when a merge answered `queued` (reqts/queue-merge-landing.md). */
const queued = (sha = HEAD, at = T0): AutomationRecord => record('merge-queued', { value: JSON.stringify({ headSha: sha, via: 'lane' }), at: new Date(at).toISOString() })
const open = (over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ checks: 'success', createdAt: iso(-2 * 60 * MIN), ...over })

async function rig(over: { autoMerge?: boolean; prs?: PrSnapshot[]; automation?: AutomationRecord[]; live?: LivePr; readFails?: boolean } = {}) {
  const clock = { at: T0 }
  const heal = await healRig()
  const timers: Array<{ fire: () => void; ms: number; cancelled: boolean }> = []
  const deadlines = createRowDeadlines({
    now: () => clock.at,
    schedule: (fire, ms) => {
      const timer = { fire: () => {
        timer.cancelled = true
        fire()
      }, ms, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  })
  const autoMerge = over.autoMerge ?? true
  let prs = over.prs ?? [open()]
  const automation: AutomationRecord[] = over.automation ?? [queued()]
  let live: LivePr = over.live ?? { state: 'OPEN', headSha: HEAD, inQueue: false, autoMerge: false }
  let readFails = over.readFails ?? false
  const reads: string[] = []
  const ledgerAutomation = (): AutomationRecord[] => [...automation, ...heal.ledger.ledger().automation]
  const rowsNow = (): Row[] => [...deriveRows({ github: { issues: [], prs, envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: ledgerAutomation() }, policy: policyOf(autoMerge) }, new Date(clock.at)).rows]
  const ejected = createQueueEjected({
    deadlines,
    recordsOf: (subject) => ledgerAutomation().filter((r) => r.threadId === subject),
    readPr: async (repo, number) => {
      reads.push(`${repo}#${number}`)
      if (readFails) throw new Error('gh: HTTP 502')
      return live
    },
    record: (rec, commandId) => heal.writer.record(commandId, rec),
    afterWrite: () => heal.ledger.settle(),
    now: () => clock.at,
    newId: () => `qe-${reads.length}`,
    warn: (m) => void heal.warns.push(m),
  })
  const timersLive = (): Array<{ fire: () => void; ms: number }> => timers.filter((t) => !t.cancelled)
  const sync = (): void => ejected.sync(rowsNow())
  return { clock, heal, ejected, rowsNow, sync, timers, live: timersLive, reads, setLive: (next: LivePr) => void (live = next), failReads: (on: boolean) => void (readFails = on), setPrs: (next: PrSnapshot[]) => void (prs = next), automation }
}

/** Arms the row, moves the clock to the deadline and fires it. */
async function fireOnce(r: Awaited<ReturnType<typeof rig>>): Promise<void> {
  r.sync()
  r.clock.at = T0 + GRACE
  r.live()[0]?.fire()
  await r.ejected.settled()
}

describe('queue-ejected (docketship#3983)', () => {
  it('arms one deadline at the merge-queued record plus 3 minutes for an auto row, and for a mergeable row of a repo that does not auto-merge', async () => {
    const r = await rig()
    expect(r.rowsNow()[0]?.state.facts.kind).toBe('auto')
    r.sync()
    expect(r.live()).toHaveLength(1)
    expect(r.live()[0]?.ms).toBe(GRACE)
    r.sync()
    expect(r.live()).toHaveLength(1)
    const manual = await rig({ autoMerge: false })
    expect(manual.rowsNow()[0]?.state.facts.kind).toBe('mergeable')
    manual.sync()
    expect(manual.live()).toHaveLength(1)
  })

  it('writes one heal:queue-ejected record keyed at the head sha when the live read says open, same head, not queued, and the row reads red', async () => {
    const r = await rig()
    await fireOnce(r)
    expect(r.reads).toEqual([`${REPO}#7`])
    const records = await r.heal.heals('queue-ejected')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ threadId: PR_SUBJECT, rule: 'heal:queue-ejected', key: HEAD })
    const row = r.rowsNow()[0]
    expect(row?.state.facts).toEqual({ kind: 'red', why: ['queue-ejected'] })
    expect(row?.presentation.label).toContain('removed from the merge queue')
  })

  it('writes nothing when the live read says the PR is in the queue, and looks again 5 minutes on', async () => {
    const r = await rig({ live: { state: 'OPEN', headSha: HEAD, inQueue: true, autoMerge: false } })
    await fireOnce(r)
    expect(await r.heal.heals('queue-ejected')).toEqual([])
    expect(r.rowsNow()[0]?.state.facts.kind).toBe('auto')
    const again = r.timers.at(-1)
    expect(again?.cancelled).toBe(false)
    expect(again?.ms).toBe(5 * MIN)
  })

  it('writes nothing when the live read fails, warns, and looks again 5 minutes on', async () => {
    const r = await rig({ readFails: true })
    await fireOnce(r)
    expect(await r.heal.heals('queue-ejected')).toEqual([])
    expect(r.heal.warns.join('\n')).toContain('gh: HTTP 502')
    expect(r.timers.at(-1)).toMatchObject({ cancelled: false, ms: 5 * MIN })
  })

  it('writes nothing when the head moved, or the PR merged or closed', async () => {
    for (const live of [{ state: 'OPEN', headSha: MOVED, inQueue: false, autoMerge: false }, { state: 'MERGED', headSha: HEAD, inQueue: false, autoMerge: false }, { state: 'CLOSED', headSha: HEAD, inQueue: false, autoMerge: false }]) {
      const r = await rig({ live })
      await fireOnce(r)
      expect(r.reads).toHaveLength(1)
      expect(await r.heal.heals('queue-ejected')).toEqual([])
    }
  })

  it('does not trust a snapshot: the row reads auto in the snapshot and the live read decides', async () => {
    const r = await rig({ live: { state: 'OPEN', headSha: HEAD, inQueue: true, autoMerge: false } })
    expect(r.rowsNow()[0]?.state.facts.kind).toBe('auto')
    await fireOnce(r)
    expect(r.reads).toHaveLength(1)
    expect(await r.heal.heals('queue-ejected')).toEqual([])
  })

  // docketship#5308: a live PR got `AutoMergeEnabledEvent` at 16:43:46, the hub's `merge-queued` record at 16:43:47, and `AddedToMergeQueueEvent` at 16:51:17, once its checks
  // passed. The 3-minute look at 16:46:48 read it out of the queue and wrote `heal:queue-ejected` for a PR GitHub never dropped; it merged at 16:57.
  it('writes nothing while GitHub holds the PR for auto-merge (waiting on its checks), looks again 5 minutes on, and writes once the request is gone and the PR is still out of the queue', async () => {
    const r = await rig({ live: { state: 'OPEN', headSha: HEAD, inQueue: false, autoMerge: true } })
    await fireOnce(r)
    expect(await r.heal.heals('queue-ejected')).toEqual([])
    expect(r.rowsNow()[0]?.state.facts.kind).toBe('auto')
    expect(r.timers.at(-1)).toMatchObject({ cancelled: false, ms: 5 * MIN })
    r.setLive({ state: 'OPEN', headSha: HEAD, inQueue: true, autoMerge: false })
    r.clock.at += 5 * MIN
    r.timers.at(-1)?.fire()
    await r.ejected.settled()
    expect(await r.heal.heals('queue-ejected')).toEqual([])
    r.setLive({ state: 'OPEN', headSha: HEAD, inQueue: false, autoMerge: false })
    r.clock.at += 5 * MIN
    r.timers.at(-1)?.fire()
    await r.ejected.settled()
    expect(await r.heal.heals('queue-ejected')).toHaveLength(1)
    expect(r.reads).toHaveLength(3)
  })

  it('arms nothing for a row the snapshot reads queued, and cancels the deadline of an armed row once the snapshot shows the entry', async () => {
    const inQueue = await rig({ prs: [open({ inMergeQueue: true })] })
    expect(inQueue.rowsNow()[0]?.state.facts).toEqual({ kind: 'mergeable', queued: true })
    inQueue.sync()
    expect(inQueue.live()).toEqual([])
    const r = await rig()
    r.sync()
    expect(r.live()).toHaveLength(1)
    r.setPrs([open({ inMergeQueue: true })])
    r.sync()
    expect(r.live()).toEqual([])
    r.clock.at = T0 + 24 * 60 * MIN
    await r.ejected.settled()
    expect(r.reads).toEqual([])
  })

  it('arms nothing for a row with no merge-queued record, a landed one, or a record with no head sha', async () => {
    const none = await rig({ automation: [] })
    none.sync()
    expect(none.live()).toEqual([])
    const landed = await rig({ automation: [queued(), record('merge-landed')] })
    landed.sync()
    expect(landed.live()).toEqual([])
    const broken = await rig({ automation: [{ ...queued(), value: 'not json' }] })
    broken.sync()
    expect(broken.live()).toEqual([])
  })

  it('arms nothing for a draft row or a row that reads red for its checks', async () => {
    const draft = await rig({ prs: [open({ isDraft: true })] })
    draft.sync()
    expect(draft.live()).toEqual([])
    const red = await rig({ prs: [open({ checks: 'failure' })] })
    red.sync()
    expect(red.live()).toEqual([])
  })

  it('writes nothing on a second fire once the record exists, and arms nothing for the sha again', async () => {
    const r = await rig()
    await fireOnce(r)
    expect(await r.heal.heals('queue-ejected')).toHaveLength(1)
    r.ejected.fire(PR_SUBJECT)
    await r.ejected.settled()
    expect(await r.heal.heals('queue-ejected')).toHaveLength(1)
    expect(r.reads).toHaveLength(1)
    // The row now reads red, so a standing pass has no candidate row and the deadline stays cancelled.
    r.sync()
    expect(r.live()).toEqual([])
  })

  it('a push gives a new head sha, which has no record and reads auto again', async () => {
    const r = await rig()
    await fireOnce(r)
    expect(r.rowsNow()[0]?.state.facts.kind).toBe('red')
    r.setPrs([open({ headSha: MOVED })])
    expect(r.rowsNow()[0]?.state.facts.kind).toBe('auto')
  })

  it('a second ejection on a new head sha inside 24 hours writes its own record', async () => {
    const r = await rig()
    await fireOnce(r)
    r.setPrs([open({ headSha: MOVED })])
    r.automation.push(queued(MOVED, r.clock.at))
    r.setLive({ state: 'OPEN', headSha: MOVED, inQueue: false, autoMerge: false })
    r.sync()
    r.clock.at += GRACE
    r.live().at(-1)?.fire()
    await r.ejected.settled()
    const records = await r.heal.heals('queue-ejected')
    expect(records.map((x) => x.key).sort()).toEqual([HEAD, MOVED].sort())
  })

  it('arms and writes heal:queue-ejected for a held (needs-review) PR ejected after an owner Merge press', async () => {
    const r = await rig({
      prs: [open({ labels: ['needs-review'] })],
      automation: [record('merge-queued', { value: JSON.stringify({ headSha: HEAD, via: 'press' }), at: new Date(T0).toISOString() })],
    })
    expect(r.rowsNow()[0]?.state.facts.kind).toBe('needs-review')
    await fireOnce(r)
    expect(r.reads).toEqual([`${REPO}#7`])
    const records = await r.heal.heals('queue-ejected')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ threadId: PR_SUBJECT, rule: 'heal:queue-ejected', key: HEAD })
    const row = r.rowsNow()[0]
    expect(row?.state.facts).toEqual({ kind: 'red', why: ['queue-ejected'] })
    expect(row?.presentation.label).toContain('removed from the merge queue')
  })
})
