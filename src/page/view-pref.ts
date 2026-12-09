import type { Storage } from './project-select.js'
import { isViewId, type ViewId } from './view-ids.js'

/**
 * No zod or node imports here (same constraint as `grid.ts`/`project-select.ts`:
 * `src/page/main.ts` bundles this module for the browser).
 */

/** The single-project view's grouping (PICKER-8): status sections, epic headers with their stories under them, or the dependency graph (`dag-view.tsx`). */
export type GroupBy = 'state' | 'epic' | 'deps'

const STORAGE_KEY = 'picker.groupBy'

export function loadGroupBy(storage: Storage): GroupBy {
  const stored = storage.getItem(STORAGE_KEY)
  return stored === 'epic' || stored === 'deps' ? stored : 'state'
}

export function saveGroupBy(storage: Storage, value: GroupBy): void {
  storage.setItem(STORAGE_KEY, value)
}

const VIEW_KEY = 'picker.view'
const VIEW_EPIC_KEY = 'picker.viewEpic'

/** VIEWS-1: the saved view; an absent or unknown value is `null`, the Default layout. */
export function loadView(storage: Storage): ViewId | null {
  const raw = storage.getItem(VIEW_KEY)
  return isViewId(raw) ? raw : null
}

export function saveView(storage: Storage, value: ViewId | null): void {
  storage.setItem(VIEW_KEY, value ?? '')
}

/** VIEWS-1: the epic key One epic shows; blank is `null`. */
export function loadViewEpic(storage: Storage): string | null {
  const raw = storage.getItem(VIEW_EPIC_KEY)
  return raw === null || raw === '' ? null : raw
}

export function saveViewEpic(storage: Storage, value: string | null): void {
  storage.setItem(VIEW_EPIC_KEY, value ?? '')
}

const ROW_LOG_KEY = 'picker.rowLog'

/** #413: whether an expanded row shows its status log; off unless the stored value is `'true'`. */
export function loadRowLog(storage: Storage): boolean {
  return storage.getItem(ROW_LOG_KEY) === 'true'
}

export function saveRowLog(storage: Storage, value: boolean): void {
  storage.setItem(ROW_LOG_KEY, value ? 'true' : 'false')
}
