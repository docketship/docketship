import { z } from 'zod'
import { JsonMapStore } from './json-map-store.js'

/**
 * INBOX-7 (#26): the PR rows the owner marked reviewed, each with the head sha he reviewed. A hold other than the
 * `needs-review` label (a `merge_hold` match, risk `some`, no CI) cannot be cleared on GitHub, so Mark reviewed
 * records the PR here. A new commit changes the head sha and voids the record. Both this and
 * `prefs-store.ts`'s `PrefsStore` keep their file through `JsonMapStore`.
 */
export class ReviewedStore {
  private readonly entries: JsonMapStore<string | { sha: string; at: string }>

  constructor(path: string, warn: (message: string) => void = () => undefined) {
    this.entries = new JsonMapStore(path, z.union([z.string(), z.object({ sha: z.string(), at: z.string() })]), warn)
  }

  get(key: string): string | undefined {
    return this.entry(key)?.sha
  }

  /** #2230: the mark with its time; `at` is null for a mark the old file format wrote, which carried none. */
  entry(key: string): { sha: string; at: string | null } | undefined {
    const value = this.entries.get(key)
    if (value === undefined) return undefined
    return typeof value === 'string' ? { sha: value, at: null } : value
  }

  /** True when `key` (a PR row id) was marked reviewed at `headSha`. */
  has(key: string, headSha: string): boolean {
    return this.get(key) === headSha
  }

  mark(key: string, headSha: string): void {
    this.entries.set(key, headSha)
  }

  /** #2230: a mark with the time it was made, so a reader that also holds the shared `reviewed` set can keep the newer one. */
  markAt(key: string, headSha: string, at: string): void {
    this.entries.set(key, { sha: headSha, at })
  }

  /** #202: drops every record whose PR row id is not in `liveKeys`, and rewrites the file only when one was dropped. */
  prune(liveKeys: ReadonlySet<string>): void {
    this.entries.retain((key) => liveKeys.has(key))
  }
}
