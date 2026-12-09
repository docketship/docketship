// docketship#4072 (reqts/lessons.md § A settled thread's curator proposes lessons and code merges them): a settled thread's digest and PR facts go to one `curator` model call, and code merges the reply into
// the `lessons` table (docketship#4223: an add that contradicts a stored lesson supersedes it). The model is a replayer over tests/fixtures/lessons/curator-recordings.json and counts its calls; the store is a temp file opened by `openHubStore`. Rows are read back through
// `GET /api/lessons`. No test touches the network, `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { createCurator, type CuratorOptions } from '../../../packages/hub/src/curator.ts'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { curatorInputHash, type CuratorInput } from '../../../src/core/lesson-delta.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.ts'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }

interface Recording {
  input: CuratorInput
  reply: unknown
}
const RECORDINGS = (JSON.parse(readFileSync(new URL('../../fixtures/lessons/curator-recordings.json', import.meta.url), 'utf8')) as { recordings: Recording[] }).recordings
const TWO_ADDS = RECORDINGS[0]!
const FOUR_ADDS = RECORDINGS[1]!

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface LessonRow {
  id: string
  text: string
  repo: string
  state: string
  seen: number
  supersedes: string | null
  supersededBy: string | null
  source: { thread?: string }
}

interface Rig {
  curator: ReturnType<typeof createCurator>
  store: ReturnType<typeof openHubStore>
  /** Model calls so far. */
  calls: CuratorInput[]
  lessons: () => Promise<LessonRow[]>
}

/** A thread's inputs: `digest` and `facts` by thread id. A thread with no entry has an empty digest and no facts. */
interface Threads {
  [threadId: string]: { digest: string; facts?: { reviewComments: string[]; failingChecks: string[] } }
}

async function rig(threads: Threads, model?: (input: CuratorInput) => Promise<unknown>): Promise<Rig> {
  const store = openHubStore({ path: join(tmpDir('curator-'), 'hub.db') })
  const calls: CuratorInput[] = []
  const replay = async (input: CuratorInput): Promise<unknown> => {
    calls.push(input)
    const hit = RECORDINGS.find((r) => curatorInputHash(r.input) === curatorInputHash(input))
    if (hit === undefined) throw new Error('no recording for this input')
    return hit.reply
  }
  const options: CuratorOptions = {
    curator: model === undefined ? replay : async (input) => (calls.push(input), model(input)),
    digest: async (threadId) => threads[threadId]?.digest ?? '',
    facts: async (threadId) => ({ repo: 'acme/app', reviewComments: threads[threadId]?.facts?.reviewComments ?? [], failingChecks: threads[threadId]?.facts?.failingChecks ?? [], carried: [] }),
    lessons: store.lessons,
    runs: store.curator,
    now: () => 1_700_000_000_000,
    warn: () => undefined,
  }
  const curator = createCurator(options)
  const app = createHubApp({ token: TOKEN, version: '1', allowCommands: true, lessons: store.lessons })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => {
      ;(server as Server).close(() => resolve())
      ;(server as Server).closeAllConnections()
    })
    store.close()
  })
  const lessons = async (): Promise<LessonRow[]> => ((await (await fetch(`${base}/api/lessons`, { headers: auth })).json()) as { data: LessonRow[] }).data
  return { curator, store, calls, lessons }
}

