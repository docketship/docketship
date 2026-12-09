// docketship#1072: reqts/state-table.md names every record docketship stores and gives it a home, `shared` or `machine`. This guard fails when the code
// names a StateStore key, a picker.db table or a state file that the table does not list, and when a table row names a record the code no longer names.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { normalizeName, readStateTable, scanSources, TABLE_KINDS, unlistedRecords, type SourceFile } from '../../helpers/state-table-scan.ts'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const SRC = join(ROOT, 'src')
const TABLE = join(ROOT, 'reqts', 'state-table.md')
// The backends implement the store; the records are named by their callers. `state-copy.ts` copies whatever `inventory` lists, so it names no record, and `repo-rename.ts` (docketship#3339) walks the same inventory to move one slug. The sandbox fixtures build a fake of T3's own database, which docketship does not store.
const BACKENDS = new Set(['state/memory-state-store.ts', 'state/state-copy.ts', 'state/repo-rename.ts', 'sandbox/fixtures.ts'])

// docketship#2357: the lease and automation-owner modules moved to packages/core, and their store keys are still docketship's records.
const CORE = join(ROOT, 'packages', 'core', 'src')
// docketship#2695: the row log, ledger and automation runtime moved from src/shell to packages/hub and packages/agent, and their store keys are still docketship's records.
const MOVED = ['hub/src/rows', 'hub/src/github-read', 'hub/src/automation', 'agent/src/source'].map((dir) => ({ root: join(ROOT, 'packages', ...dir.split('/')), prefix: `packages/${dir}` }))
// The bridge's drain and `runPostMerge` that named the `start-queue:claim:<key>` and `verify:` leases are deleted; the hub's `withPressClaim` and agent-check name them now.
const HUB_FILES: SourceFile[] = ['row-writes.ts', 'agent-check.ts'].map((name) => ({ path: `packages/hub/src/${name}`, text: readFileSync(join(ROOT, 'packages', 'hub', 'src', name), 'utf8') }))

function sourceFiles(dir: string, root = SRC, prefix = 'src'): SourceFile[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path, root, prefix)
    const name = relative(root, path).split(sep).join('/')
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !BACKENDS.has(name) ? [{ path: `${prefix}/${name}`, text: readFileSync(path, 'utf8') }] : []
  })
}

const tableText = (): string => (existsSync(TABLE) ? readFileSync(TABLE, 'utf8') : '')

describe('the state table guard', () => {
  const scan = scanSources([...sourceFiles(SRC), ...sourceFiles(CORE, CORE, 'packages/core/src'), ...MOVED.flatMap(({ root, prefix }) => sourceFiles(root, root, prefix)), ...HUB_FILES])

  it('reqts/state-table.md exists and has a row for each kind of record', () => {
    const rows = readStateTable(tableText())
    for (const kind of ['key', 'record set', 'log', 'lease', 'picker.db table', 'file']) expect(rows.some((row) => row.kind === kind), `a row of kind ${kind}`).toBe(true)
  })

  it('lists every StateStore key, picker.db table and state file that src names', () => {
    expect(scan.unresolved, 'store calls whose key the scan cannot read; name the key with a const or a literal').toEqual([])
    const missing = unlistedRecords(scan.found, readStateTable(tableText())).map((record) => `${record.kind} ${record.name} (${record.at})`)
    expect(missing, 'records the code names that reqts/state-table.md does not list').toEqual([])
  })

  it('names no record the code no longer names', () => {
    const stale = readStateTable(tableText()).filter((row) => {
      if (row.kind === 'file' || row.kind === 'read only') return ![...scan.literals].some((literal) => normalizeName(literal) === normalizeName(row.name))
      const kind = (Object.keys(TABLE_KINDS) as Array<keyof typeof TABLE_KINDS>).find((key) => TABLE_KINDS[key].includes(row.kind))
      return !scan.found.some((record) => record.kind === kind && normalizeName(record.name) === normalizeName(row.name))
    })
    expect(stale.map((row) => `${row.kind} ${row.name}`)).toEqual([])
  })

  it('gives each record a home of shared or machine, and each file a class of runtime or setting', () => {
    const rows = readStateTable(tableText()).filter((row) => row.kind !== 'read only')
    expect(rows.filter((row) => row.home !== 'shared' && row.home !== 'machine').map((row) => `${row.name}: home ${row.home || '(empty)'}`)).toEqual([])
    expect(rows.filter((row) => row.kind === 'file' && row.class !== 'runtime' && row.class !== 'setting').map((row) => `${row.name}: class ${row.class || '(empty)'}`)).toEqual([])
  })

  it('keeps no runtime file in the config directory', () => {
    const inConfig = readStateTable(tableText()).filter((row) => row.kind === 'file' && row.class === 'runtime' && /config dir/i.test(row.today))
    expect(inConfig.map((row) => row.name)).toEqual([])
  })

  it('finds the records it guards, so an empty result means a listed table and not a broken scan', () => {
    const names = (kind: string): string[] => scan.found.filter((record) => record.kind === kind).map((record) => record.name)
    expect(names('store')).toEqual(expect.arrayContaining(['gh:changes', 'sync:lease', 'start-queue']))
    expect(names('table')).toEqual(expect.arrayContaining(['launch', 'automation', 'snooze']))
    expect(names('file')).toEqual(expect.arrayContaining(['picker.db', 'prefs.json']))
  })
})

