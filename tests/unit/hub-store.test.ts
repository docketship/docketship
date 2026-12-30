// #2584 phase P1: the hub's SQLite store, against a real `:memory:` or temp-file database (reqts/hub-event-derive.md, "Storage: SQLite in the hub").
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../src/adapters/hub-store.ts'
import { hubKey, type HubCommit, type HubItem } from '../../src/ports/hub-store.ts'
import { tmpDir } from '../helpers/tmp.ts'

const issue = (number: number, data: unknown = { title: `issue ${number}` }): HubItem<'issues'> => ({ repo: 'o/r', number, data })

describe('seq and change detection', () => {
  it('keeps the seq and reports no change for identical data in a different key order', () => {
    const store = openHubStore({ path: ':memory:' })
    expect(store.upsert('issues', [issue(1, { a: 1, b: { c: 2, d: 3 }, list: [{ x: 1, y: 2 }] })])).toEqual(['o/r#1'])
    const first = store.changedSince('issues', 0, 10)
    expect(store.upsert('issues', [issue(1, { list: [{ y: 2, x: 1 }], b: { d: 3, c: 2 }, a: 1 })])).toEqual([])
    const second = store.changedSince('issues', 0, 10)
    expect(second.items.map((i) => i.seq)).toEqual(first.items.map((i) => i.seq))
    expect(second.cursor).toBe(first.cursor)
  })

  it('takes a new seq for changed data and lists it after the old cursor', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [issue(1, { v: 1 }), issue(2, { v: 1 })])
    const { cursor } = store.changedSince('issues', 0, 10)
    expect(store.upsert('issues', [issue(1, { v: 2 }), issue(2, { v: 1 })])).toEqual(['o/r#1'])
    const after = store.changedSince('issues', cursor, 10)
    expect(after.items).toEqual([{ key: 'o/r#1', data: { v: 2 }, seq: cursor + 1, deleted: false }])
    expect(after.cursor).toBe(cursor + 1)
  })

  it('draws one counter across kinds', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [issue(1)])
    store.upsert('prs', [{ repo: 'o/r', number: 9, data: {} }])
    store.upsert('threads', [{ machine: 'alpha', threadId: 't1', data: {} }])
    expect(store.changedSince('issues', 0, 10).cursor).toBe(1)
    expect(store.changedSince('prs', 0, 10).cursor).toBe(2)
    expect(store.changedSince('threads', 0, 10).cursor).toBe(3)
  })

  it('stores ledger and row metadata columns', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    const store = openHubStore({ path })
    store.upsert('ledger', [{ id: 'l1', threadId: 't1', subject: 'o/r#1', rule: 'settle', status: 'pending', data: { n: 1 } }])
    store.upsert('rows', [{ key: 'o/r#1', deadlineAt: 500, data: { state: 'active' } }])
    store.close()
    const raw = new DatabaseSync(path)
    expect(raw.prepare('SELECT thread_id, subject, rule, status FROM ledger WHERE id = ?').get('l1')).toMatchObject({ thread_id: 't1', subject: 'o/r#1', rule: 'settle', status: 'pending' })
    expect(raw.prepare('SELECT deadline_at FROM rows WHERE key = ?').get('o/r#1')).toMatchObject({ deadline_at: 500 })
    raw.close()
  })

  it('writes one new seq when 1 of 2,000 upserted items changed', () => {
    const store = openHubStore({ path: ':memory:' })
    const items = Array.from({ length: 2000 }, (_, i) => issue(i + 1, { n: i, nested: { a: i, b: [i] } }))
    expect(store.upsert('issues', items)).toHaveLength(2000)
    const { cursor } = store.changedSince('issues', 0, 5000)
    expect(cursor).toBe(2000)
    const next = items.map((item) => (item.number === 1234 ? { ...item, data: { n: -1 } } : item))
    expect(store.upsert('issues', next)).toEqual(['o/r#1234'])
    const after = store.changedSince('issues', cursor, 5000)
    expect(after.items).toHaveLength(1)
    expect(after.items[0]).toMatchObject({ key: 'o/r#1234', seq: 2001 })
  })
})

describe('changedSince and cursors', () => {
  it('pages in seq order with a limit and reports whether more remain', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [1, 2, 3, 4, 5].map((n) => issue(n)))
    const first = store.changedSince('issues', 0, 2)
    expect(first.items.map((i) => i.key)).toEqual(['o/r#1', 'o/r#2'])
    expect(first.more).toBe(true)
    const second = store.changedSince('issues', first.cursor, 2)
    expect(second.items.map((i) => i.key)).toEqual(['o/r#3', 'o/r#4'])
    expect(second.more).toBe(true)
    const third = store.changedSince('issues', second.cursor, 2)
    expect(third.items.map((i) => i.key)).toEqual(['o/r#5'])
    expect(third.more).toBe(false)
    expect(store.changedSince('issues', third.cursor, 2)).toEqual({ items: [], cursor: third.cursor, more: false })
  })

  it('keeps a saved cursor across a reopen of the same file', () => {
    const path = join(tmpDir('hub-store-'), 'nested', 'hub.db')
    const first = openHubStore({ path })
    expect(first.readCursor('settle')).toBe(0)
    first.upsert('issues', [issue(1), issue(2)])
    first.saveCursor('settle', first.changedSince('issues', 0, 1).cursor)
    first.close()
    const second = openHubStore({ path })
    const saved = second.readCursor('settle')
    expect(saved).toBe(1)
    expect(second.changedSince('issues', saved, 10).items.map((i) => i.key)).toEqual(['o/r#2'])
    expect(second.upsert('issues', [issue(3)])).toEqual(['o/r#3'])
    expect(second.changedSince('issues', 0, 10).items.map((i) => i.seq)).toEqual([1, 2, 3])
    second.close()
  })

  it('keeps one cursor per consumer', () => {
    const store = openHubStore({ path: ':memory:' })
    store.saveCursor('a', 4)
    store.saveCursor('b', 9)
    store.saveCursor('a', 5)
    expect([store.readCursor('a'), store.readCursor('b'), store.readCursor('c')]).toEqual([5, 9, 0])
  })
})

