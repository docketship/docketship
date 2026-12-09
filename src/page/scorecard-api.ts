import { browserFetch } from '../adapters/browser.js'
import type { ScorecardDay, ScorecardEvent } from '../core/scorecard.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'
import type { RecurringView } from './recurring-card.js'

/** `GET <path>?...` from the hub the page shell names, or from the page's own origin when the shell names none. Throws when the hub does not answer ok. */
async function readHub<T>(path: string, query: string): Promise<T> {
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch(`${path}?${query}`) : await browserFetch(`${hub.url}${path}?${query}`, { headers: bearerHeaders(hub) })
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`)
  return (await res.json()) as T
}

const readScorecard = (query: string): Promise<{ rows: ScorecardDay[]; events?: ScorecardEvent[] }> => readHub('/api/scorecard', query)

/** docketship#4092: one repo's `recurring:` entries, for the Recurring card of its page. */
export const loadRecurring = (repo: string): Promise<RecurringView> => readHub('/api/recurring', `repo=${encodeURIComponent(repo)}`)

/** docketship#4097: today and the 14 days before it, for every repo. */
export async function loadScorecard(): Promise<ScorecardDay[]> {
  return (await readScorecard('days=15')).rows
}

/** docketship#4098: today and the 14 days before it for one repo, with the events behind each day. The drill-down draws the last 14 days of them and takes its normal from the 14 before today, as the home card does. */
export async function loadScorecardDrill(repo: string): Promise<{ rows: ScorecardDay[]; events: ScorecardEvent[] }> {
  const body = await readScorecard(`repo=${encodeURIComponent(repo)}&days=15&events=true`)
  return { rows: body.rows, events: body.events ?? [] }
}
