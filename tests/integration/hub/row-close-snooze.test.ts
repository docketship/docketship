// docketship#2273: the close verb's failure and admission outcomes, and the snooze verbs' row-level outcomes, at the `POST /api/rows/{id}:<verb>` boundary. The rig is tests/helpers/hub-rig.ts: a hub, and fake agents on the real WebSocket agent link.
import { afterEach, describe, expect, it } from 'vitest'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'
import { REPO, issue, keyOf, post, rig, rowOf, stopRigs, threadOf, verb, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const errorOf = async (res: Response): Promise<string> => ((await res.json()) as { message: string }).message
const PR: MirrorPr = { number: 40, title: 'feat: forty', state: 'open', draft: false, baseRef: 'develop', headRef: 'story/40-x', headSha: 'a'.repeat(40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'success' } as unknown as MirrorPr
const EPIC: MirrorIssue = { ...issue(1), title: 'EPIC: widgets', labels: [{ name: 'epic', color: '0e8a16' }], parent: null }

/** A `gh` that records its argv and answers `fail` (when set) with an error for the call it matches. */
const recorder = (fail?: { has: string; error: string }) => {
  const calls: string[][] = []
  const gh = {
    async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
      calls.push([...args])
      if (fail !== undefined && args.includes(fail.has)) throw Object.assign(new Error(fail.error), { stdout: '', stderr: fail.error })
      return { stdout: '{}', stderr: '' }
    },
  }
  return { gh, calls }
}

describe('close on rows/{id}', () => {
  it('a gh failure answers an error whose message names the gh command, and the row stays open', async () => {
    const { gh, calls } = recorder({ has: 'close', error: 'gh issue close 7 --reason completed: HTTP 404: Not Found' })
    const r = await rig({ gh })
    const res = await verb(r, 7, 'close')
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(await errorOf(res)).toContain('issue close 7')
    expect(calls.some((c) => c.includes('close'))).toBe(true)
    expect((await rowOf(r, keyOf(7))).presentation.actions.map((a) => a.op)).toContain('close')
  })

  it('close on a PR row is a 409 naming the verb, and runs no gh call', async () => {
    const { gh, calls } = recorder()
    const r = await rig({ gh, prs: [PR] })
    const res = await post(r, `pr:${REPO}#40`, 'close')
    expect(res.status).toBe(409)
    expect(await errorOf(res)).toBe('close is not available on this row')
    expect(calls).toEqual([])
  })

  it('merge on an epic row is a 409 naming the verb, and runs no gh call', async () => {
    const { gh, calls } = recorder()
    const r = await rig({ gh, issues: [EPIC, issue(7)] })
    const res = await post(r, `epic:${REPO}#1`, 'merge')
    expect(res.status).toBe(409)
    expect(await errorOf(res)).toBe('merge is not available on this row')
    expect(calls).toEqual([])
  })

  it('unblock on a PR row is a 409 naming the verb, and sends no launch', async () => {
    const r = await rig({ prs: [PR] })
    const res = await post(r, `pr:${REPO}#40`, 'unblock')
    expect(res.status).toBe(409)
    expect(await errorOf(res)).toBe('unblock is not available on this row')
    expect(r.machines.beta?.launches).toEqual([])
  })
})

describe('snooze and unsnooze on rows/{id}', () => {
  const future = (): string => new Date(Date.now() + 3_600_000).toISOString()
  const sectionOf = async (r: Rig, story: number): Promise<string> => (await rowOf(r, keyOf(story))).presentation.section

  it('snooze moves the row to the snoozed section with a null until, and unsnooze returns it to its section', async () => {
    const r = await rig()
    const before = await sectionOf(r, 7)
    expect(before).not.toBe('snoozed')
    expect((await verb(r, 7, 'snooze')).status).toBe(200)
    const row = await rowOf(r, keyOf(7))
    expect(row.presentation.section).toBe('snoozed')
    expect(row.annotations.snoozed).toEqual({ until: null })
    expect((await verb(r, 7, 'unsnooze')).status).toBe(200)
    expect(await sectionOf(r, 7)).toBe(before)
    expect((await rowOf(r, keyOf(7))).annotations.snoozed).toBeNull()
  })

  it('snooze with a future until carries that until on the row', async () => {
    const r = await rig()
    const until = future()
    expect((await verb(r, 7, 'snooze', { until })).status).toBe(200)
    expect((await rowOf(r, keyOf(7))).annotations.snoozed).toEqual({ until })
  })

  it('a past until is a 400 whose message names the value, and the row is not snoozed', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'snooze', { until: '2020-01-01T09:00:00-04:00' })
    expect(res.status).toBe(400)
    expect(await errorOf(res)).toContain('2020-01-01T09:00:00-04:00')
    expect((await rowOf(r, keyOf(7))).annotations.snoozed).toBeNull()
  })

  it('an unparseable until is a 400 whose message names "banana"', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'snooze', { until: 'banana' })
    expect(res.status).toBe(400)
    expect(await errorOf(res)).toContain('banana')
  })

  it('an unknown row is a 404 for snooze and unsnooze, and writes no snooze', async () => {
    const r = await rig()
    expect((await verb(r, 99, 'snooze')).status).toBe(404)
    expect((await verb(r, 99, 'snooze', { until: future() })).status).toBe(404)
    const unsnooze = await verb(r, 99, 'unsnooze')
    expect(unsnooze.status).toBe(404)
    expect(await errorOf(unsnooze)).toContain(keyOf(99))
    expect(await r.raw.getRecords('snooze', [keyOf(99)])).toEqual({})
  })

  it('a body that is not JSON is a 400', async () => {
    const r = await rig()
    const res = await post(r, keyOf(7), 'snooze', '{nope')
    expect(res.status).toBe(400)
    expect(await r.raw.getRecords('snooze', [keyOf(7)])).toEqual({})
  })

  it('snooze and unsnooze run no gh call', async () => {
    const { gh, calls } = recorder()
    const r = await rig({ gh })
    expect((await verb(r, 7, 'snooze')).status).toBe(200)
    expect((await verb(r, 7, 'unsnooze')).status).toBe(200)
    expect(calls).toEqual([])
  })
})

