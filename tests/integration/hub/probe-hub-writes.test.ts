// docketship#2233: the pre-merge probe (scripts/probe-hub-writes.ts) passes against a hub that runs with commands on, a shared store and a viewer, and fails
// against one that does not. The hub is the real server over a memory store, so the seen calls run the viewer-ownership check (`SeenService.own()`).
import { afterEach, describe, expect, it } from 'vitest'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { probeHub } from '../../../scripts/probe-hub-writes.ts'

const TOKEN = 'probe-token'
const REPO = 'acme/app'
const hubs: RunningHub[] = []
afterEach(async () => { for (const hub of hubs.splice(0)) await hub.stop() })

const start = async (options: { allowCommands: boolean; viewer: boolean }) => {
  const raw = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  await mirror.saveIssues(REPO, [], [], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, allowCommands: options.allowCommands,
    ...(options.viewer ? { viewer: () => ({ login: 'Example-Owner', role: 'maintainer' as const }) } : {}),
  })
  hubs.push(hub)
  return hub.url
}

/** The classes this rig wires: the store, the agent link and the viewer. It has no `gh` login and no launch settings, so close and start answer 503 (the probe's "no wiring" failure). */
const WIRED = ['thread control (stop)', 'ledger and queue (snooze)', 'restore and retire (retire)', 'bindings', 'marker writes (row log)', 'seen (patch)']
const CLASSES = [...WIRED, 'GitHub writes (close)', 'launch (start)']

describe('probe-hub-writes', () => {
  it('reaches every wired class on a hub with commands, a store and a viewer, and reports the unwired ones as 503: the seen patch passes ownership and answers 400 for its empty body', async () => {
    const results = await probeHub(await start({ allowCommands: true, viewer: true }), TOKEN)
    const by = Object.fromEntries(results.map((r) => [r.name, r]))
    for (const name of WIRED) expect(by[name]?.ok, `${name}: ${by[name]?.status}`).toBe(true)
    expect(by['GitHub writes (close)']).toMatchObject({ status: 503, ok: false, note: 'the hub has no wiring for this class' })
    expect(by['launch (start)']).toMatchObject({ status: 503, ok: false })
    expect(by['seen (find)']).toMatchObject({ status: 200, ok: true })
    expect(by['seen (patch)']?.status).toBe(400)
    expect(by['bindings']?.status).toBe(400)
    expect(by['marker writes (row log)']?.status).toBe(400)
    expect(by['thread control (stop)']?.status).toBe(404)
  })

  it('probes the shared "local" record when the hub has no viewer', async () => {
    const results = await probeHub(await start({ allowCommands: true, viewer: false }), TOKEN)
    const by = Object.fromEntries(results.map((r) => [r.name, r]))
    expect(by['seen (find)']).toMatchObject({ status: 200, ok: true })
    expect(by['seen (patch)']).toMatchObject({ status: 400, ok: true })
  })

  it('fails every command class against a hub that runs without --allow-commands', async () => {
    const results = await probeHub(await start({ allowCommands: false, viewer: true }), TOKEN)
    const failed = results.filter((r) => !r.ok).map((r) => r.name)
    expect(failed).toEqual(expect.arrayContaining(CLASSES))
  })
})
