// #1135: the MirrorStore over StateStore, driven by the in-memory backend.
import { describe, expect, it } from 'vitest'
import { openStateStore } from '../../../src/state/open-state-store.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'

const issue = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  stateReason: null,
  body: '',
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-10-29T12:00:00Z',
  labels: [],
  comments: [],
  ...over,
})

const pr = (number: number, over: Partial<MirrorPr> = {}): MirrorPr => ({
  number,
  title: `PR ${number}`,
  state: 'open',
  draft: false,
  headSha: 'a'.repeat(40),
  headRef: `branch-${number}`,
  baseRef: 'develop',
  updatedAt: '2026-10-29T12:00:00Z',
  labels: [],
  checks: 'pending',
  ...over,
})

function setup() {
  const state = openStateStore('memory:')
  const store = createStateStoreMirrorStore({ store: state })
  return { state, store }
}

describe('createStateStoreMirrorStore (#1135)', () => {
  it('round-trips issues, writes only the changed fields and deletes removed ones', async () => {
    const { state, store } = setup()
    await store.saveIssues(REPO, [issue(1), issue(2)], [1, 2], [])

    expect((await store.loadIssues(REPO)).map((i) => i.number)).toEqual([1, 2])
    expect((await store.loadIssue(REPO, 1))?.title).toBe('Issue 1')
    expect((await store.loadIssue(REPO, 9))).toBeNull()

    await store.saveIssues(REPO, [issue(1, { title: 'Renamed' })], [1], [2])
    expect(await store.loadIssues(REPO)).toEqual([issue(1, { title: 'Renamed' })])
    expect(Object.keys(await state.getAllRecords(`gh:${REPO}:issues`))).toEqual(['1'])
  })

  it('round-trips PRs and meta, and registers the repo for the existing mirror', async () => {
    const { state, store } = setup()
    await store.savePrs(REPO, [pr(7)], [7], [])
    await store.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: 'e-1' })

    expect(await store.loadPrs(REPO)).toEqual([pr(7)])
    expect(await store.loadMeta(REPO)).toEqual({ repo: REPO, defaultBranch: 'develop', etag: 'e-1' })
    expect(await state.getAllRecords('gh:repos')).toEqual({ [REPO]: REPO })
  })

  it('appends and reads changes after an opaque cursor', async () => {
    const { store } = setup()
    const first = await store.appendChange({ repo: REPO, kind: 'issues', numbers: [1], removed: [] })
    const second = await store.appendChange({ repo: REPO, kind: 'issues', numbers: [], removed: [2] })

    expect((await store.readAfter(null)).map((entry) => entry.cursor)).toEqual([first, second])
    expect((await store.readAfter(first)).map((entry) => entry.change)).toEqual([{ repo: REPO, kind: 'issues', numbers: [], removed: [2] }])
  })

  it('skips a stored field that is not a mirror record', async () => {
    const { state, store } = setup()
    await state.putRecords(`gh:${REPO}:issues`, { 1: issue(1), bad: { nope: true } })
    expect((await store.loadIssues(REPO)).map((i) => i.number)).toEqual([1])
  })

  it('saveFields writes one record when 2,000 values are passed and one number changed', async () => {
    const { state, store } = setup()
    const puts: string[][] = []
    const original = state.putRecords.bind(state)
    state.putRecords = async (set, records) => {
      if (set.endsWith(':issues')) puts.push(Object.keys(records))
      return original(set, records)
    }
    const issues = Array.from({ length: 2000 }, (_, index) => issue(index + 1))
    await store.saveIssues(REPO, issues, [1234], [])
    expect(puts).toEqual([['1234']])
  })

  // docketship#5291: the gap read's cursor is the newest `updatedAt` the mirror holds, read from an index of times and not from every record.
  describe('newestIssueUpdate (#5291)', () => {
    const at = (minute: number): string => `2026-11-01T00:${String(minute).padStart(2, '0')}:00Z`
    const seeded = async () => {
      const { state, store } = setup()
      await store.saveIssues(REPO, [issue(1, { updatedAt: at(10) }), issue(2, { updatedAt: at(30) }), issue(3, { updatedAt: at(20) })], [1, 2, 3], [])
      return { state, store }
    }

    it('reads the newest time of a store this instance has not read yet, leaving out the excepted numbers', async () => {
      const { state } = await seeded()
      const cold = createStateStoreMirrorStore({ store: state })
      expect(await cold.newestIssueUpdate(REPO, new Set())).toBe(at(30))
      expect(await cold.newestIssueUpdate(REPO, new Set([2]))).toBe(at(20))
      expect(await cold.newestIssueUpdate(REPO, new Set([1, 2, 3]))).toBeUndefined()
      expect(await createStateStoreMirrorStore({ store: state }).newestIssueUpdate('acme/empty', new Set())).toBeUndefined()
    })

    it('follows this instance\'s saves and removals without reading the other records', async () => {
      const { state } = await seeded()
      let parsed = 0
      const count = (set: string, n: number): void => { if (set.endsWith(':issues')) parsed += n }
      const counting = createStateStoreMirrorStore({ store: { ...state, getAllRecords: async (set) => { const all = await state.getAllRecords(set); count(set, Object.keys(all).length); return all }, getRecords: async (set, ids) => { count(set, ids.length); return state.getRecords(set, ids) } } })
      await counting.loadIssues(REPO)
      parsed = 0

      await counting.saveIssues(REPO, [issue(3, { updatedAt: at(40) })], [3], [])
      expect(await counting.newestIssueUpdate(REPO, new Set())).toBe(at(40))
      await counting.saveIssues(REPO, [], [], [3])
      expect(await counting.newestIssueUpdate(REPO, new Set())).toBe(at(30))
      expect(parsed).toBeLessThanOrEqual(2)
    })

    it('reads the set whole when another writer removed or rewrote the issue the index names newest', async () => {
      const { state } = await seeded()
      const reader = createStateStoreMirrorStore({ store: state })
      await reader.loadIssues(REPO)
      const writer = createStateStoreMirrorStore({ store: state })
      await writer.saveIssues(REPO, [], [], [2])
      expect(await reader.newestIssueUpdate(REPO, new Set())).toBe(at(20))
      await writer.saveIssues(REPO, [issue(3, { updatedAt: at(5) })], [3], [])
      expect(await reader.newestIssueUpdate(REPO, new Set())).toBe(at(10))
    })

    it('skips a time that is not a date, as the memory store does', async () => {
      const { store } = setup()
      await store.saveIssues(REPO, [issue(1, { updatedAt: 'not a date' }), issue(2, { updatedAt: at(10) })], [1, 2], [])
      expect(await store.newestIssueUpdate(REPO, new Set())).toBe(at(10))
    })
  })
})
