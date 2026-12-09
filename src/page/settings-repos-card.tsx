import { formatAge } from './rows-model.js'



/** How often the card re-reads `/api/sync`: the lease renew interval. */
export const SYNC_POLL_MS = 10_000

/** #905: one switch per registry repo. A repo that is off costs the bridge no GitHub call, has no rows and starts no thread; a thread already running in it is left alone. */
/** `never`, `just now`, or `5m ago`: `formatAge` already says `just now` for a read under a minute old, so that one takes no `ago`. */
export function readAge(at: string | null, nowIso: string): string {
  if (at === null) return 'never'
  const age = formatAge(at, nowIso)
  return age === 'just now' ? age : `${age} ago`
}


