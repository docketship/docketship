import { COLUMNS, type Column, type ColumnOrder } from './layout.js'
import type { Storage } from './project-select.js'

/**
 * No zod or node imports here (same constraint as `view-pref.ts`: `src/page/main.tsx` bundles this module for the browser).
 *
 * A viewer's column order (docketship#2919). `dot` stays first and `menu` last (the row menu "shown at every width" and the tree-line
 * centred on the dot column both depend on it), so only the seven columns between them move.
 */
export const COLUMN_ORDER_KEY = 'picker.columnOrder'

const PINNED_FIRST: Column = 'dot'
const PINNED_LAST: Column = 'menu'

/** True for a column the viewer can drag. */
function isMovable(column: Column): boolean {
  return column !== PINNED_FIRST && column !== PINNED_LAST
}

const MOVABLE = COLUMNS.filter(isMovable)

function isColumn(value: unknown): value is Column {
  return typeof value === 'string' && (COLUMNS as readonly string[]).includes(value)
}

/**
 * Any saved value as a full valid order: unknown and repeated names drop, each missing column returns in default position
 * order after the ones the viewer placed, and `dot` and `menu` keep their ends.
 */
export function normalizeOrder(raw: unknown): Column[] {
  const placed: Column[] = []
  if (Array.isArray(raw)) {
    for (const item of raw as unknown[]) if (isColumn(item) && isMovable(item) && !placed.includes(item)) placed.push(item)
  }
  const rest = MOVABLE.filter((c) => !placed.includes(c))
  return [PINNED_FIRST, ...placed, ...rest, PINNED_LAST]
}

export function isDefaultOrder(order: ColumnOrder): boolean {
  return order.length === COLUMNS.length && order.every((c, i) => c === COLUMNS[i])
}


/** The saved order; a blank, unparseable or partial value reads as the default for every column it does not place. */
export function loadColumnOrder(storage: Storage): Column[] {
  const raw = storage.getItem(COLUMN_ORDER_KEY)
  if (raw === null || raw === '') return [...COLUMNS]
  try {
    return normalizeOrder(JSON.parse(raw) as unknown)
  } catch {
    return [...COLUMNS]
  }
}

/** The default order saves as a blank value, which clears the viewer's saved order. */
export function saveColumnOrder(storage: Storage, order: ColumnOrder): void {
  storage.setItem(COLUMN_ORDER_KEY, isDefaultOrder(order) ? '' : JSON.stringify(order))
}
