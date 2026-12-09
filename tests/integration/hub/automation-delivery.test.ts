// docketship#2306: the delivery module the hub's settle, budget, GitHub and message runners share. The claims are the bridge's own over a shared memory store, as the runner tests use them;
// the `automation` set is a map the test reads back the way a bridge or a restarted hub reads the shared set. No test reaches `gh` or T3.
import { describe, expect, it } from 'vitest'
import { LEASE_LOST, backoffUntil, isSpent, resendDelivery, startDelivery, type DeliveryAttempt, type DeliveryDeps, type RecordBase } from '../../../packages/hub/src/automation-delivery.ts'
import { MAX_SEND_ATTEMPTS, due, sendBackoff } from '../../../src/core/automation.js'
import { DEFAULT_BUDGETS, type AutomationAction, type AutomationRecord, type Row, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createEffectClaims, effectRefOf } from '../../../src/state/effect-claims.js'

const T0 = new Date('2026-10-09T12:00:00.000Z')
const STORY: SubjectKey = 'story:o/r#1'
const THREAD = 'thread-1'
const ACTION: AutomationAction = { rule: 'settle-on-done', threadId: THREAD, subject: STORY }
const BASE: RecordBase = { threadId: THREAD, rule: 'settle-on-done', key: null, value: null }
const EFFECT = effectRefOf(STORY, 'settle', BASE)

function rig(options: { holds?: () => boolean; journal?: DeliveryDeps['journal'] } = {}) {
  const state = createMemoryStateStore()
  const clock = { at: T0.getTime() }
  const now = (): Date => new Date(clock.at)
  const claimsOf = (holder: string) => createEffectClaims({ store: state, holder, warn: () => undefined, now })
  const store = new Map<string, AutomationRecord>()
  const warnings: string[] = []
  const deps: DeliveryDeps = {
    claims: claimsOf('hub'),
    holds: async () => (options.holds ?? (() => true))(),
    now,
    put: async (id, record) => void store.set(id, record),
    mark: async (id, status, record) => void store.set(id, { ...record, status }),
    warn: (message) => void warnings.push(message),
    ...(options.journal === undefined ? {} : { journal: options.journal }),
  }
  let sends = 0
  let nextId = 0
  const start = (send: () => Promise<unknown> = async () => undefined, over: Partial<Parameters<typeof startDelivery>[1]> = {}) =>
    startDelivery(deps, {
      effect: EFFECT,
      create: () => ({ id: `hub:${++nextId}`, record: BASE, payload: { action: ACTION } }),
      send: async () => {
        sends += 1
        await send()
        return 'out'
      },
      ...over,
    })
  const resend = (record: AutomationRecord, over: Partial<Parameters<typeof resendDelivery>[3]> = {}, send: () => Promise<unknown> = async () => undefined) =>
    resendDelivery(deps, record, record.commandId ?? 'hub:1', {
      send: async () => {
        sends += 1
        await send()
        return 'out'
      },
      payload: (claim) => ({ action: ACTION, ...(claim === undefined ? {} : { claim }) }),
      ...over,
    })
  /** The record the store holds, with its id as `commandId`, as `readSharedLedger` returns it. */
  const stored = (id: string): AutomationRecord => {
    const record = store.get(id)
    if (record === undefined) throw new Error(`no record ${id}`)
    return { ...record, commandId: id }
  }
  return { deps, store, warnings, start, resend, stored, claimsOf, sends: () => sends, advance: (ms: number) => void (clock.at += ms), now }
}

const failing = async (): Promise<never> => {
  throw new Error('T3 unreachable')
}

