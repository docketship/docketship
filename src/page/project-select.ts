/**
 * No zod or node imports here (`src/page/main.ts` bundles this module for
 * the browser, same constraint as `grid.ts` and `../options/order.ts`).
 */

export interface Storage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** The minimal shape `effectiveProjects`/`toggle` filter against: one entry per currently pushed project. */
export interface Known {
  project: string
}


const STORAGE_KEY = 'picker.projects'

/**
 * `all: true` tracks every currently-pushed project, including one that
 * shows up after this was saved. `all: false` is an explicit set: a project
 * that disappears from the push drops out silently (item 3, reqts inline
 * spec); a project that newly appears is not auto-added.
 */
export type Selection = { all: true } | { all: false; projects: ReadonlySet<string> }

export const ALL_SELECTION: Selection = { all: true }

/** Default on first visit (no stored value, or a value that fails to parse): every project. */
export function loadSelection(storage: Storage): Selection {
  const raw = storage.getItem(STORAGE_KEY)
  if (raw === null) return ALL_SELECTION
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return ALL_SELECTION
    const obj = parsed as { all?: unknown; projects?: unknown }
    if (obj.all === true) return ALL_SELECTION
    if (obj.all === false && Array.isArray(obj.projects)) {
      return { all: false, projects: new Set(obj.projects.filter((p): p is string => typeof p === 'string')) }
    }
    return ALL_SELECTION
  } catch {
    return ALL_SELECTION
  }
}

export function saveSelection(storage: Storage, selection: Selection): void {
  const value = selection.all ? { all: true } : { all: false, projects: [...selection.projects] }
  storage.setItem(STORAGE_KEY, JSON.stringify(value))
}

/** The projects actually in view: every known project (`all`), or the explicit set intersected with what's known now. */
export function effectiveProjects(selection: Selection, known: readonly Known[]): string[] {
  if (selection.all) return known.map((p) => p.project)
  return known.filter((p) => selection.projects.has(p.project)).map((p) => p.project)
}

/** Toggling a project off "all" starts from the current full set, minus that one project. */
export function toggle(selection: Selection, project: string, known: readonly Known[]): Selection {
  const current = new Set(effectiveProjects(selection, known))
  if (current.has(project)) current.delete(project)
  else current.add(project)
  if (current.size === known.length) return ALL_SELECTION
  return { all: false, projects: current }
}

export function selectAll(): Selection {
  return ALL_SELECTION
}

export function selectNone(): Selection {
  return { all: false, projects: new Set() }
}


