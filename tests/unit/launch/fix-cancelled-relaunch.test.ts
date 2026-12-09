// docketship#3260: after `settle-cancelled` settles a Fix thread whose run T3 cancelled, the PR row is idle on the same head sha. That head gets one relaunch, unless a docketship Stop asked for the cancel.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, RunStatus, SubjectKey, ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { fixDecisionsOf, fixSkipNotes, PICKED_NOTE, type FixInput } from '../../../src/launch/autostart.js'
import { fixEndings } from '../../../src/launch/fix-ending.js'
import { prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-7'
const THREAD = threadIdFor(KEY, '00000000-0000-0000-0000-000000000001')
const SENT = '2026-11-12T09:00:00.000Z'

const fix: AutomationRecord = { rule: 'fix', threadId: KEY, key: SHA, value: null, at: SENT } as AutomationRecord
const stop = (runId: string, status: 'sent' | 'dropped' = 'sent'): AutomationRecord => ({ rule: 'stop-request', threadId: THREAD, key: runId, value: 'example-owner', status, at: SENT }) as AutomationRecord

const settledThread = (status: RunStatus): ThreadFacts => threadFacts(THREAD, { createdAt: SENT, settledAt: '2026-11-12T09:10:00.000Z', runs: [{ status, ordinal: 1, requestedAt: SENT, runId: 'r1' }], messages: [] })

const input = (status: RunStatus, automation: AutomationRecord[] = [fix], why = ['checks']): FixInput => {
  const endings = fixEndings([settledThread(status)], automation)
  return {
    rows: [{ key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why } }, presentation: { section: 'ready', label: 'x', actions: [] }, annotations: {}, hidden: false } as unknown as Row],
    issues: [],
    prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA, title: 'feat: seven' })],
    policyOf: () => ({ autostart: { max: 2 } }) as never,
    maxThreads: Number.POSITIVE_INFINITY,
    queued: () => false,
    automation,
    launches: [],
    now: new Date('2026-11-12T12:00:00.000Z'),
    fixEnding: endings.note, fixLost: endings.lost, fixSettled: endings.settled, fixCancelledRun: endings.cancelledRun,
  }
}
const picks = (i: FixInput) => fixDecisionsOf(i).picks

describe('a settled Fix whose run was cancelled', () => {
  it('relaunches once on the same head sha, on checks and on a conflict', () => {
    for (const why of [['checks'], ['checks', 'conflict'], ['conflict']]) {
      const i = input('cancelled', [fix], why)
      expect(fixSkipNotes(i).get(KEY), why.join('+')).toBe(PICKED_NOTE)
      expect(picks(i), why.join('+')).toEqual([expect.objectContaining({ key: KEY, relaunch: true, unsettled: false })])
    }
  })

  it('gets no second relaunch on that sha', () => {
    const relaunched = { ...fix, rule: 'fix-relaunch' } as AutomationRecord
    expect(picks(input('cancelled', [fix, relaunched]))).toEqual([])
  })

  it('keeps waiting for the owner when a docketship Stop asked for that run to be cancelled', () => {
    const i = input('cancelled', [fix, stop('r1')])
    expect(picks(i)).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe('Fix thread cancelled')
  })

  it('relaunches when the only Stop on the thread is dropped or names another run', () => {
    expect(picks(input('cancelled', [fix, stop('r1', 'dropped')]))).toHaveLength(1)
    expect(picks(input('cancelled', [fix, stop('r0')]))).toHaveLength(1)
  })

  it('gives a failed run no relaunch', () => {
    expect(picks(input('failed'))).toEqual([])
  })
})
