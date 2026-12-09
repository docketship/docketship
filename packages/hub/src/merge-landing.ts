// reqts/queue-merge-landing.md: a PR the merge queue merges gets the steps a direct merge runs (`closeLinked`, the post-merge trigger), once, when its merged delivery arrives.
// `hooks` go to the two mergers (`createMerger({ landing })`): they write the `merge-queued` record and bracket a direct merge. `onMerged` is the hub github mirror's `onMerged` slot.
import type { AutomationAction, AutomationRecord } from '../../../src/core/model.ts'
import type { MergeLanding } from '../../../src/github-writes/merge-pr.ts'
import type { EffectClaims, HeldClaim } from '../../../src/state/effect-claims.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

type PrId = { repo: string; number: number }

export interface MergeLandingDeps {
  /** The merged ledger's automation records. */
  records(): readonly AutomationRecord[]
  automation: Pick<AutomationWriter, 'record'>
  /** The bridge's effect claims; null: none are taken. */
  claims: EffectClaims | null
  /** `landMerged` of a merger: reads the PR and runs `closeLinked` when it reads MERGED. */
  land(pr: PrId): Promise<{ landed: boolean }>
  /** The direct lane merge's `postMergeTrigger`. */
  postMergeTrigger?: ((action: Extract<AutomationAction, { rule: 'auto-merge' }>) => Promise<void>) | undefined
  /** True while the hub holds the `github` lease: only the owner runs the steps. */
  holds(): Promise<boolean>
  now(): Date
  newId(): string
  warn(message: string): void
}

const keyOf = (pr: PrId): string => `${pr.repo.toLowerCase()}#${pr.number}`
const subjectOf = (pr: PrId): string => `pr:${pr.repo}#${pr.number}`
const SUBJECT = /^pr:(.+)#(\d+)$/

/** What a queued record says: the PR as the merger named it, the head it enqueued, and which path enqueued it. */
interface Queued {
  record: AutomationRecord
  pr: PrId
  headSha: string
  via: 'lane' | 'press'
}

function parseQueued(record: AutomationRecord): Queued | undefined {
  const match = SUBJECT.exec(record.threadId)
  if (match?.[1] === undefined || match[2] === undefined) return undefined
  try {
    const value = JSON.parse(record.value ?? '') as { headSha?: unknown; via?: unknown }
    if (typeof value.headSha !== 'string' || (value.via !== 'lane' && value.via !== 'press')) return undefined
    return { record, pr: { repo: match[1], number: Number(match[2]) }, headSha: value.headSha, via: value.via }
  } catch {
    return undefined
  }
}