describe('edges and dependents', () => {
  it('finds links in both directions for the given kinds only', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('prs', [{ repo: 'o/r', number: 10, data: {}, edges: [{ to: 'o/r#1', kind: 'closes' }, { to: 'o/r#2', kind: 'closes' }, { to: 'o/r#9', kind: 'stacked-on' }] }])
    store.upsert('issues', [{ repo: 'o/r', number: 1, data: {}, edges: [{ to: 'o/r#100', kind: 'parent' }] }])
    expect(store.dependents(['o/r#10'], ['closes']).sort()).toEqual(['o/r#1', 'o/r#2'])
    expect(store.dependents(['o/r#1'], ['closes'])).toEqual(['o/r#10'])
    expect(store.dependents(['o/r#1'], ['closes', 'parent']).sort()).toEqual(['o/r#10', 'o/r#100'])
    expect(store.dependents(['o/r#100'], ['parent'])).toEqual(['o/r#1'])
    expect(store.dependents(['o/r#10'], ['parent'])).toEqual([])
    expect(store.dependents(['o/r#10'], [])).toEqual([])
    expect(store.dependents([], ['closes'])).toEqual([])
  })

  it('excludes the given keys from their own dependents and lists each key once', () => {
    const store = openHubStore({ path: ':memory:' })
    store.replaceEdges('a', [{ to: 'b', kind: 'closes' }, { to: 'c', kind: 'closes' }])
    store.replaceEdges('d', [{ to: 'c', kind: 'closes' }])
    expect(store.dependents(['a', 'b'], ['closes'])).toEqual(['c'])
    expect(store.dependents(['c'], ['closes']).sort()).toEqual(['a', 'd'])
  })

  it('replaces the edges a subject names, in the same transaction as its item', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('prs', [{ repo: 'o/r', number: 10, data: { v: 1 }, edges: [{ to: 'o/r#1', kind: 'closes' }] }])
    store.upsert('prs', [{ repo: 'o/r', number: 10, data: { v: 2 }, edges: [{ to: 'o/r#2', kind: 'closes' }, { to: 'o/r#2', kind: 'closes' }] }])
    expect(store.dependents(['o/r#10'], ['closes'])).toEqual(['o/r#2'])
    expect(store.dependents(['o/r#1'], ['closes'])).toEqual([])
    store.replaceEdges('o/r#10', [])
    expect(store.dependents(['o/r#10'], ['closes'])).toEqual([])
  })

  it('rolls an item write back with its edges when the transaction throws', () => {
    const store = openHubStore({ path: ':memory:' })
    expect(() =>
      store.transaction((tx) => {
        tx.upsert('prs', [{ repo: 'o/r', number: 10, data: {}, edges: [{ to: 'o/r#1', kind: 'closes' }] }])
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(store.dependents(['o/r#10'], ['closes'])).toEqual([])
    expect(store.changedSince('prs', 0, 10).items).toEqual([])
  })

  it('drops the edges a removed subject names but keeps edges that name it', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('prs', [{ repo: 'o/r', number: 10, data: {}, edges: [{ to: 'o/r#1', kind: 'closes' }] }])
    store.upsert('issues', [{ repo: 'o/r', number: 1, data: {}, edges: [{ to: 'o/r#5', kind: 'parent' }] }])
    store.remove('prs', [{ repo: 'o/r', number: 10 }])
    expect(store.dependents(['o/r#10'], ['closes'])).toEqual([])
    expect(store.dependents(['o/r#1'], ['closes'])).toEqual([])
    expect(store.dependents(['o/r#1'], ['parent'])).toEqual(['o/r#5'])
  })
})

