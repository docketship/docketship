// docketship#3075: `/rows?need=<kind>&repo=<owner/repo>` opens the All rows table narrowed to one kind of need and one repo, so each count on the home is a deep link.
// The page filters the rows it already loads; the hub's rows API is unchanged.
import type { Need } from '../core/model.js'
import { NAMED_NEEDS } from '../core/needs-board.js'
import type { PageRow } from '../core/page-rows-types.js'

/** The `need` values a URL names. `check` is the home's "to check" count: rows that wait on a close or a verify. */
const URL_NEEDS: Readonly<Record<string, readonly Need[]>> = {
  answer: ['answer'],
  review: ['review'],
  approve: ['approve'],
  check: ['close', 'verify'],
}

/** docketship#4298: `other` is the home's counts-line kind for a row whose need is none of the four above and not `fix` (a merge row, for one). */
const OTHER = 'other'

export interface RowUrlFilter {
  need?: keyof typeof URL_NEEDS | typeof OTHER
  repo?: string
}

/** Reads `need` and `repo` from a query string; null when neither names anything. A `need` that is not one of answer, review, approve, check and other is ignored. */
export function parseRowUrlFilter(search: string): RowUrlFilter | null {
  const params = new URLSearchParams(search)
  const need = params.get('need')?.toLowerCase() ?? ''
  const repo = params.get('repo')?.trim() ?? ''
  const filter: RowUrlFilter = {
    ...(Object.hasOwn(URL_NEEDS, need) || need === OTHER ? { need } : {}),
    ...(repo === '' ? {} : { repo }),
  }
  return filter.need === undefined && filter.repo === undefined ? null : filter
}

/** True when `row` has one of the filter's needs and sits in its repo; a field the filter leaves out matches every row. */
export function rowMatchesUrlFilter(row: PageRow, filter: RowUrlFilter): boolean {
  if (filter.need !== undefined) {
    const need = row.presentation.need
    if (need === undefined) return false
    if (filter.need === OTHER ? need === 'fix' || NAMED_NEEDS.includes(need) : !(URL_NEEDS[filter.need] ?? []).includes(need)) return false
  }
  return filter.repo === undefined || row.repo.toLowerCase() === filter.repo.toLowerCase()
}