describe('a settled thread with a digest', () => {
  it('writes the two rows a recorded model reply names, as proposed, seen once', async () => {
    const r = await rig({ 'thread-a': { digest: TWO_ADDS.input.digest, facts: TWO_ADDS.input.facts } })
    await r.curator.onSettled('thread-a')
    expect(r.calls).toHaveLength(1)
    const rows = await r.lessons()
    expect(rows.map((row) => row.text)).toEqual(['Run vitest with --maxWorkers=2 on this machine', 'Regenerate the brief goldens with -u and read the diff after editing a template'])
    expect(rows.map((row) => [row.state, row.seen, row.repo, row.source.thread])).toEqual([
      ['proposed', 1, 'acme/app', 'thread-a'],
      ['proposed', 1, 'acme/app', 'thread-a'],
    ])
  })

  it('writes no row when a second thread settles with the same digest, bumps `seen` on both, and replays the stored reply without a second model call', async () => {
    const same = { digest: TWO_ADDS.input.digest, facts: TWO_ADDS.input.facts }
    const r = await rig({ 'thread-a': same, 'thread-b': same })
    await r.curator.onSettled('thread-a')
    await r.curator.onSettled('thread-b')
    expect(r.calls).toHaveLength(1)
    const rows = await r.lessons()
    expect(rows).toHaveLength(2)
    // Two distinct threads sighted each lesson, so the state machine (#4071) makes them active.
    expect(rows.map((row) => [row.seen, row.state])).toEqual([
      [2, 'active'],
      [2, 'active'],
    ])
  })

  it('dedups a reworded add onto the stored lesson through the FTS5 candidates', async () => {
    const r = await rig({ 'thread-c': { digest: 'user: vitest again', facts: { reviewComments: [], failingChecks: [] } } }, async () => ({
      add: [{ title: 'Two workers for vitest', text: 'Run vitest with --maxWorkers=2 on this machine, always', repo: 'acme/app', paths: [] }],
      harmed: [],
    }))
    r.store.lessons.add({ text: 'Run vitest with --maxWorkers=2 on this machine', title: 'Run vitest with two workers', repo: 'acme/app', paths: [], source: { thread: 'thread-a' }, state: 'proposed', now: 1_700_000_000_000 })
    await r.curator.onSettled('thread-c')
    const rows = await r.lessons()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.seen).toBe(2)
  })

  it('does not settle a second run for a thread whose record is final', async () => {
    const r = await rig({ 'thread-a': { digest: TWO_ADDS.input.digest, facts: TWO_ADDS.input.facts } })
    await r.curator.onSettled('thread-a')
    await r.curator.onSettled('thread-a')
    expect(r.calls).toHaveLength(1)
    expect((await r.lessons()).map((row) => row.seen)).toEqual([1, 1])
  })

  it('writes nothing and ends final when the reply holds more than three adds', async () => {
    const r = await rig({ 'thread-a': { digest: FOUR_ADDS.input.digest, facts: FOUR_ADDS.input.facts } })
    await r.curator.onSettled('thread-a')
    expect(await r.lessons()).toEqual([])
    expect(r.store.curator.get('thread-a')?.state).toBe('final')
  })
})

