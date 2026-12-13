// docketship#2254: a per-class owner lease decides whether the bridges or the hub run a class of automation rules (reqts/hub-automation.md).
import type { KeyValue, Leases } from '../../../src/ports/state-store.js'
import { createSyncLease, type SyncLease } from './lease.ts'

export const AUTOMATION_CLASSES = ['settle', 'message', 'github', 'budget', 'launch'] as const
export type AutomationClass = (typeof AUTOMATION_CLASSES)[number]

/** How often the hub renews its leases (`serve-live.ts`). */
export const HUB_OWNER_TICK_MS = 10_000
/** Six ticks: one state store command timeout is 10 s (`COMMAND_TIMEOUT_MS`), so a renewal that times out, its retry in the same tick, and the next tick all land before the key expires. A bridge resumes a class this long after a hub dies. */
const LEASE_TTL_MS = HUB_OWNER_TICK_MS * 6

/** The store key of a class's owner lease. */
export const automationOwnerKey = (cls: AutomationClass): string => `automation:owner:${cls}`

/** The class that runs each rule (reqts/hub-automation.md stories 3 to 7); undefined for a rule no class lists. */
const CLASS_OF_RULE: Readonly<Record<string, AutomationClass>> = {
  'settle-on-done': 'settle',
  'settle-superseded': 'settle',
  // docketship#5286: the settle runner reads GitHub for a thread whose subject has no row, and settles it once the issue or PR reads closed.
  'settle-closed': 'settle',
  'settle-blocked': 'settle',
  'settle-cancelled': 'settle',
  // docketship#4089: the settle runner checks a done claim with the repo's verify command before it settles the thread, and sends the first failure back.
  'verify-gate': 'settle',
  'verify-feedback': 'settle',
  // Born in the wake send's failure path and resumed from the bridge's outbox, claims and timer heap, so it runs with the message class (#2256), not the hub's settle runner (#2255).
  'settle-undelivered': 'message',
  goal: 'message',
  nudge: 'message',
  wake: 'message',
  'stop-wakes': 'message',
  'settle-hand': 'message',
  'auto-merge': 'github',
  'close-claimed': 'github',
  'close-epic': 'github',
  'close-superseded': 'github',
  'reviewer-nudge': 'github',
  'approval-nudge': 'github',
  'settle-untyped': 'github',
  'settle-stalled': 'github',
  'settle-guard': 'budget',
  'guard-ask': 'budget',
  'budget-stop': 'budget',
  // docketship#2366: the hub's settle runner writes `archive-quiet` (the archive reconcile, `automation-settle.ts`).
  'archive-quiet': 'settle',
  // The hub message runner writes the wake probe record (`automation-message.ts`).
  'wake-observation': 'message',
  // `reconcileSharedChecks` runs in the hub github runner (`automation-github.ts`) and is skipped on a bridge while the hub owns github.
  'shared-check-intent': 'github',
  'shared-check-issue': 'github',
  'shared-check-wait': 'github',
  // The launch rules and the quota lane ledger run in `automation-launch.ts` on the hub.
  'quota-lane': 'launch',
  'quota-instance': 'launch',
  'lane-ok': 'launch',
  'quota-relaunch': 'launch',
  fix: 'launch',
  'fix-relaunch': 'launch',
  // The hub's retry of a Fix that settled with no push (`fix-retry.ts`); a bridge does not run it.
  'fix-rerun': 'launch',
  'fix-noop-base': 'launch',
  'fix-base-retry': 'launch',
  'fix-escalated': 'launch',
  'status-rerun': 'launch', 'fix-closed': 'launch', 'story-reopened': 'launch', // docketship#4856: the hub's retry and close of stuck automation (`stuck-automation.ts`)
  'develop-red': 'launch', 'develop-green': 'launch', 'stale-red-update': 'launch', // docketship#3844
  'ai-review': 'launch',
  'moscow-review': 'launch', // docketship#4303
  'moscow-status': 'launch', // docketship#5182
  'ai-fix': 'launch',
  'fix-exhausted': 'launch',
  'fix-deferred': 'launch',
  'wake-parked': 'launch',
  retry: 'launch',
  'config-retry': 'launch',
  'internal-retry': 'launch',
  'review-relaunch': 'launch',
  'outage-retry': 'launch',
  restore: 'launch',
  'epic-verify': 'launch',
  'brief-rewrite': 'launch',
  'parked-answer': 'launch',
  'adopt-orphan': 'launch',
  'recommendation-write': 'launch',
  'done-check': 'launch', 'done-check-finished': 'launch',
  'post-merge': 'launch',
  // docketship#167: the launch class dry-runs open stories after a merge and records each run, and the merge it has read.
  'looks-done': 'launch',
  'looks-done-pass': 'launch',
  'post-merge-fix': 'launch',
}

