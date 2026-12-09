// docketship#2363: with DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN set, `docketship explain` reads the row log and the build id from the hub, and needs no picker.db.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, readOnlyView } from '../../packages/hub/src/index.ts'
import { explainMain, type ExplainIo } from '../../src/cli/commands/explain-cli.js'
import { readSharedRowLog } from '../../packages/hub/src/rows/shared-row-log.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { listenHub } from '../helpers/hub-listen.js'

const TOKEN = 'test-token'
const SUBJECT = 'story:acme/widgets#5'
const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function hub() {
  const store = createMemoryStateStore()
  await store.append('rowlog:core:acme/widgets#5', { at: '2026-11-06T11:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: null, after: { section: 'running', need: null, label: 'Working', work: 'working', actions: ['open'] } } })
  await store.append('rowlog:core:acme/widgets#5', { at: '2026-11-06T12:00:00.000Z', kind: 'transition', layer: 'core', entry: { before: { section: 'running', label: 'Working' }, after: { section: 'needs-you', need: 'fix', label: 'Run failed', work: 'ended', actions: ['start-new'] } } })
  await store.append('rowlog:automation:acme/widgets#5', { at: '2026-11-06T12:01:00.000Z', kind: 'attempt', layer: 'automation', entry: { rule: 'stop-wakes', outcome: 'failed', detail: 'rate limit' } })
  const { server, base } = await listenHub(createHubApp({ token: TOKEN, version: '1', buildId: 'abc1234', rowLog: (subject) => readSharedRowLog(readOnlyView(store), subject) }))
  servers.push(server)
  return base
}

async function run(argv: string[], io: Partial<ExplainIo>) {
  const out: string[] = []
  const err: string[] = []
  const code = await explainMain(argv, { out: (t) => out.push(t), err: (t) => err.push(t), developHead: () => 'def5678', remoteShells: async () => [], env: {}, configPath: '/nonexistent/config.json', ...io })
  return { code, out: out.join(''), err: err.join('') }
}

describe('docketship explain through the hub (docketship#2363)', () => {
  it('reads the row log and the build id from the hub, with no ledger and no shared store', async () => {
    const base = await hub()
    const urls: string[] = []
    const fetcher: typeof fetch = (input, init) => {
      urls.push(String(input))
      return fetch(input, init)
    }
    const { code, out, err } = await run([SUBJECT, '--ledger-db', '/nonexistent/picker.db', '--json'], { hub: { url: base, token: TOKEN }, fetch: fetcher })
    expect(err).toBe('')
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as { row: { section: string }; transitions: Array<{ at: string }>; attempts: Array<{ layer: string }>; launches: unknown[]; live: { build: string; develop: string } }
    expect(parsed.row.section).toBe('needs-you')
    expect(parsed.transitions.map((t) => t.at)).toEqual(['2026-11-06T12:00:00.000Z', '2026-11-06T11:00:00.000Z'])
    expect(parsed.attempts).toHaveLength(1)
    expect(parsed.launches).toEqual([])
    expect(parsed.live).toEqual({ build: 'abc1234', develop: 'def5678' })
    expect(urls.sort()).toEqual([`${base}/api/rows/${encodeURIComponent(SUBJECT)}/log`, `${base}/api/system`].sort())
  })

  it('prints the text form from the hub reads', async () => {
    const base = await hub()
    const { code, out } = await run([SUBJECT, '--ledger-db', '/nonexistent/picker.db'], { hub: { url: base, token: TOKEN } })
    expect(code).toBe(0)
    expect(out).toContain('row: needs-you/fix — Run failed (work ended)')
    expect(out).toContain('stop-wakes failed: rate limit')
    expect(out).toContain('page build: abc1234')
  })

  it('exits 1 naming the hub url when the hub does not answer', async () => {
    const { code, err } = await run([SUBJECT, '--ledger-db', '/nonexistent/picker.db'], { hub: { url: 'http://127.0.0.1:1', token: TOKEN } })
    expect(code).toBe(1)
    expect(err).toContain('http://127.0.0.1:1')
  })

  it('exits 1 with the hub message when the hub refuses the token', async () => {
    const base = await hub()
    const { code, err } = await run([SUBJECT, '--ledger-db', '/nonexistent/picker.db'], { hub: { url: base, token: 'wrong' } })
    expect(code).toBe(1)
    expect(err).toContain('valid bearer token')
  })

  it('reads the hub target from DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in env', async () => {
    const base = await hub()
    const { code, out } = await run([SUBJECT, '--ledger-db', '/nonexistent/picker.db'], { env: { DOCKETSHIP_HUB_URL: base, DOCKETSHIP_HUB_TOKEN: TOKEN } })
    expect(code).toBe(0)
    expect(out).toContain('page build: abc1234')
  })
})
