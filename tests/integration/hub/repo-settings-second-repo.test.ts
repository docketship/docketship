// docketship#100: docs/repo-onboarding.md tells a reader to add a second repo on the setup page's Repos card (Go) and to confirm it with `GET /api/repo-settings`.
// A hub whose registry holds one repo adds a second through `POST /api/setup-page:go`, and the repo-settings list then names both, the second with a read state.
// No test touches `gh`, a GitHub App or T3.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const NOW = new Date('2026-12-13T12:00:00.000Z')
const SETTINGS = { modelSelection: { instanceId: 'codex', model: 'gpt-x' }, runtimeMode: 'auto' as const, interactionMode: 'default' as const }

interface RepoSettingRow {
  repo: string
  enabled: boolean
  tracker: string
  readAt: string | null
  error: string | null
  failingSince: string | null
  rateLimited: boolean
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A hub whose registry holds `acme/first`; the user's GitHub repos list also names `acme/second`. The hub serves the registry's repos, as `serve-live.ts` wires it. */
async function hubWithOneRepo(): Promise<string> {
  const shared = createMemoryStateStore()
  const registry = [{ dir: '/work/first', repo: 'acme/first' }]
  const github = createHubGithub({ store: createMemoryStateStore(), repos: () => registry.map((project) => project.repo) })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const writes = createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    github,
    link,
    allowCommands: true,
    rows: { now: () => NOW, projects: () => registry, writes },
    settings: {
      readPrefs: () => readSharedPrefs(shared),
      host: 'alpha',
      githubRepos: async () => ({ repos: ['acme/first', 'acme/second'], problem: null }),
      addToRegistry: async (repos: string[]) => {
        registry.push(...repos.map((repo) => ({ dir: `/work/${repo}`, repo })))
      },
    },
    launch: { defaultMachine: 'alpha', config: { default: SETTINGS, projects: {}, providers: [] } },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return base
}

describe('a second repo added on the setup page', () => {
  it('lists the first repo alone before Go', async () => {
    const base = await hubWithOneRepo()
    const rows = (await (await fetch(`${base}/api/repo-settings`, { headers: auth })).json()) as RepoSettingRow[]
    expect(rows.map((row) => row.repo)).toEqual(['acme/first'])
  })

  it('lists both repos in GET /api/repo-settings after POST /api/setup-page:go names both, the second with a read state', async () => {
    const base = await hubWithOneRepo()
    const go = await fetch(`${base}/api/setup-page:go`, { method: 'POST', headers: auth, body: JSON.stringify({ repos: ['acme/first', 'acme/second'] }) })
    expect(go.status).toBe(200)
    const rows = (await (await fetch(`${base}/api/repo-settings`, { headers: auth })).json()) as RepoSettingRow[]
    expect(rows.map((row) => row.repo)).toEqual(['acme/first', 'acme/second'])
    expect(rows.find((row) => row.repo === 'acme/second')).toEqual({
      repo: 'acme/second',
      enabled: true,
      tracker: 'github acme/second',
      readAt: null,
      error: null,
      failingSince: null,
      rateLimited: false,
      rateLimitedResetAt: null,
    })
  })

  it('lists both repos after the Settings Repos card adds the second through POST /api/repo-settings:add', async () => {
    const base = await hubWithOneRepo()
    const add = await fetch(`${base}/api/repo-settings:add`, { method: 'POST', headers: auth, body: JSON.stringify({ repos: ['acme/second'] }) })
    expect(add.status).toBe(200)
    const rows = (await (await fetch(`${base}/api/repo-settings`, { headers: auth })).json()) as RepoSettingRow[]
    expect(rows.map((row) => [row.repo, row.enabled])).toEqual([['acme/first', true], ['acme/second', true]])
  })

  it('refuses a repo neither the registry nor the GitHub list names, and leaves the list at one repo', async () => {
    const base = await hubWithOneRepo()
    const add = await fetch(`${base}/api/repo-settings:add`, { method: 'POST', headers: auth, body: JSON.stringify({ repos: ['nobody/nothing'] }) })
    expect(add.status).toBe(400)
    const rows = (await (await fetch(`${base}/api/repo-settings`, { headers: auth })).json()) as RepoSettingRow[]
    expect(rows.map((row) => row.repo)).toEqual(['acme/first'])
  })
})
