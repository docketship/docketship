// docketship#2762: `scripts/probe-hub-read-latency.ts` is the command behind the story's live Done-when item. It logs in with the owner's password (as the page's login form does; #3371), then times
// each of the seven page reads on that session cookie, five runs per path, and passes when the slowest run of every path is under the limit. The hub here is the real server.
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { PAGE_READS, probeReadLatency } from '../../../scripts/probe-hub-read-latency.ts'
import { setHubPassword, TEST_PASSWORD } from '../../helpers/hub-login.ts'

const TOKEN = 'probe-token'
const REPO = 'acme/app'
const hubs: RunningHub[] = []
afterEach(async () => { for (const hub of hubs.splice(0)) await hub.stop() })

const start = async (): Promise<string> => {
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => [REPO], log: () => undefined, ledgerPollMs: 60_000, allowCommands: true,
    rows: { now: () => new Date(), projects: () => [{ dir: '/work/app', repo: REPO }] },
    page: { script: async () => 'x', style: async () => 'x', buildId: 'b' },
    launch: {
      defaultMachine: 'alpha',
      config: { default: { modelSelection: { instanceId: 'claude', model: 'opus' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' }, projects: {}, providers: [], maxThreads: 4 },
      modelPolicy: async () => ({ modelSelection: { instanceId: 'claude', model: 'opus' }, policyModel: 'opus' }),
    },
    settings: {
      access: async () => ({ login: 'example-owner', role: 'maintainer' as const, readOnly: false }),
      views: { list: () => [], save: () => undefined, remove: async () => undefined, publish: async () => undefined },
    },
  } as unknown as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  await setHubPassword(hub.url, TOKEN)
  return hub.url
}

describe('probe-hub-read-latency', () => {
  it('times five runs of each of the seven page reads on a session cookie and passes when each is under the limit', async () => {
    const results = await probeReadLatency(await start(), TEST_PASSWORD, { runs: 5, limitMs: 300 })
    expect(results.map((r) => r.path)).toEqual([...PAGE_READS])
    for (const r of results) {
      expect(r.status, r.path).toBe(200)
      expect(r.timesMs, r.path).toHaveLength(5)
      expect(r.ok, `${r.path} ${r.timesMs.join(',')}`).toBe(true)
    }
  })

  it('fails every path when the limit is below any answer time', async () => {
    const results = await probeReadLatency(await start(), TEST_PASSWORD, { runs: 2, limitMs: -1 })
    expect(results.every((r) => !r.ok)).toBe(true)
  })

  it('throws when the hub refuses the password', async () => {
    await expect(probeReadLatency(await start(), 'wrong password here', { runs: 1, limitMs: 300 })).rejects.toThrow(/login/i)
  })
})
