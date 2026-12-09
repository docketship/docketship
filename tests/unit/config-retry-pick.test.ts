import { describe, expect, it } from 'vitest'
import type { Row, ThreadFacts } from '../../src/core/model.js'
import type { LaunchRecord } from '../../src/core/model.js'
import { pickConfigRetries } from '../../src/core/config-block.js'

const BLOCK_TEXT = 'T3 RPC call failed: Provider instance "claudeAgent_example-org" is disabled for project proj-1.'

const launch = (threadId: string, at: string, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId,
  subjectKey: `story:o/r#${threadId}`,
  kind: 'start',
  commandId: null,
  attempts: 1,
  branch: null,
  args: {},
  createdAt: at,
  attemptedAt: at,
  sentAt: at,
  step: 'thread',
  errorCode: null,
  errorText: null,
  dismissedAt: null,
  ...over,
})

const blocked = (threadId: string, at: string): LaunchRecord => launch(threadId, at, { errorCode: 'config-blocked', errorText: BLOCK_TEXT })

const rowFor = (threadId: string): Row =>
  ({ key: `story:o/r#${threadId}`, state: { kind: 'busy', work: { kind: 'failed', why: 'config-blocked', launch: { threadId }, at: '2026-10-30T20:00:00Z' } } }) as unknown as Row

const listed = (threadId: string): ThreadFacts => ({ threadId }) as unknown as ThreadFacts

describe('pickConfigRetries', () => {
  it('retries a launch blocked on instance X once a launch on any other instance has been accepted and listed since', () => {
    // docketship#1255 launches on an alternative instance, so nothing ever launches on the blocked claudeAgent_example-org again.
    const picks = pickConfigRetries({
      launches: [launch('accepted', '2026-10-30T21:39:00Z'), blocked('stuck', '2026-10-30T20:00:00Z')],
      automation: [],
      threads: [listed('accepted')],
      rows: [rowFor('stuck')],
      queued: () => false,
    })
    expect(picks).toEqual([{ key: 'story:o/r#stuck', threadId: 'stuck' }])
  })

  it('waits when no launch has been accepted since the block', () => {
    const picks = pickConfigRetries({
      launches: [launch('accepted', '2026-10-30T19:00:00Z'), blocked('stuck', '2026-10-30T20:00:00Z')],
      automation: [],
      threads: [listed('accepted')],
      rows: [rowFor('stuck')],
      queued: () => false,
    })
    expect(picks).toEqual([])
  })

  it('retries a blocked launch once: a config-retry record spends it', () => {
    const picks = pickConfigRetries({
      launches: [launch('accepted', '2026-10-30T21:39:00Z'), blocked('stuck', '2026-10-30T20:00:00Z')],
      automation: [{ threadId: 'stuck', rule: 'config-retry', key: 'story:o/r#stuck', value: null, at: '2026-10-30T22:00:00Z' }] as never,
      threads: [listed('accepted')],
      rows: [rowFor('stuck')],
      queued: () => false,
    })
    expect(picks).toEqual([])
  })
})