describe('deadlines', () => {
  it('follows rows.deadline_at in nextDeadline and rowsDueBy', () => {
    const store = openHubStore({ path: ':memory:' })
    expect(store.nextDeadline()).toBeUndefined()
    store.upsert('rows', [
      { key: 'a', deadlineAt: 300, data: { n: 'a' } },
      { key: 'b', deadlineAt: 100, data: { n: 'b' } },
      { key: 'c', deadlineAt: null, data: { n: 'c' } },
      { key: 'd', deadlineAt: 200, data: { n: 'd' } },
    ])
    expect(store.nextDeadline()).toBe(100)
    expect(store.rowsDueBy(99)).toEqual([])
    expect(store.rowsDueBy(100).map((r) => r.key)).toEqual(['b'])
    expect(store.rowsDueBy(250).map((r) => [r.key, r.deadlineAt])).toEqual([['b', 100], ['d', 200]])
    expect(store.rowsDueBy(250)[0]?.data).toEqual({ n: 'b' })
    store.upsert('rows', [{ key: 'b', deadlineAt: 400, data: { n: 'b' } }])
    expect(store.nextDeadline()).toBe(200)
    store.upsert('rows', [{ key: 'd', deadlineAt: null, data: { n: 'd' } }])
    expect(store.nextDeadline()).toBe(300)
    expect(store.rowsDueBy(1000).map((r) => r.key)).toEqual(['a', 'b'])
  })

  it('moves a deadline without a new seq when only the deadline changes', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [{ key: 'a', deadlineAt: 300, data: { n: 1 } }])
    expect(store.upsert('rows', [{ key: 'a', deadlineAt: 50, data: { n: 1 } }])).toEqual([])
    expect(store.nextDeadline()).toBe(50)
    expect(store.changedSince('rows', 0, 10).items.map((i) => i.seq)).toEqual([1])
  })

  // A status move (pending to dropped) with the same data is a change a cursor reader must see; the hub's settle drop loop on 2026-11-08 came from a status that never reached its readers.
  it('takes a new seq when only a ledger column such as status changes', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('ledger', [{ id: 'l1', threadId: 't1', subject: 'o/r#1', rule: 'settle', status: 'pending', data: { n: 1 } }])
    expect(store.upsert('ledger', [{ id: 'l1', threadId: 't1', subject: 'o/r#1', rule: 'settle', status: 'dropped', data: { n: 1 } }])).toHaveLength(1)
    const after = store.changedSince('ledger', 1, 10).items
    expect(after.map((i) => i.seq)).toEqual([2])
  })

  it('removes a removed row from the deadline queue', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [{ key: 'a', deadlineAt: 10, data: {} }, { key: 'b', deadlineAt: 20, data: {} }])
    store.remove('rows', [{ key: 'a' }])
    expect(store.nextDeadline()).toBe(20)
    expect(store.rowsDueBy(100).map((r) => r.key)).toEqual(['b'])
  })
})

describe('onCommit', () => {
  it('fires once per committed transaction with its kinds and the max seq', () => {
    const store = openHubStore({ path: ':memory:' })
    const commits: HubCommit[] = []
    store.onCommit((commit) => commits.push(commit))
    store.upsert('issues', [issue(1), issue(2)])
    expect(commits).toEqual([{ kinds: ['issues'], maxSeq: 2 }])
    store.transaction((tx) => {
      tx.upsert('issues', [issue(3)])
      tx.upsert('prs', [{ repo: 'o/r', number: 4, data: {} }])
      tx.remove('issues', [{ repo: 'o/r', number: 1 }])
    })
    expect(commits).toHaveLength(2)
    expect(commits[1]).toEqual({ kinds: ['issues', 'prs'], maxSeq: 5 })
  })

  it('never fires for a rolled-back transaction, and a later commit still fires once', () => {
    const store = openHubStore({ path: ':memory:' })
    const commits: HubCommit[] = []
    store.onCommit((commit) => commits.push(commit))
    expect(() =>
      store.transaction((tx) => {
        tx.upsert('issues', [issue(1)])
        throw new Error('rollback')
      }),
    ).toThrow('rollback')
    expect(commits).toEqual([])
    expect(store.changedSince('issues', 0, 10).items).toEqual([])
    store.upsert('issues', [issue(1)])
    expect(commits).toEqual([{ kinds: ['issues'], maxSeq: 1 }])
  })

  it('does not fire when an upsert changes nothing, and stops after unsubscribe', () => {
    const store = openHubStore({ path: ':memory:' })
    const commits: HubCommit[] = []
    const off = store.onCommit((commit) => commits.push(commit))
    store.upsert('issues', [issue(1)])
    store.upsert('issues', [issue(1)])
    expect(commits).toHaveLength(1)
    off()
    store.upsert('issues', [issue(2)])
    expect(commits).toHaveLength(1)
  })

  it('reports a listener that throws and still notifies the others and returns the write', () => {
    const errors: unknown[] = []
    const store = openHubStore({ path: ':memory:', onListenerError: (error) => errors.push(error) })
    const seen: HubCommit[] = []
    store.onCommit(() => {
      throw new Error('bad listener')
    })
    store.onCommit((commit) => seen.push(commit))
    expect(store.upsert('issues', [issue(1)])).toEqual(['o/r#1'])
    expect(seen).toHaveLength(1)
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toContain('bad listener')
  })

  it('lets a listener write after the commit without nesting a transaction', () => {
    const store = openHubStore({ path: ':memory:' })
    store.onCommit((commit) => {
      if (commit.kinds.includes('issues')) store.upsert('rows', [{ key: 'derived', deadlineAt: null, data: { from: commit.maxSeq } }])
    })
    store.upsert('issues', [issue(1)])
    expect(store.changedSince('rows', 0, 10).items).toEqual([{ key: 'derived', data: { from: 1 }, seq: 2, deleted: false }])
  })

  it('rejects a store write made inside a transaction callback instead of nesting', () => {
    const store = openHubStore({ path: ':memory:' })
    expect(() => store.transaction(() => store.upsert('issues', [issue(1)]))).toThrow(/transaction/)
    expect(store.changedSince('issues', 0, 10).items).toEqual([])
  })
})

