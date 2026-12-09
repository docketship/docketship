// The page's pure state (story #315): rows and health from the server, plus UI preferences. Every reducer takes and returns a PickerView.
import { describe, expect, it } from 'vitest'
import { prefStorage } from '../../src/page/pref-storage.js'
import { loadCachedPayload } from '../../src/page/payload-cache.js'
import {
  applyDiff,
  applyPrefs,
  applySnapshot,
  ackSnoozeAnswer,
  clearProjectSelection,
  createPickerState,
  markNewClicked,
  clearNew,
  selectRow,
  setFilterText,
  showErrorMessage,
  toggleExpand,
  toggleProjectSelection,
  toggleSortKey,
  type PickerStateDeps } from '../../src/page/page-state.js'

















import { makeHealth, makeRow } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'

function deps(over: Partial<PickerStateDeps> = {}): PickerStateDeps {
  return { storage: memoryStorage(), selectionStorage: memoryStorage(), now: () => '2026-10-09T12:00:00.000Z', ...over }
}

const working = { kind: 'busy' as const, work: { kind: 'working' as const, thread: { threadId: 't' }, lastActivityAt: 't' }, facts: { kind: 'ready' as const } }

describe('createPickerState', () => {
  it('derives sections per project and selects the first listed row', () => {
    const rows = [makeRow({ n: 1, state: working }), makeRow({ n: 2 }), makeRow({ n: 3 })]
    const view = createPickerState({ rows, health: makeHealth() }, deps())
    expect(view.mode).toBe('single')
    expect(view.blocks).toHaveLength(1)
    expect(view.blocks[0]?.sections.find((s) => s.id === 'nothing:working')?.rows.map((e) => e.row.key)).toEqual(['story:o/r#1'])
    expect(view.selectedKey).toBe('story:o/r#2')
    expect(view.rows.map((r) => r.key)).toEqual(['story:o/r#2', 'story:o/r#3', 'story:o/r#1'])
  })

  it('never lists a hidden row', () => {
    const rows = [makeRow({ n: 1 }), makeRow({ n: 2, over: { hidden: true } })]
    const view = createPickerState({ rows, health: makeHealth() }, deps())
    expect(view.rows.map((r) => r.key)).toEqual(['story:o/r#1'])
    expect(view.projects[0]?.total).toBe(1)
  })

  it('derives the project summaries from the rows, and groups two projects', () => {
    const rows = [makeRow({ n: 1, over: { project: '/a' } }), makeRow({ n: 2, over: { project: '/b' } }), makeRow({ n: 3, over: { project: '/b' } })]
    const view = createPickerState({ rows, health: makeHealth() }, deps())
    expect(view.projects.map((p) => [p.project, p.label, p.ready])).toEqual([['/a', 'a', 1], ['/b', 'b', 2]])
    expect(view.mode).toBe('grouped')
    expect(view.blocks.map((b) => b.project)).toEqual(['/a', '/b'])
  })

  it('carries the health, and the tier of each block', () => {
    const tier = { kind: 'live' as const, label: 'live', reason: null }
    const view = createPickerState({ rows: [makeRow()], health: makeHealth({ tier: { '/p': tier } }) }, deps())
    expect(view.health.tier['/p']).toEqual(tier)
    expect(view.blocks[0]?.tier).toEqual(tier)
  })
})

