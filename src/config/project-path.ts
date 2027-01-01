// Project path helpers shared by the bridge's routes, config readers and page: they used to live in the options schema.

/** One project's row counts for the page header and `GET /api/repos/projects`. */
export interface ProjectSummary {
  project: string
  label: string
  ready: number
  total: number
}

/** A project path without trailing slashes; `/` stays `/`. */
export function normalizeProject(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}
