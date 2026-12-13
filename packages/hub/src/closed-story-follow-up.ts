// docketship#172 (reqts/self-healing.md, "Escalation and the loop that fixes code"): a self-heal story closes and nothing says afterwards whether its fix stopped the repair. When the hub sees a self-heal
// story close with a merged PR, it writes a `heal:<invariant>:closed` record (the story's key, the merged PR, the merge time) and arms one deadline 7 days after the merge (`RowDeadlines`). A repair of the
// invariant inside those 7 days comments on the closed story; the deadline, with no repair since the merge, comments once that the repair stopped and writes a `heal:<invariant>:quiet` record. The comment states the
// repair count and nothing else: the hub does not judge the fix. Both events read the ledger, so a restart re-arms the deadlines from the records (`start`). A story still open, a story closed with no merged PR
// and a story the hub did not file get no comment.
// docketship#179: a story that closed before the hub could see it (the hub was down, or this module had not shipped) has a `heal:<invariant>:story` record and no closed record. `start` reads each invariant's
// newest story record once, asks GitHub whether that issue is closed with a merged PR, and writes the missing closed record through the same path as `onStoryClosed`. Work scales with the invariants, not the ledger. This module owns no timer beyond the deadlines it hands to `RowDeadlines`, and it never reopens a story or files one.
import { closedRule, HEAL_WINDOW_DAYS, healRule, quietRule, storyRule, type HealRepair } from '../../../src/core/heal.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { storyKeyOf } from '../../../src/core/model.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { mergedPrRefClosing, type ClosedStory } from './closed-with-open-pr.ts'
import type { HubHeal } from './heal.ts'
import type { RowDeadlines } from './row-deadlines.ts'

const WINDOW_MS = HEAL_WINDOW_DAYS * 86_400_000
const CLOSED_RULE = /^heal:(.+):closed$/
const STORY_RULE = /^heal:(.+):story$/
const STORY_KEY = /^story:(.+)#(\d+)$/
const ISSUE_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/

export interface ClosedStoryFollowUpOptions {
  heal: Pick<HubHeal, 'all' | 'write' | 'onRepaired'>
  /** The hub's `gh`. */
  gh: Pick<GitHubPort, 'run'>
  deadlines: RowDeadlines
  now: () => Date
  /** True while the store names this hub the github class's owner. Absent: the caller vouches for it. */
  holds?: () => Promise<boolean>
  warn?: (message: string) => void
}

export interface ClosedStoryFollowUp {
  /** Reads the repairs the heal counts from now on, and arms a deadline for each closed-story record the ledger holds that has no quiet record and no repair since its merge. It also starts one scan (`settled` waits for it) that writes the closed-story record for each invariant's newest self-heal story that is already closed with a merged PR and has none (docketship#179). Call once the ledger is loaded; again re-arms the same deadlines. */
  start(): void
  /** Writes the closed-story record and arms the deadline when `story` is a self-heal story the hub filed and a merged PR closed it. A failure is logged and never thrown. */
  onStoryClosed(story: ClosedStory): Promise<void>
  /** Resolves once every deadline that fired has finished its work. */
  settled(): Promise<void>
}

