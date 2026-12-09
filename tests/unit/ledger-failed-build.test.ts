import { describe, expect, it } from 'vitest'
import { createLedger } from '../../src/launch/ledger.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'

// docketship#1932: the ledger stamps the bridge's build id on a launch failure, so a later build can tell its own failures from an older build's.
const insert = (ledger: ReturnType<typeof createLedger>) =>
  ledger.insertLaunch({ threadId: 't1', subjectKey: 'story:o/r#1', kind: 'start', commandId: 'c1', branch: null, args: {}, at: '2026-11-06T10:00:00.000Z' })

describe('launch.failed_build', () => {
  it('records the build id that set the launch error', () => {
    const ledger = createLedger(openSnapshotStore(':memory:'), { buildId: 'abc1234' })
    insert(ledger)
    expect(ledger.get('t1')?.failedBuild).toBeNull()
    ledger.setLaunchError('t1', 'internal', 'prepare: TypeError')
    expect(ledger.get('t1')).toMatchObject({ errorCode: 'internal', failedBuild: 'abc1234' })
  })

  it('clears the build id when a retry clears the error', () => {
    const ledger = createLedger(openSnapshotStore(':memory:'), { buildId: 'abc1234' })
    insert(ledger)
    ledger.setLaunchError('t1', 'internal', 'prepare: TypeError')
    ledger.retryLaunch('t1', { commandId: 'c2', at: '2026-11-06T10:05:00.000Z' })
    expect(ledger.get('t1')).toMatchObject({ errorCode: null, failedBuild: null })
  })

  it('reads a failure recorded by a ledger with no build id as null', () => {
    const ledger = createLedger(openSnapshotStore(':memory:'))
    insert(ledger)
    ledger.setLaunchError('t1', 'worktree', 'git failed')
    expect(ledger.get('t1')?.failedBuild).toBeNull()
  })
})
