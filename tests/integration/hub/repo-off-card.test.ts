// docketship#4304: a repo on `autostart:repos` that is switched off raises one needs-you card naming the repo and when it went off, with a "Turn back on" option. The card is a row of `GET /api/rows`;
// pressing it (`POST /api/rows/{key}:turn-on`) switches the repo on through the repo switch, so the journal names who pressed it, and the card drops at the next derive. No test touches Redis, `gh` or T3.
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
import { parseDisabledRepos } from '../../../src/state/prefs-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const NOW = new Date('2026-11-26T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  shared: StateStore
  journal: Journal
}

async function rig(autostart: string[] | null = ['acme/app']): Promise<Rig> {
  const shared = createMemoryStateStore()
  const dir = mkdtempSync(join(tmpdir(), 'repo-off-card-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  let n = 0
  const journal = createJournal({ store: createMemoryStateStore(), files: createNodeJournalFiles(dir), now: () => NOW, newId: () => `ev-${++n}` })
  const github = createHubGithub({ store: createMemoryStateStore(), repos: ['acme/app', 'acme/lib'] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  // The hub's ledger sync holds the disabled list between reads; `settle` reads it again after a write.
  let disabled: string[] = []
  const settle = async (): Promise<void> => { disabled = parseDisabledRepos((await readSharedPrefs(shared))['repos:disabled']) }
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    stateStore: shared,
    github,
    link,
    journal,
    allowCommands: true,
    rows: { now: () => NOW, projects: () => [], writes: createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' }), autostartRepos: () => autostart, disabledRepos: () => disabled, settle },
    settings: { readPrefs: () => readSharedPrefs(shared), host: 'venus' },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, shared, journal }
}

interface Card { key: string; title: string; presentation: { section: string; label: string; decision?: { question: string; options: Array<{ op: string; label: string }> } } }
const needs = async (r: Rig): Promise<Card[]> => ((await (await fetch(`${r.base}/api/rows?section=needs-you&$limit=500`, { headers: auth })).json()) as { data: Card[] }).data
const switchRepo = (r: Rig, repo: string, enabled: boolean): Promise<Response> => fetch(`${r.base}/api/repo-settings:switch`, { method: 'POST', headers: auth, body: JSON.stringify({ repo, enabled }) })
const prefs = async (r: Rig): Promise<Record<string, string>> => Object.fromEntries(Object.entries(await r.shared.getAllRecords('prefs')).map(([key, record]) => [key, (record as { value: string }).value]))

describe('the needs card of an autostart repo that is switched off (docketship#4304)', () => {
  it('holds one card naming the repo and when it went off, with a Turn back on option', async () => {
    const r = await rig()
    expect(await needs(r)).toEqual([])
    await switchRepo(r, 'acme/app', false)
    const cards = await needs(r)
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({
      key: 'env:acme/app@repo-off',
      title: 'acme/app is switched off',
      presentation: { section: 'needs-you', label: 'Switched off at 2026-11-26 12:00 UTC', decision: { question: 'Turn acme/app back on?', options: [{ op: 'turn-on', label: 'Turn back on' }] } },
    })
  })

  it('holds no card for a repo that is off but not on the autostart list, or on the list but on', async () => {
    const r = await rig()
    await switchRepo(r, 'acme/lib', false)
    expect(await needs(r)).toEqual([])
    const none = await rig(null)
    await switchRepo(none, 'acme/app', false)
    expect(await needs(none)).toEqual([])
  })

  it('says the time was not recorded for a repo switched off before the hub kept it', async () => {
    const r = await rig()
    await r.shared.putRecords('prefs', { 'repos:disabled': { value: '["acme/app"]' } })
    await fetch(`${r.base}/api/system:refresh`, { method: 'POST', headers: auth, body: '{}' }).catch(() => undefined)
    await switchRepo(r, 'acme/lib', true)
    const [card] = await needs(r)
    expect(card?.presentation.label).toBe('Switched off at a time the hub did not record')
  })

  it('turns the repo on when the card is pressed, drops the card, and journals the press', async () => {
    const r = await rig()
    await switchRepo(r, 'acme/app', false)
    const res = await fetch(`${r.base}/api/rows/${encodeURIComponent('env:acme/app@repo-off')}:turn-on`, { method: 'POST', headers: auth, body: '{}' })
    expect(res.status).toBe(200)
    expect(await needs(r)).toEqual([])
    expect((await prefs(r))['repos:disabled']).toBe('[]')
    expect((await r.journal.readSince(null)).filter((e) => e.kind === 'repo.switch').map((e) => e.outcome)).toEqual(['off', 'on'])
  })

  it('answers 400 for turn-on on a row that is not a repo-off card', async () => {
    const r = await rig()
    const res = await fetch(`${r.base}/api/rows/${encodeURIComponent('story:acme/app#1')}:turn-on`, { method: 'POST', headers: auth, body: '{}' })
    expect(res.status).toBe(400)
  })
})
