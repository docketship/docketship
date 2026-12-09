// docketship#4076 (reqts/lessons.md § The story row and a Lessons page show what each lesson did): a story row lists the lessons its Start brief carried, with their counters and what the brief's thread
// fetched. Everything runs against the served hub over HTTP: a real Start press records the carried lessons. A temp SQLite store; no test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { lessonCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { REPO, issue, keyOf, rig, stopRigs, threadOf, verb, type Rig } from '../../helpers/hub-rig.js'
import { tmpDir } from '../../helpers/tmp.ts'

// A rig starts a hub and two agent sockets; a busy machine can take several seconds for that.
vi.setConfig({ testTimeout: 30_000 })

afterEach(async () => {
  await stopRigs()
})

const NOW = Date.parse('2026-11-06T12:00:00.000Z')
const DAY = 86_400_000
const auth = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
const T41 = 'Cap the login retry in config only'
const T87 = 'Regenerate the retry goldens with -u'

const openStore = (): HubStore => openHubStore({ path: join(tmpDir('lesson-carried-'), 'hub.db') })

const story = issue(7, { title: 'Cap the login retry', body: "## Done when\n- `test:` the retry cap holds\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n" })

/** Stores L-1 to L-87: L-41 and L-87 are active and share a word with story 7; the rest are retired, so no brief carries them. */
function seed(store: HubStore): void {
  for (let n = 1; n <= 87; n += 1) {
    const mine = n === 41 ? T41 : n === 87 ? T87 : undefined
    const title = mine ?? `Filler lesson ${n}`
    store.lessons.add({ title, text: `${title}.`, repo: REPO, paths: [], source: {}, state: mine === undefined ? 'retired' : 'active', now: NOW - DAY })
  }
}

/** A clean merge of another story credits `id` once. */
function credit(store: HubStore, id: string, times: number): void {
  for (let n = 0; n < times; n += 1) {
    const other = `story:${REPO}#${500 + n}-${id}`
    store.lessons.carried([id], { threadId: `t-${n}`, story: other, now: NOW - DAY })
    store.lessons.credit(other, { now: NOW - DAY })
  }
}

interface CarriedRow {
  key: string
  carriedLessons?: { thisThread: boolean; lessons: Array<{ id: string; title: string; helped: number; harmed: number; state: string; fetchedAt: string | null }> }
}

async function rowOf(r: Rig, n: number): Promise<CarriedRow> {
  const res = await fetch(`${r.hub.url}/api/rows?$limit=500`, { headers: auth })
  expect(res.status, await res.clone().text()).toBe(200)
  const row = ((await res.json()) as { data: CarriedRow[] }).data.find((one) => one.key === keyOf(n))
  if (row === undefined) throw new Error(`no row for story ${n}`)
  return row
}

const fetchLesson = (r: Rig, id: string, threadId: string): Promise<Response> => fetch(`${r.hub.url}/api/lessons/${id}:fetch`, { method: 'POST', headers: auth, body: JSON.stringify({ threadId }) })

/** Presses Start on story 7 and returns the thread id the agent launched, after the agent lists that thread. */
async function started(r: Rig): Promise<string> {
  const res = await verb(r, 7, 'start')
  expect(res.status, await res.clone().text()).toBe(200)
  const threadId = r.machines.beta?.launches[0]?.threadId
  if (threadId === undefined) throw new Error('the Start press sent no launch with a thread id')
  r.machines.beta?.push([threadOf(7, 'p-beta', { threadId })])
  return threadId
}

