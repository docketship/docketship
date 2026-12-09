// The hub the page client tests read: the real hub app over an in-memory state store and mirror (#2113). Shared by
// tests/integration/hub/page-reads-hub.test.ts and tests/integration/page-client.test.ts.
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../packages/hub/src/index.ts'
import type { HubOptions } from '../../packages/hub/src/app.ts'
import { createWakeBus } from '../../packages/hub/src/live-events.ts'
import { createRowWrites } from '../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../packages/hub/src/settings-services.ts'
import type { StateStore } from '../../src/state/state-store.js'
import { createPickerMirrorSource } from '../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { listenHub } from './hub-listen.js'

export const PAGE_HUB_TOKEN = 'test-token'
export const PAGE_HUB_REPO = 'acme/app'

const graphIssue = (number: number, title: string) => ({
  number,
  title,
  state: 'OPEN' as const,
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${PAGE_HUB_REPO}/issues/${number}`,
  updatedAt: '2026-11-05T10:00:00Z',
  labels: ['story'],
  parent: null,
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
})

const servers: Server[] = []
const apps: Array<{ teardown(): Promise<unknown> }> = []

/** Closes every hub `startPageHub` started; call from `afterAll`. */
export async function closePageHubs(): Promise<void> {
  const closing = apps.splice(0)
  const closingServers = servers.splice(0)
  await Promise.all(closing.map((app) => app.teardown()))
  await Promise.all(closingServers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections() })))
}

/** The registry project the settings hub lists. */
export const PAGE_HUB_PROJECT = '/work/app'

/**
 * docketship#2359: the options that give a page hub the page's settings reads. `shared` stands for the bridges' shared store: the hub reads prefs from it and a pref write lands in it.
 * Pass the result as `startPageHub`'s `options`.
 */
export function pageHubSettingsOptions(shared: StateStore, extraSettings: NonNullable<HubOptions['settings']> = {}): Partial<HubOptions> {
  const writes = createRowWrites({ store: shared, now: () => new Date('2026-11-05T12:00:00.000Z'), warn: () => undefined, host: 'page-hub' })
  return {
    allowCommands: true,
    rows: { now: () => new Date('2026-11-05T12:00:00.000Z'), projects: () => [{ dir: PAGE_HUB_PROJECT, repo: PAGE_HUB_REPO }], writes },
    settings: { readPrefs: () => readSharedPrefs(shared), access: async () => ({ login: 'example-owner', role: 'maintainer' as const, readOnly: false }), updaterProblem: () => 'behind develop', host: 'venus', ...extraSettings },
    launch: {
      defaultMachine: 'venus',
      config: {
        default: { modelSelection: { instanceId: 'claude', model: 'opus' }, runtimeMode: 'auto', interactionMode: 'default' },
        projects: {},
        providers: [{ instanceId: 'claude', label: 'Claude', models: [{ model: 'opus', label: 'Opus' }] }],
      },
    },
  }
}

/** Starts a hub whose mirror holds issues 7 and 8. `setIssues` replaces the mirror's issues and the hub publishes the change. `options` replace the hub's defaults key by key. */
export async function startPageHub(options: Partial<HubOptions> = {}) {
  const state = createMemoryStateStore()
  const github = createHubGithub({ store: state, repos: [PAGE_HUB_REPO] })
  const bus = createWakeBus()
  // As the hub's serve wiring does: an agent report or connection wakes the live feed.
  const link = createAgentLink({ onChange: () => bus.wake(), store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({ token: PAGE_HUB_TOKEN, version: '1', github, link, liveWake: bus.subscribe, rows: { now: () => new Date('2026-11-05T12:00:00.000Z') }, ...options })
  const { server, base, port } = await listenHub(app)
  servers.push(server)
  apps.push(app)
  const mirror = createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: state }) })
  // The write point announces itself, as the hub's store commit does, so the feed runs a pass.
  const setIssues = async (...next: Array<[number, string]>) => {
    await mirror.save(PAGE_HUB_REPO, { etag: null, graph: { repo: PAGE_HUB_REPO, defaultBranch: 'develop', issues: next.map(([n, t]) => graphIssue(n, t)) } })
    bus.wake()
  }
  await setIssues([7, 'Hub serves rows'], [8, 'Another story'])
  return { base, port, server, setIssues, wake: bus.wake }
}
