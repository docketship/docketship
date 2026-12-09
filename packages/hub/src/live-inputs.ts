// #2644: two inputs of the rows stamp have no write point of their own: the viewer (`rows.viewer`) and the epic prefixes (`rows.epicPrefixes`, which move with a repo's develop commit).
// The hub reads both on a tick it already runs (the shared-ledger refresh) and wakes the live feed when what it read differs from the read before. It adds no timer: the viewer reader
// holds its answer for its own TTL, and the prefix reader answers from a ref lookup, so a check costs no `gh` call and no git process.
import type { Viewer } from '../../../src/core/addressee.js'

export interface LiveInputsDeps {
  /** `rows.viewer`: who is looking, or null when unresolved. */
  viewer?: (() => Promise<Viewer | null> | Viewer | null) | undefined
  /** `rows.epicPrefixes`: epic issue number to ladder prefix for a repo, or undefined when unknown. */
  epicPrefixes?: ((repo: string) => ReadonlyMap<number, string> | undefined) | undefined
  /** The repos the rows stamp reads prefixes for (`github.repos()`). */
  repos: () => Iterable<string>
  /** Wakes the live feed. */
  wake: () => void
  onError: (error: unknown) => void
}

export interface LiveInputsWatch {
  /** Reads both inputs; wakes the feed when either differs from the last read. The first read is the baseline and wakes nothing. A read that throws leaves the baseline as it was. */
  check(): Promise<void>
}

export const createLiveInputsWatch = (deps: LiveInputsDeps): LiveInputsWatch => {
  let last: string | undefined
  const read = async (): Promise<string> => {
    const viewer = (await deps.viewer?.()) ?? null
    const prefixes = deps.epicPrefixes === undefined ? [] : [...deps.repos()].sort().map((repo) => [repo, [...(deps.epicPrefixes?.(repo) ?? [])]])
    return JSON.stringify([viewer, prefixes])
  }
  return {
    async check() {
      if (deps.viewer === undefined && deps.epicPrefixes === undefined) return
      let seen: string
      try {
        seen = await read()
      } catch (error) {
        deps.onError(error)
        return
      }
      const moved = last !== undefined && seen !== last
      last = seen
      if (moved) deps.wake()
    },
  }
}
