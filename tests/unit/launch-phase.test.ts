import { describe, expect, it } from 'vitest'
import { LISTED_DEADLINE_MS, UNSENT_DEADLINE_MS, launchPhase } from '../../src/launch/phase.js'
import type { LaunchRecord } from '../../src/core/model.js'

const T0 = Date.parse('2026-10-09T10:00:00.000Z')
const record = (over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId: 'dk.t1',
  subjectKey: 'story:a#1',
  kind: 'start',
  commandId: 'c1',
  attempts: 1,
  branch: 'story/1-a',
  args: null,
  createdAt: '2026-10-09T10:00:00.000Z',
  attemptedAt: '2026-10-09T10:00:00.000Z',
  sentAt: null,
  step: 'worktree',
  errorCode: null,
  errorText: null,
  dismissedAt: null,
  ...over,
})
const listed = (over: { archivedAt?: string | null; settledAt?: string | null } = {}) => new Map([['dk.t1', { id: 'dk.t1', ...over }]])

describe('launch phase (reqts/row-lifecycle.md §5.2)', () => {
  it('reads starting, not listed, inside the 60 s listed deadline', () => {
    expect(launchPhase(record(), new Map(), T0 + 5_000)).toEqual({ kind: 'starting', listed: false })
  })

  it('reads starting, listed, once T3 lists the thread', () => {
    expect(launchPhase(record(), listed(), T0 + 5_000)).toEqual({ kind: 'starting', listed: true })
  })

  // docketship#530: step 4 (T3 reads, model policy, worktree, brief) ran 68 s on #517's own Start, before launchThread was sent.
  it('reads starting, not failed, while step 4 runs past 60 s from the insert and launchThread is not sent yet', () => {
    expect(launchPhase(record(), new Map(), T0 + 68_000)).toEqual({ kind: 'starting', listed: false })
  })

  it('reads failed not-listed 60 s after launchThread was sent when T3 never listed the thread', () => {
    const sent = record({ sentAt: '2026-10-09T10:01:08.000Z' })
    const sentMs = Date.parse('2026-10-09T10:01:08.000Z')
    expect(launchPhase(sent, new Map(), sentMs + LISTED_DEADLINE_MS - 1)).toEqual({ kind: 'starting', listed: false })
    expect(launchPhase(sent, new Map(), sentMs + LISTED_DEADLINE_MS)).toMatchObject({ kind: 'failed', code: 'not-listed' })
  })

  it('reads starting at 90 s from the insert when launchThread went out at 68 s, because 60 s have not passed since the send', () => {
    const sent = record({ sentAt: '2026-10-09T10:01:08.000Z' })
    expect(launchPhase(sent, new Map(), T0 + 90_000)).toEqual({ kind: 'starting', listed: false })
  })

  it('reads failed not-listed when launchThread was never sent and the unsent bound passes (a bridge killed during step 4)', () => {
    expect(launchPhase(record(), new Map(), T0 + UNSENT_DEADLINE_MS - 1)).toEqual({ kind: 'starting', listed: false })
    expect(launchPhase(record(), new Map(), T0 + UNSENT_DEADLINE_MS)).toMatchObject({ kind: 'failed', code: 'not-listed' })
  })

  it('counts the deadline from the current attempt, so a retry restarts it', () => {
    const retried = record({ attempts: 2, attemptedAt: '2026-10-09T10:05:00.000Z', sentAt: '2026-10-09T10:05:02.000Z' })
    expect(launchPhase(retried, new Map(), T0 + 5 * 60_000 + 10_000)).toEqual({ kind: 'starting', listed: false })
  })

  it('reads the recorded error before anything else', () => {
    const failed = record({ errorCode: 't3-rejected', errorText: 'no' })
    expect(launchPhase(failed, listed(), T0)).toEqual({ kind: 'failed', code: 't3-rejected', text: 'no' })
  })

  it('reads ended when the listed thread is archived or settled (#320)', () => {
    expect(launchPhase(record(), listed({ archivedAt: '2026-10-09T11:00:00.000Z' }), T0 + 1)).toEqual({ kind: 'ended' })
    expect(launchPhase(record(), listed({ settledAt: '2026-10-09T11:00:00.000Z' }), T0 + 1)).toEqual({ kind: 'ended' })
  })

  it('reads an adopted record by what T3 lists: absent means ended, never a failed launch', () => {
    expect(launchPhase(record({ kind: 'adopted', commandId: null }), new Map(), T0 + 10 * 60_000)).toEqual({ kind: 'ended' })
    expect(launchPhase(record({ kind: 'adopted', commandId: null }), listed(), T0 + 10 * 60_000)).toEqual({ kind: 'starting', listed: true })
  })

  it('holds a record as starting while the shell has not been read, whatever its age', () => {
    expect(launchPhase(record(), null, T0 + 10 * 60_000)).toEqual({ kind: 'starting', listed: false })
  })
})
