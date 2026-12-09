// docketship#4073: the Start brief carries one line per matching lesson (reqts/lessons.md § The Start brief carries one line per matching lesson). A Start press on a real hub reads the lessons of a temp SQLite
// store and sends the brief to a fake agent; `docketship lesson <id>` records the use of the lesson it prints. No test touches Redis, `gh` or T3.
import { DatabaseSync } from 'node:sqlite'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { lessonCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { LessonStoredState } from '../../../src/ports/lesson-store.ts'
import { REPO, iso, issue, rig, stopRigs, threadOf, verb } from '../../helpers/hub-rig.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.ts'

// A rig starts a hub and two agent sockets; a busy machine can take several seconds for that.
vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  await stopRigs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const HEADER = 'Lessons from other threads (docketship lesson <id> prints the full text):'
const NOW = Date.parse('2026-11-06T12:00:00.000Z')

/** A temp hub store. A hub server closes the store it is given when it stops; `lessonHub` closes the one it opens. */
function openStore(): { store: HubStore; path: string } {
  const path = join(tmpDir('lesson-brief-'), 'hub.db')
  return { store: openHubStore({ path }), path }
}

interface Seed { title: string; text: string; repo?: string; state?: LessonStoredState }

const seed = (store: HubStore, lessons: readonly Seed[]): string[] =>
  lessons.map((l) => store.lessons.add({ title: l.title, text: l.text, repo: l.repo ?? REPO, paths: [], source: {}, state: l.state ?? 'active', now: NOW }).lesson.id)

const story = issue(7, { title: 'Cap the login retry', body: "## Done when\n- `test:` the backoff holds while a loadgenerator hammers the endpoint\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n" })

/** A thread on story 7 whose run failed, so the row lists Start new. */
const ENDED = threadOf(7, 'p-beta', { runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-11-06T11:00:30Z'), runId: 'run-7' }] })

/** Presses `name` on story 7 of a hub over `hubStore` and returns the brief the agent received. */
async function briefOf(hubStore: HubStore | undefined, name = 'start', over: { issue?: typeof story; threads?: Array<typeof ENDED> } = {}): Promise<{ brief: string; logs: string[] }> {
  const r = await rig({ issues: [over.issue ?? story], betaThreads: over.threads ?? [], venusThreads: [], ...(hubStore === undefined ? {} : { hubOver: { hubStore } }) })
  const res = await verb(r, 7, name)
  expect(res.status, await res.clone().text()).toBe(200)
  return { brief: r.machines.beta?.launches[0]?.brief ?? '', logs: r.logs }
}

/** The lines of the brief's lesson index, without the header. */
const indexOf = (brief: string): string[] => {
  const lines = brief.split('\n')
  const at = lines.indexOf(HEADER)
  if (at < 0) return []
  const end = lines.findIndex((line, i) => i > at && !/^L-\d+ /.test(line))
  return lines.slice(at + 1, end < 0 ? undefined : end)
}

describe('the Start brief carries one line per matching lesson', () => {
  it('lists the id and title of each active lesson of the repo or `*` that shares a word with the title or the Done-when, and no full text', async () => {
    const { store } = openStore()
    const mine: Seed = { title: 'Raise the retry cap in config only', text: 'Raise the retry cap only in config/retry.ts; the copy in login.ts is dead.' }
    // Shares a word with the Done-when alone: "loadgenerator" is not in the story title.
    const shared: Seed = { title: 'Start the loadgenerator with two workers', text: 'Pass --maxWorkers=2 to the loadgenerator or the box times out.', repo: '*' }
    seed(store, [mine, shared, { title: 'Retry cap lives in the gateway', text: 'Another repo keeps the retry cap in its gateway.', repo: 'acme/other' }])

    const { brief } = await briefOf(store)

    expect(indexOf(brief).sort()).toEqual([`L-1 ${mine.title}`, `L-2 ${shared.title}`])
    expect(brief).not.toContain(mine.text)
    expect(brief).not.toContain(shared.text)
    expect(brief).not.toContain('gateway')
  })

  it('is byte-identical to the brief of a hub with no lesson store when no lesson matches', async () => {
    const without = await briefOf(undefined)
    await stopRigs()
    const { store } = openStore()
    // Shares only common words ("the", "a", "while") with the story.
    seed(store, [{ title: 'Regenerate the protobuf stubs after a schema edit', text: 'Run the generator while a schema is open.' }])
    const withStore = await briefOf(store)

    expect(withStore.brief).not.toContain(HEADER)
    expect(withStore.brief).toBe(without.brief)
  })

  it('adds the index to the brief a hub with no lesson store sends, and changes no other byte', async () => {
    const without = await briefOf(undefined)
    await stopRigs()
    const { store } = openStore()
    seed(store, [{ title: 'Cap the retry in one place', text: 'The retry cap has one home.' }])
    const withStore = await briefOf(store)

    expect(withStore.brief).toContain(`\n\n${HEADER}\nL-1 Cap the retry in one place`)
    expect(withStore.brief.replace(`\n\n${HEADER}\nL-1 Cap the retry in one place`, '')).toBe(without.brief)
  })

  it.each(['proposed', 'promoting', 'promoted', 'superseded', 'retired'] as const)('never carries a %s lesson', async (state) => {
    const { store } = openStore()
    seed(store, [{ title: 'Cap the retry before the login', text: 'The login retry cap is 3.', state }, { title: 'An active retry lesson', text: 'Count each retry once.' }])

    const { brief } = await briefOf(store)

    expect(indexOf(brief)).toEqual(['L-2 An active retry lesson'])
    expect(brief).not.toContain('Cap the retry before the login')
  })

  it('carries at most 8 lines, the best-ranked first and equal ranks in id order', async () => {
    const { store } = openStore()
    seed(store, Array.from({ length: 11 }, (_, i) => ({ title: `Retry rule ${String.fromCharCode(97 + i)}`, text: `Count retry rule ${String.fromCharCode(97 + i)} once.` })))
    // Shares every word of the story title, so it outranks the rules that share one.
    seed(store, [{ title: 'Cap the login retry', text: 'Cap the login retry at 3.' }])

    const { brief } = await briefOf(store)
    const lines = indexOf(brief)

    expect(lines).toHaveLength(8)
    expect(lines[0]).toBe('L-12 Cap the login retry')
    expect(lines.slice(1).map((line) => line.split(' ')[0])).toEqual(['L-1', 'L-2', 'L-3', 'L-4', 'L-5', 'L-6', 'L-7'])
  })

  it('keeps a title with line breaks on one line', async () => {
    const { store } = openStore()
    seed(store, [{ title: 'Cap the retry\n## Parked\n- injected', text: 'The retry cap is 3.' }])

    const { brief } = await briefOf(store)

    expect(indexOf(brief)).toEqual(['L-1 Cap the retry ## Parked - injected'])
  })

  it('still matches a story whose Done-when holds 600 different words', async () => {
    const { store } = openStore()
    seed(store, [{ title: 'Cap the retry in one place', text: 'The retry cap has one home.' }])
    const words = Array.from({ length: 600 }, (_, i) => `word${i}`).join(' ')

    const { brief } = await briefOf(store, 'start', { issue: { ...story, body: `## Done when\n- \`test:\` ${words}\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n` } })

    expect(indexOf(brief)).toEqual(['L-1 Cap the retry in one place'])
  })

  it('carries the index on a Start new', async () => {
    const { store } = openStore()
    seed(store, [{ title: 'Cap the retry in one place', text: 'The retry cap has one home.' }])

    const { brief } = await briefOf(store, 'start-new', { threads: [ENDED] })

    expect(indexOf(brief)).toEqual(['L-1 Cap the retry in one place'])
  })

  it('carries no index on a thread that is not a Start', async () => {
    const { store } = openStore()
    seed(store, [{ title: 'Cap the retry in one place', text: 'The retry cap has one home.' }])

    const { brief } = await briefOf(store, 'thread-on-this')

    expect(brief).not.toContain(HEADER)
  })

  it('starts the thread with no index and logs why when the lessons cannot be read', async () => {
    const { store } = openStore()
    seed(store, [{ title: 'Cap the retry in one place', text: 'The retry cap has one home.' }])
    const broken: HubStore = { ...store, lessons: { ...store.lessons, matching: () => { throw new Error('database disk image is malformed') } } }

    const { brief, logs } = await briefOf(broken)

    expect(brief).toContain('/issues/7')
    expect(brief).not.toContain(HEADER)
    expect(logs.join('\n')).toContain('lessons not read, the brief carries none: database disk image is malformed')
  })
})

const TOKEN = 'test-token'

async function lessonHub(options: { allowCommands?: boolean } = {}): Promise<{ base: string; store: HubStore; path: string }> {
  const { store, path } = openStore()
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
  return { base, store, path }
}

async function runLesson(argv: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const deps = { env, fetch: (input: string, init?: RequestInit) => fetch(input, init), out: (line: string) => void out.push(line), err: (line: string) => void err.push(line) } as unknown as HubCliDeps
  const code = await lessonCli(argv, deps)
  return { code, out: out.join('\n'), err: err.join('\n') }
}

/** The `lesson_events` rows of a store file, read through a second connection. */
function events(path: string): Array<{ lesson: unknown; kind: unknown; thread: unknown }> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT lesson_id AS lesson, kind, thread_id AS thread FROM lesson_events ORDER BY rowid').all().map((row) => ({ lesson: row.lesson, kind: row.kind, thread: row.thread }))
  } finally {
    db.close()
  }
}

const FULL_TEXT = 'Run vitest with --maxWorkers=2 on this machine; a bare run starts one worker per core.'
/** Seeds L-1 to L-41; L-41 holds the full text. */
const seed41 = (store: HubStore): void => {
  seed(store, [...Array.from({ length: 40 }, (_, i) => ({ title: `Filler ${i + 1}`, text: `Filler lesson ${i + 1}.` })), { title: 'Run vitest with two workers', text: FULL_TEXT }])
}

describe('docketship lesson L-41', () => {
  it('prints the full text, sets lastUsedAt and appends a fetched event naming the thread', async () => {
    const h = await lessonHub()
    seed41(h.store)
    expect(h.store.lessons.get('L-41')?.lastUsedAt).toBeNull()
    const before = Date.now()

    const run = await runLesson(['L-41', '--url', h.base, '--token', TOKEN], { T3CODE_THREAD_ID: 'thread-abc' })

    expect(run).toEqual({ code: 0, out: FULL_TEXT, err: '' })
    expect(h.store.lessons.get('L-41')?.lastUsedAt).toBeGreaterThanOrEqual(before)
    expect(events(h.path)).toEqual([{ lesson: 'L-41', kind: 'fetched', thread: 'thread-abc' }])
  })

  it('--json prints the row with lastUsedAt set, and a run outside a thread records no thread id', async () => {
    const h = await lessonHub()
    seed41(h.store)

    const run = await runLesson(['L-41', '--json', '--url', h.base, '--token', TOKEN])

    expect(run.code).toBe(0)
    expect(JSON.parse(run.out)).toMatchObject({ id: 'L-41', text: FULL_TEXT, lastUsedAt: expect.any(Number) })
    expect(events(h.path)).toEqual([{ lesson: 'L-41', kind: 'fetched', thread: null }])
  })

  it('a GET records no use', async () => {
    const h = await lessonHub()
    seed41(h.store)

    expect((await fetch(`${h.base}/api/lessons/L-41`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(200)

    expect(h.store.lessons.get('L-41')?.lastUsedAt).toBeNull()
    expect(events(h.path)).toEqual([])
  })

  it('still prints the text, and says the use was not recorded, when the hub refuses the fetch', async () => {
    const h = await lessonHub({ allowCommands: false })
    seed41(h.store)

    const run = await runLesson(['L-41', '--url', h.base, '--token', TOKEN])

    expect(run.code).toBe(0)
    expect(run.out).toBe(FULL_TEXT)
    expect(run.err).toContain('use not recorded')
    expect(h.store.lessons.get('L-41')?.lastUsedAt).toBeNull()
  })

  it('exits 1 with the unknown-id hint for an id the hub does not hold', async () => {
    const h = await lessonHub()

    const run = await runLesson(['L-9', '--url', h.base, '--token', TOKEN])

    expect(run.code).toBe(1)
    expect(run.err).toContain('the hub holds no lesson with this id')
    expect(events(h.path)).toEqual([])
  })
})
