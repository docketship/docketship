// docketship#2610 (reqts/self-healing.md, "Visibility"): the hub page header shows how many repairs the hub made in the last 24 h. The count opens a list; each entry shows the invariant, the subject,
// the repair, the record's key (the cause), the reversal and the defect story the invariant filed. The data is the hub's `GET /api/doctor` (`heal.entries`), read once a minute. A page with no hub
// config (a bridge page) shows nothing, because only the hub repairs and records.
import { useCallback, useEffect, useRef, useState } from 'react'
import { browserFetch, browserNow } from '../../adapters/browser.js'
import { bearerHeaders, readHubConfig } from '../hub-reads.js'
import { startVisiblePoll } from '../v2/visible-poll.js'

interface HealListEntry {
  invariant: string
  subject: string
  repair: string
  key: string | null
  reversal: string
  story: string | null
  at: string
}

const POLL_MS = 60_000

/** `https://github.com/o/r/issues/2701` reads as `story #2701`; any other URL reads as `story`. */
export const storyLabel = (url: string): string => {
  const number = /\/issues\/(\d+)/.exec(url)?.[1]
  return number === undefined ? 'story' : `story #${number}`
}

interface HealRead {
  /** The repairs of the last good read; null until one lands. */
  entries: HealListEntry[] | null
  /** The last read failed; `entries` is then the last good value. */
  failed: boolean
  asOf: Date | null
  /** Reads again now. */
  reload: () => void
}

/** The hub's repairs of the last 24 h, read once a minute. On a page with no hub nothing is read, so `entries` stays null and `failed` false. */
export function useHealEntries(): HealRead {
  const [read, setRead] = useState<Omit<HealRead, 'reload'>>({ entries: null, failed: false, asOf: null })
  const live = useRef(false)
  const load = useCallback(async (): Promise<void> => {
    const hub = readHubConfig(document)
    if (hub === null) return
    try {
      const res = await browserFetch(`${hub.url}/api/doctor`, { headers: bearerHeaders(hub) })
      if (!res.ok) throw new Error(`GET /api/doctor answered ${res.status}`)
      const body = (await res.json()) as { heal?: { entries?: HealListEntry[] } }
      const entries = body.heal?.entries
      if (live.current && entries !== undefined) setRead({ entries, failed: false, asOf: new Date(browserNow()) })
    } catch {
      if (live.current) setRead((last) => ({ ...last, failed: true }))
    }
  }, [])
  useEffect(() => {
    live.current = true
    void load()
    const stop = startVisiblePoll(() => void load(), POLL_MS)
    return () => {
      live.current = false
      stop()
    }
  }, [load])
  return { ...read, reload: () => void load() }
}
