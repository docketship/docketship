// #2812: `docketship state copy --to <url> [--from <url>]` copies every key, record set and log of one state store into another. The test runs it over two real SQLite files
// and over injected memory stores, so no Redis is involved. A second run reports zero writes.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runStateCopy, type StateCopyIo } from '../../src/cli/commands/state-copy-cli.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { openStateStore } from '../../src/state/open-state-store.js'
import { LOG_FROM_START, type StateStore } from '../../src/state/state-store.js'
import type { Config } from '../../src/config/config.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'

async function fill(store: StateStore): Promise<void> {
  await store.set('prefs:disabled-repos', ['acme/old'])
  await store.claimLease('relay:owner', 'alpha', 60_000)
  await store.putRecords('adopted', { 'thr-1': { threadId: 'thr-1' } })
  await store.putRecords('snooze', { 'story:Acme/App#7': { until: '2026-11-12T00:00:00.000Z' } })
  await store.putRecords('autostart-launch', { 'story:Acme/App#7': { at: '2026-11-10T00:00:00.000Z' } })
  await store.append('ledger:changes', { set: 'launch', id: 'story:Acme/App#7' })
  await store.append('prefs:changes', { key: 'prefs:disabled-repos' })
}

async function dump(store: StateStore): Promise<unknown> {
  const found = await store.inventory()
  return {
    keys: Object.fromEntries(await Promise.all(found.keys.map(async ({ key }) => [key, await store.get(key)] as const))),
    sets: Object.fromEntries(await Promise.all(found.sets.map(async (set) => [set, await store.getAllRecords(set)] as const))),
    logs: Object.fromEntries(await Promise.all(found.logs.map(async (log) => [log, (await store.readAfter(log, LOG_FROM_START)).map((item) => item.entry)] as const))),
  }
}

function run(argv: string[], over: Partial<StateCopyIo> = {}) {
  const out: string[] = []
  const err: string[] = []
  const opened: Array<{ url: string; readOnly: boolean }> = []
  const io: StateCopyIo = {
    open: (url, opts) => {
      opened.push({ url, readOnly: opts.readOnly === true })
      return openStateStore(url, opts)
    },
    loadConfig: (): Config => testConfig({ environments: [], prefsPath: '/tmp/prefs.json', registryPath: '/tmp/projects.json', stateDir: '/tmp/state' }),
    env: {},
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    ...over,
  }
  return { code: runStateCopy(argv, io), out, err, opened }
}

describe('docketship state copy (#2812)', () => {
  it('copies one SQLite state store into another, and a second run writes nothing', async () => {
    const dir = tmpDir('state-copy-cli-')
    const fromUrl = `sqlite:${join(dir, 'from.sqlite')}`
    const toUrl = `sqlite:${join(dir, 'to.sqlite')}`
    const seed = openStateStore(fromUrl)
    await fill(seed)
    await seed.close()

    const first = run(['copy', '--from', fromUrl, '--to', toUrl])
    expect(await first.code).toBe(0)
    expect(first.out.join('')).toContain('wrote 2 keys, 3 records, 2 entries')
    // The source opens read-only, so a mistyped path creates no empty store.
    expect(first.opened).toEqual([{ url: fromUrl, readOnly: true }, { url: toUrl, readOnly: false }])

    const second = run(['copy', '--from', fromUrl, '--to', toUrl])
    expect(await second.code).toBe(0)
    expect(second.out.join('')).toContain('wrote 0 keys, 0 records, 0 entries')

    const from = openStateStore(fromUrl, { readOnly: true })
    const to = openStateStore(toUrl)
    expect(await dump(to)).toEqual(await dump(from))
    expect(Object.keys(((await dump(to)) as { sets: object }).sets).sort()).toEqual(['adopted', 'autostart-launch', 'snooze'])
    await from.close()
    await to.close()
  })

  it('reads the source from the config state store url when --from is absent, and prints no path', async () => {
    const stores = new Map<string, StateStore>([['sqlite:/x/private-dir/from.sqlite', createMemoryStateStore()], ['sqlite:/x/to.sqlite', createMemoryStateStore()]])
    await fill(stores.get('sqlite:/x/private-dir/from.sqlite') as StateStore)
    const result = run(['copy', '--to', 'sqlite:/x/to.sqlite'], {
      open: (url) => stores.get(url) as StateStore,
      loadConfig: (): Config => testConfig({ environments: [], prefsPath: '/tmp/prefs.json', registryPath: '/tmp/projects.json', stateDir: '/tmp/state', stateStore: { url: 'sqlite:/x/private-dir/from.sqlite' } }),
    })
    expect(await result.code).toBe(0)
    expect(result.out.join('') + result.err.join('')).not.toContain('/x/private-dir')
    expect(await dump(stores.get('sqlite:/x/to.sqlite') as StateStore)).toEqual(await dump(stores.get('sqlite:/x/private-dir/from.sqlite') as StateStore))
  })

  it('falls back to DOCKETSHIP_STATE_URL for the source', async () => {
    const stores = new Map<string, StateStore>([['sqlite:/x/env-from.sqlite', createMemoryStateStore()], ['memory:', createMemoryStateStore()]])
    await fill(stores.get('sqlite:/x/env-from.sqlite') as StateStore)
    const result = run(['copy', '--to', 'memory:'], { open: (url) => stores.get(url) as StateStore, env: { DOCKETSHIP_STATE_URL: 'sqlite:/x/env-from.sqlite' } })
    expect(await result.code).toBe(0)
    expect(result.out.join('')).toContain('wrote 2 keys, 3 records, 2 entries')
  })

  it('refuses to run without --to, without a source, or with one store as both ends', async () => {
    const noTarget = run(['copy', '--from', 'memory:'])
    expect(await noTarget.code).toBe(2)
    expect(noTarget.err.join('')).toContain('usage: docketship state copy')
    const noSource = run(['copy', '--to', 'sqlite:/x/to.sqlite'])
    expect(await noSource.code).toBe(1)
    expect(noSource.err.join('')).toContain('no source state store')
    const same = run(['copy', '--from', 'sqlite:/x/a.sqlite', '--to', 'sqlite:/x/a.sqlite'])
    expect(await same.code).toBe(2)
    expect(same.err.join('')).toContain('same store')
    expect(noTarget.opened.length + noSource.opened.length + same.opened.length).toBe(0)
  })

  it('names the failure and exits 1 when a store cannot be opened', async () => {
    const result = run(['copy', '--from', 'ftp://nope', '--to', 'memory:'])
    expect(await result.code).toBe(1)
    expect(result.err.join('')).toContain('unsupported state store scheme "ftp"')
  })
})
