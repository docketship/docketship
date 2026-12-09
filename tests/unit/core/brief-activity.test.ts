import { describe, expect, it } from 'vitest'
import { briefActivityOf } from '../../../src/core/brief-activity.js'
import type { AutomationRecord, ThreadFacts, Work } from '../../../src/core/model.js'

const thread = (over: { runAts?: string[]; messages?: ThreadFacts['messages'] } = {}): ThreadFacts =>
  ({ threadId: 't1', runs: (over.runAts ?? []).map((requestedAt, i) => ({ status: 'completed', ordinal: i + 1, requestedAt, runId: null })), messages: over.messages ?? [] }) as unknown as ThreadFacts
const ended = { kind: 'ended', thread: { threadId: 't1' }, ending: { kind: 'silent' }, draining: false } as unknown as Work
const msg = (id: string, createdAt: string, createdBy: string | null = 'user'): ThreadFacts['messages'][number] => ({ id, role: 'user', createdAt, text: 'x', streaming: false, createdBy })

describe('briefActivityOf', () => {
  it('reads the start of the newest run of the ended thread', () => {
    const t = thread({ runAts: ['2026-11-14T09:00:00Z', '2026-11-14T11:00:00Z', '2026-11-14T10:00:00Z'] })
    expect(briefActivityOf(ended, [t], [], [], () => t).endingRunAt).toBe('2026-11-14T11:00:00Z')
  })

  it('has no ending run while the thread has not ended', () => {
    const t = thread({ runAts: ['2026-11-14T09:00:00Z'] })
    expect(briefActivityOf({ kind: 'none' }, [t], [], [], () => t).endingRunAt).toBeNull()
  })

  it('counts an owner message, and not a cleanup launch, a docketship message or an automation message', () => {
    const t = thread({ messages: [msg('m1', '2026-11-14T12:00:00Z', 'docketship'), msg('m2', '2026-11-14T11:30:00Z'), msg('m3', '2026-11-14T10:30:00Z')] })
    const sent = [{ messageId: 'm2' }] as unknown as AutomationRecord[]
    const launches = [{ kind: 'cleanup', createdAt: '2026-11-14T13:00:00Z' }, { kind: 'build', createdAt: '2026-11-14T09:00:00Z' }] as never
    expect(briefActivityOf(ended, [t], launches, sent, () => t).ownerAnsweredAt).toBe('2026-11-14T10:30:00Z')
  })

  it('counts a launch the owner pressed after the messages', () => {
    const launches = [{ kind: 'build', createdAt: '2026-11-14T15:00:00Z' }] as never
    expect(briefActivityOf(ended, [], launches, [], () => undefined).ownerAnsweredAt).toBe('2026-11-14T15:00:00Z')
  })

  it('has no owner answer when nothing came after', () => {
    expect(briefActivityOf(ended, [], [], [], () => undefined).ownerAnsweredAt).toBeNull()
  })

  // docketship#5555: the hub started the thread, sent /goal and a nudge, and the card lost the brief the owner had never answered.
  it('counts neither a launch autostart pressed nor the first message of its thread as the owner, and reports that launch apart', () => {
    const t = thread({ runAts: ['2026-11-14T11:00:00Z', '2026-11-14T11:05:00Z'], messages: [msg('nudge', '2026-11-14T11:05:00Z'), msg('brief', '2026-11-14T11:00:00Z')] })
    const launches = [{ threadId: 't1', kind: 'start', createdAt: '2026-11-14T10:59:50Z', autostart: true }] as never
    const sent = [{ messageId: 'nudge' }] as unknown as AutomationRecord[]
    expect(briefActivityOf(ended, [t], launches, sent, () => t)).toEqual({ endingRunAt: '2026-11-14T11:05:00Z', hubLaunchedAt: '2026-11-14T10:59:50Z', ownerAnsweredAt: null })
  })

  it('counts what the owner later writes in a thread autostart launched', () => {
    const t = thread({ runAts: ['2026-11-14T11:00:00Z', '2026-11-14T12:00:00Z'], messages: [msg('owner', '2026-11-14T12:00:00Z'), msg('brief', '2026-11-14T11:00:00Z')] })
    const launches = [{ threadId: 't1', kind: 'start', createdAt: '2026-11-14T10:59:50Z', autostart: true }] as never
    expect(briefActivityOf(ended, [t], launches, [], () => t).ownerAnsweredAt).toBe('2026-11-14T12:00:00Z')
  })
})