describe('scanSources', () => {
  const table = readStateTable(['| Record | Kind | Home |', '| --- | --- | --- |', '| `gh:<repo>:issues` | record set | shared |', '| `launch` | picker.db table | machine |', '| `picker.db` | file | machine |'].join('\n'))

  it('reports a store key, a picker.db table and a state file that the table does not list', () => {
    const scan = scanSources([
      {
        path: 'src/new-feature.ts',
        text: [
          "const LOG = 'feature:changes'",
          'const issuesKey = (repo: string) => `gh:${repo}:issues`',
          'export async function save(store: StateStore, repo: string) {',
          '  await store.putRecords(issuesKey(repo), {})',
          "  await store.append(LOG, { repo })",
          "  db.exec('CREATE TABLE IF NOT EXISTS launch (id TEXT); CREATE TABLE IF NOT EXISTS feature_marks (id TEXT)')",
          "  writeFileSync(join(stateDir, 'picker.db'), '')",
          "  writeFileSync(join(configDir, 'feature-state.json'), '{}')",
          '}',
        ].join('\n'),
      },
    ])
    expect(scan.unresolved).toEqual([])
    expect(unlistedRecords(scan.found, table).map((record) => `${record.kind} ${record.name}`)).toEqual(['table feature_marks', 'file feature-state.json', 'store feature:changes'])
  })

  it('reads a key passed through a parameter default or a same-file call, and reports a key it cannot read', () => {
    const scan = scanSources([
      {
        path: 'src/lease.ts',
        text: [
          "export function lease({ store, key = 'sync:lease' }: { store: Leases; key?: string }) { return store.claimLease(key, 'me', 1) }",
          'const write = async (store: KeyValue, name: string) => store.set(name, 1)',
          "void write(store, 'one:key')",
          'export function opaque(store: KeyValue, name: string) { return store.delete(name) }',
        ].join('\n'),
      },
    ])
    expect(scan.found.map((record) => record.name)).toEqual(['sync:lease', 'one:key'])
    expect(scan.unresolved).toEqual(['src/lease.ts:4 store.delete(name)'])
  })

  it('reads a key imported from another scanned file when that file exports one string for the name', () => {
    const scan = scanSources([
      { path: 'src/names.ts', text: "export const FEED_LOG = 'feed'\nexport const TWICE = 'a'" },
      { path: 'src/other.ts', text: "export const TWICE = 'b'" },
      { path: 'src/use.ts', text: "import { FEED_LOG, TWICE } from './names.js'\nexport const a = (store: Log) => store.append(FEED_LOG, 1)\nexport const b = (store: Log) => store.append(TWICE, 1)" },
    ])
    expect(scan.found.map((record) => record.name)).toEqual(['feed'])
    expect(scan.unresolved).toEqual(['src/use.ts:3 store.append(TWICE)'])
  })

  it('reads the names a state-key comment gives a call whose key is computed', () => {
    const scan = scanSources([
      {
        path: 'src/dynamic.ts',
        text: [
          'export async function load(store: Records, set: string) {',
          '  // state-key: launch, snooze',
          '  await store.getRecords(set, [])',
          '  await store.getAllRecords(set) // state-key: automation',
          '  await store.lastCursor(set)',
          '}',
        ].join('\n'),
      },
    ])
    expect(scan.found.map((record) => record.name)).toEqual(['launch', 'snooze', 'automation'])
    expect(scan.unresolved).toEqual(['src/dynamic.ts:5 store.lastCursor(set)'])
  })

  it('skips comments, type-only strings and calls on a receiver that is not a store', () => {
    const scan = scanSources([
      {
        path: 'src/quiet.ts',
        text: ["// writes `old-state.json`", "type Name = 'typed.json'", "const cache = new Map(); cache.set('cache:key', 1)", "deps.store.set({ subject: 'x' })"].join('\n'),
      },
    ])
    expect(scan.found).toEqual([])
    expect(scan.unresolved).toEqual([])
  })
})
