// docketship#2610 (reqts/self-healing.md, "Visibility"): `GET /api/doctor` on the hub carries the 7-day count of repairs per invariant and the last 24 h as a list. It reads the heal records only.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, type HubOptions } from '../../../packages/hub/src/app.ts'
import { healRecord, storyRule } from '../../../src/core/heal.js'
import type { AutomationRecord } from '../../../src/core/model.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const NOW = new Date('2026-11-09T12:00:00Z')
const H = 3_600_000
const at = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * H).toISOString()
// Every invariant of reqts/self-healing.md is listed, with 0 when it has not repaired in the window.
const NO_REPAIRS = { 'record-not-final': 0, 'issue-stale': 0, 'claim-stuck': 0, 'merge-stalled': 0, 'batch-tree-mismatch': 0, 'batch-failed': 0, 'queue-ejected': 0, superseded: 0, 'cause-cleared': 0, 'merge-cause-cleared': 0, 'closed-with-open-pr': 0, 'epic-closed-unverified': 0, 'ci-startup-failure': 0, 'question-on-closed-story': 0, 'question-on-closed-pr': 0, 'status-review-settle-finished': 0, 'status-review-settle-replaced': 0, 'status-review-restart-review': 0, 'status-review-retry-start': 0, 'ready-not-started': 0, 'checks-disagree': 0, 'hub-resource': 0 }
const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const doctor = async (records: AutomationRecord[], overrides: Partial<HubOptions> = {}): Promise<Response> => {
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', rows: { now: () => NOW }, heal: { records: () => records }, ...overrides }))
  servers.push(server)
  return fetch(`${base}/api/doctor`, { headers: { Authorization: `Bearer ${TOKEN}` } })
}

describe('GET /api/doctor on the hub', () => {
  it('counts repairs per invariant over 7 days and lists the last 24 h with the story filed', async () => {
    const records = [
      healRecord({ subject: 'record:hub:a', invariant: 'record-not-final', cause: 'settle-on-done:dropped', reversal: 'Mark it pending', at: at(1) }),
      healRecord({ subject: 'record:hub:b', invariant: 'record-not-final', cause: 'settle-blocked:dropped', at: at(30) }),
      healRecord({ subject: 'story:o/r#4', invariant: 'issue-stale', cause: 'PR #9', at: at(24 * 6) }),
      { ...healRecord({ subject: 'invariant:record-not-final', invariant: 'record-not-final:story', cause: 'https://github.com/docketship/docketship/issues/2701', at: at(1) }) },
      { threadId: 't1', rule: 'settle-on-done', key: null, value: null, at: at(1) } as AutomationRecord,
    ]
    expect(storyRule('record-not-final')).toBe('heal:record-not-final:story')
    const res = await doctor(records)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      asOf: NOW.toISOString(),
      heal: {
        windowDays: 7,
        byInvariant: { ...NO_REPAIRS, 'record-not-final': 2, 'issue-stale': 1 },
        entries: [
          {
            invariant: 'record-not-final',
            subject: 'record:hub:a',
            repair: 'Wrote the final status with the record',
            key: 'settle-on-done:dropped',
            reversal: 'Mark it pending',
            story: 'https://github.com/docketship/docketship/issues/2701',
            at: at(1),
          },
        ],
      },
    })
  })

  it('lists every invariant at 0 and an empty list when the hub holds no heal record', async () => {
    const res = await doctor([])
    expect(await res.json()).toEqual({ asOf: NOW.toISOString(), heal: { windowDays: 7, byInvariant: NO_REPAIRS, entries: [] } })
  })

  it('needs the bearer token', async () => {
    const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1' }))
    servers.push(server)
    expect((await fetch(`${base}/api/doctor`)).status).toBe(401)
  })
})