// docketship#4223 (reqts/lessons.md § Curator, step 4): the model is shown the stored lessons that share words with its input, and an add that names one of them as `supersedes` replaces it.
describe('a curator add that contradicts a stored lesson', () => {
  const OLD = { title: 'Run vitest with two workers', text: 'Run vitest with --maxWorkers=2 on this machine' }
  /** One word from `OLD`: the dedup score is above `DEDUP_SCORE`, so without `supersedes` the add reads as a repeat of the old lesson. */
  const OPPOSITE = { title: 'Never run vitest with two workers', text: 'Never run vitest with --maxWorkers=2 on this machine', repo: 'acme/app', paths: [] as string[] }
  const CORRECTION = { digest: 'user: stop passing --maxWorkers=2 to vitest, two workers time out now' }

  const reply = (...add: Array<Record<string, unknown>>) => async (): Promise<unknown> => ({ add, harmed: [] })
  const store = (r: Rig, lesson: { title: string; text: string }, over: { repo?: string; state?: 'proposed' | 'active' | 'promoted' } = {}) =>
    r.store.lessons.add({ ...lesson, repo: over.repo ?? 'acme/app', paths: [], source: { thread: 'thread-0' }, state: over.state ?? 'active', now: 1_700_000_000_000 }).lesson
  const summary = async (r: Rig) => (await r.lessons()).map((row) => [row.id, row.state, row.seen, row.supersedes])

  it.each(['active', 'proposed'] as const)('inserts the add with `supersedes` and sets the shown %s lesson `superseded`', async (state) => {
    const r = await rig({ 'thread-a': CORRECTION }, reply({ ...OPPOSITE, supersedes: 'L-1' }))
    store(r, OLD, { state })
    await r.curator.onSettled('thread-a')
    expect(r.calls[0]!.candidates).toEqual([{ id: 'L-1', ...OLD }])
    expect(await summary(r)).toEqual([
      ['L-1', 'superseded', 1, null],
      ['L-2', 'proposed', 1, 'L-1'],
    ])
    expect(r.store.curator.get('thread-a')?.outcome).toEqual({ kind: 'learned', inserted: ['L-2'], seen: [], harmed: [] })
  })

  it('finds the candidate from a failing check line in a digest of thousands of distinct words', async () => {
    const noise = Array.from({ length: 3000 }, (_, i) => `w${i}`).join(' ')
    const r = await rig({ 'thread-a': { digest: noise, facts: { reviewComments: [], failingChecks: ['unit: vitest timed out with maxWorkers'] } } }, reply({ ...OPPOSITE, supersedes: 'L-1' }))
    store(r, OLD)
    await r.curator.onSettled('thread-a')
    expect(await summary(r)).toEqual([
      ['L-1', 'superseded', 1, null],
      ['L-2', 'proposed', 1, 'L-1'],
    ])
  })

  it.each([
    ['names no stored lesson', 'L-99', {}],
    ['names a lesson of another repo', 'L-1', { repo: 'acme/other' }],
    ['names a promoted lesson, which a rule file carries', 'L-1', { state: 'promoted' as const }],
  ])('ignores a `supersedes` that %s', async (_why, id, over) => {
    const r = await rig({ 'thread-a': CORRECTION }, reply({ title: 'Pin node', text: 'Pin the node version in CI', repo: 'acme/app', paths: [], supersedes: id }))
    const old = store(r, OLD, over)
    await r.curator.onSettled('thread-a')
    expect(r.calls[0]!.candidates.map((candidate) => candidate.id)).not.toContain(id)
    expect(await summary(r)).toEqual([
      ['L-1', old.state, 1, null],
      ['L-2', 'proposed', 1, null],
    ])
  })

  it('ignores a `supersedes` of a same-repo lesson the model was not shown, and still dedups the add', async () => {
    const r = await rig({ 'thread-a': { digest: 'user: pin node' } }, reply({ ...OPPOSITE, supersedes: 'L-1' }))
    store(r, OLD)
    await r.curator.onSettled('thread-a')
    expect(r.calls[0]!.candidates).toEqual([])
    expect(await summary(r)).toEqual([['L-1', 'active', 2, null]])
  })

  // docketship#4366: a contradiction that inserts no row still closes the lesson it contradicts, and records which row replaced it.
  it('sets the contradicted lesson superseded and names the third lesson as its replacement when the add is a repeat of that third lesson', async () => {
    const r = await rig({ 'thread-a': CORRECTION }, reply({ ...OPPOSITE, supersedes: 'L-1' }))
    store(r, OLD)
    store(r, { title: OPPOSITE.title, text: `${OPPOSITE.text}, always` })
    await r.curator.onSettled('thread-a')
    expect(await summary(r)).toEqual([
      ['L-1', 'superseded', 1, null],
      ['L-2', 'active', 2, null],
    ])
    expect((await r.lessons()).map((row) => row.supersededBy)).toEqual(['L-2', null])
    expect(r.store.curator.get('thread-a')?.outcome).toEqual({ kind: 'learned', inserted: [], seen: ['L-2'], harmed: [] })
  })

  it('names the new row as the replacement of the lesson an insert supersedes', async () => {
    const r = await rig({ 'thread-a': CORRECTION }, reply({ ...OPPOSITE, supersedes: 'L-1' }))
    store(r, OLD)
    await r.curator.onSettled('thread-a')
    expect((await r.lessons()).map((row) => [row.id, row.supersededBy])).toEqual([['L-1', 'L-2'], ['L-2', null]])
  })

  it.each(['superseded', 'retired'] as const)('leaves exactly one of the two lessons live, the one the add states, when the add repeats a %s lesson', async (closed) => {
    const r = await rig({ 'thread-a': CORRECTION }, reply({ title: OLD.title, text: OLD.text, repo: 'acme/app', paths: [], supersedes: 'L-2' }))
    // L-1 is the lesson the add restates and is closed; L-2 is the opposite lesson that replaced it and is still in use.
    store(r, OLD)
    r.store.lessons.add({ ...OPPOSITE, source: { thread: 'thread-0' }, state: 'active', supersedes: 'L-1', now: 1_700_000_000_000 })
    r.store.lessons.setState('L-1', closed)
    await r.curator.onSettled('thread-a')
    expect(r.calls[0]!.candidates.map((candidate) => candidate.id)).toEqual(['L-2'])
    const rows = await r.lessons()
    expect(rows.filter((row) => row.state === 'proposed' || row.state === 'active').map((row) => row.id)).toEqual(['L-1'])
    expect(rows.map((row) => [row.id, row.state, row.seen])).toEqual([
      ['L-1', 'proposed', 2],
      ['L-2', 'superseded', 1],
    ])
    expect(rows[1]!.supersededBy).toBe('L-1')
    expect(r.store.curator.get('thread-a')?.outcome).toEqual({ kind: 'learned', inserted: [], seen: ['L-1'], harmed: [] })
  })

  it('replays the stored reply for a second thread: no second model call, `seen` bumps on the new row and the old one stays superseded', async () => {
    const r = await rig({ 'thread-a': CORRECTION, 'thread-b': CORRECTION }, reply({ ...OPPOSITE, supersedes: 'L-1' }))
    store(r, OLD)
    await r.curator.onSettled('thread-a')
    await r.curator.onSettled('thread-b')
    expect(r.calls).toHaveLength(1)
    expect(await summary(r)).toEqual([
      ['L-1', 'superseded', 1, null],
      ['L-2', 'active', 2, 'L-1'],
    ])
  })

  it('does not apply on replay a `supersedes` the first model call was not shown', async () => {
    const r = await rig({ 'thread-a': CORRECTION, 'thread-b': CORRECTION }, reply({ title: 'Pin node', text: 'Pin the node version in CI', repo: 'acme/app', paths: [], supersedes: 'L-2' }))
    // The first thread's add repeats L-1, and no lesson is L-2 yet.
    const repeat = store(r, { title: 'Pin node', text: 'Pin the node version in CI, always' })
    await r.curator.onSettled('thread-a')
    // L-1 retires and a lesson takes the id the first reply named, so the replayed add is an insert.
    r.store.lessons.setState(repeat.id, 'retired')
    store(r, OLD)
    await r.curator.onSettled('thread-b')
    expect(r.calls).toHaveLength(1)
    expect(await summary(r)).toEqual([
      ['L-1', 'retired', 2, null],
      ['L-2', 'active', 1, null],
      ['L-3', 'proposed', 1, null],
    ])
  })
})

