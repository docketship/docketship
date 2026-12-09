import type { PageRow } from '../core/page-rows-types.js'

/** What a summary reads of a row: its project, its filing date and its section. A `PageRow` has all three (docketship#1877). */
type SummaryRow = Pick<PageRow, 'project' | 'filedAt'> & { presentation: Pick<PageRow['presentation'], 'section'> }

// Imported by `src/app/page-routes.ts`, so it must not import `rows-model.ts`: that edge made a one-line edit to `rows-model.ts` select every test that loads the server (#796).

export const projectLabel = (path: string): string => path.replace(/\/+$/, '').split('/').at(-1) || path || '/'

export const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export const filedKey = (row: Pick<PageRow, 'filedAt'>): string => row.filedAt ?? '9999'

export interface ProjectSummary {
  project: string
  label: string
  /** Rows in the ready section (a snoozed row sits in snoozed). */
  ready: number
  /** Rows not in the done section. */
  total: number
}

/** The label of a row whose repo no registry project tracks (`PageRow.project` is `''`). */
export const NO_PROJECT_LABEL = 'No project'

/** One summary per project in `rows`, ordered by the oldest ready row; a project with none ready sorts last, then by path. */
export function projectSummaries(rows: readonly SummaryRow[]): ProjectSummary[] {
  const projects = new Map<string, SummaryRow[]>()
  for (const row of rows) projects.set(row.project, [...(projects.get(row.project) ?? []), row])
  return [...projects]
    .map(([project, members]) => {
      const ready = members.filter((r) => r.presentation.section === 'ready')
      const oldestReady = ready.map(filedKey).sort()[0] ?? '9999'
      return {
        project,
        label: project === '' ? NO_PROJECT_LABEL : projectLabel(project),
        ready: ready.length,
        total: members.filter((r) => r.presentation.section !== 'done').length,
        oldestReady,
      }
    })
    .sort((a, b) => (a.oldestReady === b.oldestReady ? byKey(a.project, b.project) : a.oldestReady < b.oldestReady ? -1 : 1))
    .map(({ oldestReady: _oldestReady, ...summary }) => summary)
}
