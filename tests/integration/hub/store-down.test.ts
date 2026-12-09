// docketship#5127: the store-down path after the Redis backend left. A sqlite state file made read-only (the fault `chmod` can make) is reported down on
// `GET /api/system/health` with the sqlite message, through the probe docketship#5122 added. No Redis, no fake of the store.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createSqliteStateStore } from '../../../src/state/sqlite-state-store.js'
import { storeProbeOf, type StoreHealth } from '../../../src/state/store-health.js'

const TOKEN = 'test-token'
const NOW = new Date('2026-12-03T12:00:00.000Z')
const frozen = { now: () => NOW.getTime() }
const dirs: string[] = []
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

const storeOf = async (base: string): Promise<StoreHealth | null> => {
  const res = await fetch(`${base}/api/system/health`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { store: StoreHealth | null }).store
}

describe('hub store down on sqlite (#5127)', () => {
  it('reports the store down on GET /api/system/health once its file is made read-only, and up before', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-down-'))
    dirs.push(dir)
    const path = join(dir, 'state.sqlite')
    const first = createSqliteStateStore({ path })
    const up = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: first, repos: () => [], log: () => undefined, ledgerPollMs: 5_000, storeProbe: storeProbeOf(`sqlite:${path}`, first, frozen) })
    try {
      expect(await storeOf(up.url)).toMatchObject({ backend: 'sqlite', status: 'up', path, reason: null })
    } finally {
      await up.stop()
    }
    chmodSync(path, 0o444)
    const reopened = createSqliteStateStore({ path })
    const down = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: reopened, repos: () => [], log: () => undefined, ledgerPollMs: 5_000, storeProbe: storeProbeOf(`sqlite:${path}`, reopened, frozen) })
    try {
      expect(await storeOf(down.url)).toMatchObject({ backend: 'sqlite', status: 'down', path, reason: 'attempt to write a readonly database' })
    } finally {
      await down.stop()
      await reopened.close()
    }
  })
})
