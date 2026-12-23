import { useCallback, useEffect, useState, type JSX } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { AttentionRow } from '../../core/attention.js'
import { reviewSummary } from '../../core/status-review-summary.js'
import { loadAttention as loadAttentionRows, loadLiveBuild } from '../attention-api.js'
import { errorText } from '../error-text.js'
import type { HubStatusReviewView } from '../hub-setup-types.js'
import type { Storage } from '../project-select.js'
import type { SettingsApi } from '../settings-types.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { FRAME, MoreLinks, st, StatusLine, useHiddenNeeds, useV2Theme, V2Frame } from './frame.js'
import { useCachedRead } from './read-cache.js'
import { ReadFail } from './settings-v2-autostart.js'
import { Skeleton } from './skeleton.js'

// `/nightly`: what each nightly review did, newest first, in plain words with a link to every thread's story and every story it filed. The page is read-only: the review repairs, files a story, or raises a
// question in Needs you, so nothing here is pressed or dismissed.

export interface NightlyV2Props {
  api: Pick<SettingsApi, 'statusReview'>
  /** The repos the header's filter lists. Default: none. */
  repos?: () => Promise<string[]>
  storage?: Storage
  now?: () => Date
  /** IANA zone the instants print in. Default: the viewer's. */
  timeZone?: string
  loadBuild?: () => Promise<string | null>
  loadAttention?: () => Promise<AttentionRow[]>
}

/** A report arrives once a day, so an open page reads again every ten minutes. */
const POLL_MS = 10 * 60_000

const browserClock = (): Date => new Date(browserNow())

/** The next instant the review runs at, from its UTC `HH:MM`. */
function nextRun(time: string, now: Date): Date {
  const [hour = 9, minute = 0] = time.split(':').map(Number)
  const at = new Date(now)
  at.setUTCHours(hour, minute, 0, 0)
  return at > now ? at : new Date(at.getTime() + 24 * 60 * 60_000)
}

export function NightlyV2({ api, repos, storage, now = browserClock, timeZone, loadBuild = loadLiveBuild, loadAttention = loadAttentionRows }: NightlyV2Props): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const hiddenNeeds = useHiddenNeeds(loadAttention, repoFilter.includes)
  const [knownRepos, setKnownRepos] = useState<string[]>([])
  useEffect(() => {
    if (repos === undefined) return undefined
    let live = true
    void repos().then((list) => live && setKnownRepos(list), () => undefined)
    return () => {
      live = false
    }
  }, [repos])
  const read = useCachedRead<HubStatusReviewView>('nightly', useCallback(() => api.statusReview(), [api]), { pollMs: POLL_MS })
  const view = read.data
  const zone = timeZone === undefined ? {} : { timeZone }
  const day = (iso: string): string => new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', ...zone }).format(new Date(iso))
  const clock = (at: Date): string => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', ...zone }).format(at)
  return (
    <V2Frame active="nightly" variant="sub" choice={choice} onPick={pick} knownRepos={knownRepos} repoFilter={repoFilter} hiddenNeeds={hiddenNeeds} loadBuild={loadBuild} moreMenu={<MoreLinks active="nightly" />}>
      <StatusLine state={view === null ? 'LOADING' : view.enabled ? 'ON' : 'OFF'} red={false} lead="NIGHTLY REVIEW">
        {view === null ? null : view.enabled ? `Next one at ${clock(nextRun(view.time, now()))}` : <a href="/settings#status-review">Turn it on in Settings</a>}
      </StatusLine>
      <ReadFail error={read.failed ? errorText(read.error) : null} what="the nightly review" retry={() => void read.reload()} />
      {view === null && !read.failed ? <div style={st(`${FRAME} padding: 22px 26px`)}><Skeleton label="nightly reviews" rows={4} rowHeight={20} gap={14} /></div> : null}
      {view !== null && view.reports.length === 0 ? <p style={st('margin: 0; color: var(--v2-muted)')}>{view.enabled ? 'No review has run yet.' : 'The nightly review is off.'}</p> : null}
      <div style={st('display: flex; flex-direction: column; gap: 16px')}>
        {(view?.reports ?? []).map((report) => (
          <section key={report.dueAt} data-report={report.dueAt} aria-label={day(report.dueAt)} style={st(`${FRAME} padding: 22px 26px`)}>
            <h2 style={st('margin: 0 0 10px; font-size: 16px; line-height: 22px; font-weight: 600')}>{day(report.dueAt)}</h2>
            {report.kind === 'skipped' ? <p style={st('margin: 0')}>{`The review could not run: ${report.error}`}</p> : (
              <ul style={st('list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px')}>
                {reviewSummary(report).map((line) => (
                  <li key={line.text}>
                    <div>{line.text}</div>
                    {line.links.length === 0 ? null : (
                      <div style={st('display: flex; flex-wrap: wrap; gap: 2px 14px; font-size: 12px; color: var(--v2-muted)')}>
                        {line.links.map((link) => <a key={link.url} href={link.url} target="_blank" rel="noreferrer" style={st('color: inherit; text-decoration: underline; text-underline-offset: 3px')}>{link.label}</a>)}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
    </V2Frame>
  )
}
