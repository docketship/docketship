// docketship#4304: every `POST /api/repo-settings:switch` writes a `repo.switch` event to the hub journal that names the repo, the new state and who pressed it:
// the shared bearer, a named API token (by name) or a page session (by its record id). No test touches Redis, `gh` or T3.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createJournal, createNodeJournalFiles, type Journal } from '../../../packages/hub/src/journal.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { hubLogin } from '../../helpers/hub-login.ts'

const TOKEN = 'test-token'
const NOW = new Date('2026-11-26T12:00:00.000Z')
const bearer = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  journal: Journal
}

async function rig(): Promise<Rig> {
  const shared = createMemoryStateStore()
  const dir = mkdtempSync(join(tmpdir(), 'repo-switch-journal-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  let n = 0
  const journal = createJournal({ store: createMemoryStateStore(), files: createNodeJournalFiles(dir), now: () => NOW, newId: () => `ev-${++n}` })
  const github = createHubGithub({ store: createMemoryStateStore(), repos: ['acme/app', 'acme/lib'] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    stateStore: shared,
    github,
    link,
    journal,
    allowCommands: true,
    rows: { now: () => NOW, projects: () => [], writes: createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' }) },
    settings: { readPrefs: () => readSharedPrefs(shared), host: 'venus' },
    page: { script: async () => '', style: async () => '', buildId: 'b' },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, journal }
}

const events = async (r: Rig) => (await r.journal.readSince(null)).filter((e) => e.kind === 'repo.switch')

describe('repo-settings:switch journal (docketship#4304)', () => {
  it('journals a switch by the shared bearer with the repo, the old and new state, and the credential', async () => {
    const r = await rig()
    const res = await fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: bearer, body: JSON.stringify({ repo: 'ACME/app', enabled: false }) })
    expect(res.status).toBe(200)
    expect(await events(r)).toMatchObject([
      {
        kind: 'repo.switch',
        source: 'settings',
        subject: 'repo:acme/app',
        threadId: 'repo:acme/app',
        at: NOW.toISOString(),
        outcome: 'off',
        inputs: { repo: 'acme/app', enabled: false, wasEnabled: true, actor: { credential: 'shared' } },
      },
    ])
  })

  it('journals a switch back on, and a switch that changes nothing, each as its own event', async () => {
    const r = await rig()
    const press = (enabled: boolean) => fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: bearer, body: JSON.stringify({ repo: 'acme/lib', enabled }) })
    await press(false)
    await press(false)
    await press(true)
    expect((await events(r)).map((e) => [e.outcome, e.inputs.wasEnabled])).toEqual([['off', true], ['off', false], ['on', false]])
  })

  it('names the API token that pressed it by its name and id', async () => {
    const r = await rig()
    const made = (await (await fetch(`${r.base}/api/api-tokens`, { method: 'POST', headers: bearer, body: JSON.stringify({ name: 'ci-bot', scope: 'write' }) })).json()) as { id: string; token: string }
    const res = await fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: { Authorization: `Bearer ${made.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: 'acme/app', enabled: false }) })
    expect(res.status).toBe(200)
    expect(await events(r)).toMatchObject([{ inputs: { actor: { credential: 'api-write', name: 'ci-bot', id: made.id } } }])
  })

  it('names the page session that pressed it by its record id', async () => {
    const r = await rig()
    const cookie = (await hubLogin(r.base, TOKEN, {})).headers.getSetCookie()[0]?.split(';')[0] ?? ''
    const res = await fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: { cookie, origin: r.base, 'content-type': 'application/json' }, body: JSON.stringify({ repo: 'acme/app', enabled: false }) })
    expect(res.status).toBe(200)
    const [event] = await events(r)
    expect(event?.inputs.actor).toMatchObject({ credential: 'session', id: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })

  it('writes no event for a repo the hub does not serve or a body with no enabled boolean', async () => {
    const r = await rig()
    expect((await fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: bearer, body: JSON.stringify({ repo: 'x/y', enabled: false }) })).status).toBe(404)
    expect((await fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: bearer, body: JSON.stringify({ repo: 'acme/lib' }) })).status).toBe(400)
    expect(await events(r)).toEqual([])
  })
})
