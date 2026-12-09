// docketship#3339: `docketship repo-rename <old> <new>` over a fixture hub store, state store and registry file. A dry run prints a count per key family and writes nothing; an apply rewrites the stores,
// the registry's `tracker` entries and adds a config alias, and appends one `repo.rename` journal event holding the counts; a second apply changes nothing.
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../src/adapters/hub-store.ts'
import { createMemoryStateStore } from '../../src/state/memory-state-store.ts'
import { GLOBAL_STREAM } from '../../packages/hub/src/journal.ts'
import { LOG_FROM_START } from '../../src/state/state-store.ts'
import { runRepoRename, type RepoRenameIo } from '../../src/cli/commands/repo-rename-cli.ts'

const OLD = 'docketship/docketship'
const NEW = 'docketship/docketship-dev'
const REGISTRY = '/cfg/projects.json'
const CONFIG = '/cfg/config.json'

function harness() {
  const hub = openHubStore({ path: ':memory:' })
  hub.upsert('issues', [{ repo: OLD, number: 1, data: { repo: OLD, number: 1 } }])
  hub.upsert('rows', [{ key: `story:${OLD}#1`, deadlineAt: null, data: { repo: OLD } }])
  const state = createMemoryStateStore()
  const files = new Map<string, unknown>([
    [REGISTRY, [{ name: 'docketship', tracker: `github ${OLD}` }, { name: 'other', tracker: 'github other/x' }]],
    [CONFIG, { port: 8977, stateDir: '/state', registryPath: REGISTRY, stateStore: { url: 'memory:' } }],
  ])
  const out: string[] = []
  const err: string[] = []
  const writes: string[] = []
  const missing = new Set<string>()
  let ids = 0
  const io: RepoRenameIo = {
    open: { state: () => state, hub: () => hub },
    readJson: (path) => files.get(path),
    writeJson: (path, value) => {
      writes.push(path)
      files.set(path, value)
    },
    exists: (path) => !missing.has(path),
    now: () => new Date('2026-11-18T12:00:00Z'),
    newId: () => `id-${++ids}`,
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  }
  return { io, hub, state, files, out, err, writes, missing }
}

const args = (...rest: string[]): string[] => [OLD, NEW, '--config', CONFIG, ...rest]

describe('docketship repo-rename', () => {
  it('a dry run prints a count per family and writes nothing', async () => {
    const h = harness()
    const code = await runRepoRename(args('--dry-run'), h.io)
    expect(code).toBe(0)
    const text = h.out.join('')
    expect(text).toContain('(dry run)')
    expect(text).toContain('hub issues: 1')
    expect(text).toContain('hub rows: 1')
    expect(text).toContain('registry projects.json: 1')
    expect(text).toContain('config repoAliases: 1')
    expect(h.writes).toEqual([])
    expect(h.hub.repoItem('issues', OLD, 1)).toBeDefined()
    expect(await h.state.readAfter(GLOBAL_STREAM, LOG_FROM_START)).toEqual([])
  })

  it('an apply rewrites the stores, the registry and the config alias, and journals the counts', async () => {
    const h = harness()
    expect(await runRepoRename(args(), h.io)).toBe(0)
    expect(h.hub.repoItem('issues', NEW, 1)?.data).toEqual({ repo: NEW, number: 1 })
    expect(h.hub.repoItem('issues', OLD, 1)).toBeUndefined()
    expect(h.files.get(REGISTRY)).toEqual([{ name: 'docketship', tracker: `github ${NEW}` }, { name: 'other', tracker: 'github other/x' }])
    expect(h.files.get(CONFIG)).toMatchObject({ port: 8977, repoAliases: [{ from: OLD, to: NEW }] })
    const events = (await h.state.readAfter(GLOBAL_STREAM, LOG_FROM_START)).map((item) => item.entry)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'repo.rename', source: 'repo-rename', subject: `repo:${OLD}`, inputs: { from: OLD, to: NEW }, output: { families: { 'hub issues': 1, 'hub rows': 1, 'registry projects.json': 1, 'config repoAliases': 1 } } })
  })

  it('a second apply changes nothing and journals nothing', async () => {
    const h = harness()
    await runRepoRename(args(), h.io)
    const writesBefore = h.writes.length
    h.out.length = 0
    expect(await runRepoRename(args(), h.io)).toBe(0)
    expect(h.out.join('')).toContain('nothing to change')
    expect(h.writes.length).toBe(writesBefore)
    expect(await h.state.readAfter(GLOBAL_STREAM, LOG_FROM_START)).toHaveLength(1)
  })

  it('a dry run on a machine with no hub store counts the state store and says the hub store was skipped; an apply there fails before it writes', async () => {
    const h = harness()
    h.missing.add('/state/hub.sqlite')
    h.out.length = 0
    expect(await runRepoRename(args('--dry-run'), h.io)).toBe(0)
    expect(h.out.join('')).toContain('hub store: not found at /state/hub.sqlite (run on the hub host, or pass --hub-store); skipped')
    expect(h.out.join('')).not.toContain('hub issues')
    expect(await runRepoRename(args(), h.io)).toBe(1)
    expect(h.err.join('')).toContain('no hub store at /state/hub.sqlite')
    expect(h.writes).toEqual([])
    expect(await h.state.getAllRecords('gh:docketship/docketship:issues')).toEqual({})
  })

  it('--local touches the registry and the alias only, and leaves both stores alone', async () => {
    const h = harness()
    expect(await runRepoRename(args('--local'), h.io)).toBe(0)
    expect(h.hub.repoItem('issues', OLD, 1)).toBeDefined()
    expect(h.files.get(REGISTRY)).toEqual([{ name: 'docketship', tracker: `github ${NEW}` }, { name: 'other', tracker: 'github other/x' }])
    expect(await h.state.readAfter(GLOBAL_STREAM, LOG_FROM_START)).toEqual([])
  })

  it('rejects a name that is not owner/repo, and a missing argument, with usage and exit 2', async () => {
    const h = harness()
    expect(await runRepoRename(['docketship', NEW, '--config', CONFIG], h.io)).toBe(2)
    expect(await runRepoRename([OLD, '--config', CONFIG], h.io)).toBe(2)
    expect(h.err.join('')).toContain('usage: docketship repo-rename')
  })
})
