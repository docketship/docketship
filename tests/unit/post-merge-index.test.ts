// docketship#2873: the hub's launch rules call `pickPostMerges` and `pickPostMergeEscalations` on every tick, and `openIntents` rescanned every automation record for each
// intent (one `some`, one `filter` and one `attemptsOf` per intent). The 2026-11-10 hub profile spent 383 ms of 15 s there over three ticks. The records are now indexed by
// subject and sha once per call; the picks are the same as the per-intent scan's.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord } from '../../src/core/model.js'
import { pickPostMergeEscalations, pickPostMerges, POST_MERGE_RUN_LIMIT, type PostMergeIntent } from '../../src/github-writes/post-merge.js'

/** The per-intent scan as it stood before #2873, kept here as the reference the indexed version must match. */
const isMine = (r: AutomationRecord, subject: string, sha: string): boolean => r.rule === 'post-merge' && r.threadId === subject && r.key === sha
const attemptsOf = (records: readonly AutomationRecord[], subject: string, sha: string): number => {
  const mine = records.filter((r) => isMine(r, subject, sha))
  return Math.max(mine.filter((r) => r.value === null).length, mine.filter((r) => r.value === 'failed').length)
}
const referenceOpen = (automation: readonly AutomationRecord[]): Array<{ intent: PostMergeIntent; attempts: number; failed: number }> =>
  automation.flatMap((record) => {
    if (record.rule !== 'post-merge-intent' || record.key === null) return []
    const mine = (r: AutomationRecord): boolean => isMine(r, record.threadId, record.key as string)
    if (automation.some((r) => mine(r) && (r.value === 'ok' || r.value === 'none' || r.value === 'escalated'))) return []
    let value: { repo: string; pr: number; repoDir: string }
    try {
      value = JSON.parse(record.value ?? '') as { repo: string; pr: number; repoDir: string }
    } catch {
      return []
    }
    if (typeof value?.repo !== 'string' || typeof value?.pr !== 'number' || typeof value?.repoDir !== 'string') return []
    return [{ intent: { subject: record.threadId as PostMergeIntent['subject'], repo: value.repo, pr: value.pr, mergeSha: record.key, repoDir: value.repoDir }, attempts: attemptsOf(automation, record.threadId, record.key), failed: automation.filter((r) => mine(r) && r.value === 'failed').length }]
  })
const referencePicks = (automation: readonly AutomationRecord[]): PostMergeIntent[] => referenceOpen(automation).filter((o) => o.failed < POST_MERGE_RUN_LIMIT).map((o) => o.intent)
/** docketship#4620: the earliest start's time, which an escalation of starts with no outcome carries. */
const firstStartOf = (records: readonly AutomationRecord[], subject: string, sha: string): string => records.filter((r) => isMine(r, subject, sha) && r.value === null).map((r) => r.at).sort()[0] as string
/** docketship#4777: failed runs are counted apart from starts with no outcome. */
const referenceLostText = ({ attempts, failed }: { attempts: number; failed: number }): string => failed === 0 ? `${attempts} runs started and never recorded an outcome` : `${failed} ${failed === 1 ? 'run' : 'runs'} failed and ${attempts - failed} recorded no outcome`
const referenceEscalations = (automation: readonly AutomationRecord[]): Array<{ intent: PostMergeIntent; what: string; lostSince?: string }> =>
  referenceOpen(automation).flatMap((o) => {
    if (o.failed >= POST_MERGE_RUN_LIMIT) return [{ intent: o.intent, what: `${POST_MERGE_RUN_LIMIT} failed runs` }]
    if (o.attempts >= POST_MERGE_RUN_LIMIT) return [{ intent: o.intent, what: referenceLostText(o), lostSince: firstStartOf(automation, o.intent.subject, o.intent.mergeSha) }]
    return []
  })

const random = (() => {
  let s = 2873
  return (): number => {
    s = (s * 1103515245 + 12345) % 2147483648
    return s / 2147483648
  }
})()
const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T

/**
 * 5,000 records: 400 merge shas, each with one subject and a run profile (no runs, starts only, starts with failures, or an outcome), some intents malformed or repeated,
 * and records of other rules that share a subject or a key.
 */
const ledger = (): AutomationRecord[] => {
  const records: AutomationRecord[] = []
  const at = '2026-11-10T12:00:00.000Z'
  for (let i = 0; i < 400; i++) {
    const sha = i.toString(16).padStart(40, '0')
    const subject = `pr:acme/app#${(i % 150) + 1}`
    const value = i % 41 === 0 ? 'not json' : i % 43 === 0 ? JSON.stringify({ repo: 'acme/app' }) : JSON.stringify({ repo: 'acme/app', pr: (i % 150) + 1, repoDir: '/work/app' })
    records.push({ threadId: subject, rule: 'post-merge-intent', key: i % 97 === 0 ? null : sha, value, at })
    if (i % 7 === 0) records.push({ threadId: subject, rule: 'post-merge-intent', key: sha, value, at })
    const profile = i % 4
    const runs = Math.floor(random() * 6)
    for (let r = 0; r < runs; r++) {
      const runValue = profile === 0 ? null : profile === 1 ? pick([null, 'failed']) : profile === 2 ? pick([null, null, 'failed']) : pick([null, 'failed', 'ok', 'none', 'escalated'])
      records.push({ threadId: subject, rule: 'post-merge', key: sha, value: runValue, at: new Date(Date.parse(at) - ((r * 3) % 5) * 60_000).toISOString() })
    }
  }
  while (records.length < 5000) {
    const i = Math.floor(random() * 400)
    records.push({ threadId: `pr:acme/app#${(i % 150) + 1}`, rule: pick(['done-check', 'fix', 'auto-merge'] as const), key: i.toString(16).padStart(40, '0'), value: pick([null, 'ok', 'failed']), at })
  }
  // Shuffle, so an intent's runs sit before and after it in the list.
  for (let i = records.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[records[i], records[j]] = [records[j] as AutomationRecord, records[i] as AutomationRecord]
  }
  return records
}

/** `records` behind a proxy that counts each element read, so a test can tell one pass from one pass per intent. */
const counted = (records: AutomationRecord[]): { list: readonly AutomationRecord[]; reads: () => number } => {
  let reads = 0
  const list = new Proxy(records, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
      return Reflect.get(target, prop, receiver) as unknown
    },
  })
  return { list, reads: () => reads }
}

describe('post-merge picks index the automation records once (#2873)', () => {
  it('picks the same intents and escalations as the per-intent scan over 5,000 records', () => {
    const records = ledger()
    expect(referencePicks(records).length).toBeGreaterThan(10)
    expect(referenceEscalations(records).length).toBeGreaterThan(0)
    expect(pickPostMerges({ automation: records, now: new Date('2026-11-10T13:00:00.000Z') })).toEqual(referencePicks(records))
    expect(pickPostMergeEscalations({ automation: records })).toEqual(referenceEscalations(records))
  })

  it('reads each record a bounded number of times, not once per intent', () => {
    const records = ledger()
    const picks = counted(records)
    pickPostMerges({ automation: picks.list, now: new Date('2026-11-10T13:00:00.000Z') })
    expect(picks.reads()).toBeLessThanOrEqual(3 * records.length)
    const escalations = counted(records)
    pickPostMergeEscalations({ automation: escalations.list })
    expect(escalations.reads()).toBeLessThanOrEqual(3 * records.length)
  })
})
