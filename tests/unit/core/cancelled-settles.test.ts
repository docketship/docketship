// docketship#3260: a PR Fix thread whose run T3 cancelled stays `busy` on its PR row until something settles it; fix-clear counted such a row for 13 days.
import { describe, expect, it } from 'vitest'
import { cancelledSettles } from '../../../src/core/cancelled-settles.js'
import type { LaunchRecord, LedgerSnapshot, Row, T3Snapshot } from '../../../src/core/model.js'
import { MIN, REPO, STORY, THREAD, iso, thread } from '../../helpers/runtime-fixtures.js'

const PR = `pr:${REPO}#9`
const cancelledRun = { status: 'cancelled', ordinal: 1, requestedAt: iso(-60 * MIN), runId: 'r1' } as const

const rowOn = (key: string, kind: 'pr' | 'story'): Row => ({
  key, kind, repo: REPO, title: 't', url: 'u', hidden: false,
  state: { kind: 'busy', work: { kind: 'ended', thread: { threadId: THREAD }, ending: { kind: 'errored', status: 'cancelled' }, draining: false, unseen: true }, facts: { kind: 'red', why: ['checks'], failing: [], base: 'develop' } },
} as unknown as Row)

const launchOf = (kind: LaunchRecord['kind'], subjectKey: string): LaunchRecord => ({ threadId: THREAD, subjectKey, kind, commandId: 'c1', branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null }) as LaunchRecord

const ledgerOf = (launches: LaunchRecord[], automation: LedgerSnapshot['automation'] = []): LedgerSnapshot => ({ launches, adopted: {}, snoozes: [], automation })
const t3: T3Snapshot = { threads: [thread({ runs: [cancelledRun] })], problem: null }
const settles = (row: Row, ledger: LedgerSnapshot) => cancelledSettles({ rows: [row], ledger, t3, foreign: () => false })

describe('cancelledSettles', () => {
  it('settles the cancelled Fix thread of a PR row with no docketship Stop behind the cancel, so the next tick can relaunch Fix', () => {
    expect(settles(rowOn(PR, 'pr'), ledgerOf([launchOf('fix', PR)]))).toMatchObject([{ rule: 'settle-cancelled', threadId: THREAD, subject: PR, cleanup: false }])
  })

  it('leaves a cancelled Fix thread alone when a docketship Stop asked for the cancel, since a person chose it', () => {
    const stop = { threadId: THREAD, rule: 'stop-request', key: 'r1', value: 'example-owner', status: 'sent', at: iso(-61 * MIN) } as LedgerSnapshot['automation'][number]
    expect(settles(rowOn(PR, 'pr'), ledgerOf([launchOf('fix', PR)], [stop]))).toEqual([])
  })

  it('still settles a cancelled story thread, and still ignores a PR thread that was not a Fix launch', () => {
    expect(settles(rowOn(STORY, 'story'), ledgerOf([launchOf('start', STORY)]))).toMatchObject([{ subject: STORY }])
    expect(settles(rowOn(PR, 'pr'), ledgerOf([launchOf('review', PR)]))).toEqual([])
  })
})