/** The classes the hub can run today. A class story (#2255 to #2259) adds its class here when its runner lands; until then the hub takes no lease for it, so the bridges keep running it. */
export const REGISTERED_RUNNERS: ReadonlySet<AutomationClass> = new Set<AutomationClass>(['settle', 'message', 'budget', 'github', 'launch'])

export function automationClassOf(rule: string): AutomationClass | undefined {
  return CLASS_OF_RULE[rule]
}

/** Parses `--automation-classes a,b`; a name outside the five classes is an error string. */
export function parseAutomationClasses(list: string): AutomationClass[] | string {
  const out: AutomationClass[] = []
  for (const name of list.split(',').map((n) => n.trim()).filter((n) => n !== '')) {
    const cls = AUTOMATION_CLASSES.find((c) => c === name)
    if (cls === undefined) return `--automation-classes names unknown class "${name}"; classes are ${AUTOMATION_CLASSES.join(', ')}`
    if (!out.includes(cls)) out.push(cls)
  }
  return out
}

export interface HubOwnerLeases {
  /** Renews each held lease and tries to take each listed class not held. */
  tick(): Promise<{ held: AutomationClass[]; lost: AutomationClass[] }>
  held(): AutomationClass[]
  releaseAll(): Promise<void>
  /** True when the store still names this hub as the class's owner right now. A class runner calls it before each effect, so a lease that lapsed mid-pass stops the next effect. */
  holds(cls: AutomationClass): Promise<boolean>
  /** The listed classes with no registered runner; the hub takes no lease for them. */
  refused(): AutomationClass[]
}

