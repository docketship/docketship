// docketship#2787: the Fix ending lookups group the threads and the records once per snapshot, however many scans read that snapshot, and read the same notes as before.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, ThreadFacts } from '../../../src/core/model.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { AutomationIndex } from '../../../src/core/source-lookup.js'
import { fixEndings, fixSettledNoPush } from '../../../src/launch/fix-ending.js'
import { threadIdFor } from '../../../src/core/work.js'
import { threadFacts } from '../../helpers/row-feed.js'

const PR = 'pr:acme/widgets#7'
const fix = (sha: string, at: string): AutomationRecord => ({ threadId: PR, rule: 'fix', key: sha, value: null, at }) as AutomationRecord

/** The array, and how many times something iterated it (the index build walks each input once). */
function counted<T>(items: T[]): { items: T[]; walks: () => number } {
  let walks = 0
  const items2 = new Proxy(items, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) walks += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  return { items: items2, walks: () => walks }
}

describe('fixEndings', () => {
  it('builds one index for one snapshot, however many lookups are made over it', () => {
    const threads = counted<ThreadFacts>([])
    const automation = counted([fix('sha1', '2026-11-10T01:00:00.000Z')])
    expect(fixEndings(threads.items, automation.items).lost(PR, 'sha1')).toBe(true)
    expect(fixNoteText(fixEndings(threads.items, automation.items).note(PR, 'sha1'))).toBe('Fix thread is not listed in T3')
    expect(fixSettledNoPush(threads.items, automation.items)(PR, 'sha1')).toBe(false)
    expect(automation.walks()).toBe(1)
    expect(threads.walks()).toBe(1)
  })

  it('reads a record appended to the same array', () => {
    const automation = [fix('sha1', '2026-11-10T01:00:00.000Z')]
    const threads: ThreadFacts[] = []
    expect(fixNoteText(fixEndings(threads, automation).note(PR, 'sha1'))).toBe('Fix thread is not listed in T3')
    automation.push({ threadId: PR, rule: 'fix-rerun', key: 'sha1', value: null, at: '2026-11-10T01:30:00.000Z' } as AutomationRecord)
    expect(fixNoteText(fixEndings(threads, automation).note(PR, 'sha1'))).toBe('checks rerun once, still red')
  })

  it('builds a separate index for a separate snapshot', () => {
    const threads: ThreadFacts[] = []
    expect(fixEndings(threads, [fix('sha1', '2026-11-10T01:00:00.000Z')]).lost(PR, 'sha2')).toBe(true)
    expect(fixNoteText(fixEndings(threads, [{ ...fix('sha2', '2026-11-10T01:00:00.000Z'), rule: 'fix-rerun', value: 'failed' } as AutomationRecord]).note(PR, 'sha2'))).toBe('checks rerun failed to start')
  })

  it('gives the notes the whole ledger gives when it reads only the Fix scan records of the automation index (docketship#3032)', () => {
    const other = (rule: string, key: string): AutomationRecord => ({ threadId: PR, rule, key, value: null, at: '2026-11-10T00:30:00.000Z' }) as AutomationRecord
    const ledger = [
      other('nudge', 'm1'),
      fix('sha1', '2026-11-10T01:00:00.000Z'),
      { ...other('fix-rerun', 'sha1'), value: 'failed' } as AutomationRecord,
      other('retry', 'story:acme/widgets#3'),
      fix('sha2', '2026-11-10T02:00:00.000Z'),
      { ...other('fix-base-retry', 'sha2'), at: '2026-11-10T02:30:00.000Z' } as AutomationRecord,
    ]
    const index = new AutomationIndex(ledger)
    const recordsOf = (key: string) => index.fixRecordsOf(key)
    expect(recordsOf(PR)).toHaveLength(4)
    for (const sha of ['sha1', 'sha2', 'sha3']) {
      expect(fixEndings([], recordsOf).note(PR, sha)).toBe(fixEndings([], ledger).note(PR, sha))
      expect(fixEndings([], recordsOf).lost(PR, sha)).toBe(fixEndings([], ledger).lost(PR, sha))
    }
  })
})

