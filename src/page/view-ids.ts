// VIEWS-1 (reqts/views.md): the built-in view ids. No imports, so the bridge can validate a saved view (`src/config/saved-view.ts`)
// without loading the page modules `rows-model.ts` needs.

export type ViewId = 'needs-me' | 'everything' | 'prs' | 'fires' | 'stale' | 'one-epic' | 'flow'

const VIEW_IDS: readonly ViewId[] = ['needs-me', 'everything', 'prs', 'fires', 'stale', 'one-epic', 'flow']


export function isViewId(value: string | null): value is ViewId {
  return VIEW_IDS.some((id) => id === value)
}