describe('the story row lists the lessons its brief carried (docketship#4076)', () => {
  it('serves id, title, helped, harmed and state for each carried lesson, and nothing on a row whose brief carried none', async () => {
    const store = openStore()
    seed(store)
    credit(store, 'L-41', 2)
    credit(store, 'L-87', 1)
    store.lessons.harm('L-87', { threadId: 't-harm', now: NOW - DAY })
    const r = await rig({ issues: [story, issue(9)], betaThreads: [], venusThreads: [], hubOver: { hubStore: store } })
    expect((await rowOf(r, 7)).carriedLessons).toBeUndefined()

    await started(r)

    await vi.waitFor(async () => expect((await rowOf(r, 7)).carriedLessons?.thisThread).toBe(true), { timeout: 10_000 })
    expect((await rowOf(r, 7)).carriedLessons?.lessons).toEqual([
      { id: 'L-41', title: T41, helped: 2, harmed: 0, state: 'active', fetchedAt: null },
      { id: 'L-87', title: T87, helped: 1, harmed: 1, state: 'active', fetchedAt: null },
    ])
    expect(await rowOf(r, 9)).not.toHaveProperty('carriedLessons')
  })

  it("names the time the brief's thread fetched a lesson, and not a fetch by another thread", async () => {
    const store = openStore()
    seed(store)
    let clock = NOW
    const r = await rig({ issues: [story], betaThreads: [], venusThreads: [], hubOver: { hubStore: store }, rows: { now: () => new Date(clock) } })
    const threadId = await started(r)
    await vi.waitFor(async () => expect((await rowOf(r, 7)).carriedLessons?.thisThread).toBe(true), { timeout: 10_000 })

    clock = NOW + 60_000
    expect((await fetchLesson(r, 'L-41', 'another-thread')).status).toBe(200)
    clock = NOW + 120_000
    expect((await fetchLesson(r, 'L-87', threadId)).status).toBe(200)

    await vi.waitFor(async () => {
      const lessons = (await rowOf(r, 7)).carriedLessons?.lessons ?? []
      expect(lessons.map((l) => [l.id, l.fetchedAt])).toEqual([['L-41', null], ['L-87', new Date(NOW + 120_000).toISOString()]])
    }, { timeout: 10_000 })
  })

  it("keeps the Start brief's list when a later thread that carried none holds the row, and says it is not this thread", async () => {
    const store = openStore()
    seed(store)
    store.lessons.carried(['L-41'], { threadId: 'the-start-thread', story: keyOf(7), now: NOW - DAY })
    const r = await rig({ issues: [story], betaThreads: [threadOf(7, 'p-beta')], venusThreads: [], hubOver: { hubStore: store } })

    expect((await rowOf(r, 7)).carriedLessons).toMatchObject({ thisThread: false, lessons: [{ id: 'L-41' }] })
  })
})

/** `docketship lesson carried --check` against the served hub; `rewrite` changes the rows answer on its way to the CLI. Records the method of every request it makes. */
async function carriedCheck(r: Rig, rewrite?: (row: CarriedRow) => CarriedRow): Promise<{ code: number; out: string[]; err: string[]; methods: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const methods: string[] = []
  const deps: HubCliDeps = {
    env: { DOCKETSHIP_HUB_URL: r.hub.url, DOCKETSHIP_API_TOKEN: 'test-token' },
    fetch: async (input, init) => {
      methods.push(init?.method ?? 'GET')
      const res = await fetch(input, init)
      if (rewrite === undefined || !String(input).includes('/api/rows')) return res
      const body = (await res.json()) as { data: CarriedRow[] }
      return new Response(JSON.stringify({ ...body, data: body.data.map(rewrite) }), { status: res.status })
    },
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    pid: 1,
    tmpRoot: tmpDir('lesson-carried-check-'),
    now: () => new Date(NOW),
    newId: () => 'id',
    untilStopped: async () => undefined,
  }
  return { code: await lessonCli(['carried', '--check'], deps), out, err, methods }
}

describe('lesson carried --check (docketship#4076)', () => {
  /** A hub whose story 7 was started with L-41 and L-87, and whose story 9 carried nothing. */
  async function carriedWorld(): Promise<{ r: Rig; store: HubStore }> {
    const store = openStore()
    seed(store)
    const r = await rig({ issues: [story, issue(9)], betaThreads: [], venusThreads: [], hubOver: { hubStore: store } })
    await started(r)
    await vi.waitFor(async () => expect((await rowOf(r, 7)).carriedLessons?.lessons).toHaveLength(2), { timeout: 10_000 })
    // A brief of a story the board does not list is not counted.
    store.lessons.carried(['L-41'], { threadId: 'gone', story: keyOf(404), now: NOW })
    return { r, store }
  }

  it('counts the story rows whose briefs carried lessons, reads only, and exits 0 when each lists its brief in full', async () => {
    const { r, store } = await carriedWorld()
    const before = store.lessons.version()

    const run = await carriedCheck(r)

    expect(run).toMatchObject({ code: 0, out: ['1 story rows carried lessons; 1 list them all; 0 do not'], err: [] })
    expect(new Set(run.methods)).toEqual(new Set(['GET']))
    expect(store.lessons.version()).toBe(before)
  })

  it.each([
    ['no list', (row: CarriedRow): CarriedRow => ({ key: row.key })],
    ['part of the list', (row: CarriedRow): CarriedRow => (row.carriedLessons === undefined ? row : { ...row, carriedLessons: { ...row.carriedLessons, lessons: row.carriedLessons.lessons.slice(1) } })],
  ])('exits 1 and names the story when its row has %s', async (_, rewrite) => {
    const { r } = await carriedWorld()

    const run = await carriedCheck(r, rewrite)

    expect(run).toMatchObject({ code: 1, out: ['1 story rows carried lessons; 0 list them all; 1 do not'], err: [`not listed in full: ${keyOf(7)}`] })
  })

  it('prints zeros and exits 0 on a hub where no brief carried a lesson', async () => {
    const r = await rig({ issues: [issue(9)], betaThreads: [], venusThreads: [], hubOver: { hubStore: openStore() } })

    expect(await carriedCheck(r)).toMatchObject({ code: 0, out: ['0 story rows carried lessons; 0 list them all; 0 do not'], err: [] })
  })
})
