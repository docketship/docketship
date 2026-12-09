// #2113: the page client reads rows, health and the row log from the hub with the bearer token, and follows the hub's live events over socket.io.
// The hub is the real app over an in-memory mirror; the page client's `fetch` is wrapped only to record the headers it sends.
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubReads } from '../../../src/page/hub-reads.js'
import type { RowsEvent, StreamStatus } from '../../../src/page/page-state.js'
import { closePageHubs, PAGE_HUB_REPO as REPO, PAGE_HUB_TOKEN as TOKEN, startPageHub } from '../../helpers/page-hub.js'

const stops: Array<() => void> = []
afterAll(async () => {
  for (const stop of stops) stop()
  await closePageHubs()
})

const hub = startPageHub

/** A client whose requests are recorded: url and the `authorization` header of each. */
const client = (base: string, token = TOKEN) => {
  const sent: Array<{ url: string; authorization: string | null }> = []
  const recording: typeof fetch = (input, init) => {
    sent.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') })
    return fetch(input, init)
  }
  return { sent, reads: createHubReads({ url: base, token }, { fetch: recording }) }
}

describe('the page client reads the hub (#2113)', () => {
  it('loads rows and health as one PageRowsPayload, sending the token in the bearer header on both requests', async () => {
    const { base } = await hub()
    const { sent, reads } = client(base)
    const payload = await reads.loadRows()
    expect(payload.rows.map((r) => r.title).sort()).toEqual(['Another story', 'Hub serves rows'])
    expect(typeof payload.health.asOf).toBe('string')
    expect(sent.map((s) => new URL(s.url).pathname).sort()).toEqual(['/api/rows', '/api/system/health'])
    for (const request of sent) expect(request.authorization).toBe(`Bearer ${TOKEN}`)
    const rowsRequest = new URL(sent.find((s) => s.url.includes('/api/rows'))?.url ?? '')
    expect(Number(rowsRequest.searchParams.get('$limit'))).toBeGreaterThanOrEqual(1000)
  })

  it('passes a project as the rows query field', async () => {
    const { base } = await hub()
    const { sent, reads } = client(base)
    await reads.loadRows('/work/app')
    expect(new URL(sent.find((s) => s.url.includes('/api/rows'))?.url ?? '').searchParams.get('project')).toBe('/work/app')
  })

  it('rejects a load when the token is wrong', async () => {
    const { base } = await hub()
    await expect(client(base, 'wrong').reads.loadRows()).rejects.toThrow(/401/)
  })

  it('reads a row log as text from /api/rows/{id}/log?format=text with the bearer header', async () => {
    const { base } = await hub()
    const { sent, reads } = client(base)
    const text = await reads.fetchRowLog('story:acme/app#7')
    expect(text).toBe('')
    const request = sent[0]
    expect(request?.url).toBe(`${base}/api/rows/${encodeURIComponent('story:acme/app#7')}/log?format=text`)
    expect(request?.authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('opens a socket with the token in its auth step, sends a snapshot first, then a changed row as a diff upsert', async () => {
    const { base, setIssues } = await hub()
    const { reads } = client(base)
    const events: RowsEvent[] = []
    const statuses: StreamStatus[] = []
    stops.push(reads.connectRows((event) => events.push(event), undefined, (status) => statuses.push(status)))
    await expect.poll(() => events.length, { timeout: 3000 }).toBeGreaterThanOrEqual(1)
    expect(events[0]?.type).toBe('snapshot')
    expect(statuses.at(-1)?.state).toBe('live')
    await setIssues([7, 'Hub serves rows (renamed)'], [8, 'Another story'])
    await expect.poll(() => events.some((e) => e.type === 'diff' && e.diff.upsert.some((r) => r.title === 'Hub serves rows (renamed)')), { timeout: 3000 }).toBe(true)
  })

  it('delivers a health change from the hub as a diff carrying the health (the patched event of api/system, id health)', async () => {
    const { base, port } = await hub()
    const { reads } = client(base)
    const events: RowsEvent[] = []
    stops.push(reads.connectRows((event) => events.push(event)))
    await expect.poll(() => events.length, { timeout: 3000 }).toBeGreaterThanOrEqual(1)
    const snapshot = events[0]
    expect(snapshot?.type === 'snapshot' ? snapshot.payload.health.t3 : null).toEqual([{ kind: 'network' }])

    // A connected agent that reported its registry clears the hub's "no T3" problem.
    const agent = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    stops.push(() => agent.terminate())
    await new Promise((resolve) => agent.once('open', resolve))
    agent.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0, registry: [REPO] }))

    await expect.poll(() => events.some((e) => e.type === 'diff' && e.diff.health?.t3.length === 0), { timeout: 3000 }).toBe(true)
  })

  it('reports refused and delivers no event when the token is wrong', async () => {
    const { base } = await hub()
    const { reads } = client(base, 'wrong')
    const events: RowsEvent[] = []
    const statuses: StreamStatus[] = []
    stops.push(reads.connectRows((event) => events.push(event), undefined, (status) => statuses.push(status)))
    await expect.poll(() => statuses.at(-1)?.state, { timeout: 3000 }).toBe('refused')
    expect(events).toEqual([])
  })
})
