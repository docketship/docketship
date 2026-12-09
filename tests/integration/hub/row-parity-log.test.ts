// docketship#2292: every verb of `rows/{id}` leaves one `action` attempt in the row's log, as the bridge's route does (row-log.test.ts 'action attempts', launch-focus-rule.test.ts).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withActionLog } from '../../../packages/hub/src/row-action-log.ts'
import { issue, iso, keyOf, post, rig, stopRigs, threadOf, verb, type Rig } from '../../helpers/hub-rig.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

interface LogEntry { layer: string; kind: string; entry: { op: string; requestId: string; actor: string; outcome: string; httpStatus: number; reason?: string; error?: string; resultThreadId?: string; args?: Record<string, unknown>; rowAtClick?: { label: string; actions: string[] } } }
const actionsOf = async (r: Rig, key: string): Promise<LogEntry['entry'][]> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}/log`, { headers: { Authorization: 'Bearer test-token' } })
    const body = (await res.json()) as { entries: LogEntry[] }
    const entries = body.entries.filter((e) => e.layer === 'action').map((e) => e.entry)
    if (entries.length > 0) return entries
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return []
}

describe('snooze', () => {
  it('PICKER-55: an unknown id is 404 before the until is validated', async () => {
    const r = await rig()
    expect((await post(r, keyOf(999), 'snooze', { until: 'banana' })).status).toBe(404)
    expect((await verb(r, 7, 'snooze', { until: 'banana' })).status).toBe(400)
  })
})

describe('the action attempt of a verb', () => {
  it('writes one accepted entry for a 200, with the op, actor, request id and the row as it read at the press', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'snooze', { requestId: 'req-1' })).status).toBe(200)
    const [entry, ...rest] = await actionsOf(r, keyOf(7))
    expect(rest).toEqual([])
    expect(entry).toMatchObject({ op: 'snooze', requestId: 'req-1', actor: 'james', outcome: 'accepted', httpStatus: 200 })
    expect(entry?.rowAtClick?.actions).toContain('snooze')
  })

  it('writes one refused entry with the reason for a 409', async () => {
    const r = await rig()
    expect((await verb(r, 8, 'start')).status).toBe(409)
    expect((await actionsOf(r, keyOf(8)))[0]).toMatchObject({ op: 'start', outcome: 'refused', httpStatus: 409, reason: expect.any(String) })
  })

  it('writes one failed entry with the error text when the agent fails the launch', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => ({ error: { code: 't3-unreachable', message: 'T3 is not answering' } })
    expect((await verb(r, 7, 'start')).status).toBe(503)
    expect((await actionsOf(r, keyOf(7)))[0]).toMatchObject({ op: 'start', outcome: 'failed', httpStatus: 503, error: expect.stringContaining('T3 is not answering') })
  })

  it('records the request fields with strings cut to 200 characters, under the press\'s request id', async () => {
    const r = await rig()
    const long = 'x'.repeat(300)
    expect((await verb(r, 8, 'answer-with-text', { text: long, requestId: 'req-long' })).status).toBe(409)
    const entry = (await actionsOf(r, keyOf(8)))[0]
    expect(entry?.args).toEqual({ text: `${'x'.repeat(200)}…` })
    expect(entry?.requestId).toBe('req-long')
  })

  it('writes the accepted launch with status 202 and the thread it started', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const [entry] = await actionsOf(r, keyOf(7))
    expect(entry).toMatchObject({ op: 'start', outcome: 'accepted', httpStatus: 202, resultThreadId: r.machines.beta?.launches[0]?.threadId })
  })

  it('marks an autostart press as the autostart actor', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'start', { autostart: true })).status).toBe(200)
    expect((await actionsOf(r, keyOf(7)))[0]).toMatchObject({ op: 'start', actor: 'autostart', args: { autostart: true } })
  })
})

describe('the action attempts of verbs that are not launches', () => {
  // docketship#2273: replaces open-thread.test.ts 'records an open as accepted'.
  it('writes one accepted entry for an open press on a row with a thread', async () => {
    const r = await rig()
    expect((await verb(r, 8, 'open')).status).toBe(200)
    expect(await actionsOf(r, keyOf(8))).toMatchObject([{ op: 'open', outcome: 'accepted', httpStatus: 200 }])
  })

  // docketship#2273: replaces row-log.test.ts 'logs a 409-refused action as one refused attempt ... a refused retry with the same requestId logs again'.
  it('writes two refused entries for a refused verb pressed twice under one request id', async () => {
    const r = await rig()
    expect((await verb(r, 8, 'start', { requestId: 'req-1' })).status).toBe(409)
    expect((await verb(r, 8, 'start', { requestId: 'req-1' })).status).toBe(409)
    const entries = await actionsOf(r, keyOf(8))
    expect(entries).toHaveLength(2)
    expect(entries).toMatchObject([{ op: 'start', requestId: 'req-1', outcome: 'refused', httpStatus: 409 }, { op: 'start', requestId: 'req-1', outcome: 'refused', httpStatus: 409 }])
  })

  // docketship#2475: the bridge's route cache answered a repeat of a completed press from its first answer, so a double click on Snooze logged once.
  it('writes one accepted entry for a snooze pressed twice under one request id', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'snooze', { requestId: 'req-1' })).status).toBe(200)
    expect((await verb(r, 7, 'snooze', { requestId: 'req-1' })).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const entries = await actionsOf(r, keyOf(7))
    expect(entries).toMatchObject([{ op: 'snooze', requestId: 'req-1', outcome: 'accepted', httpStatus: 200 }])
    expect(entries).toHaveLength(1)
  })

  it('writes one accepted entry for a snooze pressed twice at once under one request id', async () => {
    const r = await rig()
    const [a, b] = await Promise.all([verb(r, 7, 'snooze', { requestId: 'req-1' }), verb(r, 7, 'snooze', { requestId: 'req-1' })])
    expect([a.status, b.status]).toEqual([200, 200])
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await actionsOf(r, keyOf(7))).toHaveLength(1)
  })

  it('writes two entries for two snooze presses with different request ids', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'snooze', { requestId: 'req-1' })).status).toBe(200)
    expect((await verb(r, 7, 'snooze', { requestId: 'req-2' })).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await actionsOf(r, keyOf(7))).toHaveLength(2)
  })
})

describe('withActionLog when the log cannot write', () => {
  const row = { presentation: { section: 'ready', label: 'Ready', actions: [{ op: 'snooze' }] } } as never
  const broken = (log: (message: string) => void) => ({ writes: { notePress: () => undefined, recordAttempt: async () => { throw new Error('log down') } } as never, get: async () => row, newId: () => 'req-1', log })

  // docketship#2273: replaces row-log.test.ts 'answers the same HTTP status and body when the log cannot write an attempt'.
  it('returns the verb result unchanged and only logs the write error', async () => {
    const lines: string[] = []
    const result = { key: 'story:o/r#1' }
    const logged = withActionLog(broken((line) => lines.push(line)), 'snooze', (async () => result) as never)
    await expect(logged({}, { recordId: encodeURIComponent('story:o/r#1') } as never)).resolves.toBe(result)
    expect(lines).toEqual([expect.stringContaining('log down')])
  })

  it('rethrows the refusal of the verb unchanged and only logs the write error', async () => {
    const lines: string[] = []
    const refusal = Object.assign(new Error('merge is not available on this row'), { code: 409 })
    const logged = withActionLog(broken((line) => lines.push(line)), 'merge', (async () => { throw refusal }) as never)
    await expect(logged({}, { recordId: encodeURIComponent('story:o/r#1') } as never)).rejects.toBe(refusal)
    expect(lines).toEqual([expect.stringContaining('log down')])
  })
})
void issue

// docketship#2543: the launch verbs and `approve` dedupe a repeat press with one request id themselves, and the log wrote one attempt per press anyway. The bridge's route cache logged a double click once.
describe('the action attempts of a launch or approve pressed twice under one request id', () => {
  it('writes one accepted entry and starts one thread for a start pressed twice', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'start', { requestId: 'req-1' })).status).toBe(200)
    expect((await verb(r, 7, 'start', { requestId: 'req-1' })).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(r.machines.beta?.launches).toHaveLength(1)
    const entries = await actionsOf(r, keyOf(7))
    expect(entries).toMatchObject([{ op: 'start', requestId: 'req-1', outcome: 'accepted', httpStatus: 202 }])
    expect(entries).toHaveLength(1)
  })

  it('writes one accepted entry for a start pressed twice at once', async () => {
    const r = await rig()
    const [a, b] = await Promise.all([verb(r, 7, 'start', { requestId: 'req-1' }), verb(r, 7, 'start', { requestId: 'req-1' })])
    expect([a.status, b.status]).toEqual([200, 200])
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect(await actionsOf(r, keyOf(7))).toHaveLength(1)
  })

  it('writes two entries for two start presses with different request ids on a refused row', async () => {
    const r = await rig()
    expect((await verb(r, 8, 'start', { requestId: 'req-1' })).status).toBe(409)
    expect((await verb(r, 8, 'start', { requestId: 'req-2' })).status).toBe(409)
    expect(await actionsOf(r, keyOf(8))).toHaveLength(2)
  })

  it('writes one accepted entry for an approve on a label step pressed twice', async () => {
    const calls: string[][] = []
    const gh = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => { calls.push([...args]); return { stdout: '', stderr: '' } } }
    const thread = threadOf(7, 'p-beta', { messages: [{ id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:59:00Z'), text: 'Built it.\nWAITING ON JAMES: apply the risk/security label', streaming: false, createdBy: null }], runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: 'run-7' }] })
    const r = await rig({ gh, betaThreads: [thread] })
    expect((await verb(r, 7, 'approve', { requestId: 'req-1' })).status).toBe(200)
    expect((await verb(r, 7, 'approve', { requestId: 'req-1' })).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const entries = await actionsOf(r, keyOf(7))
    expect(entries).toMatchObject([{ op: 'approve', requestId: 'req-1', outcome: 'accepted', httpStatus: 200 }])
    expect(entries).toHaveLength(1)
  })
})