export function createMergeLanding(deps: MergeLandingDeps): { hooks: MergeLanding; onMerged(pr: PrId): Promise<void> } {
  /** Records this process wrote, so the steps are not owed again before the ledger poll shows them. */
  const local: AutomationRecord[] = []
  const ofRule = (rule: string, key: string): AutomationRecord[] => [...deps.records(), ...local].filter((r) => r.rule === rule && r.key === key)

  /** The newest queued record of the PR when no landed record follows it, else undefined. One ledger read. */
  const owed = (pr: PrId): Queued | undefined => {
    const key = keyOf(pr)
    if (ofRule('merge-landed', key).length > 0) return undefined
    return ofRule('merge-queued', key)
      .map(parseQueued)
      .filter((q): q is Queued => q !== undefined)
      .sort((a, b) => Date.parse(a.record.at) - Date.parse(b.record.at))
      .at(-1)
  }

  const write = async (record: Pick<AutomationRecord, 'threadId' | 'rule' | 'key' | 'value'>): Promise<void> => {
    const full: AutomationRecord = { ...record, at: deps.now().toISOString(), messageId: null }
    const id = deps.newId()
    local.push({ ...full, commandId: id })
    await deps.automation.record(id, full)
  }

  const claimOf = async (queued: Queued): Promise<{ held: HeldClaim | undefined } | 'busy'> => {
    if (deps.claims === null) return { held: undefined }
    const claimed = await deps.claims.claim({ subject: queued.record.threadId, kind: 'merge', instance: `${queued.record.key}:landed` })
    if (claimed.claimed) return { held: claimed.claim }
    if (claimed.reason !== 'held') deps.warn(`merge landing for ${queued.record.threadId}: ${claimed.detail}`)
    return 'busy'
  }

  const writeLanded = async (queued: Queued, value: string | null): Promise<void> => {
    await write({ threadId: queued.record.threadId, rule: 'merge-landed', key: queued.record.key, value })
  }

  const hooks: MergeLanding = {
    queued: async (pr, headSha, via) => {
      try {
        await write({ threadId: subjectOf(pr), rule: 'merge-queued', key: keyOf(pr), value: JSON.stringify({ headSha, via }) })
      } catch (error) {
        deps.warn(`merge landing: the queued record of ${subjectOf(pr)} was not written: ${errorMessage(error)}`)
      }
    },
    pressMerged: async (pr, headSha) => {
      await trigger(pr, subjectOf(pr), headSha, `Merge press of ${subjectOf(pr)}`)
    },
    holdDirect: async (pr) => {
      try {
        const queued = owed(pr)
        if (queued === undefined) return null
        const taken = await claimOf(queued)
        if (taken === 'busy') return null
        return {
          landed: async () => {
            try {
              if (taken.held !== undefined) await deps.claims?.confirm(taken.held, { done: deps.now().toISOString() })
              await writeLanded(queued, 'direct')
            } catch (error) {
              deps.warn(`merge landing: the landed record of ${queued.record.threadId} was not written: ${errorMessage(error)}`)
            }
          },
          release: async () => {
            if (taken.held !== undefined) await deps.claims?.release(taken.held)
          },
        }
      } catch (error) {
        deps.warn(`merge landing: the hold on ${subjectOf(pr)} failed: ${errorMessage(error)}`)
        return null
      }
    },
  }

  /** The `post-merge-intent` record of a merged PR, written by the direct lane merge's trigger. A failure warns and keeps the merge. */
  const trigger = async (pr: PrId, subject: string, headSha: string, what: string): Promise<void> => {
    if (deps.postMergeTrigger === undefined) return
    try {
      await deps.postMergeTrigger({ rule: 'auto-merge', subject, pr: { repo: pr.repo, number: pr.number, url: `https://github.com/${pr.repo}/pull/${pr.number}` }, headSha })
    } catch (error) {
      deps.warn(`post-merge trigger (${what}) failed: ${errorMessage(error)}`)
    }
  }

  async function onMerged(merged: PrId): Promise<void> {
    const queued = owed(merged)
    if (queued === undefined) return
    const what = `merge landing for ${queued.record.threadId}`
    if (!(await deps.holds())) return
    const taken = await claimOf(queued)
    if (taken === 'busy') return
    const free = async (): Promise<void> => {
      if (taken.held !== undefined) await deps.claims?.release(taken.held)
    }
    try {
      const result = await deps.land(queued.pr)
      if (!result.landed) {
        await free()
        return
      }
    } catch (error) {
      // A failed read or close writes no record: a second delivery of the merge runs the steps again.
      await free()
      deps.warn(`${what} failed, a later merged delivery will try again: ${errorMessage(error)}`)
      return
    }
    if (taken.held !== undefined) await deps.claims?.confirm(taken.held, { done: deps.now().toISOString() })
    try {
      await writeLanded(queued, null)
    } catch (error) {
      deps.warn(`${what}: the landed record was not written: ${errorMessage(error)}`)
    }
    // #4414: a queued merge owes the trigger whichever path queued it; the queue's merge commit is the one the intent names.
    await trigger(queued.pr, queued.record.threadId, queued.headSha, what)
  }

  return { hooks, onMerged }
}