// docketship#4740: a relaunch writes a `fix-relaunch` record and a `fix` record, and its thread is the newest one. The row note describes how that thread ended.
describe('fixEndings.note after a relaunch', () => {
  const SETTLE = 'Nothing to fix here.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
  const thread = (n: number, createdAt: string, text: string, status: 'completed' | 'cancelled' = 'completed'): ThreadFacts =>
    threadFacts(threadIdFor(PR, `ffffffff-ffff-4fff-8fff-${String(n).padStart(12, '0')}`), {
      createdAt,
      updatedAt: createdAt,
      settledAt: createdAt,
      runs: [{ status, ordinal: 1, requestedAt: createdAt, runId: null }],
      messages: [{ id: `m-${n}`, role: 'assistant', createdAt, text, streaming: false, createdBy: null }],
    })
  const rec = (rule: AutomationRecord['rule'], at: string): AutomationRecord => ({ threadId: PR, rule, key: 'sha1', value: null, at }) as AutomationRecord
  const sent = (hour: string): AutomationRecord => fix('sha1', `2026-11-10T${hour}:00:00.000Z`)
  const ASK = 'Which of the two schemas do you want?'

  it('shows the relaunch question when the first Fix was lost', () => {
    const threads = [thread(1, '2026-11-10T01:00:30.000Z', 'Working on it.', 'cancelled'), thread(2, '2026-11-10T02:00:30.000Z', ASK)]
    expect(fixEndings(threads, [sent('01'), rec('fix-relaunch', '2026-11-10T02:00:00.000Z'), sent('02')]).note(PR, 'sha1')).toBe(`Fix asked: ${ASK}`)
  })

  it('shows the second relaunch, not the first', () => {
    const threads = [thread(1, '2026-11-10T01:00:30.000Z', SETTLE), thread(2, '2026-11-10T02:00:30.000Z', SETTLE), thread(3, '2026-11-10T03:00:30.000Z', ASK)]
    const records = [sent('01'), rec('fix-relaunch', '2026-11-10T02:00:00.000Z'), sent('02'), rec('fix-relaunch', '2026-11-10T03:00:00.000Z'), sent('03')]
    expect(fixEndings(threads, records).note(PR, 'sha1')).toBe(`Fix asked: ${ASK}`)
  })

  it('words a relaunch that settled with no push as its own note', () => {
    const threads = [thread(1, '2026-11-10T01:00:30.000Z', 'Working on it.', 'cancelled'), thread(2, '2026-11-10T02:00:30.000Z', SETTLE)]
    expect(fixNoteText(fixEndings(threads, [sent('01'), rec('fix-relaunch', '2026-11-10T02:00:00.000Z'), sent('02')]).note(PR, 'sha1'))).toBe('Fix relaunched, no push')
  })

  it('reads the newer of a base-move retry and a relaunch', () => {
    const threads = [thread(1, '2026-11-10T01:00:30.000Z', SETTLE), thread(2, '2026-11-10T02:00:30.000Z', SETTLE), thread(3, '2026-11-10T03:00:30.000Z', ASK)]
    expect(fixEndings(threads, [sent('01'), rec('fix-base-retry', '2026-11-10T02:00:00.000Z'), rec('fix-relaunch', '2026-11-10T03:00:00.000Z'), sent('03')]).note(PR, 'sha1')).toBe(`Fix asked: ${ASK}`)
    expect(fixEndings(threads, [sent('01'), rec('fix-relaunch', '2026-11-10T02:00:00.000Z'), sent('02'), rec('fix-base-retry', '2026-11-10T03:00:00.000Z')]).note(PR, 'sha1')).toBe(`Fix asked: ${ASK}`)
  })
})

// docketship#4324: `waitedOnChecks` is true only for a Fix thread whose run ended on a `WAITING ON checks` line.
describe('fixEndings.waitedOnChecks', () => {
  const FIX_THREAD = threadIdFor(PR, '11111111-1111-4111-8111-111111111111')
  const ended = (text: string): ThreadFacts =>
    threadFacts(FIX_THREAD, {
      createdAt: '2026-11-10T01:00:30.000Z',
      runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-11-10T01:00:30.000Z', runId: null }],
      messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-11-10T01:20:00.000Z', text, streaming: false, createdBy: null }],
    })
  const ledger = [fix('sha1', '2026-11-10T01:00:00.000Z')]

  it('reads true for a Fix that ended WAITING ON checks, and its note names the wait', () => {
    const threads = [ended('Started the preflight.\n\nWAITING ON CHECKS: the repo preflight on 001ec3793 (t3_background_wait, task byztvolv9)')]
    expect(fixEndings(threads, ledger).waitedOnChecks(PR, 'sha1')).toBe(true)
    expect(fixEndings(threads, ledger).note(PR, 'sha1')).toMatch(/^Fix ended WAITING ON checks: the repo preflight/)
  })

  it('reads false for a Fix that settled, one not listed in T3, and a head with no Fix', () => {
    expect(fixEndings([ended('All fixed.\n\nYOU CAN SETTLE THIS ISSUE NOW.')], ledger).waitedOnChecks(PR, 'sha1')).toBe(false)
    expect(fixEndings([], ledger).waitedOnChecks(PR, 'sha1')).toBe(false)
    expect(fixEndings([ended('WAITING ON CHECKS: the preflight (t3_background_wait)')], ledger).waitedOnChecks(PR, 'sha2')).toBe(false)
  })
})

