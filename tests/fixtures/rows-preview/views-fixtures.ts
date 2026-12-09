// The data of the /v2 Rows views harness (`#epic`, `#deps`, `#flow` in `tests/fixtures/rows-preview/preview.tsx`): the mockup's TRACKER epic, its blocker chain and a lifecycle summary shaped like the Board mockup.
import { memoryStorage } from '../../helpers/memory-storage.ts'
import { makeRow } from '../../helpers/page-row.ts'
import type { LifecycleSummary } from '../../../packages/core/src/story-lifecycle.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import type { RowsV2Props } from '../../../src/page/v2/rows-v2.js'

const ref = (n: number): string => `o/r#${n}`
const EPIC = { key: `epic:${ref(4090)}`, title: 'Tracker port and Linear trial', url: 'https://github.com/o/r/issues/4090' }
const UNDER = new Set([4226, 4262, 4011])
const AFTER: Record<number, number> = { 4226: 4091, 4262: 4091, 4249: 4226, 4011: 4262 }
const HOUR = 3_600_000
const DAY = 24 * HOUR

function linked(row: PageRow): PageRow {
  const after = AFTER[row.number]
  return { ...row, ...(UNDER.has(row.number) ? { epic: EPIC } : {}), ...(after === undefined ? {} : { blockedBy: [{ ref: ref(after), state: 'open' as const }] }) }
}

const SUMMARY: LifecycleSummary = {
  stories: 87,
  stageMoves: [],
  topPaths: [],
  slowestPaths: [],
  loops: [],
  flags: [],
  needsYou: { entries: 0, totalMs: 0, byStatus: [], byCause: [] },
  stuck: [
    { subject: 'o/r#1924', stage: 'Needs you', label: 'stalled', reason: 'Journey item repro thread', ageMs: 21 * DAY, limitMs: 3 * DAY },
    { subject: 'o/r#4011', stage: 'Needs you', label: 'stalled', reason: 'Hub spec patterns', ageMs: 9 * DAY, limitMs: 3 * DAY },
    { subject: 'o/r#4249', stage: 'PR & CI', label: 'waiting', reason: 'Bot author allow-list', ageMs: 2 * DAY, limitMs: DAY },
  ],
  board: [
    { stage: 'Shaping', label: 'working', count: 4 },
    { stage: 'Shaping', label: 'waiting', count: 2 },
    { stage: 'Building', label: 'working', count: 3 },
    { stage: 'Building', label: 'queued', count: 1 },
    { stage: 'PR & CI', label: 'waiting', count: 3 },
    { stage: 'Merge', label: 'queued', count: 2 },
    { stage: 'Done', label: 'working', count: 41 },
  ],
  boardStatuses: [
    { stage: 'Needs you', status: 'Answer', count: 24 },
    { stage: 'Needs you', status: 'NeedsReview', count: 7 },
    { stage: 'Held', status: 'Hold', count: 5 },
  ],
}

/** `props` with the epic, blocker links and a lifecycle read added; `mode` also stores the choice the way the page does, so the harness opens on it. */
export function withViews(props: RowsV2Props, mode: 'epic' | 'deps' | 'flow' | null): RowsV2Props {
  const epic = makeRow({ n: 4090, kind: 'epic', over: { title: EPIC.title, epicCode: 'TRACKER', children: [...UNDER].map((n) => ({ ref: ref(n), state: 'open' as const })) } })
  const rows = [...props.initial.rows.map(linked), epic]
  const stored: Record<string, string> = mode === 'epic' ? { 'picker.groupBy': 'epic' } : mode === 'deps' ? { 'picker.groupBy': 'deps' } : mode === 'flow' ? { 'picker.view': 'flow' } : {}
  return {
    ...props,
    initial: { ...props.initial, rows },
    api: { ...props.api, loadRows: async () => ({ rows, health: props.initial.health }) },
    selectionStorage: memoryStorage(stored),
    loadLifecycle: async () => SUMMARY,
  }
}
