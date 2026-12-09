// docketship#3294: a stored row whose facts kind is `needs-james` becomes `needs-owner` once, with its deadline kept, and a second pass finds none.
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { rewriteOwnerKind } from '../../../packages/hub/src/owner-kind-rewrite.ts'

const row = (kind: string) => ({ kind: 'epic', state: { kind: 'idle', facts: { kind, need: 'verify', detail: 'all stories closed' } }, title: 'needs-james in a title stays' })

describe('rewriteOwnerKind', () => {
  it('rewrites each stored row whose facts kind is needs-james, keeps its deadline, and a second pass rewrites none', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [
      { key: 'epic:o/r#1', deadlineAt: 1_900_000_000_000, data: row('needs-james') },
      { key: 'epic:o/r#2', deadlineAt: null, data: row('needs-james') },
      { key: 'epic:o/r#3', deadlineAt: null, data: row('blocked') },
    ])
    expect(rewriteOwnerKind(store)).toBe(2)
    const stored = new Map(store.changedSince('rows', 0, 10).items.map((item) => [item.key, JSON.stringify(item.data)]))
    expect([...stored.values()].filter((data) => data.includes('"kind":"needs-james"'))).toEqual([])
    expect(stored.get('epic:o/r#1')).toContain('"kind":"needs-owner"')
    expect(stored.get('epic:o/r#1')).toContain('needs-james in a title stays')
    expect(store.rowsDueBy(Number.MAX_SAFE_INTEGER).map((due) => [due.key, due.deadlineAt])).toEqual([['epic:o/r#1', 1_900_000_000_000]])
    expect(rewriteOwnerKind(store)).toBe(0)
  })

  it('skips a removed row', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('rows', [{ key: 'epic:o/r#1', deadlineAt: null, data: row('needs-james') }])
    store.remove('rows', [{ key: 'epic:o/r#1' }])
    expect(rewriteOwnerKind(store)).toBe(0)
  })
})
