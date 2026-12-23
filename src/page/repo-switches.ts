import { useEffect, useSyncExternalStore } from 'react'
import { errorText } from './error-text.js'
import { pageHubConfig } from './api.js'
import type { RepoFilter } from './repo-filter.js'
import { settingsApi } from './settings-api.js'
import type { RepoSwitch } from './settings-types.js'
import { markReadsStale } from './v2/read-cache.js'

// Which repos docketship works in, as the hub keeps them (`GET /api/repo-settings`): the header's REPOS menu and the Settings card flip the same switch. Before 2026-12-23 the menu only hid a repo in one
// browser, so a repo the owner had unticked there kept being read, started and reviewed. One module store, so every page and the menu show the same list.

export interface RepoSwitchState {
  /** Every repo the hub serves; null until the first read answers. */
  list: readonly RepoSwitch[] | null
  /** The repos (lowercase) whose press the hub has not answered. */
  saving: ReadonlySet<string>
  /** Why the last press did not go through. */
  error: string | null
}

const POLL_MS = 60_000
const EMPTY: RepoSwitchState = { list: null, saving: new Set(), error: null }

let state = EMPTY
const listeners = new Set<() => void>()
const set = (next: Partial<RepoSwitchState>): void => {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Replaces the held list: an answer of the hub, or a test's. `null` forgets everything. */
export function holdRepoSwitches(list: readonly RepoSwitch[] | null): void {
  set(list === null ? EMPTY : { list })
}

/** A failed read keeps the held list; the next poll tries again. */
async function readSwitches(): Promise<void> {
  const list = await settingsApi.repos().catch(() => null)
  if (list !== null && state.saving.size === 0) set({ list })
}

/** Presses run one after the other: each answer holds the whole list, and answers arriving out of order would undo the earlier press. */
let queue: Promise<void> = Promise.resolve()

/** Turns a repo on or off on the hub. The menu shows the new state once the hub has answered; a failure keeps the old one and says why. */
export function switchRepo(repo: string, enabled: boolean): Promise<void> {
  const key = repo.toLowerCase()
  set({ saving: new Set([...state.saving, key]), error: null })
  const without = (): ReadonlySet<string> => new Set([...state.saving].filter((r) => r !== key))
  queue = queue.then(async () => {
    try {
      const list = await settingsApi.setRepoEnabled(repo, enabled)
      set({ list, saving: without() })
      // The repo's rows leave (or return) with the next read of each page.
      markReadsStale()
    } catch (error) {
      set({ saving: without(), error: `${repo} was not turned ${enabled ? 'on' : 'off'}: ${errorText(error)}` })
    }
  })
  return queue
}

export function useRepoSwitches(): RepoSwitchState {
  const held = useSyncExternalStore(subscribe, () => state)
  useEffect(() => {
    if (pageHubConfig() === null) return undefined
    void readSwitches()
    const timer = setInterval(() => void readSwitches(), POLL_MS)
    return () => clearInterval(timer)
  }, [])
  return held
}

/** The repos a page shows: the ones that are on. A page holding rows of a repo just turned off drops them at once. */
export function filterOfSwitches(list: readonly RepoSwitch[] | null): RepoFilter {
  if (list === null || list.every((r) => r.enabled)) return { all: true }
  return { all: false, repos: new Set(list.filter((r) => r.enabled).map((r) => r.repo.toLowerCase())) }
}
