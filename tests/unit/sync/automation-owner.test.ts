import { describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { RULE_NAMES } from '../../../src/core/model.js'
import { AUTOMATION_CLASSES, automationClassOf, automationOwnerKey, createHubOwnerLeases, REGISTERED_RUNNERS, HUB_OWNER_TICK_MS } from '../../../packages/core/src/automation-owner.js'
import { NON_DECISION_RULES } from '../../helpers/non-decision-rules.js'

const ALL = new Set(AUTOMATION_CLASSES)

describe('automation owner lease (docketship#2254)', () => {
  it('keys each class as automation:owner:<class>', () => {
    expect(AUTOMATION_CLASSES).toEqual(['settle', 'message', 'github', 'budget', 'launch'])
    expect(automationOwnerKey('settle')).toBe('automation:owner:settle')
  })

  it('maps every rule to one class (reqts/hub-automation.md stories 3 to 7)', () => {
    const expected: Record<string, string[]> = {
      settle: ['settle-on-done', 'settle-superseded', 'settle-blocked', 'settle-cancelled'],
      message: ['goal', 'nudge', 'wake', 'stop-wakes', 'settle-hand', 'settle-undelivered'],
      github: ['auto-merge', 'close-claimed', 'settle-untyped', 'settle-stalled'],
      budget: ['settle-guard', 'guard-ask', 'budget-stop'],
    }
    for (const [cls, rules] of Object.entries(expected)) for (const rule of rules) expect([rule, automationClassOf(rule)]).toEqual([rule, cls])
    expect(automationClassOf('no-such-rule')).toBeUndefined()
  })

  // docketship#2366: a new RULE_NAMES entry must pick a class (so a bridge skips it while the hub owns the class) or join the non-decision list.
  it('every RULE_NAMES entry has a class or is on the non-decision list, never both', () => {
    const unplaced = RULE_NAMES.filter((rule) => automationClassOf(rule) === undefined && !NON_DECISION_RULES.has(rule))
    expect(unplaced).toEqual([])
    expect(RULE_NAMES.filter((rule) => automationClassOf(rule) !== undefined && NON_DECISION_RULES.has(rule))).toEqual([])
    expect([...NON_DECISION_RULES].filter((rule) => !(RULE_NAMES as readonly string[]).includes(rule))).toEqual([])
  })

  it('maps the rules #2366 placed to the class whose runner writes them', () => {
    const expected: Record<string, string[]> = {
      settle: ['archive-quiet'],
      message: ['wake-observation'],
      github: ['shared-check-intent', 'shared-check-issue', 'shared-check-wait'],
      launch: ['quota-lane', 'quota-instance', 'lane-ok', 'quota-relaunch', 'fix', 'fix-relaunch', 'fix-rerun', 'fix-noop-base', 'fix-base-retry', 'fix-escalated', 'ai-review', 'moscow-review', 'moscow-status', 'ai-fix', 'fix-exhausted', 'fix-deferred', 'wake-parked', 'retry', 'config-retry', 'internal-retry', 'review-relaunch', 'restore', 'epic-verify', 'brief-rewrite', 'parked-answer', 'recommendation-write', 'done-check', 'post-merge', 'post-merge-fix'],
    }
    for (const [cls, rules] of Object.entries(expected)) for (const rule of rules) expect([rule, automationClassOf(rule)]).toEqual([rule, cls])
    expect([...NON_DECISION_RULES].sort()).toEqual(['batch', 'batch-candidate', 'brief-defect', 'merge-landed', 'merge-pause', 'merge-queued', 'merge-resume', 'merge-updated', 'post-merge-intent', 'ready-approval-answered', 'recurring', 'settle-row', 'status-review', 'status-review-dismissed', 'stop-request', 'verify-armed'])
  })

  it('the hub takes each listed class, renews it, and releases it on shutdown', async () => {
    let now = 0
    const store = createMemoryStateStore(() => now)
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle', 'message'], runners: ALL, ttlMs: 30_000 })
    expect(await hub.tick()).toEqual({ held: ['settle', 'message'], lost: [] })
    expect(await store.get('automation:owner:settle')).toBe('hub')
    expect(await store.get('automation:owner:github')).toBeUndefined()
    now = 20_000
    await hub.tick()
    now = 40_000
    expect(await store.get('automation:owner:settle')).toBe('hub')
    await hub.releaseAll()
    expect(await store.get('automation:owner:settle')).toBeUndefined()
    expect(hub.held()).toEqual([])
  })

  it('the hub takes no lease with an empty class list', async () => {
    const store = createMemoryStateStore()
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: [], runners: ALL })
    expect(await hub.tick()).toEqual({ held: [], lost: [] })
  })

  it('the hub reports a class it can no longer renew as lost', async () => {
    let now = 0
    const store = createMemoryStateStore(() => now)
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, ttlMs: 30_000 })
    await hub.tick()
    await store.delete('automation:owner:settle')
    await store.claimLease('automation:owner:settle', 'other-hub', 30_000)
    expect(await hub.tick()).toEqual({ held: [], lost: ['settle'] })
  })

  // docketship#2366: launch rules are mapped (`due()` emits none of them).
  it('every class lists at least one rule', () => {
    for (const cls of AUTOMATION_CLASSES) expect(RULE_NAMES.some((rule) => automationClassOf(rule) === cls)).toBe(true)
    expect(automationClassOf('auto-merge')).toBe('github')
    expect(automationClassOf('budget-stop')).toBe('budget')
  })

  it('the hub takes no lease for a class with no registered runner, and names each refused class', async () => {
    expect(REGISTERED_RUNNERS.has('launch')).toBe(true)
    // #2256 registered the message runner, so this test names a runner set without it.
    expect(REGISTERED_RUNNERS.has('message')).toBe(true)
    const store = createMemoryStateStore()
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['message'], runners: new Set(['settle', 'github', 'budget', 'launch'] as const) })
    expect(hub.refused()).toEqual(['message'])
    expect(await hub.tick()).toEqual({ held: [], lost: [] })
    expect(await store.get('automation:owner:message')).toBeUndefined()
  })

  it('a class with a registered runner that the hub did not build (canRun false) is refused and takes no lease until it can run', async () => {
    const store = createMemoryStateStore()
    let built = false
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, canRun: (cls) => cls === 'settle' && built })
    expect(hub.refused()).toEqual(['settle'])
    expect(await hub.tick()).toEqual({ held: [], lost: [] })
    expect(await store.get('automation:owner:settle')).toBeUndefined()
    expect(await hub.holds('settle')).toBe(false)
    built = true
    expect(hub.refused()).toEqual([])
    expect(await hub.tick()).toEqual({ held: ['settle'], lost: [] })
  })

  it('holds(class) is true only while the store still names this hub', async () => {
    const store = createMemoryStateStore()
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL })
    expect(await hub.holds('settle')).toBe(false)
    await hub.tick()
    expect(await hub.holds('settle')).toBe(true)
    await store.delete('automation:owner:settle')
    expect(await hub.holds('settle')).toBe(false)
  })

  // docketship#2254 flap: Alpha's hub lost `settle` when one Redis command timed out under load.
  describe('a slow renewal does not drop ownership', () => {
    const timeout = (): Promise<never> => Promise.reject(new Error('redis command timed out after 10000 ms'))

    it('retries a renewal that timed out once, inside the same tick', async () => {
      let now = 0
      const memory = createMemoryStateStore(() => now)
      let failures = 1
      let renewals = 0
      const store = { ...memory, renewLease: (key: string, holder: string, ttlMs: number) => { renewals++; return failures-- > 0 ? timeout() : memory.renewLease(key, holder, ttlMs) } }
      const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, now: () => now })
      await hub.tick()
      now = 10_000
      expect(await hub.tick()).toEqual({ held: ['settle'], lost: [] })
      expect(renewals).toBe(2)
      expect(await hub.holds('settle')).toBe(true)
    })

    it('keeps the class while its own clock says the lease is valid, and loses it once that clock runs out', async () => {
      let now = 0
      const memory = createMemoryStateStore(() => now)
      let down = false
      const store = { ...memory, renewLease: (key: string, holder: string, ttlMs: number) => (down ? timeout() : memory.renewLease(key, holder, ttlMs)), get: (key: string) => (down ? timeout() : memory.get(key)) }
      const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, ttlMs: 30_000, now: () => now })
      await hub.tick()
      down = true
      now = 10_000
      expect(await hub.tick()).toEqual({ held: ['settle'], lost: [] })
      expect(await hub.holds('settle')).toBe(true)
      now = 29_999
      expect(await hub.tick()).toEqual({ held: ['settle'], lost: [] })
      now = 30_000
      expect(await hub.tick()).toEqual({ held: [], lost: ['settle'] })
      expect(await hub.holds('settle')).toBe(false)
    })

    it('measures the own clock from before the renewal was sent', async () => {
      let now = 0
      const memory = createMemoryStateStore(() => now)
      let slow = false
      const store = { ...memory, renewLease: async (key: string, holder: string, ttlMs: number) => { if (slow) now += 9_000; return memory.renewLease(key, holder, ttlMs) } }
      const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, ttlMs: 30_000, now: () => now })
      await hub.tick()
      slow = true
      now = 10_000
      await hub.tick()
      expect(await store.get('automation:owner:settle')).toBe('hub')
    })

    it('a renewal the store answers false is lost at once, whatever the own clock says', async () => {
      let now = 0
      const store = createMemoryStateStore(() => now)
      const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, now: () => now })
      await hub.tick()
      await store.delete('automation:owner:settle')
      now = 1_000
      expect(await hub.tick()).toEqual({ held: [], lost: ['settle'] })
    })

    it('holds the key for six ticks by default, so one 10 s command timeout and its retry fit inside the lease', async () => {
      let now = 0
      const store = createMemoryStateStore(() => now)
      const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, now: () => now })
      await hub.tick()
      now = HUB_OWNER_TICK_MS * 6 - 1
      expect(await store.get('automation:owner:settle')).toBe('hub')
      now = HUB_OWNER_TICK_MS * 6
      expect(await store.get('automation:owner:settle')).toBeUndefined()
    })

    it('logs when the hub takes a class back after losing it', async () => {
      let now = 0
      const store = createMemoryStateStore(() => now)
      const lines: string[] = []
      const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, now: () => now, log: (line) => lines.push(line) })
      await hub.tick()
      expect(lines).toEqual([])
      await store.delete('automation:owner:settle')
      expect((await hub.tick()).lost).toEqual(['settle'])
      expect(await hub.tick()).toEqual({ held: ['settle'], lost: [] })
      expect(lines).toEqual(['automation owner lease regained: settle'])
    })
  })
})

