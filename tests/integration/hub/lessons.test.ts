// docketship#4070: the hub's `lessons` service and `docketship lesson <id>`. A lesson row lives in the hub's SQLite (migration 2); `GET /api/lessons/L-1` reads it, `POST /api/lessons`
// adds one (an identical `text` and `repo` returns the same id with `seen` + 1), and `PATCH /api/lessons/L-1` refuses an edit of an append-only field with 422. The store is a temp
// file opened by `openHubStore`; no test touches Redis, `gh` or T3. Design: reqts/lessons.md § The hub stores lessons and the CLI prints one.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { lessonCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.ts'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  store: ReturnType<typeof openHubStore>
}

async function rig(options: { allowCommands?: boolean } = {}): Promise<Rig> {
  const store = openHubStore({ path: join(tmpDir('lessons-'), 'hub.db') })
  const app = createHubApp({ token: TOKEN, version: '1', allowCommands: options.allowCommands !== false, lessons: store.lessons })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => {
      ;(server as Server).close(() => resolve())
      ;(server as Server).closeAllConnections()
    })
    store.close()
  })
  return { base, store }
}

const post = (r: Rig, body: unknown): Promise<Response> => fetch(`${r.base}/api/lessons`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const get = (r: Rig, id: string): Promise<Response> => fetch(`${r.base}/api/lessons/${id}`, { headers: auth })
const patch = (r: Rig, id: string, body: unknown): Promise<Response> => fetch(`${r.base}/api/lessons/${id}`, { method: 'PATCH', headers: auth, body: JSON.stringify(body) })

const L1 = { text: 'Run vitest with --maxWorkers=2 on this machine', repo: 'acme/app', title: 'Run vitest with two workers', paths: ['tests/**'], state: 'active' }

describe('GET /api/lessons/<id> and POST /api/lessons', () => {
  it('stores a lesson and reads it back with its text, repo, paths, state and counters', async () => {
    const r = await rig()
    const created = await post(r, L1)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ id: 'L-1', seen: 1 })

    const res = await get(r, 'L-1')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: 'L-1', text: L1.text, title: L1.title, repo: 'acme/app', paths: ['tests/**'], state: 'active', seen: 1, helped: 0, harmed: 0 })
  })

  it('returns the same id with seen 2 for a second POST of identical text and repo', async () => {
    const r = await rig()
    await post(r, L1)
    const again = await post(r, { ...L1, title: 'a different title' })
    const row = await again.json()
    expect(row).toMatchObject({ id: 'L-1', seen: 2, title: L1.title })
    expect((await (await get(r, 'L-1')).json()).seen).toBe(2)
  })

  it('gives the same text in another repo its own id', async () => {
    const r = await rig()
    await post(r, L1)
    const other = await (await post(r, { ...L1, repo: 'acme/other' })).json()
    expect(other).toMatchObject({ id: 'L-2', seen: 1, repo: 'acme/other' })
  })

  it('defaults state to proposed, title to the text, and paths to none', async () => {
    const r = await rig()
    const row = await (await post(r, { text: 'Never push to develop', repo: '*' })).json()
    expect(row).toMatchObject({ id: 'L-1', state: 'proposed', title: 'Never push to develop', paths: [], repo: '*' })
  })

  it('answers 404 for an id no row holds', async () => {
    const r = await rig()
    expect((await get(r, 'L-9')).status).toBe(404)
  })

  it('answers 400 for an empty text, a text past 240 characters, an unknown state and an unknown key', async () => {
    const r = await rig()
    expect((await post(r, { ...L1, text: '' })).status).toBe(400)
    expect((await post(r, { ...L1, text: 'x'.repeat(241) })).status).toBe(400)
    expect((await post(r, { ...L1, state: 'promotable' })).status).toBe(400)
    expect((await post(r, { ...L1, helped: 4 })).status).toBe(400)
  })

  it('lists the lessons of one repo and state', async () => {
    const r = await rig()
    await post(r, L1)
    await post(r, { text: 'Another', repo: 'acme/app' })
    await post(r, { text: 'Third', repo: 'acme/other', state: 'active' })
    const res = await fetch(`${r.base}/api/lessons?repo=acme/app&state=active`, { headers: auth })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((row) => row.id)).toEqual(['L-1'])
  })
})

describe('PATCH /api/lessons/<id>', () => {
  it.each(['text', 'title', 'repo', 'paths', 'source', 'supersedes', 'created_at', 'helped', 'harmed', 'seen', 'supersededBy'])('rejects an edit of %s with 422 and leaves the row unchanged', async (field) => {
    const r = await rig()
    await post(r, L1)
    const before = await (await get(r, 'L-1')).json()
    const res = await patch(r, 'L-1', { [field]: field === 'paths' ? ['x'] : field === 'text' || field === 'title' || field === 'repo' ? 'changed' : 7 })
    expect(res.status).toBe(422)
    expect(await (await get(r, 'L-1')).json()).toEqual(before)
  })

  it('stores the state it is given', async () => {
    const r = await rig()
    await post(r, L1)
    const res = await patch(r, 'L-1', { state: 'retired' })
    expect(res.status).toBe(200)
    expect((await (await get(r, 'L-1')).json()).state).toBe('retired')
  })

  it('answers 400 for a state outside the stored set and 404 for an unknown id', async () => {
    const r = await rig()
    await post(r, L1)
    expect((await patch(r, 'L-1', { state: 'promotable' })).status).toBe(400)
    expect((await patch(r, 'L-9', { state: 'retired' })).status).toBe(404)
  })

  it('refuses a write when the hub runs without --allow-commands', async () => {
    const r = await rig({ allowCommands: false })
    const res = await post(r, L1)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
  })
})

describe('docketship lesson <id>', () => {
  const run = async (r: Rig, argv: string[]): Promise<{ code: number; out: string; err: string }> => {
    const out: string[] = []
    const err: string[] = []
    const deps: HubCliDeps = {
      env: {},
      fetch: (input, init) => fetch(input, init),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      pid: 1,
      tmpRoot: tmpDir('lesson-cli-'),
      now: () => new Date(0),
      newId: () => 'id',
      untilStopped: async () => undefined,
    }
    const code = await lessonCli([...argv, '--url', r.base, '--token', TOKEN], deps)
    return { code, out: out.join('\n'), err: err.join('\n') }
  }

  it('prints the lesson text', async () => {
    const r = await rig()
    await post(r, L1)
    const result = await run(r, ['L-1'])
    expect(result.code).toBe(0)
    expect(result.out).toBe(L1.text)
  })

  it('prints the row as JSON with --json, whose state is "active"', async () => {
    const r = await rig()
    await post(r, L1)
    const result = await run(r, ['L-1', '--json'])
    expect(result.code).toBe(0)
    const row = JSON.parse(result.out) as { state: string; id: string; text: string }
    expect(JSON.stringify(row.state)).toBe('"active"')
    expect(row).toMatchObject({ id: 'L-1', text: L1.text })
  })

  it('exits 1 with a hint for an id the hub does not hold', async () => {
    const r = await rig()
    const result = await run(r, ['L-7'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('hint:')
    expect(result.out).toBe('')
  })

  it('exits 2 without a request for a missing or malformed id', async () => {
    const r = await rig()
    expect((await run(r, [])).code).toBe(2)
    expect((await run(r, ['../x'])).code).toBe(2)
    expect((await run(r, ['L-1', 'L-2'])).code).toBe(2)
  })
})