describe('applySnapshot and applyDiff', () => {
  const start = () => createPickerState({ rows: [makeRow({ n: 1 }), makeRow({ n: 2 })], health: makeHealth() }, deps())

  it('replaces every row on a snapshot and moves the selection off a row that left', () => {
    const view = selectRow(start(), makeRow({ n: 2 }), deps())
    const next = applySnapshot(view, { rows: [makeRow({ n: 5 })], health: makeHealth({ asOf: 'later' }) }, deps())
    expect(next.rows.map((r) => r.key)).toEqual(['story:o/r#5'])
    expect(next.selectedKey).toBe('story:o/r#5')
    expect(next.health.asOf).toBe('later')
  })

  // `GET /api/rows` answers 200 with `rows: []` until the bridge's first derive (a restart, or a Refresh press at load), and the stream sends no snapshot then.
  // A page that paints that payload empties a list of hundreds of rows until the stream's next snapshot.
  it('keeps the rows and the health on screen when a snapshot has no rows, and does not cache it', () => {
    const cacheStorage = memoryStorage()
    const view = createPickerState({ rows: [makeRow({ n: 1 }), makeRow({ n: 2 })], health: makeHealth({ asOf: 'before' }) }, deps({ cacheStorage }))
    const next = applySnapshot(view, { rows: [], health: makeHealth({ asOf: 'restarting' }) }, deps({ cacheStorage }))
    expect(next.rows.map((r) => r.key)).toEqual(['story:o/r#1', 'story:o/r#2'])
    expect(next.health.asOf).toBe('before')
    expect(loadCachedPayload(cacheStorage)).toBeNull()
  })

  it('still takes a snapshot with no rows as the first rows of an empty page', () => {
    const view = createPickerState({ rows: [], health: makeHealth({ asOf: 'first' }) }, deps())
    const next = applySnapshot(view, { rows: [makeRow({ n: 3 })], health: makeHealth({ asOf: 'later' }) }, deps())
    expect(next.rows.map((r) => r.key)).toEqual(['story:o/r#3'])
  })

  it('applies a diff: upserts replace in place or append, removes drop', () => {
    const changed = makeRow({ n: 1, state: working })
    const next = applyDiff(start(), { upsert: [changed, makeRow({ n: 3 })], remove: ['story:o/r#2'], health: makeHealth({ asOf: 'diff' }) }, deps())
    expect(next.rows.map((r) => r.key)).toEqual(['story:o/r#3', 'story:o/r#1'])
    expect(next.rows[1]?.presentation.section).toBe('running')
    expect(next.health.asOf).toBe('diff')
  })

  it("a diff that changes one row's actions leaves the other rows as the same objects (moved from page-app-rows, #2251)", () => {
    const rows = [1, 2, 3].map((n) => makeRow({ n }))
    const before = applySnapshot(start(), { rows, health: makeHealth() }, deps())
    const second = before.rows.find((r) => r.key === 'story:o/r#2')
    if (second === undefined) throw new Error('no second row')
    const changed = { ...second, presentation: { ...second.presentation, actions: second.presentation.actions.filter((a) => a.op !== 'start') } }
    const after = applyDiff(before, { upsert: [changed], remove: [], health: makeHealth() }, deps())
    expect(after.rows.find((r) => r.key === second.key)?.presentation.actions.map((a) => a.op)).not.toContain('start')
    for (const key of ['story:o/r#1', 'story:o/r#3']) expect(after.rows.find((r) => r.key === key)).toBe(before.rows.find((r) => r.key === key))
  })

  it('keeps every row and shows the refusal text when an action answers 409 (moved from page-app-rows, #2251)', () => {
    const before = applySnapshot(start(), { rows: [makeRow({ n: 1 })], health: makeHealth() }, deps())
    const after = showErrorMessage(before, 'reason text', deps())
    expect(after.error).toBe('reason text')
    expect(after.rows).toEqual(before.rows)
  })

  it('a snapshot then a diff leaves what the diff says', () => {
    const afterSnapshot = applySnapshot(start(), { rows: [makeRow({ n: 7 }), makeRow({ n: 8 })], health: makeHealth() }, deps())
    const afterDiff = applyDiff(afterSnapshot, { upsert: [makeRow({ n: 9 })], remove: ['story:o/r#7'], health: makeHealth() }, deps())
    expect(afterDiff.rows.map((r) => r.key)).toEqual(['story:o/r#8', 'story:o/r#9'])
  })

  it('caches the latest rows and health for the next reload', () => {
    const cacheStorage = memoryStorage()
    applySnapshot(start(), { rows: [makeRow({ n: 4 })], health: makeHealth({ buildError: 'boom' }) }, deps({ cacheStorage }))
    const cached = loadCachedPayload(cacheStorage)
    expect(cached?.rows.map((r) => r.key)).toEqual(['story:o/r#4'])
    expect(cached?.health.buildError).toBeNull()
  })
})

