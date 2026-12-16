// docketship#4551: a red PR row whose spent head has a no-push retry due, held by a Fix launch limit, carries a note naming that limit in place of the Fix ending note.
// The two holds after #4542: FIX_THREAD_CAP (3 head shas with a Fix) on the base-move retry, and the ceiling of 3 conflict-only launches in a row on the escalated Fix (#3835).
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.js'
import { FIX_CONFLICT_ONLY } from '../../../src/core/held-conflict.js'
import { fixDecisionsOf, PICKED_NOTE, type FixInput } from '../../../src/launch/autostart.js'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import type { FixRetryKind } from '../../../src/launch/fix-retry.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-c'
const NOW = new Date('2026-11-27T12:00:00.000Z')
const SENT = '2026-11-27T01:00:00.000Z'
const ENDING = 'Fix settled with no push'

const conflictRow = (): Row =>
  ({
    key: KEY,
    kind: 'pr',
    repo: REPO,
    title: KEY,
    url: 'https://github.com/x',
    state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['conflict'] } },
    presentation: { section: 'needs-you', label: 'Red: merge conflict', actions: [] },
    annotations: {},
    hidden: false,
  }) as unknown as Row
const fixRecords = (value: string | null): AutomationRecord[] => ['sha-a', 'sha-b', SHA].map((sha) => ({ rule: 'fix', threadId: KEY, key: sha, value, at: SENT }) as AutomationRecord)

const input = (automation: AutomationRecord[], retryDue?: FixInput['retryDue']): FixInput => ({
  rows: [conflictRow()],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'success', headSha: SHA })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation,
  launches: [],
  now: NOW,
  fixEnding: () => ENDING,
  fixSettled: () => true,
  ...(retryDue === undefined ? {} : { retryDue }),
})
const due = (kind: FixRetryKind): FixInput['retryDue'] => () => kind
const noteOf = (i: FixInput): string | undefined => fixSkipNotes(i).get(KEY)

describe('a red row whose next retry a Fix launch limit holds', () => {
  it('names the launch cap on a base-move retry that FIX_THREAD_CAP holds', () => {
    expect(noteOf(input(fixRecords(null), due({ kind: 'fix', baseSha: 'base-2' })))).toBe('3 Fix launches spent')
  })

  it('names the conflict-only ceiling on an escalated Fix that the ceiling holds', () => {
    expect(noteOf(input(fixRecords(FIX_CONFLICT_ONLY), due({ kind: 'escalate' })))).toBe('3 conflict-only Fix launches in a row')
  })

  // docketship#4832: a lifted merge hold alone would not start a Fix the ceiling also holds, so the ceiling is the note.
  it('names the conflict-only ceiling over a merge hold that also stops the escalated Fix', () => {
    const held = (automation: AutomationRecord[]): FixInput => ({ ...input(automation, due({ kind: 'escalate' })), mergeHoldOf: () => ({ hold: [], holdPaths: ['db/**'], labels: [] }), prs: [prSnapshot(REPO, 7, { checks: 'success', headSha: SHA, files: ['db/a.sql'] })] })
    expect(noteOf(held(fixRecords(FIX_CONFLICT_ONLY)))).toBe('3 conflict-only Fix launches in a row')
    expect(noteOf(held(fixRecords(null).slice(2)))).toBe('merge hold (touches db/**): the escalated Fix goes out once the hold lifts')
    // The note changes nothing about picks: no Fix goes out on a held PR.
    expect(fixDecisionsOf(held(fixRecords(null).slice(2))).picks).toEqual([])
  })

  // docketship#4542: the conflict-only ceiling does not stop the base-move retry, so the row must not name it.
  it('keeps the Fix ending note on a base-move retry when only the conflict-only ceiling is reached', () => {
    expect(noteOf(input(fixRecords(FIX_CONFLICT_ONLY), due({ kind: 'fix', baseSha: 'base-2' })))).toBe(ENDING)
  })

  it('keeps the Fix ending note when the retry is due and no limit holds it', () => {
    expect(noteOf(input(fixRecords(null).slice(1), due({ kind: 'fix', baseSha: 'base-2' })))).toBe(ENDING)
  })

  it('keeps the Fix ending note when no retry is due', () => {
    expect(noteOf(input(fixRecords(null), () => null))).toBe(ENDING)
    expect(noteOf(input(fixRecords(null)))).toBe(ENDING)
  })

  it('writes no fix-exhausted record and picks no Fix: the limits are unchanged', () => {
    const decisions = fixDecisionsOf(input(fixRecords(null), due({ kind: 'fix', baseSha: 'base-2' })))
    expect(decisions.picks).toEqual([])
    expect(decisions.exhausted).toEqual([])
    expect(decisions.skipped.get(KEY)).not.toBe(PICKED_NOTE)
  })
})