describe('removal', () => {
  it('reports a removal in changedSince as a tombstone with a new seq', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [issue(1), issue(2)])
    const { cursor } = store.changedSince('issues', 0, 10)
    expect(store.remove('issues', [{ repo: 'o/r', number: 1 }])).toEqual(['o/r#1'])
    expect(store.changedSince('issues', cursor, 10).items).toEqual([{ key: 'o/r#1', data: null, seq: cursor + 1, deleted: true }])
    expect(store.changedSince('issues', 0, 10).items.map((i) => [i.key, i.deleted])).toEqual([['o/r#2', false], ['o/r#1', true]])
  })

  it('ignores a key that is absent or already removed', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [issue(1)])
    expect(store.remove('issues', [{ repo: 'o/r', number: 7 }])).toEqual([])
    expect(store.remove('issues', [{ repo: 'o/r', number: 1 }])).toEqual(['o/r#1'])
    expect(store.remove('issues', [{ repo: 'o/r', number: 1 }])).toEqual([])
    expect(store.changedSince('issues', 0, 10).cursor).toBe(2)
  })

  it('revives a removed item with a new seq on the next upsert of the same data', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [issue(1, { v: 1 })])
    store.remove('issues', [{ repo: 'o/r', number: 1 }])
    expect(store.upsert('issues', [issue(1, { v: 1 })])).toEqual(['o/r#1'])
    expect(store.changedSince('issues', 0, 10).items).toEqual([{ key: 'o/r#1', data: { v: 1 }, seq: 3, deleted: false }])
  })
})

describe('leases', () => {
  it('grants a free lease, refuses a live one, renews for the holder, and grants an expired one', () => {
    const store = openHubStore({ path: ':memory:' })
    expect(store.takeLease('automation', 'hub-a', 1000, 0)).toBe(true)
    expect(store.takeLease('automation', 'hub-b', 1000, 999)).toBe(false)
    expect(store.takeLease('automation', 'hub-a', 1000, 500)).toBe(true)
    expect(store.takeLease('automation', 'hub-b', 1000, 1499)).toBe(false)
    expect(store.takeLease('automation', 'hub-b', 1000, 1500)).toBe(true)
    expect(store.takeLease('relay', 'hub-a', 1000, 1499)).toBe(true)
  })

  it('releases only the holder’s own lease', () => {
    const store = openHubStore({ path: ':memory:' })
    store.takeLease('automation', 'hub-a', 1000, 0)
    expect(store.releaseLease('automation', 'hub-b')).toBe(false)
    expect(store.takeLease('automation', 'hub-b', 1000, 10)).toBe(false)
    expect(store.releaseLease('automation', 'hub-a')).toBe(true)
    expect(store.releaseLease('automation', 'hub-a')).toBe(false)
    expect(store.takeLease('automation', 'hub-b', 1000, 10)).toBe(true)
  })

  it('keeps a lease across a reopen of the same file', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    const first = openHubStore({ path })
    first.takeLease('automation', 'hub-a', 1000, 0)
    first.close()
    const second = openHubStore({ path })
    expect(second.takeLease('automation', 'hub-b', 1000, 500)).toBe(false)
    second.close()
  })
})