/** One closed-story record, read: the invariant, the story it names, the merged PR and the merge time. */
interface Closed {
  invariant: string
  repo: string
  number: number
  storyKey: string
  pr: string
  mergedAt: number
  markedAt: number
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const days = (ms: number): number => Math.floor(ms / 86_400_000)

function closedOf(record: AutomationRecord): Closed | null {
  const invariant = CLOSED_RULE.exec(record.rule)?.[1]
  const story = STORY_KEY.exec(record.threadId)
  const mergedAt = Date.parse(record.value ?? '')
  if (invariant === undefined || story?.[1] === undefined || story[2] === undefined || record.key === null || Number.isNaN(mergedAt)) return null
  return { invariant, repo: story[1], number: Number(story[2]), storyKey: record.threadId, pr: record.key, mergedAt, markedAt: Date.parse(record.at) }
}

export function createClosedStoryFollowUp(options: ClosedStoryFollowUpOptions): ClosedStoryFollowUp {
  const warn = options.warn ?? (() => undefined)
  const pending = new Set<Promise<void>>()
  const records = (): readonly AutomationRecord[] => options.heal.all()
  /** The repair records of `invariant` after `since` (epoch ms). */
  const repairsAfter = (invariant: string, since: number): AutomationRecord[] => records().filter((r) => r.rule === healRule(invariant) && Date.parse(r.at) > since)
  const quiet = (closed: Closed): boolean => records().some((r) => r.rule === quietRule(closed.invariant) && r.threadId === closed.storyKey)

  /** The merge time GitHub holds for the merged PR; null when it answers none. */
  async function mergeTimeOf(pr: { repo: string; number: number }): Promise<string | null> {
    const read = JSON.parse((await options.gh.run(['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', 'mergedAt'], { repo: pr.repo })).stdout) as { mergedAt?: unknown }
    return typeof read.mergedAt === 'string' ? read.mergedAt : null
  }

  async function comment(closed: Closed, body: string): Promise<void> {
    await options.gh.run(['api', `repos/${closed.repo}/issues/${closed.number}/comments`, '-f', `body=${body}`], { repo: closed.repo })
  }

  /** The deadline: 7 days after the merge, with no repair of the invariant since, the repair stopped. */
  async function onQuiet(closed: Closed): Promise<void> {
    try {
      if (options.holds !== undefined && !(await options.holds())) return
      if (quiet(closed) || repairsAfter(closed.invariant, closed.mergedAt).length > 0) return
      const at = options.now()
      await comment(closed, `The hub recorded no repair of \`${closed.invariant}\` in the ${HEAL_WINDOW_DAYS} days after ${closed.pr} merged at ${new Date(closed.mergedAt).toISOString()} (window ended ${new Date(closed.mergedAt + WINDOW_MS).toISOString()}). Repairs since the merge: 0.`)
      await options.heal.write({ threadId: closed.storyKey, rule: quietRule(closed.invariant), key: closed.pr, value: null, at: at.toISOString() })
    } catch (error) {
      warn(`hub heal: the stop comment for ${closed.storyKey} was not posted: ${errorText(error)}`)
    }
  }

  function arm(closed: Closed): void {
    options.deadlines.set(`heal-quiet:${closed.storyKey}`, closed.mergedAt + WINDOW_MS, () => {
      const run = onQuiet(closed).finally(() => pending.delete(run))
      pending.add(run)
    })
  }

  /** The newest closed-story record of `invariant`, unless a story filed after it is open now. */
  function latestClosed(invariant: string): Closed | null {
    const all = records()
    const newest = all.map(closedOf).filter((c): c is Closed => c !== null && c.invariant === invariant).sort((a, b) => b.markedAt - a.markedAt)[0]
    if (newest === undefined) return null
    const refiled = all.some((r) => r.rule === storyRule(invariant) && Date.parse(r.at) > newest.markedAt)
    return refiled ? null : newest
  }

  /** A repair inside the window of the newest closed story of its invariant comments on that story. */
  async function onRepaired(repair: HealRepair): Promise<void> {
    const closed = latestClosed(repair.invariant)
    if (closed === null) return
    const at = Date.parse(repair.at)
    if (at < closed.mergedAt || at - closed.mergedAt >= WINDOW_MS) return
    if (options.holds !== undefined && !(await options.holds())) return
    const count = repairsAfter(repair.invariant, closed.mergedAt).length
    await comment(
      closed,
      `The hub repaired \`${repair.invariant}\` again ${days(at - closed.mergedAt)} days after ${closed.pr} merged at ${new Date(closed.mergedAt).toISOString()}: ${repair.subject}, key \`${repair.cause}\`, at ${repair.at}. Repairs since the merge: ${count}.`,
    )
  }

  const hasClosedRecord = (invariant: string, storyKey: string): boolean => records().some((r) => r.rule === closedRule(invariant) && r.threadId === storyKey)

  /** Writes the closed-story record of `story` and arms its deadline, when a merged PR closed it and no closed record exists. A failed read throws. */
  async function recordClosed(invariant: string, story: ClosedStory): Promise<void> {
    const storyKey = storyKeyOf(story.repo, story.number)
    if (hasClosedRecord(invariant, storyKey)) return
    if (options.holds !== undefined && !(await options.holds())) return
    const merged = await mergedPrRefClosing(options.gh, story.repo, story.number)
    if (merged === null) return
    const mergedAt = await mergeTimeOf(merged) ?? options.now().toISOString()
    // The close event and the start scan can reach one story together; the second to arrive finds the first one's record.
    if (hasClosedRecord(invariant, storyKey)) return
    const pr = `${merged.repo}#${merged.number}`
    await options.heal.write({ threadId: storyKey, rule: closedRule(invariant), key: pr, value: mergedAt, at: options.now().toISOString() })
    const closed: Closed = { invariant, repo: story.repo, number: story.number, storyKey, pr, mergedAt: Date.parse(mergedAt), markedAt: options.now().getTime() }
    if (repairsAfter(invariant, closed.mergedAt).length === 0) arm(closed)
  }

  /** The story of each invariant's newest `heal:<invariant>:story` record that is closed on GitHub, read live. One failed read warns and the other invariants still run. */
  async function backfill(): Promise<void> {
    const newest = new Map<string, AutomationRecord>()
    for (const r of records()) {
      const invariant = STORY_RULE.exec(r.rule)?.[1]
      if (invariant === undefined) continue
      const held = newest.get(invariant)
      if (held === undefined || Date.parse(r.at) > Date.parse(held.at)) newest.set(invariant, r)
    }
    for (const [invariant, record] of newest) {
      const ref = ISSUE_URL.exec(record.key ?? '')
      if (ref?.[1] === undefined || ref[2] === undefined) continue
      const story: ClosedStory = { repo: ref[1], number: Number(ref[2]) }
      try {
        if (hasClosedRecord(invariant, storyKeyOf(story.repo, story.number))) continue
        if (options.holds !== undefined && !(await options.holds())) return
        const read = JSON.parse((await options.gh.run(['issue', 'view', String(story.number), '--repo', story.repo, '--json', 'state'], { repo: story.repo })).stdout) as { state?: unknown }
        if (read.state !== 'CLOSED') continue
        await recordClosed(invariant, story)
      } catch (error) {
        warn(`hub heal: the closed story ${story.repo}#${story.number} of ${invariant} was not backfilled: ${errorText(error)}`)
      }
    }
  }

  return {
    start() {
      options.heal.onRepaired(onRepaired)
      for (const record of records()) {
        const closed = closedOf(record)
        if (closed === null || quiet(closed) || repairsAfter(closed.invariant, closed.mergedAt).length > 0) continue
        arm(closed)
      }
      const scan = backfill().finally(() => pending.delete(scan))
      pending.add(scan)
    },
    async onStoryClosed(story) {
      try {
        const url = `https://github.com/${story.repo}/issues/${story.number}`
        const invariant = records().map((r) => (r.key === url ? STORY_RULE.exec(r.rule)?.[1] : undefined)).find((i) => i !== undefined)
        if (invariant === undefined) return
        await recordClosed(invariant, story)
      } catch (error) {
        warn(`hub heal: the closed story ${story.repo}#${story.number} was not recorded: ${errorText(error)}`)
      }
    },
    async settled() {
      await Promise.all([...pending])
    },
  }
}
