import { describe, expect, it } from 'vitest'
import { readMergeLaneRecords } from '../../src/audit/merge-lane-source.js'
import { laneHoldOf } from '../../src/core/merge-pause.js'

// docketship#4197: `docketship audit` reads the merge lane's switches from the hub's `GET /api/merge-lane`, so no test reaches a real hub.

const hub = { hub: { url: 'http://hub.test', token: 't' } }
const view = { workspace: { reason: 'all stop', at: '2026-10-24T09:00:00.000Z' }, repos: [{ repo: 'o/r', reason: 'release freeze', at: '2026-10-24T10:00:00.000Z' }] }
const answer = (body: unknown, status = 200): typeof fetch => async () => new Response(JSON.stringify(body), { status })

describe('readMergeLaneRecords', () => {
  it('turns each switch the hub reports into a merge-pause record laneHoldOf folds', async () => {
    const records = await readMergeLaneRecords({ ...hub, fetch: answer(view) })
    expect(records).toContainEqual({ threadId: 'lane:o/r', rule: 'merge-pause', key: null, value: 'release freeze', at: '2026-10-24T10:00:00.000Z' })
    expect(records).toContainEqual({ threadId: 'lane:*', rule: 'merge-pause', key: null, value: 'all stop', at: '2026-10-24T09:00:00.000Z' })
    expect(laneHoldOf('o/r', records, [], new Date('2026-10-25T00:00:00.000Z'))).toBe('paused: release freeze')
  })

  it('reports no records when no switch is pressed', async () => {
    expect(await readMergeLaneRecords({ ...hub, fetch: answer({ workspace: null, repos: [] }) })).toEqual([])
  })

  it('reports no records when no hub is configured', async () => {
    expect(await readMergeLaneRecords({ env: {}, envFile: '/nonexistent/env' })).toEqual([])
  })

  it('throws the hub error when the hub answers 500, so the loader can mark the measure unavailable', async () => {
    await expect(readMergeLaneRecords({ ...hub, fetch: answer({ message: 'boom' }, 500) })).rejects.toThrow(/500/)
  })
})