describe('migrations and schema', () => {
  const tables = (path: string): string[] => {
    const raw = new DatabaseSync(path)
    const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name)
    raw.close()
    return names
  }

  it('applies the schema to a fresh file and is a no-op on a second open', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    openHubStore({ path }).close()
    expect(tables(path).filter((name) => !name.startsWith('lessons_fts_'))).toEqual(['curator_replies', 'curator_runs', 'cursors', 'edges', 'hub_seq', 'issues', 'leases', 'ledger', 'lesson_events', 'lesson_promote_threads', 'lesson_promotions', 'lessons', 'lessons_fts', 'mirror_changes', 'mirror_meta', 'prs', 'rows', 'schema_version', 'scorecard_audit_event', 'scorecard_day', 'scorecard_event', 'scorecard_fact', 'scorecard_seen', 'threads'])
    const raw = new DatabaseSync(path)
    const versions = () => raw.prepare('SELECT version FROM schema_version ORDER BY version').all()
    const before = versions()
    expect(before.length).toBeGreaterThan(0)
    raw.close()
    const store = openHubStore({ path })
    store.upsert('issues', [issue(1)])
    store.close()
    const again = new DatabaseSync(path)
    expect(again.prepare('SELECT version FROM schema_version ORDER BY version').all()).toEqual(before)
    again.close()
    openHubStore({ path }).close()
  })

  it('opens in WAL mode', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    openHubStore({ path }).close()
    const raw = new DatabaseSync(path)
    expect(raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    raw.close()
  })

  it('indexes every seq column, rows.deadline_at and edges in both directions', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    openHubStore({ path }).close()
    const raw = new DatabaseSync(path)
    const indexed = (table: string): string[][] =>
      (raw.prepare(`SELECT name FROM pragma_index_list('${table}')`).all() as { name: string }[]).map(({ name }) => (raw.prepare(`SELECT name FROM pragma_index_info('${name}') ORDER BY seqno`).all() as { name: string }[]).map((c) => c.name))
    for (const table of ['issues', 'prs', 'threads', 'ledger', 'rows']) expect(indexed(table)).toContainEqual(['seq'])
    expect(indexed('rows')).toContainEqual(['deadline_at'])
    expect(indexed('edges')).toContainEqual(['from_key', 'kind'])
    expect(indexed('edges')).toContainEqual(['to_key', 'kind'])
    raw.close()
  })

  // docketship#4070: migration 2 adds the lessons tables to a store that stands at schema 1.
  it('migration 2 on a store at schema 1 creates lessons, lessons_fts and lesson_events, and the file ends at the latest version', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    openHubStore({ path }).close()
    const old = new DatabaseSync(path)
    old.exec('DROP TABLE curator_replies; DROP TABLE curator_runs; DROP TABLE lessons_fts; DROP TABLE lesson_events; DROP TABLE lesson_promote_threads; DROP TABLE lesson_promotions; DROP TABLE lessons; DROP TABLE scorecard_day; DROP TABLE scorecard_event; DROP TABLE scorecard_audit_event; DROP TABLE scorecard_seen; DROP TABLE scorecard_fact; DROP TABLE mirror_meta; DROP TABLE mirror_changes; DELETE FROM schema_version WHERE version >= 2')
    expect(old.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({ v: 1 })
    old.close()

    const store = openHubStore({ path })
    const { lesson } = store.lessons.add({ text: 'Run vitest with --maxWorkers=2 on this machine', title: 'Run vitest with two workers', repo: 'o/r', paths: [], source: {}, state: 'active', now: 1000 })
    store.close()

    const raw = new DatabaseSync(path)
    expect(raw.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({ v: 11 })
    // docketship#4074: the credit at a merge reads `lesson_events` by story through this index.
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'lesson_events_story'").all()).toEqual([{ name: 'lesson_events_story' }])
    const names = (raw.prepare("SELECT name FROM sqlite_master WHERE name IN ('lessons', 'lessons_fts', 'lesson_events') ORDER BY name").all() as { name: string }[]).map((r) => r.name)
    expect(names).toEqual(['lesson_events', 'lessons', 'lessons_fts'])
    const hit = raw.prepare("SELECT lessons.id AS id FROM lessons_fts JOIN lessons ON lessons.rowid = lessons_fts.rowid WHERE lessons_fts MATCH 'vitest'").all()
    expect(hit).toEqual([{ id: lesson.id }])
    raw.close()
  })

  // docketship#4366: `superseded_by` is the replacement record a repeat-of-a-third-lesson contradiction needs. Rows a #4223 insert closed before it existed take the id of the row that names them.
  it('migration 5 fills superseded_by on each superseded lesson that a later row names as supersedes, and leaves the rest empty', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    const first = openHubStore({ path })
    const put = (text: string) => first.lessons.add({ text, title: text, repo: 'o/r', paths: [], source: {}, state: 'active', now: 1000 }).lesson
    const old = put('always')
    const next = first.lessons.add({ text: 'never', title: 'never', repo: 'o/r', paths: [], source: {}, state: 'proposed', supersedes: old.id, now: 2000 }).lesson
    const lone = put('sometimes')
    first.lessons.setState(lone.id, 'superseded')
    first.close()
    const old4 = new DatabaseSync(path)
    // Every migration from 5 on is undone, so the reopen runs them again.
    old4.exec('DROP INDEX lessons_state; ALTER TABLE lessons DROP COLUMN retired_why; DROP TABLE lesson_promote_threads; DROP TABLE lesson_promotions; ALTER TABLE lessons DROP COLUMN superseded_by; DROP TABLE scorecard_day; DROP TABLE scorecard_event; DROP TABLE scorecard_audit_event; DROP TABLE scorecard_seen; DROP TABLE scorecard_fact; DROP TABLE mirror_meta; DROP TABLE mirror_changes; DELETE FROM schema_version WHERE version >= 5')
    old4.close()

    const store = openHubStore({ path })
    expect([old.id, next.id, lone.id].map((id) => store.lessons.get(id)!.supersededBy)).toEqual([next.id, null, null])
    store.close()
  })

  it('opens a store already at the latest version unchanged', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    const first = openHubStore({ path })
    first.lessons.add({ text: 'Brief goldens: regenerate with -u and read the diff', title: 'Regenerate brief goldens', repo: 'o/r', paths: [], source: {}, state: 'active', now: 1000 })
    first.close()
    const read = (): unknown => {
      const raw = new DatabaseSync(path)
      const snapshot = { versions: raw.prepare('SELECT version FROM schema_version ORDER BY version').all(), lessons: raw.prepare('SELECT * FROM lessons').all(), schema: raw.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all() }
      raw.close()
      return snapshot
    }
    const before = read()
    openHubStore({ path }).close()
    expect(read()).toEqual(before)
  })

  it('refuses an UPDATE of a lesson text at the database, whoever issues it', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    const store = openHubStore({ path })
    const { lesson } = store.lessons.add({ text: 'one', title: 'one', repo: 'o/r', paths: [], source: {}, state: 'active', now: 1 })
    store.close()
    const raw = new DatabaseSync(path)
    expect(() => raw.prepare('UPDATE lessons SET text = ? WHERE id = ?').run('two', lesson.id)).toThrow(/append-only/)
    raw.close()
  })

  it('refuses a file written by a newer schema', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    openHubStore({ path }).close()
    const raw = new DatabaseSync(path)
    raw.exec('INSERT INTO schema_version (version) VALUES (9999)')
    raw.close()
    expect(() => openHubStore({ path })).toThrow(/schema/i)
  })
})