// docketship#2501: Alpha's load average reached 188 and every Redis command timed out after 10 s. The hub dropped its leases and the bridges, whose renewals were timing out too, ran the classes.
describe('the hub keeps its leases through Redis timeouts until the TTL runs out (docketship#2501)', () => {
  const COMMAND_TIMEOUT_MS = 10_000
  const TTL_MS = 60_000

  /**
   * A store whose commands time out while `down.on` is set. A timed-out command starts at the clock's current time and the clock moves to `start + 10 s` when it fails,
   * so commands sent together (concurrently) cost 10 s once and commands sent one after another cost 10 s each.
   */
  function loadedStore(clock: { now: number }) {
    const memory = createMemoryStateStore(() => clock.now)
    const down = { renew: false, claim: false, claimLands: false }
    const timeout = async (): Promise<never> => {
      const start = clock.now
      await Promise.resolve()
      clock.now = Math.max(clock.now, start + COMMAND_TIMEOUT_MS)
      throw new Error('Command timed out')
    }
    const store = {
      ...memory,
      renewLease: (key: string, holder: string, ttlMs: number) => (down.renew ? timeout() : memory.renewLease(key, holder, ttlMs)),
      claimLease: async (key: string, holder: string, ttlMs: number) => {
        if (!down.claim) return memory.claimLease(key, holder, ttlMs)
        if (down.claimLands) await memory.claimLease(key, holder, ttlMs)
        return timeout()
      },
    }
    return { store, memory, down }
  }

  it('renews the five classes together, so their timeouts add up to one tick and not five', async () => {
    const clock = { now: 0 }
    const { store, down } = loadedStore(clock)
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: AUTOMATION_CLASSES, runners: ALL, now: () => clock.now })
    await hub.tick()
    down.renew = true
    clock.now = HUB_OWNER_TICK_MS
    expect(await hub.tick()).toEqual({ held: [...AUTOMATION_CLASSES], lost: [] })
    expect(clock.now).toBe(HUB_OWNER_TICK_MS + 2 * COMMAND_TIMEOUT_MS)
    expect(TTL_MS).toBe(HUB_OWNER_TICK_MS * 6)
  })

  it('keeps all five classes through ticks of timeouts while the TTL since the last renewal is not past, and hands each back once a tick ends after it', async () => {
    const clock = { now: 0 }
    const { store, down } = loadedStore(clock)
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: AUTOMATION_CLASSES, runners: ALL, now: () => clock.now })
    await hub.tick()
    down.renew = true
    for (const at of [10_000, 30_000]) {
      clock.now = at
      expect(await hub.tick()).toEqual({ held: [...AUTOMATION_CLASSES], lost: [] })
    }
    // This tick sends at 50 s and its retry fails at 70 s, ten seconds after the key last set at 0 s ran out.
    clock.now = 50_000
    expect((await hub.tick()).lost).toEqual([...AUTOMATION_CLASSES])
  })

  it('a claim that times out for one class leaves the other classes taken in the same tick', async () => {
    const clock = { now: 0 }
    const { store } = loadedStore(clock)
    const claimTimesOutForSettle = { ...store, claimLease: (key: string, holder: string, ttlMs: number) => (key === automationOwnerKey('settle') ? Promise.reject(new Error('Command timed out')) : store.claimLease(key, holder, ttlMs)) }
    const hub = createHubOwnerLeases({ store: claimTimesOutForSettle, holder: 'hub', classes: ['settle', 'message'], runners: ALL, now: () => clock.now })
    await expect(hub.tick()).resolves.toEqual({ held: ['message'], lost: [] })
  })

  it('adopts a claim that landed in the store while its reply timed out, instead of waiting out its own TTL', async () => {
    const clock = { now: 0 }
    const { store, down } = loadedStore(clock)
    down.claim = true
    down.claimLands = true
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['settle'], runners: ALL, now: () => clock.now })
    await expect(hub.tick()).resolves.toEqual({ held: [], lost: [] })
    down.claim = false
    clock.now = HUB_OWNER_TICK_MS * 2
    expect(await hub.tick()).toEqual({ held: ['settle'], lost: [] })
  })

  it('a hub that restarts under a live lease of its predecessor waits for that TTL, retakes each class once it runs out, and logs both', async () => {
    const clock = { now: 0 }
    const store = createMemoryStateStore(() => clock.now)
    for (const cls of AUTOMATION_CLASSES) await store.claimLease(automationOwnerKey(cls), 'alpha:41:old', TTL_MS)
    const lines: string[] = []
    const hub = createHubOwnerLeases({ store, holder: 'alpha:77:new', classes: AUTOMATION_CLASSES, runners: ALL, now: () => clock.now, log: (line) => lines.push(line) })
    clock.now = 5_000
    expect((await hub.tick()).held).toEqual([])
    expect(lines).toEqual(AUTOMATION_CLASSES.map((cls) => `automation owner lease of ${cls} is held by alpha:41:old; the hub retakes it when that lease runs out`))
    clock.now = TTL_MS - 1
    expect((await hub.tick()).held).toEqual([])
    expect(lines).toHaveLength(AUTOMATION_CLASSES.length)
    clock.now = TTL_MS
    expect((await hub.tick()).held).toEqual([...AUTOMATION_CLASSES])
    expect(lines.slice(AUTOMATION_CLASSES.length)).toEqual(AUTOMATION_CLASSES.map((cls) => `automation owner lease retaken after its previous holder's lease ran out: ${cls}`))
  })
})
