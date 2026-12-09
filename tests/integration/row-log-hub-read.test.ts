// docketship#3881: with a hub configured, the row-log readers read `GET /api/row-log` and never open a Redis URL; without one they read `state.db`.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { rowLogMain } from '../../src/cli/commands/row-log-audit-cli.js'
import { readLedgerFailures } from '../../src/audit/ledger-source.js'
import { readRowLog } from '../../src/audit/row-log-source.js'
import { createSqliteStateStore } from '../../src/state/sqlite-state-store.js'
import { ROW_LOG_SUBJECT_SET } from '../../packages/hub/src/rows/shared-row-log.js'
import { realTmpDir } from '../helpers/tmp.js'

const hub = { url: 'http://hub.test', token: 'tok' }
const entry = (at: string, entry: Record<string, unknown>) => ({ id: 1, at, kind: 'attempt', layer: 'action', entry })
const window = { since: '2026-11-01T00:00:00.000Z', until: '2026-11-30T00:00:00.000Z' }

function hubFetch(entries: unknown[]) {
  const urls: string[] = []
  const headers: Array<unknown> = []
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url))
    headers.push(init?.headers)
    return new Response(JSON.stringify({ entries }), { status: 200 })
  }) as typeof globalThis.fetch
  return { fetch, urls, headers }
}

const neverOpen = () => {
  throw new Error('a state store was opened')
}

describe('row-log readers through the hub', () => {
  it('readRowLog sends the filter to GET /api/row-log with the bearer token and opens no store', async () => {
    const h = hubFetch([{ subject: 'o/r#1', entry: entry('2026-11-05T00:00:00.000Z', { op: 'start' }) }])
    const found = await readRowLog('/nonexistent/picker.db', { ...window, subjectPrefix: 'o/r#', layers: ['core', 'action'] }, { hub, fetch: h.fetch, openStore: neverOpen, env: { STATE_URL: 'sqlite:/elsewhere/state.sqlite' } })
    expect(found.map((f) => f.subject)).toEqual(['o/r#1'])
    const url = new URL(h.urls[0]!)
    expect(url.origin + url.pathname).toBe('http://hub.test/api/row-log')
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...window, subjectPrefix: 'o/r#', layers: 'core,action' })
    expect(h.headers[0]).toEqual({ authorization: 'Bearer tok' })
  })

  it('readLedgerFailures reads failed attempts from the hub', async () => {
    const h = hubFetch([
      { subject: 'o/r#1', entry: entry('2026-11-05T00:00:00.000Z', { rule: 'merge-gate', outcome: 'failed' }) },
      { subject: 'o/r#1', entry: entry('2026-11-05T01:00:00.000Z', { rule: 'merge-gate', outcome: 'accepted' }) },
    ])
    const failures = await readLedgerFailures('o/r', window, '/nonexistent/picker.db', { hub, fetch: h.fetch, openStore: neverOpen })
    expect(failures).toEqual([{ rule: 'merge-gate', subject: 'o/r#1', at: '2026-11-05T00:00:00.000Z' }])
  })

  it('row-log audit reads through the hub and names an unreachable hub on exit 1', async () => {
    const h = hubFetch([])
    const out: string[] = []
    expect(await rowLogMain(['audit', '--json'], { out: (t) => out.push(t), err: () => undefined, hub, fetch: h.fetch, openStore: neverOpen })).toBe(0)
    expect(h.urls).toHaveLength(1)
    const err: string[] = []
    const down = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof globalThis.fetch
    expect(await rowLogMain(['audit'], { out: () => undefined, err: (t) => err.push(t), hub, fetch: down, openStore: neverOpen })).toBe(1)
    expect(err.join('')).toContain('not reachable')
  })

  it('with no hub, reads state.db beside picker.db and ignores a state URL in the env', async () => {
    const dir = realTmpDir('row-log-hub-')
    const state = createSqliteStateStore({ path: join(dir, 'state.db') })
    await state.append('rowlog:action:o/r#2', { at: '2026-11-05T00:00:00.000Z', kind: 'attempt', layer: 'action', entry: { op: 'x' } })
    await state.putRecords(ROW_LOG_SUBJECT_SET, { 'o/r#2': '2026-11-05T00:00:00.000Z' })
    await state.close()
    const found = await readRowLog(join(dir, 'picker.db'), {}, { env: { STATE_URL: 'sqlite:/elsewhere/state.sqlite' }, configPath: '/nonexistent/config.json', envFile: '/nonexistent/env', openStore: (url, opts) => {
      expect(url).toBe(`sqlite:${join(dir, 'state.db')}`)
      return createSqliteStateStore({ path: join(dir, 'state.db'), ...(opts?.readOnly === true ? { readOnly: true } : {}) })
    } })
    expect(found.map((f) => f.subject)).toEqual(['o/r#2'])
  })
})