describe('the hub delivery module (docketship#2306)', () => {
  it('claims, writes the pending record with action and claim, and marks it sent', async () => {
    const r = rig()
    const result = await r.start()
    expect(result).toEqual({ outcome: 'sent', id: 'hub:1', value: 'out' })
    expect(r.sends()).toBe(1)
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'sent', attempts: 1, payload: { action: ACTION, claim: expect.objectContaining({ key: expect.stringContaining('effect:') }) } }))
  })

  it('sends nothing and writes nothing when another bridge holds the claim', async () => {
    const r = rig()
    const other = await r.claimsOf('bridge').claim(EFFECT)
    expect(other.claimed).toBe(true)
    expect(await r.start()).toEqual({ outcome: 'held', detail: expect.any(String) })
    expect(r.sends()).toBe(0)
    expect(r.store.size).toBe(0)
  })

  it('does not send, and does not mark sent, when holds() is false before the effect', async () => {
    const holds = { now: true }
    const r = rig({ holds: () => holds.now })
    holds.now = false
    expect(await r.start()).toEqual({ outcome: 'lost', claim: expect.objectContaining({ key: expect.stringContaining('effect:') }) })
    expect(r.sends()).toBe(0)
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'pending', attempts: 1 }))
  })

  it('leaves the record pending when the send returns the lease-lost marker', async () => {
    const r = rig()
    expect(await r.start(async () => undefined, { send: async () => LEASE_LOST })).toEqual({ outcome: 'lost', claim: expect.objectContaining({ key: expect.stringContaining('effect:') }) })
    expect(r.store.get('hub:1')?.status).toBe('pending')
  })

  it('leaves a failed send pending with its attempt count and attemptedAt, and retries only after the backoff', async () => {
    const r = rig()
    const first = await r.start(failing)
    expect(first).toEqual(expect.objectContaining({ outcome: 'failed', retryAt: T0.getTime() + sendBackoff(1) }))
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'pending', attempts: 1, attemptedAt: T0.toISOString() }))
    const early = await r.resend(r.stored('hub:1'))
    expect(early).toEqual({ outcome: 'wait', readyAt: T0.getTime() + sendBackoff(1) })
    expect(r.sends()).toBe(1)
    r.advance(sendBackoff(1))
    expect(await r.resend(r.stored('hub:1'))).toEqual({ outcome: 'sent', id: 'hub:1', value: 'out' })
    expect(r.sends()).toBe(2)
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'sent', attempts: 2, attemptedAt: new Date(T0.getTime() + sendBackoff(1)).toISOString() }))
  })

  /** A send that fails with a different message each call, so no two attempts repeat an error. */
  const failingDifferently = (): (() => Promise<never>) => {
    let n = 0
    return async () => {
      n += 1
      throw new Error(`T3 unreachable ${n}`)
    }
  }

  it('counts each failed resend and drops the record once MAX_SEND_ATTEMPTS sends have failed with different errors', async () => {
    const r = rig()
    const different = failingDifferently()
    await r.start(different)
    for (let attempt = 1; attempt < MAX_SEND_ATTEMPTS; attempt += 1) {
      r.advance(sendBackoff(attempt))
      expect(await r.resend(r.stored('hub:1'), {}, different)).toEqual(expect.objectContaining({ outcome: 'failed' }))
      expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'pending', attempts: attempt + 1 }))
    }
    expect(r.sends()).toBe(MAX_SEND_ATTEMPTS)
    expect(isSpent(MAX_SEND_ATTEMPTS)).toBe(true)
    r.advance(sendBackoff(MAX_SEND_ATTEMPTS))
    expect(await r.resend(r.stored('hub:1'), { spent: (limit) => ({ warn: `dropped after ${limit} failed sends` }) })).toEqual({ outcome: 'dropped' })
    expect(r.sends()).toBe(MAX_SEND_ATTEMPTS)
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'dropped', rule: 'settle-on-done', threadId: THREAD }))
    expect(r.warnings).toEqual([`dropped after ${MAX_SEND_ATTEMPTS} failed sends`])
  })

  // Every runner drops a spent record without waiting out its backoff.
  it('drops a spent record before its backoff ends, as the bridge does', async () => {
    const r = rig()
    await r.start(failing)
    r.store.set('hub:1', { ...r.stored('hub:1'), attempts: MAX_SEND_ATTEMPTS, attemptedAt: r.now().toISOString() })
    expect(await r.resend(r.stored('hub:1'))).toEqual({ outcome: 'dropped' })
    expect(r.store.get('hub:1')?.status).toBe('dropped')
  })

  // docketship#4273: a second failure with the first one's error text drops the record, and the journal event names that error.
  it('drops a record whose second attempt fails with the same error as its first, and journals the repeated error', async () => {
    const journal: DeliveryAttempt[] = []
    const r = rig({ journal: (attempt) => void journal.push(attempt) })
    await r.start(failing)
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'pending', attempts: 1, lastError: 'T3 unreachable' }))
    r.advance(sendBackoff(1))
    expect(await r.resend(r.stored('hub:1'), {}, failing)).toEqual({ outcome: 'dropped' })
    expect(r.sends()).toBe(2)
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'dropped', attempts: 2 }))
    expect(journal.map((a) => [a.outcome, a.error, a.reason])).toEqual([
      ['failed', 'T3 unreachable', undefined],
      ['failed', 'T3 unreachable', undefined],
      ['dropped', 'T3 unreachable', 'repeated-error'],
    ])
    r.advance(sendBackoff(2))
    expect(r.sends()).toBe(2)
  })

  it('keeps the backoff and the cap when the second attempt fails with a different error', async () => {
    const r = rig()
    const different = failingDifferently()
    await r.start(different)
    r.advance(sendBackoff(1))
    const second = await r.resend(r.stored('hub:1'), {}, different)
    expect(second).toEqual(expect.objectContaining({ outcome: 'failed', retryAt: r.now().getTime() + sendBackoff(2) }))
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'pending', attempts: 2, lastError: 'T3 unreachable 2' }))
  })

  it('does not drop an exempt rule for a repeated error', async () => {
    const r = rig()
    await r.start(failing)
    r.advance(sendBackoff(1))
    expect(await r.resend(r.stored('hub:1'), { exempt: true }, failing)).toEqual(expect.objectContaining({ outcome: 'failed' }))
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'pending', attempts: 2 }))
  })

  it('does not drop an exempt rule after MAX_SEND_ATTEMPTS and sends it again', async () => {
    const r = rig()
    await r.start(failing)
    r.store.set('hub:1', { ...r.stored('hub:1'), attempts: MAX_SEND_ATTEMPTS + 3, attemptedAt: r.now().toISOString() })
    r.advance(backoffUntil(r.now(), MAX_SEND_ATTEMPTS + 3) - r.now().getTime())
    expect(await r.resend(r.stored('hub:1'), { exempt: true })).toEqual({ outcome: 'sent', id: 'hub:1', value: 'out' })
    expect(r.store.get('hub:1')).toEqual(expect.objectContaining({ status: 'sent', attempts: MAX_SEND_ATTEMPTS + 4 }))
  })

  it('does not resend while holds() is false, and leaves the record pending', async () => {
    const holds = { now: true }
    const r = rig({ holds: () => holds.now })
    await r.start(failing)
    r.advance(sendBackoff(1))
    holds.now = false
    expect(await r.resend(r.stored('hub:1'))).toEqual({ outcome: 'stop' })
    expect(r.sends()).toBe(1)
    expect(r.store.get('hub:1')?.status).toBe('pending')
  })

  it('does not resend a record whose claim another holder has taken over', async () => {
    const r = rig()
    await r.start(failing)
    r.advance(sendBackoff(1))
    const record = r.stored('hub:1')
    const held = record.payload?.claim
    if (held === undefined) throw new Error('the record carries no claim')
    // The hub's claim is freed and a bridge takes the same effect, so the record's claim is stale.
    await r.deps.claims?.release?.(held)
    expect((await r.claimsOf('bridge').claim(EFFECT)).claimed).toBe(true)
    expect(await r.deps.claims?.confirm(held, {})).toBe('stale')
    expect(await r.resend(record, { fence: () => ({ drop: { reason: 'claim-lapsed', warn: 'its claim lapsed' } }) })).toEqual({ outcome: 'dropped' })
    expect(r.sends()).toBe(1)
    expect(r.store.get('hub:1')?.status).toBe('dropped')
  })

  it('still spends the rule for due() when the record is dropped', async () => {
    const r = rig()
    const thread: ThreadFacts = {
      threadId: THREAD, createdAt: T0.toISOString(), updatedAt: T0.toISOString(), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null,
      parentThreadId: null, pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: T0.toISOString(), runId: null }], messages: [], openUserInput: null, subagents: [],
    }
    const row: Row = {
      key: STORY, kind: 'story', repo: 'o/r', title: STORY, url: 'https://github.com/o/r/issues/1',
      state: { kind: 'busy', work: { kind: 'ended', thread: { threadId: THREAD }, ending: { kind: 'claims-done' }, draining: false }, facts: { kind: 'closed', how: 'done', reviewItems: [] } },
      presentation: { section: 'running', label: 'x', actions: [] },
      annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
      hidden: false,
    }
    const dueWith = (automation: AutomationRecord[]): AutomationAction[] =>
      due({ rows: [row], bound: new Map(), allThreads: new Map([[THREAD, thread]]), launches: [], automation, prs: [], issues: [], budgets: DEFAULT_BUDGETS, now: new Date(T0.getTime() + 3_600_000) })
    expect(dueWith([])).toEqual([ACTION])
    await r.start(failing)
    for (let attempt = 1; attempt < MAX_SEND_ATTEMPTS; attempt += 1) {
      r.advance(sendBackoff(attempt))
      await r.resend(r.stored('hub:1'), {}, failing)
    }
    r.advance(sendBackoff(MAX_SEND_ATTEMPTS))
    await r.resend(r.stored('hub:1'))
    expect(r.store.get('hub:1')?.status).toBe('dropped')
    expect(dueWith([...r.store.values()])).toEqual([])
  })

  it('sends a record with no claim when the runner passes no effect', async () => {
    const r = rig()
    const result = await r.start(async () => undefined, { effect: null, create: () => ({ id: 'hub:9', record: BASE }) })
    expect(result.outcome).toBe('sent')
    expect(r.store.get('hub:9')?.payload).toBeUndefined()
  })
})
