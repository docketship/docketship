// STL-7: `GET /api/rows/{id}/path` over a real hub. The hub's rows service writes a story's transitions to the row log, and a hub started with `rowLogArchiveDir` appends each entry to the daily archive; the route
// builds the steps from the archive's lines. The hub, its row log and its archive are the real ones (as in hub-row-log-transitions.test.ts); only the GitHub mirror and the relay deliveries are fed by the test.
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withKeyPrefix } from '../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type HubServeOptions, type RunningHub } from '../../packages/hub/src/serve.ts'
import { createPickerMirrorSource } from '../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../src/github-mirror/state-store-mirror.js'
import type { TokenBroker } from '../../src/github-app/token-broker.js'
import type { Delivery, DeliverySink, DeliverySource } from '../../src/producer/runtime/deliveries.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import type { StateStore } from '../../src/state/state-store.js'
import { tmpDir } from '../helpers/tmp.js'

const TOKEN = 'test-hub-token'
const REPO = 'acme/app'
const SUBJECT = `${REPO}#7`
const STORY = `story:${SUBJECT}`
const auth = { Authorization: `Bearer ${TOKEN}` }
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 4_000_000_000_000, cached: false }) }

const issue = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `Story ${number}`, state: 'OPEN' as const, stateReason: null, body: '## Done when\n- [ ] it works\n', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-05T10:00:00Z', labels: ['story'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...extra })
/** Story 7 under epic 1, so it reads Ready until a delivery changes it. */
const underEpic = [issue(7, { parent: { number: 1, state: 'OPEN', labels: ['epic'] } }), issue(1, { labels: ['epic'] })]
const saveMirror = (raw: StateStore) => createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') }) }).save(REPO, { etag: null, graph: { repo: REPO, defaultBranch: 'develop', issues: underEpic } })

/** The payload of an `issues` delivery that adds the `on-hold` label to story 7. */
const labeled = (id: string) => ({
  id, repo: REPO, issue: 7, event: 'issues', updatedAt: '2026-11-19T10:00:00Z',
  state: {
    action: 'labeled',
    issue: { number: 7, title: 'Story 7', state: 'open', state_reason: null, body: underEpic[0]?.body, html_url: underEpic[0]?.url, updated_at: '2026-11-19T10:00:00Z', created_at: '2026-11-05T09:00:00Z', closed_at: null, labels: [{ name: 'story' }, { name: 'on-hold' }], user: { login: 'maintainer', type: 'User' }, author_association: 'OWNER' },
    label: { name: 'on-hold' },
    sender: { login: 'maintainer', type: 'User' },
  },
})
const relay = (): { source: DeliverySource; deliver(delivery: Delivery): void } => {
  let sink: DeliverySink | undefined
  return { source: { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }, deliver: (delivery) => sink?.delivery(delivery) }
}

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})
const startHub = async (store: StateStore, extra: Partial<HubServeOptions> = {}): Promise<RunningHub> => {
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store, broker, repos: () => [REPO], allowCommands: true, log: () => undefined, ...extra })
  hubs.push(hub)
  return hub
}

/** Reading a row makes the hub derive and log it. */
const readRow = (hub: RunningHub, key: string) => fetch(`${hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })
const pathOf = (hub: RunningHub, key: string) => fetch(`${hub.url}/api/rows/${encodeURIComponent(key)}/path`, { headers: auth })

interface PathBody {
  subject: string
  kind: string | null
  current: string | null
  steps: Array<{ n: number; from: string | null; to: string; decidedBy: string | null; reason: string | null; cause: Array<{ kind: string; ref: string; detail?: string }> }>
  summary: { phase: string | null; sinceMs: number | null; totals: Record<string, number>; loops: Array<{ phase: string; count: number }>; looping: boolean }
}
const isPathBody = (value: unknown): value is PathBody => typeof value === 'object' && value !== null && 'steps' in value && Array.isArray(value.steps)

/** The archive is written behind the derive, so a read derives again and polls until the path holds `count` steps. */
async function pathWhen(hub: RunningHub, key: string, count: number): Promise<PathBody> {
  for (let attempt = 0; ; attempt += 1) {
    await readRow(hub, key)
    const body: unknown = await (await pathOf(hub, key)).json()
    if (!isPathBody(body)) throw new Error(`GET path answered ${JSON.stringify(body)}`)
    if (body.steps.length >= count || attempt >= 150) return body
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('GET /api/rows/{id}/path on a hub with a row log archive', () => {
  it('answers the steps of a story the hub logged: its first look, then the move a relay delivery caused', async () => {
    const raw = createMemoryStateStore()
    await saveMirror(raw)
    const { source, deliver } = relay()
    const hub = await startHub(raw, { source, rowLogArchiveDir: join(tmpDir('hub-row-path-'), 'row-log-archive') })
    expect((await pathWhen(hub, STORY, 1)).steps).toHaveLength(1)
    deliver(labeled('delivery-on-hold-1'))
    const path = await pathWhen(hub, STORY, 2)
    expect(path).toMatchObject({
      subject: SUBJECT,
      kind: 'story',
      current: 'HeldOnHold',
      steps: [
        { n: 1, from: null, to: 'Queued', decidedBy: expect.any(String), reason: expect.any(String), cause: [], dwellMs: expect.any(Number), sincePreviousMs: null },
        { n: 2, from: 'Queued', to: 'HeldOnHold', decidedBy: expect.any(String), reason: expect.any(String), cause: [expect.objectContaining({ kind: 'webhook', ref: 'delivery-on-hold-1', detail: 'issues' })], dwellMs: null, sincePreviousMs: expect.any(Number) },
      ],
      summary: { phase: 'HeldOnHold', sinceMs: expect.any(Number), totals: { held: expect.any(Number), queued: expect.any(Number), owner: 0, working: 0, closed: 0 }, loops: [], emptyTurns: 0, emptyRun: 0, looping: false },
    })
  })

  it('answers no steps for a story the archive holds no entry of', async () => {
    const raw = createMemoryStateStore()
    await saveMirror(raw)
    const hub = await startHub(raw, { rowLogArchiveDir: join(tmpDir('hub-row-path-'), 'row-log-archive') })
    // Story 7 is logged; story 8 is not a row the hub knows.
    expect((await pathWhen(hub, STORY, 1)).steps).toHaveLength(1)
    expect(await (await pathOf(hub, `story:${REPO}#8`)).json()).toEqual({ subject: `${REPO}#8`, kind: 'story', current: null, steps: [], summary: { phase: null, sinceMs: null, totals: { owner: 0, queued: 0, working: 0, held: 0, closed: 0 }, loops: [], emptyTurns: 0, emptyRun: 0, looping: false } })
  })
})

describe('GET /api/rows/{id}/path on a hub with no row log archive', () => {
  it('answers 200 with no steps', async () => {
    const raw = createMemoryStateStore()
    await saveMirror(raw)
    const hub = await startHub(raw)
    await readRow(hub, STORY)
    const res = await pathOf(hub, STORY)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ subject: SUBJECT, kind: 'story', current: null, steps: [], summary: { phase: null, looping: false } })
  })
})
