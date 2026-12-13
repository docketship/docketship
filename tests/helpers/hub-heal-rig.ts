// docketship#2610: a hub heal runner over the real automation writer and ledger on a memory store, with a fake `gh` that holds issues. Every hub heal test builds one.
import { createAutomationWriter, createHubLedger, writableAutomationStore, type HubLedger } from '../../packages/hub/src/index.ts'
import { createClosedStoryFollowUp, type ClosedStoryFollowUp } from '../../packages/hub/src/closed-story-follow-up.ts'
import { createHubHeal, type HubHeal } from '../../packages/hub/src/heal.ts'
import { createRowDeadlines } from '../../packages/hub/src/row-deadlines.ts'
import type { AutomationWriter } from '../../packages/hub/src/row-thread-verbs.ts'
import type { AutomationRecord } from '../../src/core/model.js'
import { SELF_HEAL_EPIC } from '../../src/github-writes/story-epics.js'
import { FakeFilingGh } from './fake-filing-gh.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'

export const STORY_REPO = 'docketship/docketship'

/** #4312: the filing fake, with the self-heal epic open so a story files under it and no epic is created. */
const newHealGh = (): FakeFilingGh => {
  const gh = new FakeFilingGh(STORY_REPO)
  gh.seedEpic(SELF_HEAL_EPIC.title)
  return gh
}

export interface HealRig {
  store: ReturnType<typeof createMemoryStateStore>
  ledger: HubLedger
  writer: AutomationWriter
  gh: FakeFilingGh
  heal: HubHeal
  warns: string[]
  /** The clock `heal` reads; set `clock.now` to move it. */
  clock: { now: Date }
  /** Every record the shared `automation` set holds, read afresh from the store. */
  records(): Promise<AutomationRecord[]>
  /** The `heal:<invariant>` records (not the story filings) in the store. */
  heals(invariant: string): Promise<AutomationRecord[]>
  /** docketship#172: the reader of a closed self-heal story, armed only when the rig is built with `closedStory: true`. */
  closedStory: ClosedStoryFollowUp
  /** The deadlines `closedStory` armed, in order; a test runs `fire` after it moves `clock.now`. */
  timers: Array<{ fire: () => void; delayMs: number; cancelled: boolean }>
}

const T0 = new Date('2026-11-09T12:00:00Z')

/** `store` lets a test put the heal records in the store another rig writes to (a batch lane's), so one ledger holds both. */
export async function healRig(overrides: { logLines?: (invariant: string) => string[]; store?: ReturnType<typeof createMemoryStateStore>; closedStory?: boolean } = {}): Promise<HealRig> {
  const store = overrides.store ?? createMemoryStateStore()
  const warns: string[] = []
  const ledger = createHubLedger({ shared: store, reported: () => [], reportedVersion: () => 0, warn: () => undefined })
  const writer = createAutomationWriter(writableAutomationStore(store))
  const gh = newHealGh()
  const clock = { now: T0 }
  let n = 0
  const heal = createHubHeal({
    automation: writer,
    records: () => ledger.ledger().automation,
    afterWrite: () => ledger.settle(),
    gh: gh.port,
    now: () => clock.now,
    newId: () => `id${++n}`,
    warn: (m) => void warns.push(m),
    ...(overrides.logLines === undefined ? {} : { logLines: overrides.logLines }),
  })
  await ledger.refresh()
  const timers: HealRig['timers'] = []
  const closedStory = createClosedStoryFollowUp({
    heal,
    gh: gh.port,
    deadlines: createRowDeadlines({
      now: () => clock.now.getTime(),
      schedule: (fire, delayMs) => {
        const timer = { fire, delayMs, cancelled: false }
        timers.push(timer)
        return () => void (timer.cancelled = true)
      },
    }),
    now: () => clock.now,
    warn: (m) => void warns.push(m),
  })
  if (overrides.closedStory === true) closedStory.start()
  const records = async (): Promise<AutomationRecord[]> => Object.values(await store.getAllRecords('automation')) as AutomationRecord[]
  return { store, ledger, writer, gh, heal, warns, clock, closedStory, timers, records, heals: async (invariant) => (await records()).filter((r) => r.rule === `heal:${invariant}`) }
}