describe('a settled thread with an empty digest', () => {
  it('makes no model call and records the run as final with nothing to learn', async () => {
    const r = await rig({})
    await r.curator.onSettled('thread-quiet')
    expect(r.calls).toHaveLength(0)
    expect(await r.lessons()).toEqual([])
    expect(r.store.curator.get('thread-quiet')).toMatchObject({ state: 'final', outcome: { kind: 'empty' } })
  })
})

describe('a curator that throws', () => {
  it('writes no row, leaves the run final, and does not call the model again on a second settle', async () => {
    const r = await rig({ 'thread-a': { digest: 'user: x' } }, async () => {
      throw new Error('model unavailable')
    })
    await r.curator.onSettled('thread-a')
    expect(await r.lessons()).toEqual([])
    expect(r.store.curator.get('thread-a')).toMatchObject({ state: 'final', outcome: { kind: 'failed', message: 'model unavailable' } })
    await r.curator.onSettled('thread-a')
    expect(r.calls).toHaveLength(1)
  })
})

describe('a hub restart', () => {
  it('runs a thread whose record is still pending and leaves a final one alone', async () => {
    const r = await rig({ 'thread-a': { digest: TWO_ADDS.input.digest, facts: TWO_ADDS.input.facts } })
    r.store.curator.put('thread-a', { state: 'pending', inputHash: null, outcome: null, at: 1 })
    r.store.curator.put('thread-done', { state: 'final', inputHash: null, outcome: { kind: 'empty' }, at: 1 })
    await r.curator.resume()
    expect(r.calls).toHaveLength(1)
    expect(r.store.curator.get('thread-a')?.state).toBe('final')
    expect(await r.lessons()).toHaveLength(2)
  })
})
