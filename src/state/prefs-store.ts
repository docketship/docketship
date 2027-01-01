import { z } from 'zod'
import { JsonMapStore } from './json-map-store.js'

/** #905: the key holding the repos Settings turned off, a JSON array of lowercase `owner/repo` names. */
export const DISABLED_REPOS_KEY = 'repos:disabled'
const RepoListSchema = z.array(z.string())

export { AUTOSTART_REPOS_KEY } from '../util/pref-keys.js'

/** docketship autostart-allowlist: the list a stored `autostart:repos` value holds; null when the key is unset (policy alone then decides). A malformed value reads as an empty list, so a bad write starts nothing. */
export function parseAutostartRepos(value: string | undefined): string[] | null {
  if (value === undefined) return null
  try {
    return RepoListSchema.parse(JSON.parse(value)).map((repo) => repo.toLowerCase())
  } catch {
    return []
  }
}

/** The bridge's picker preferences: a flat string map plus the repo toggle. `PrefsStore` keeps them in a file; the shared state store keeps them as `{ value }` records of the `prefs` set (src/state/shared-prefs.ts). */
export interface Prefs {
  all(): Record<string, string>
  /** Resolves (a file store returns nothing) once the value is saved; a shared store rejects when its write fails, after it restored the old local value. */
  set(key: string, value: string): void | Promise<void>
  delete(key: string): void
  /** #905: the repos Settings turned off, lowercase and sorted; a missing or malformed value reads as none. */
  disabledRepos(): string[]
  isRepoEnabled(repo: string): boolean
  /** #905: turns `repo` on or off for the bridge's GitHub reads, derive and autostart; a repeat of the stored state changes nothing. */
  setRepoEnabled(repo: string, enabled: boolean): void | Promise<void>
}

/** #905: the repos a stored `repos:disabled` value names; a missing or malformed value reads as none. */
export function parseDisabledRepos(value: string | undefined): string[] {
  try {
    return RepoListSchema.parse(JSON.parse(value ?? '[]'))
  } catch {
    return []
  }
}

/** #905: the `repos:disabled` value after `repo` is turned on or off, given the value stored now. */
export function nextDisabledValue(current: string | undefined, repo: string, enabled: boolean): string {
  const name = repo.toLowerCase()
  const others = parseDisabledRepos(current).filter((disabled) => disabled !== name)
  return JSON.stringify(enabled ? others : [...others, name].sort())
}

/**
 * PICKER-54: a flat string map persisted to a bridge-side JSON file through `JsonMapStore`. Backs
 * `GET /api/me/prefs`/`PUT /api/me/prefs/:key` so picker preferences survive a
 * switch between the bridge's loopback and tailnet hostnames, which
 * per-origin `localStorage` cannot.
 */
export class PrefsStore implements Prefs {
  private readonly entries: JsonMapStore<string>

  constructor(path: string, warn: (message: string) => void = () => undefined) {
    this.entries = new JsonMapStore(path, z.string(), warn)
    // #896: the page cache lives in the browser's localStorage; an old build stored megabytes of it here.
    this.entries.delete('picker:cache')
  }

  all(): Record<string, string> {
    return this.entries.all()
  }

  set(key: string, value: string): void {
    // #896: a tab still running an old build sends its row cache; drop it rather than store it.
    if (key === 'picker:cache') return
    this.entries.set(key, value)
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  disabledRepos(): string[] {
    return parseDisabledRepos(this.entries.get(DISABLED_REPOS_KEY))
  }

  isRepoEnabled(repo: string): boolean {
    return !this.disabledRepos().includes(repo.toLowerCase())
  }

  setRepoEnabled(repo: string, enabled: boolean): void {
    this.set(DISABLED_REPOS_KEY, nextDisabledValue(this.entries.get(DISABLED_REPOS_KEY), repo, enabled))
  }
}