// docketship#4679: a head that already had a Fix can get another once its base moves; the lookups then read that later thread.
describe('fixEndings on a second Fix of one head', () => {
  const thread = (n: number, createdAt: string, text: string): ThreadFacts =>
    threadFacts(threadIdFor(PR, `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`), {
      createdAt,
      updatedAt: createdAt,
      settledAt: createdAt,
      runs: [{ status: 'completed', ordinal: 1, requestedAt: createdAt, runId: null }],
      messages: [{ id: `m-${n}`, role: 'assistant', createdAt, text, streaming: false, createdBy: null }],
    })
  const exhaustedAt = { threadId: PR, rule: 'fix-exhausted', key: 'sha1', value: 'base-1', at: '2026-11-10T02:00:00.000Z' } as AutomationRecord
  const records = [fix('sha1', '2026-11-10T01:00:00.000Z'), exhaustedAt, fix('sha1', '2026-11-10T03:00:00.000Z')]
  const threads = [
    thread(1, '2026-11-10T01:00:30.000Z', 'Nothing to fix.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'),
    thread(2, '2026-11-10T03:00:30.000Z', 'Which of the two schemas do you want?'),
  ]

  it('reads the ending of the Fix sent after the head was exhausted', () => {
    const reads = fixEndings(threads, records)
    expect(reads.note(PR, 'sha1')).toBe('Fix asked: Which of the two schemas do you want?')
    expect(reads.settled(PR, 'sha1')).toBe(false)
  })

  it('drops the earlier retry note once a Fix was sent after the head was exhausted', () => {
    const retried = [records[0]!, { threadId: PR, rule: 'fix-base-retry', key: 'sha1', value: 'base-0', at: '2026-11-10T01:30:00.000Z' } as AutomationRecord, ...records.slice(1)]
    expect(fixNoteText(fixEndings(threads, retried).note(PR, 'sha1'))).toBe('Fix asked: Which of the two schemas do you want?')
  })
})

// docketship#4679: an exhausted head is decided by its newest Fix thread, whichever record sent it.
describe('fixEndings.newest', () => {
  const SETTLE = 'Nothing to fix here.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
  const thread = (n: number, createdAt: string, text: string, status: 'completed' | 'cancelled' = 'completed'): ThreadFacts =>
    threadFacts(threadIdFor(PR, `eeeeeeee-eeee-4eee-8eee-${String(n).padStart(12, '0')}`), {
      createdAt,
      updatedAt: createdAt,
      settledAt: createdAt,
      runs: [{ status, ordinal: 1, requestedAt: createdAt, runId: null }],
      messages: [{ id: `m-${n}`, role: 'assistant', createdAt, text, streaming: false, createdBy: null }],
    })
  const rec = (rule: AutomationRecord['rule'], at: string): AutomationRecord => ({ threadId: PR, rule, key: 'sha1', value: null, at }) as AutomationRecord
  const sent = (hour: string): AutomationRecord => fix('sha1', `2026-11-10T${hour}:00:00.000Z`)

  it('reads the relaunch of a cancelled first Fix', () => {
    const threads = [thread(1, '2026-11-10T01:00:30.000Z', 'Working on it.', 'cancelled'), thread(2, '2026-11-10T02:00:30.000Z', SETTLE)]
    expect(fixEndings(threads, [sent('01'), rec('fix-relaunch', '2026-11-10T02:00:00.000Z'), sent('02')]).newest(PR, 'sha1')).toBe('settled')
  })

  it('reads the second relaunch of a head, not its first', () => {
    const threads = [thread(1, '2026-11-10T01:00:30.000Z', SETTLE), thread(2, '2026-11-10T02:00:30.000Z', SETTLE), thread(3, '2026-11-10T03:00:30.000Z', 'Which of the two schemas do you want?')]
    const records = [sent('01'), rec('fix-relaunch', '2026-11-10T02:00:00.000Z'), sent('02'), rec('fix-relaunch', '2026-11-10T03:00:00.000Z'), sent('03')]
    expect(fixEndings(threads, records).newest(PR, 'sha1')).toBe('own')
  })

  it('reads the base-move retry, which writes no fix record, and a Fix T3 does not list as lost', () => {
    const threads = [thread(1, '2026-11-10T01:00:30.000Z', SETTLE), thread(2, '2026-11-10T02:00:30.000Z', 'Which of the two schemas do you want?')]
    expect(fixEndings(threads, [sent('01'), rec('fix-base-retry', '2026-11-10T02:00:00.000Z')]).newest(PR, 'sha1')).toBe('own')
    expect(fixEndings(threads, [sent('01'), sent('04')]).newest(PR, 'sha1')).toBe('lost')
  })
})
