// #2113, #2364: the frame reads rows, health, activity, supply, tokens, limits and closes from the hub alone, each with the hub's bearer token. It holds no bridge URL.
import { describe, expect, it } from 'vitest'
import { createFramePoller } from '../../src/frame/serve.js'
import { makeHealth, makeRow } from '../helpers/page-row.js'

const NOW = new Date('2026-11-06T12:00:00.000Z')
const HUB = 'https://alpha.tailnet-example.ts.net:8975'
const TOKEN = 'hub-token'
const working = { kind: 'busy' as const, work: { kind: 'working' as const, thread: { threadId: 'dk.x.1' }, lastActivityAt: NOW.toISOString() }, facts: { kind: 'ready' as const } }

describe('the frame reads only the hub (#2113, #2364)', () => {
  it('fetches every read from the hub with the bearer header and builds the frame from them', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> | undefined }> = []
    const rows = [makeRow({ n: 1, kind: 'pr', state: working, over: { threadMachine: 'This machine' } })]
    const health = makeHealth({ unreachable: [] })
    const fetchJson = async (url: string, init?: { headers?: Record<string, string> }): Promise<unknown> => {
      calls.push({ url, headers: init?.headers })
      const path = new URL(url).pathname
      if (url.startsWith(HUB) && path === '/api/rows') return { total: 1, limit: 5000, skip: 0, data: rows }
      if (url.startsWith(HUB) && path === '/api/system/health') return health
      if (url.startsWith(HUB) && path === '/api/system/activity') return { machines: [{ host: 'Alpha.local', points: [{ t: NOW.getTime(), running: 1 }] }], expected: [] }
      if (url.startsWith(HUB) && path === '/api/frame/supply') return { queue: 3, closesPerHour: 1, runwayH: 3, dryAt: '2026-11-06T15:00:00.000Z', autostartFull: false, startsToday: { auto: 1, manual: 0 } }
      if (url.startsWith(HUB) && path === '/api/frame/tokens') return { accounts: [{ label: 'Account 1', leftPct: 80, resetAt: null, lastSeenMin: null }], burnPctPerH: 5, tokensLastTo: 'after reset', sevenDayWarning: false }
      if (url.startsWith(HUB) && path === '/api/frame/closes') return { closes: [{ closedAt: NOW.toISOString() }] }
      if (url.startsWith(HUB) && path === '/api/limits/usage') return { running: 1, autostartsLastHour: 0, limits: { total: { autostartPausedAt: '2026-11-06T10:00:00.000Z' } }, host: 'alpha' }
      if (url.startsWith(HUB) && path === '/api/env') return { machines: [], chips: [], ci: [], workLeft: { days: 4, estimate: false, addEpicBy: null, epics: [{ epic: 'o/r#1', title: 'E', days: 4 }] } }
      if (url.startsWith(HUB) && path === '/api/autostart-repos') return { repos: [{ repo: 'o/r' }] }
      if (url.startsWith(HUB) && path === '/api/bugs') return { listed: [{ key: 'story:o/r#2' }], hidden: 0, found: 0, fixed: 0 }
      if (url.startsWith(HUB) && path === '/api/asks') return []
      throw new Error(`unexpected ${url}`)
    }
    const poller = createFramePoller({ hub: { url: HUB, token: TOKEN }, localLabel: 'Alpha', pollMs: 15_000, now: () => NOW, tzOffsetMin: 0, fetchJson })
    await poller.pollOnce()

    const frame = poller.latest()
    expect(frame).not.toBeNull()
    expect(frame?.environments.flatMap((e) => e.threads.map((t) => t.state))).toEqual(['working'])
    expect(calls.map((c) => new URL(c.url).pathname).sort()).toEqual(['/api/asks', '/api/autostart-repos', '/api/bugs', '/api/env', '/api/frame/closes', '/api/frame/supply', '/api/frame/tokens', '/api/limits/usage', '/api/rows', '/api/runway', '/api/scorecard', '/api/system/activity', '/api/system/health'])
    expect(calls.every((c) => c.url.startsWith(HUB))).toBe(true)
    for (const call of calls) expect(call.headers).toEqual({ authorization: `Bearer ${TOKEN}` })
    expect(frame?.supply).toMatchObject({ queue: 3, accounts: [{ label: 'Account 1' }], burnPctPerH: 5 })
    expect(frame?.autostart).toMatchObject({ totalSince: '2026-11-06T10:00:00.000Z' })
    expect(frame?.home).toEqual({ health: '', pace: '', backlog: '4 days left', needs: { count: 0, summary: '1 bug', top: [] } })
  })

  it('keeps the last frame and fails the poll when the hub answers a rows body with no data array', async () => {
    const fetchJson = async (url: string): Promise<unknown> => (url.includes('/api/system/activity') ? { machines: [] } : { nope: true })
    const poller = createFramePoller({ hub: { url: HUB, token: TOKEN }, localLabel: 'Alpha', pollMs: 15_000, now: () => NOW, tzOffsetMin: 0, fetchJson })
    await poller.pollOnce()
    expect(poller.latest()).toBeNull()
  })
})

describe('the frame source holds no bridge URL (#2364)', () => {
  it('has no bridgeUrl, --bridge flag or bridge port in src/frame', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const dir = new URL('../../src/frame/', import.meta.url)
    const hits = readdirSync(dir)
      .filter((name) => name.endsWith('.ts'))
      .flatMap((name) => readFileSync(new URL(name, dir), 'utf8').split('\n').map((line, i) => ({ name, line: i + 1, text: line })))
      .filter(({ text }) => /bridgeUrl|--bridge|BRIDGE_PORT|BRIDGE_TIMEOUT|fetchBridgeJson/.test(text))
    expect(hits).toEqual([])
  })
})