/** The hub takes a lease only for a listed class that has a registered runner and that `canRun` (when given) says the hub built: a lease with no runner behind it would stop the bridges and run nothing. */
export function createHubOwnerLeases({ store, holder, classes: listed, runners, canRun, ttlMs = LEASE_TTL_MS, now = Date.now, log }: { store: Leases & KeyValue; holder: string; classes: readonly AutomationClass[]; runners: ReadonlySet<AutomationClass>; canRun?: (cls: AutomationClass) => boolean; ttlMs?: number; now?: () => number; log?: (line: string) => void }): HubOwnerLeases {
  // #2255: `canRun` is asked on every call, so a class whose runner the hub builds later (or never: `--allow-commands` off) is refused until it is built.
  const runnable = (cls: AutomationClass): boolean => runners.has(cls) && (canRun?.(cls) ?? true)
  const classes = listed.filter((cls) => runners.has(cls))
  const leases = new Map<AutomationClass, SyncLease>(classes.map((cls) => [cls, createSyncLease({ store, key: automationOwnerKey(cls), holder, ttlMs })]))
  const held = new Set<AutomationClass>()
  // The time the newest confirmed claim or renewal was sent. The store's expiry starts after that, so `renewedAt + ttlMs` is a lower bound on when the key can lapse.
  const renewedAt = new Map<AutomationClass, number>()
  const lostBefore = new Set<AutomationClass>()
  const validByOwnClock = (cls: AutomationClass): boolean => now() - (renewedAt.get(cls) ?? Number.NEGATIVE_INFINITY) < ttlMs
  /** True or false when the store answered; 'unknown' when two sends in a row failed (a command timeout), so the key may still be ours. */
  const renewTwice = async (cls: AutomationClass, lease: SyncLease): Promise<boolean | 'unknown'> => {
    const sentAt = now()
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const renewed = await lease.renew()
        if (renewed) renewedAt.set(cls, sentAt)
        return renewed
      } catch (error) {
        log?.(`automation owner lease renewal of ${cls} failed${attempt === 0 ? ', retrying' : ''}: ${errorText(error)}`)
      }
    }
    return 'unknown'
  }
  // A class whose lease another holder had when the hub asked: the hub logs the wait once, and logs again when it retakes the class.
  const blockedBy = new Set<AutomationClass>()
  // A class whose claim timed out: the key may already name this hub, so the next tick renews before it claims.
  const claimUnsure = new Set<AutomationClass>()
  const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  const taken = (cls: AutomationClass, sentAt: number): void => {
    held.add(cls)
    renewedAt.set(cls, sentAt)
    claimUnsure.delete(cls)
    if (lostBefore.delete(cls)) {
      blockedBy.delete(cls)
      log?.(`automation owner lease regained: ${cls}`)
    } else if (blockedBy.delete(cls)) log?.(`automation owner lease retaken after its previous holder's lease ran out: ${cls}`)
  }
  const acquire = async (cls: AutomationClass, lease: SyncLease): Promise<void> => {
    const sentAt = now()
    try {
      if (claimUnsure.has(cls) && (await lease.renew())) return taken(cls, sentAt)
      if (await lease.tryAcquire()) return taken(cls, sentAt)
    } catch (error) {
      claimUnsure.add(cls)
      log?.(`automation owner lease claim of ${cls} failed, retrying next tick: ${errorText(error)}`)
      return
    }
    claimUnsure.delete(cls)
    if (blockedBy.has(cls)) return
    blockedBy.add(cls)
    const other = await store.get(automationOwnerKey(cls)).then((value) => (typeof value === 'string' ? value : 'another holder'), () => 'another holder')
    log?.(`automation owner lease of ${cls} is held by ${other}; the hub retakes it when that lease runs out`)
  }
  return {
    refused: () => listed.filter((cls) => !runnable(cls)),
    // A read that fails under load falls back to the own clock; a read that answers decides.
    holds: async (cls) => {
      if (!runnable(cls) || !held.has(cls)) return false
      try {
        return (await leases.get(cls)?.holds()) === true
      } catch {
        return validByOwnClock(cls)
      }
    },
    held: () => classes.filter((cls) => held.has(cls)),
    // docketship#2501: each class settles on its own, and all classes run together. A command timeout is 10 s, so classes one after another would spend 100 s on five classes
    // that all time out, longer than the TTL. One class's failure never skips another.
    tick: async () => {
      const lost: AutomationClass[] = []
      const settleClass = async (cls: AutomationClass, lease: SyncLease): Promise<void> => {
        if (!runnable(cls)) {
          // A class that stopped being runnable gives its lease back at once.
          if (held.delete(cls)) {
            await lease.release().catch((error: unknown) => log?.(`automation owner lease release of ${cls} failed: ${errorText(error)}`))
            lostBefore.add(cls)
            lost.push(cls)
          }
          return
        }
        if (held.has(cls)) {
          const renewed = await renewTwice(cls, lease)
          if (renewed === true || (renewed === 'unknown' && validByOwnClock(cls))) return
          held.delete(cls)
          lostBefore.add(cls)
          lost.push(cls)
          return
        }
        await acquire(cls, lease)
      }
      await Promise.all([...leases].map(([cls, lease]) => settleClass(cls, lease)))
      return { held: classes.filter((cls) => held.has(cls)), lost: classes.filter((cls) => lost.includes(cls)) }
    },
    releaseAll: async () => {
      for (const [cls, lease] of leases) {
        if (held.delete(cls)) await lease.release()
      }
    },
  }
}