describe('dismiss on rows/{id}', () => {
  const closed = (number: number): MirrorIssue => ({ ...issue(number), state: 'closed', stateReason: 'completed' })
  /** Story 8's thread after its run ended; `lastVisitedAt` null reads "Done, not yet seen" on a closed story (#550). */
  const ended = (extra: Parameters<typeof threadOf>[2] = {}) =>
    threadOf(8, 'p-beta', { runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'run-8' }], lastVisitedAt: null, ...extra })
  const settles = (r: Rig): Array<{ threadId?: string }> => r.machines.beta!.inbox.filter((command) => command.kind === 'settle')
  const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 100 && !(await check()); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  }

  it('a closed story whose thread nobody opened sends that thread a settle (#2476)', async () => {
    const r = await rig({ issues: [closed(8)] })
    r.machines.beta!.push([ended()])
    await waitFor(async () => (await rowOf(r, keyOf(8))).presentation.actions.some((a) => a.op === 'dismiss'))
    expect((await rowOf(r, keyOf(8))).presentation.actions.map((a) => a.op)).toContain('dismiss')
    const res = await verb(r, 8, 'dismiss')
    expect(res.status).toBe(200)
    expect(settles(r).map((command) => command.threadId)).toEqual([ended().threadId])
  })

  it('a closed story whose thread was opened after its last reply is a 409 and sends no settle', async () => {
    const r = await rig({ issues: [closed(8)] })
    r.machines.beta!.push([ended({ lastVisitedAt: '2026-11-06T11:59:45.000Z' })])
    await waitFor(async () => (await rowOf(r, keyOf(8))).presentation.section !== 'working')
    const res = await verb(r, 8, 'dismiss')
    expect(res.status).toBe(409)
    expect(await errorOf(res)).toBe(`no failed launch record on ${keyOf(8)} to dismiss`)
    expect(settles(r)).toEqual([])
  })
})
