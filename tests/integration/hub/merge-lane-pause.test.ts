// docketship#4082 (reqts/merge-pause.md): `POST /api/merge-lane:pause` writes a `merge-pause` record with the reason, `:resume` writes `merge-resume`, and both survive a hub restart.
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const NOW = '2026-12-25T12:00:00.000Z'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})

/** `raw` outlives `stop()`: the memory store empties itself on close, and the test restarts the hub over the same records. */
async function startHub(raw = createMemoryStateStore(), allowCommands = true) {
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: { ...raw, close: async () => undefined }, repos: () => ['acme/app'], log: () => undefined, ledgerPollMs: 20, allowCommands,
    now: () => Date.parse(NOW), rows: { now: () => new Date(NOW) },
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  return { hub, raw }
}

const post = (hub: RunningHub, verb: string, body: unknown) => fetch(`${hub.url}/api/merge-lane:${verb}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
type View = { workspace: { reason: string; at: string } | null; repos: Array<{ repo: string; reason: string; at: string }> }

/** The lane view once `ready` holds; the ledger shows a new record on its next poll. */
async function viewWhen(hub: RunningHub, ready: (view: View) => boolean): Promise<View> {
  let view: View = { workspace: null, repos: [] }
  for (let i = 0; i < 100; i += 1) {
    view = (await (await fetch(`${hub.url}/api/merge-lane`, { headers: auth })).json()) as View
    if (ready(view)) return view
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return view
}

describe('the merge lane pause service (docketship#4082)', () => {
  it('a POST to pause writes the switch with its reason, a POST to resume lifts it, and a restart keeps the state', async () => {
    const { hub, raw } = await startHub()
    const paused = await post(hub, 'pause', { repo: 'acme/app', reason: 'registry outage' })
    expect(paused.status).toBe(200)
    expect(((await paused.json()) as View).repos).toEqual([{ repo: 'acme/app', reason: 'registry outage', at: NOW }])
    expect((await viewWhen(hub, (v) => v.repos.length === 1)).repos[0]?.reason).toBe('registry outage')

    await hub.stop()
    hubs.splice(0)
    const again = await startHub(raw)
    expect((await viewWhen(again.hub, (v) => v.repos.length === 1)).repos).toEqual([{ repo: 'acme/app', reason: 'registry outage', at: NOW }])

    const resumed = await post(again.hub, 'resume', { repo: 'acme/app' })
    expect(resumed.status).toBe(200)
    expect((await viewWhen(again.hub, (v) => v.repos.length === 0)).repos).toEqual([])

    await again.hub.stop()
    hubs.splice(0)
    const third = await startHub(raw)
    expect((await viewWhen(third.hub, () => true)).repos).toEqual([])
  })

  it('a pause with no repo is the workspace switch, and a repo resume does not lift it', async () => {
    const { hub } = await startHub()
    expect((await post(hub, 'pause', { reason: 'github outage' })).status).toBe(200)
    expect((await viewWhen(hub, (v) => v.workspace !== null)).workspace?.reason).toBe('github outage')
    expect((await post(hub, 'resume', { repo: 'acme/app' })).status).toBe(200)
    expect((await viewWhen(hub, () => true)).workspace?.reason).toBe('github outage')
    expect((await post(hub, 'resume', {})).status).toBe(200)
    expect((await viewWhen(hub, (v) => v.workspace === null)).workspace).toBeNull()
  })

  it('answers 400 for a pause with no reason or a repo that is not owner/name', async () => {
    const { hub } = await startHub()
    expect((await post(hub, 'pause', { repo: 'acme/app' })).status).toBe(400)
    expect((await post(hub, 'pause', { repo: 'acme', reason: 'x' })).status).toBe(400)
  })

  it('answers 403 while the hub is read-only', async () => {
    const { hub } = await startHub(createMemoryStateStore(), false)
    expect((await post(hub, 'pause', { reason: 'x' })).status).toBe(403)
  })
})