describe('the New list and acks', () => {
  it('lists annotations.new rows, fresh until clicked, and persists the click', () => {
    const storage = memoryStorage()
    const rows = [makeRow({ n: 1, annotations: { new: true } }), makeRow({ n: 2 })]
    const view = createPickerState({ rows, health: makeHealth() }, deps({ storage }))
    expect(view.newEntries.map((e) => [e.row.key, e.fresh])).toEqual([['story:o/r#1', true]])
    const clicked = markNewClicked(view, 'story:o/r#1', deps({ storage }))
    expect(clicked.newEntries.map((e) => e.fresh)).toEqual([false])
    expect(createPickerState({ rows, health: makeHealth() }, deps({ storage })).newEntries.map((e) => e.fresh)).toEqual([false])
  })

  it('clearing empties the New list, persists, keeps the rows in their sections, and lists a row that turns new later', () => {
    const storage = memoryStorage()
    const rows = [makeRow({ n: 1, annotations: { new: true } }), makeRow({ n: 2, annotations: { new: true } }), makeRow({ n: 3 })]
    const view = createPickerState({ rows, health: makeHealth() }, deps({ storage }))
    expect(view.newEntries).toHaveLength(2)
    const cleared = clearNew(view, deps({ storage }))
    expect(cleared.newEntries).toEqual([])
    expect(cleared.rows.map((r) => r.key)).toEqual(view.rows.map((r) => r.key))
    const reloaded = createPickerState({ rows, health: makeHealth() }, deps({ storage }))
    expect(reloaded.newEntries).toEqual([])
    const later = createPickerState({ rows: [...rows, makeRow({ n: 4, annotations: { new: true } })], health: makeHealth() }, deps({ storage }))
    expect(later.newEntries.map((e) => e.row.key)).toEqual(['story:o/r#4'])
  })

  it('opening a title counts as a click on a new row', () => {
    const rows = [makeRow({ n: 1, annotations: { new: true } })]
    const view = createPickerState({ rows, health: makeHealth() }, deps())
    const open = toggleExpand(view, 'story:o/r#1', deps())
    expect(open.expandedKey).toBe('story:o/r#1')
    expect(open.newEntries[0]?.fresh).toBe(false)
    expect(toggleExpand(open, 'story:o/r#1', deps()).expandedKey).toBeNull()
  })

  it('records the first visit as acknowledged, then reports a section change as unacknowledged', () => {
    const storage = memoryStorage()
    const first = createPickerState({ rows: [makeRow({ n: 1 })], health: makeHealth() }, deps({ storage }))
    expect(first.acks.get('/p:story:o/r#1')).toBe('ready')
    const moved = applyDiff(first, { upsert: [makeRow({ n: 1, state: working })], remove: [], health: makeHealth() }, deps({ storage }))
    expect(moved.acks.get('/p:story:o/r#1')).toBe('ready')
  })

  // #896: the snooze answer carries no row, so the ack waits for the stream frame that shows the snoozed row if it has not arrived yet.
  describe('ackSnoozeAnswer', () => {
    const snoozed = () => makeRow({ n: 1, annotations: { snoozed: { until: null } } })

    it('acks the row at once when the stream already showed it snoozed', () => {
      const storage = memoryStorage()
      const first = createPickerState({ rows: [makeRow({ n: 1 })], health: makeHealth() }, deps({ storage }))
      const moved = applyDiff(first, { upsert: [snoozed()], remove: [], health: makeHealth() }, deps({ storage }))
      expect(moved.acks.get('/p:story:o/r#1')).toBe('ready')
      const acked = ackSnoozeAnswer(moved, 'story:o/r#1', true, deps({ storage }))
      expect(acked.acks.get('/p:story:o/r#1')).toBe('snoozed')
      expect(acked.awaitingSnooze).toEqual({})
    })

    it('acks the row on the frame that shows it snoozed when the answer came first', () => {
      const storage = memoryStorage()
      const first = createPickerState({ rows: [makeRow({ n: 1 })], health: makeHealth() }, deps({ storage }))
      const answered = ackSnoozeAnswer(first, 'story:o/r#1', true, deps({ storage }))
      expect(answered.acks.get('/p:story:o/r#1')).toBe('ready')
      expect(answered.awaitingSnooze).toEqual({ 'story:o/r#1': true })
      const moved = applyDiff(answered, { upsert: [snoozed()], remove: [], health: makeHealth() }, deps({ storage }))
      expect(moved.acks.get('/p:story:o/r#1')).toBe('snoozed')
      expect(moved.awaitingSnooze).toEqual({})
    })
  })
})

