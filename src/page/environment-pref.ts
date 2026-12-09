import type { Storage } from './project-select.js'

/**
 * ENV-4 (#744): the Start dropdown's environment choice, saved per repo. No zod or node imports here (same constraint as
 * `provider-pref.ts`: `src/page/main.tsx` bundles this module for the browser).
 */

/** One entry of `GET /api/limits/providers`'s `environments`: the bridge's own environment first (id `local`), then each configured remote. */
export interface EnvironmentOption {
  id: string
  label: string
}

/** The id of the bridge's own environment; a Start with no choice, or a choice that no longer exists, runs here. */
const LOCAL_ENVIRONMENT_ID = 'local'

/** The pref key holding the last environment chosen for `repo` (`owner/repo`); the bridge keeps it in `prefs.json`. */
const startEnvironmentKey = (repo: string): string => `startEnvironment:${repo}`

/** The id of the "Auto" choice: the bridge runs the Start on the least busy environment. Listed first once the bridge has two environments. */
const AUTO_ENVIRONMENT_ID = 'auto'

/** The saved environment for `repo` if it is still listed, else `auto` when listed, else `local`. */
export function loadStartEnvironment(storage: Storage, repo: string, options: readonly EnvironmentOption[]): string {
  const raw = storage.getItem(startEnvironmentKey(repo))
  if (raw !== null && options.some((o) => o.id === raw)) return raw
  return options.some((o) => o.id === AUTO_ENVIRONMENT_ID) ? AUTO_ENVIRONMENT_ID : LOCAL_ENVIRONMENT_ID
}

export function saveStartEnvironment(storage: Storage, repo: string, environmentId: string): void {
  storage.setItem(startEnvironmentKey(repo), environmentId)
}

/** What a row's Start dropdown reads and calls; `usePickerPage` builds it only when the bridge lists two or more environments. */
export interface StartEnvironments {
  options: readonly EnvironmentOption[]
  /** The environment a Start on a row of `repo` runs on. */
  choiceFor(repo: string): string
  /** Saves `environmentId` as the last choice for `repo`. */
  choose(repo: string, environmentId: string): void
}
