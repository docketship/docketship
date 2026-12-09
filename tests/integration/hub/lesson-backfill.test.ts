// docketship#4078: `docketship lesson backfill --from <MISTAKES.md> [--repo <repo>] [--dry-run]` turns each dated `## ` entry that has a Prevention line into an `active` lesson
// (reqts/lessons.md § MISTAKES.md entries import as lessons). The hub is a temp store; the CLI reads the file through an injected `readFile`, so no test touches `~/.claude`.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHubApp } from '../../../packages/hub/src/index.ts'
import { lessonCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { listenHub } from '../../helpers/hub-listen.js'
import { tmpDir } from '../../helpers/tmp.ts'

const TOKEN = 'test-token'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  store: ReturnType<typeof openHubStore>
}

async function rig(): Promise<Rig> {
  const store = openHubStore({ path: join(tmpDir('lesson-backfill-'), 'hub.db') })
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
  return { base, store }
}

const entry = (date: string, title: string, prevention: string | undefined): string =>
  [`## ${date}: ${title}`, '', '**What happened:** a thing broke.', '**Root cause:** a reason.', '**Consequence:** a cost.', ...(prevention === undefined ? [] : [`**Prevention:** ${prevention}`]), ''].join('\n')

const FILE = [
  '# Mistakes',
  '',
  entry('2026-11-19', 'a heading search matched a bullet', 'split an issue body with a line-anchored regex. Read it back after the PATCH.'),
  entry('2026-11-17', 'a test ran the real binary', 'a test that fakes a program through PATH sets `process.env.PATH` too.'),
  entry('2026-11-13', 'an entry with no Prevention line', undefined),
  entry('2026-11-12', 'an entry whose rule is too long', `${'x'.repeat(250)} one.`),
].join('\n')

function runner(files: Record<string, string>, base: string | undefined): (argv: string[]) => Promise<{ code: number; out: string; err: string }> {
  return async (argv) => {
    const out: string[] = []
    const err: string[] = []
    const deps: HubCliDeps = {
      env: {},
      fetch: (input, init) => fetch(input, init),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      pid: 1,
      tmpRoot: tmpDir('lesson-backfill-cli-'),
      now: () => new Date(0),
      newId: () => 'id',
      untilStopped: async () => undefined,
      readFile: (path) => {
        const text = files[path]
        if (text === undefined) throw new Error(`ENOENT: ${path}`)
        return text
      },
    }
    const url = base === undefined ? [] : ['--url', base, '--token', TOKEN]
    const code = await lessonCli([...argv, ...url], deps)
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
}

describe('docketship lesson backfill --dry-run', () => {
  it('prints the entry count and the skipped count without a hub', async () => {
    const run = runner({ 'M.md': FILE }, undefined)
    const result = await run(['backfill', '--from', 'M.md', '--dry-run'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('4 entries')
    expect(result.out).toContain('2 skipped')
    expect(result.out).toContain('2 to import')
  })

  it('names each skipped heading with its reason', async () => {
    const run = runner({ 'M.md': FILE }, undefined)
    const result = await run(['backfill', '--from', 'M.md', '--dry-run'])
    expect(result.out).toContain('2026-11-13: an entry with no Prevention line (no Prevention line)')
    expect(result.out).toContain('2026-11-12: an entry whose rule is too long (prevention too long)')
  })

  const mistakesPath = join(import.meta.dirname, '../../../MISTAKES.md')
  it.skipIf(!existsSync(mistakesPath))('counts every dated heading of the repo MISTAKES.md as an entry', async () => {
    const real = readFileSync(mistakesPath, 'utf8')
    const headings = real.split('\n').filter((line) => line.startsWith('## ')).length
    const result = await runner({ 'M.md': real }, undefined)(['backfill', '--from', 'M.md', '--dry-run'])
    expect(result.code).toBe(0)
    expect(result.out).toContain(`${headings} entries`)
  })

  it('exits 2 for a missing --from, and 1 for a file that cannot be read', async () => {
    const run = runner({}, undefined)
    expect((await run(['backfill', '--dry-run'])).code).toBe(2)
    expect((await run(['backfill', '--from', 'nope.md', '--dry-run'])).code).toBe(1)
  })
})

describe('docketship lesson backfill', () => {
  it('stores each importable entry as an active lesson with its source, and writes nothing to the file', async () => {
    const r = await rig()
    const files = { 'M.md': FILE }
    const result = await runner(files, r.base)(['backfill', '--from', 'M.md', '--repo', 'acme/app'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('2 imported')
    const { lessons, total } = r.store.lessons.list({ limit: 10, skip: 0 })
    expect(total).toBe(2)
    expect(lessons[0]).toMatchObject({
      repo: 'acme/app',
      state: 'active',
      text: 'split an issue body with a line-anchored regex.',
      title: 'a heading search matched a bullet',
      seen: 1,
    })
    expect(lessons[0]?.source).toMatchObject({ file: 'M.md', heading: '2026-11-19: a heading search matched a bullet' })
    expect((lessons[0]?.source as { hash: string }).hash).toMatch(/^[0-9a-f]{64}$/)
    expect(files['M.md']).toBe(FILE)
  })

  it('inserts 0 rows on a second run of the same import and leaves seen at 1', async () => {
    const r = await rig()
    const run = runner({ 'M.md': FILE }, r.base)
    await run(['backfill', '--from', 'M.md', '--repo', 'acme/app'])
    const second = await run(['backfill', '--from', 'M.md', '--repo', 'acme/app'])
    expect(second.code).toBe(0)
    expect(second.out).toContain('0 imported')
    expect(second.out).toContain('2 already present')
    const { lessons, total } = r.store.lessons.list({ limit: 10, skip: 0 })
    expect(total).toBe(2)
    expect(lessons.map((l) => l.seen)).toEqual([1, 1])
  })

  it('imports only the entries added since the first run', async () => {
    const r = await rig()
    await runner({ 'M.md': FILE }, r.base)(['backfill', '--from', 'M.md', '--repo', 'acme/app'])
    const grown = `${entry('2026-11-20', 'a new mistake', 'run the check before the push.')}\n${FILE}`
    const result = await runner({ 'M.md': grown }, r.base)(['backfill', '--from', 'M.md', '--repo', 'acme/app'])
    expect(result.out).toContain('1 imported')
    expect(r.store.lessons.list({ limit: 10, skip: 0 }).total).toBe(3)
  })

  it('does not bump seen when two entries share one Prevention text', async () => {
    const r = await rig()
    const twins = [entry('2026-11-02', 'first twin', 'run the check.'), entry('2026-11-01', 'second twin', 'run the check.')].join('\n')
    const run = runner({ 'M.md': twins }, r.base)
    const first = await run(['backfill', '--from', 'M.md', '--repo', 'acme/app'])
    expect(first.out).toContain('1 imported')
    await run(['backfill', '--from', 'M.md', '--repo', 'acme/app'])
    expect(r.store.lessons.list({ limit: 10, skip: 0 }).lessons.map((l) => l.seen)).toEqual([1])
  })

  it('exits 2 without --repo on a real run', async () => {
    const r = await rig()
    const result = await runner({ 'M.md': FILE }, r.base)(['backfill', '--from', 'M.md'])
    expect(result.code).toBe(2)
    expect(r.store.lessons.list({ limit: 10, skip: 0 }).total).toBe(0)
  })
})