describe('hubKey', () => {
  it('names each kind by its natural id', () => {
    expect(hubKey({ repo: 'o/r', number: 4 })).toBe('o/r#4')
    expect(hubKey({ machine: 'alpha', threadId: 't1' })).toBe('alpha/t1')
    expect(hubKey({ id: 'l1' })).toBe('l1')
    expect(hubKey({ key: 'k' })).toBe('k')
  })
})

describe('listRepo', () => {
  it('lists a repo\'s live issues by number and skips tombstones and other repos', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [{ repo: 'o/r', number: 10, data: { n: 10 } }, { repo: 'o/r', number: 2, data: { n: 2 } }, { repo: 'o/r', number: 3, data: { n: 3 } }, { repo: 'o/other', number: 1, data: { n: 'x' } }])
    store.remove('issues', [{ repo: 'o/r', number: 3 }])
    expect(store.listRepo('issues', 'o/r')).toEqual([
      { number: 2, data: { n: 2 } },
      { number: 10, data: { n: 10 } },
    ])
    expect(store.listRepo('prs', 'o/r')).toEqual([])
  })
})

describe('listMachine and listLedger (#2584 P3)', () => {
  it("lists a machine's live threads by thread id and skips tombstones and other machines", () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('threads', [
      { machine: 'alpha', threadId: 'b', data: { n: 'b' } },
      { machine: 'alpha', threadId: 'a', data: { n: 'a' } },
      { machine: 'alpha', threadId: 'c', data: { n: 'c' } },
      { machine: 'beta', threadId: 'a', data: { n: 'other' } },
    ])
    store.remove('threads', [{ machine: 'alpha', threadId: 'c' }])
    expect(store.listMachine('alpha')).toEqual([
      { threadId: 'a', data: { n: 'a' } },
      { threadId: 'b', data: { n: 'b' } },
    ])
    expect(store.listMachine('nobody')).toEqual([])
  })

  it('lists the live ledger records whose id starts with a prefix, by id', () => {
    const store = openHubStore({ path: ':memory:' })
    const record = (id: string): HubItem<'ledger'> => ({ id, threadId: 't', subject: 's', rule: 'r', status: 'sent', data: { id } })
    store.upsert('ledger', [record('launch:x'), record('automation:2'), record('automation:1'), record('automation:3')])
    store.remove('ledger', [{ id: 'automation:3' }])
    expect(store.listLedger('automation:').map((row) => row.id)).toEqual(['automation:1', 'automation:2'])
    expect(store.listLedger('launch:')).toEqual([{ id: 'launch:x', data: { id: 'launch:x' } }])
    expect(store.listLedger('none:')).toEqual([])
  })

  it('treats a LIKE wildcard in the prefix as plain text', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('ledger', [{ id: 'a%b', threadId: '', subject: '', rule: 'r', status: 's', data: 1 }, { id: 'axb', threadId: '', subject: '', rule: 'r', status: 's', data: 2 }])
    expect(store.listLedger('a%').map((row) => row.id)).toEqual(['a%b'])
  })
})

// #2764: a derive pass can write a row to a value and back to its start value inside one transaction. The row ends unchanged, so it keeps its seq and no live diff follows.
describe('a transaction that ends a row unchanged', () => {
  it('keeps the row seq and fires no commit when an intermediate write differed', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 1 } }])
    const before = store.changedSince('rows', 0, 10)
    const commits: HubCommit[] = []
    store.onCommit((commit) => commits.push(commit))
    store.transaction((tx) => {
      expect(tx.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 2 } }])).toEqual(['a'])
      tx.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 1 } }])
    })
    expect(store.changedSince('rows', 0, 10)).toEqual(before)
    expect(commits).toEqual([])
  })

  it('keeps the seq of a row that was removed and written back with the same data in one transaction', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 1 } }])
    const before = store.changedSince('rows', 0, 10)
    store.transaction((tx) => {
      tx.remove('rows', [{ key: 'a' }])
      tx.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 1 } }])
    })
    expect(store.changedSince('rows', 0, 10)).toEqual(before)
  })

  it('still publishes the rows that did change in the same transaction, and names only those', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 1 } }, { key: 'b', deadlineAt: null, data: { n: 1 } }])
    const { cursor } = store.changedSince('rows', 0, 10)
    const commits: HubCommit[] = []
    store.onCommit((commit) => commits.push(commit))
    store.transaction((tx) => {
      tx.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 2 } }, { key: 'b', deadlineAt: null, data: { n: 2 } }])
      tx.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 1 } }])
    })
    const after = store.changedSince('rows', cursor, 10)
    expect(after.items.map((item) => [item.key, item.data])).toEqual([['b', { n: 2 }]])
    expect(commits).toHaveLength(1)
    expect(commits[0]?.kinds).toEqual(['rows'])
    expect(commits[0]?.maxSeq).toBeGreaterThanOrEqual(after.cursor)
  })

  it('takes a new seq for a row whose end data differs from its start data', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 1 } }])
    const { cursor } = store.changedSince('rows', 0, 10)
    store.transaction((tx) => {
      tx.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 2 } }])
      tx.upsert('rows', [{ key: 'a', deadlineAt: null, data: { n: 3 } }])
    })
    expect(store.changedSince('rows', cursor, 10).items.map((item) => item.data)).toEqual([{ n: 3 }])
  })

  it('still takes a new seq when a ledger status moved and moved back only in a later transaction', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('ledger', [{ id: 'l', threadId: 't', subject: 's', rule: 'r', status: 'pending', data: 1 }])
    const { cursor } = store.changedSince('ledger', 0, 10)
    store.upsert('ledger', [{ id: 'l', threadId: 't', subject: 's', rule: 'r', status: 'dropped', data: 1 }])
    store.upsert('ledger', [{ id: 'l', threadId: 't', subject: 's', rule: 'r', status: 'pending', data: 1 }])
    expect(store.changedSince('ledger', cursor, 10).items).toHaveLength(1)
  })
})