describe('selection, project choice, sort, filter', () => {
  const rows = [
    makeRow({ n: 1, over: { project: '/a', title: 'Alpha' } }),
    makeRow({ n: 2, over: { project: '/a', title: 'Beta' } }),
    makeRow({ n: 3, over: { project: '/b', title: 'Gamma' } }),
  ]

  it('toggling a project off narrows the rows, the last project cannot be toggled off, and Clear empties the view', () => {
    const d = deps()
    const all = createPickerState({ rows, health: makeHealth() }, d)
    const onlyA = toggleProjectSelection(all, '/b', d)
    expect(onlyA.mode).toBe('single')
    expect(onlyA.rows.map((r) => r.key)).toEqual(['story:o/r#1', 'story:o/r#2'])
    expect(toggleProjectSelection(onlyA, '/a', d).rows.map((r) => r.key)).toEqual(['story:o/r#1', 'story:o/r#2'])
    expect(clearProjectSelection(onlyA, d).mode).toBe('empty')
  })

  it('filters by fuzzy title and sorts by a header click', () => {
    const d = deps()
    const view = createPickerState({ rows, health: makeHealth() }, d)
    expect(setFilterText(view, 'gma', d).rows.map((r) => r.key)).toEqual(['story:o/r#3'])
    const sorted = toggleSortKey(toggleSortKey(view, 'id', d), 'id', d)
    expect(sorted.sort).toEqual({ key: 'id', dir: 'desc' })
    // Each project block sorts on its own, and blocks keep their order.
    expect(sorted.rows.map((r) => r.key)).toEqual(['story:o/r#2', 'story:o/r#1', 'story:o/r#3'])
  })

  it('holds the error text for the toast', () => {
    const d = deps()
    const view = createPickerState({ rows, health: makeHealth() }, d)
    expect(showErrorMessage(view, 'refused', d).error).toBe('refused')
    expect(showErrorMessage(showErrorMessage(view, 'refused', d), null, d).error).toBeNull()
  })

  it('reconciles the bridge preferences into the selection', () => {
    const shared = memoryStorage()
    const d = deps({ storage: shared, selectionStorage: shared })
    const view = createPickerState({ rows, health: makeHealth() }, d)
    const next = applyPrefs(view, d.storage, d.selectionStorage, { 'picker.projects': JSON.stringify({ all: false, projects: ['/b'] }) }, d)
    expect(next.rows.map((r) => r.key)).toEqual(['story:o/r#3'])
  })

  it('leaves the keys a bridge route owns out of the page storage, so a fresh browser never PUTs them back', () => {
    const puts: string[] = []
    const storage = prefStorage({}, memoryStorage(), (key) => void puts.push(key))
    const d = deps({ storage, selectionStorage: storage })
    const view = createPickerState({ rows, health: makeHealth() }, d)
    applyPrefs(
      view,
      storage,
      storage,
      { 'settings:model-select': '{}', 'settings:auto-match-t3-theme': 'true', 'autostart:repos': '["o/r"]', 'picker.groupBy': 'epic' },
      d,
    )
    expect(puts).toContain('picker.groupBy')
    expect(puts.filter((key) => key.startsWith('settings:') || key === 'autostart:repos')).toEqual([])
  })
})