describe('one-row reads (#2787)', () => {
  it('reads one live issue, PR, thread and ledger record, as the lists hold them, and nothing for an absent or removed one', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('issues', [issue(1, { b: 2, a: 1 }), issue(2)])
    store.upsert('prs', [{ repo: 'o/r', number: 5, data: { head: 'x' } }])
    store.upsert('threads', [{ machine: 'm1', threadId: 't1', data: { title: 'one' } }, { machine: 'm2', threadId: 't1', data: { title: 'other machine' } }])
    store.upsert('ledger', [{ id: 'launch:a', threadId: 't1', subject: 's', rule: 'r', status: 'sent', data: { n: 1 } }])
    expect(store.repoItem('issues', 'o/r', 1)).toEqual(store.listRepo('issues', 'o/r').find((row) => row.number === 1))
    expect(store.repoItem('prs', 'o/r', 5)).toEqual({ number: 5, data: { head: 'x' } })
    expect(store.repoItem('prs', 'o/r', 1)).toBeUndefined()
    expect(store.repoItem('issues', 'o/other', 1)).toBeUndefined()
    expect(store.machineThread('m1', 't1')).toEqual({ threadId: 't1', data: { title: 'one' } })
    expect(store.machineThread('m2', 't1')).toEqual(store.listMachine('m2')[0])
    expect(store.machineThread('m1', 't2')).toBeUndefined()
    expect(store.ledgerRecord('launch:a')).toEqual(store.listLedger('launch:')[0])
    expect(store.ledgerRecord('launch:b')).toBeUndefined()
    store.remove('issues', [{ repo: 'o/r', number: 2 }])
    store.remove('threads', [{ machine: 'm1', threadId: 't1' }])
    store.remove('ledger', [{ id: 'launch:a' }])
    expect(store.repoItem('issues', 'o/r', 2)).toBeUndefined()
    expect(store.machineThread('m1', 't1')).toBeUndefined()
    expect(store.ledgerRecord('launch:a')).toBeUndefined()
    store.close()
  })
})

// docketship#4072: the FTS5 candidate lookup, the sighting event, and the curator's run and reply tables (migration 3).
describe('curator tables and lesson candidates', () => {
  const open = () => openHubStore({ path: join(tmpDir('hub-store-'), 'hub.db') })
  const add = (store: ReturnType<typeof open>, text: string, repo = 'o/r', state: 'proposed' | 'active' | 'retired' = 'active') =>
    store.lessons.add({ text, title: text, repo, paths: [], source: {}, state, now: 1000 }).lesson

  it('candidates matches by word, keeps to the repo, and leaves out retired lessons', () => {
    const store = open()
    const vitest = add(store, 'Run vitest with --maxWorkers=2 on this machine')
    add(store, 'Run vitest on the other repo', 'o/other')
    add(store, 'Run vitest retired lesson', 'o/r', 'retired')
    add(store, 'Pin the node version')
    expect(store.lessons.candidates('o/r', '"vitest" OR "workers"', 8).map((l) => l.id)).toEqual([vitest.id])
    expect(store.lessons.candidates('o/r', '', 8)).toEqual([])
    store.close()
  })

  it('add with supersedes sets a live same-repo row superseded in the same write and records the pointer', () => {
    const store = open()
    const old = add(store, 'always')
    const next = store.lessons.add({ text: 'never', title: 'never', repo: 'o/r', paths: [], source: {}, state: 'proposed', supersedes: old.id, now: 2000 }).lesson
    expect(next.supersedes).toBe(old.id)
    expect(store.lessons.get(old.id)).toMatchObject({ state: 'superseded', deadlineAt: null, supersededBy: next.id })
    expect(store.lessons.get(old.id)!.seq).toBeGreaterThan(old.seq)
    store.close()
  })

  it('add stores no pointer and moves no row when supersedes names another repo or a retired row, or when the text is already stored', () => {
    const store = open()
    const other = add(store, 'always', 'o/other')
    const retired = add(store, 'sometimes', 'o/r', 'retired')
    const live = add(store, 'often')
    const insert = (text: string, supersedes: string) => store.lessons.add({ text, title: text, repo: 'o/r', paths: [], source: {}, state: 'proposed', supersedes, now: 2000 })
    expect(insert('a', other.id).lesson.supersedes).toBeNull()
    expect(insert('b', retired.id).lesson.supersedes).toBeNull()
    expect([other.id, retired.id, live.id].map((id) => store.lessons.get(id)!.state)).toEqual(['active', 'retired', 'active'])
    store.close()
  })

  // docketship#4366: a contradiction that inserts no row still closes the lesson it contradicts.
  it('add of a stored text with supersedes names a live row: the live row closes and a closed stored row reopens as proposed', () => {
    const store = open()
    const live = add(store, 'often')
    const closed = add(store, 'sometimes', 'o/r', 'retired')
    const result = store.lessons.add({ text: 'sometimes', title: 'sometimes', repo: 'o/r', paths: [], source: {}, state: 'proposed', supersedes: live.id, now: 2000 })
    expect(result).toMatchObject({ created: false, lesson: { id: closed.id, state: 'proposed', seen: 2, supersedes: null } })
    expect(store.lessons.get(live.id)).toMatchObject({ state: 'superseded', deadlineAt: null, supersededBy: closed.id })
    store.close()
  })

  it('add of a stored live text with supersedes closes the named row and leaves the stored row\'s state alone', () => {
    const store = open()
    const live = add(store, 'often')
    const same = add(store, 'sometimes', 'o/r', 'proposed')
    store.lessons.add({ text: 'sometimes', title: 'sometimes', repo: 'o/r', paths: [], source: {}, state: 'proposed', supersedes: live.id, now: 2000 })
    expect([live.id, same.id].map((id) => store.lessons.get(id)!.state)).toEqual(['superseded', 'proposed'])
    expect(store.lessons.get(live.id)!.supersededBy).toBe(same.id)
    store.close()
  })

  it('add of a stored text moves no row, and reopens none, when supersedes names another repo, a closed row or the stored row itself', () => {
    const store = open()
    const other = add(store, 'always', 'o/other')
    const retired = add(store, 'rarely', 'o/r', 'retired')
    const closed = add(store, 'sometimes', 'o/r', 'retired')
    for (const supersedes of [other.id, retired.id, closed.id]) store.lessons.add({ text: 'sometimes', title: 'sometimes', repo: 'o/r', paths: [], source: {}, state: 'proposed', supersedes, now: 2000 })
    expect([other.id, retired.id].map((id) => store.lessons.get(id)!.state)).toEqual(['active', 'retired'])
    expect(store.lessons.get(closed.id)!.state).toBe('retired')
    store.close()
  })

  it('supersede closes a live same-repo row, records its replacement and the seq, and refuses every other row', () => {
    const store = open()
    const old = add(store, 'always')
    const next = add(store, 'never')
    const other = add(store, 'never again', 'o/other')
    const promoted = add(store, 'mostly')
    store.lessons.setState(promoted.id, 'promoted')
    expect(store.lessons.supersede(old.id, other.id)).toBeUndefined()
    expect(store.lessons.supersede(promoted.id, next.id)).toBeUndefined()
    expect(store.lessons.supersede(next.id, next.id)).toBeUndefined()
    expect(store.lessons.supersede('L-99', next.id)).toBeUndefined()
    expect(store.lessons.get(old.id)!.state).toBe('active')
    const closed = store.lessons.supersede(old.id, next.id)
    expect(closed).toMatchObject({ id: old.id, state: 'superseded', deadlineAt: null, supersededBy: next.id, supersedes: null })
    expect(closed!.seq).toBeGreaterThan(old.seq)
    expect(store.lessons.supersede(old.id, next.id)).toBeUndefined()
    store.close()
  })

  it('sight appends one seen event per call, counts distinct threads, and bumps seen only when asked', () => {
    const store = open()
    const lesson = add(store, 'one', 'o/r', 'proposed')
    expect(store.lessons.sight(lesson.id, { threadId: 't1', now: 1, bumpSeen: false })).toMatchObject({ distinctThreads: 1, lesson: { seen: 1 } })
    expect(store.lessons.sight(lesson.id, { threadId: 't1', now: 2, bumpSeen: true })).toMatchObject({ distinctThreads: 1, lesson: { seen: 2 } })
    expect(store.lessons.sight(lesson.id, { threadId: 't2', now: 3, bumpSeen: true })).toMatchObject({ distinctThreads: 2, lesson: { seen: 3 } })
    expect(store.lessons.sight('L-999', { threadId: 't1', now: 1, bumpSeen: true })).toBeUndefined()
    store.close()
  })

  it('keeps a run and a reply across a reopen, and lists only pending runs', () => {
    const path = join(tmpDir('hub-store-'), 'hub.db')
    const first = openHubStore({ path })
    first.curator.put('t1', { state: 'pending', inputHash: null, outcome: null, at: 1 })
    first.curator.put('t2', { state: 'final', inputHash: 'h', outcome: { kind: 'learned', inserted: ['L-1'], seen: [], harmed: [] }, at: 2 })
    first.curator.put('t1', { state: 'pending', inputHash: 'h1', outcome: null, at: 3 })
    first.curator.putReply('h', { add: [], harmed: [] }, 4)
    first.close()
    const second = openHubStore({ path })
    expect(second.curator.pending()).toEqual(['t1'])
    expect(second.curator.get('t1')).toEqual({ state: 'pending', inputHash: 'h1', outcome: null, at: 3 })
    expect(second.curator.get('t2')?.outcome).toEqual({ kind: 'learned', inserted: ['L-1'], seen: [], harmed: [] })
    expect(second.curator.reply('h')).toEqual({ add: [], harmed: [] })
    expect(second.curator.reply('nope')).toBeUndefined()
    second.close()
  })
})
