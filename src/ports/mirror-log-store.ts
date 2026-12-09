// docketship#5591: the mirror's per-repo meta and its change log, in the hub store. `src/adapters/mirror-log-store.ts` implements it over `hub.sqlite`; the hub's `MirrorStore` (packages/hub/src/hub-mirror-store.ts)
// is its only caller. Values are opaque JSON here; the `MirrorStore` guards them into `MirrorMeta` and `MirrorChange`. Writes run in their own transactions and announce nothing to `onCommit`.

export interface MirrorLogStore {
  /** The meta saved for `repo` (compared without case), or undefined when none was saved. */
  meta(repo: string): unknown
  /** Replaces the meta of `repo` (compared without case). */
  putMeta(repo: string, meta: unknown): void
  /** Appends one change and returns its cursor (a number above every earlier one). Keeps about the newest `maxLen` changes. */
  appendChange(change: unknown, maxLen: number): number
  /** The changes with a cursor above `cursor`, ascending, at most `count` of them (all when `count` is omitted). Cursor 0 reads from the first retained change. */
  changesAfter(cursor: number, count?: number): Array<{ cursor: number; change: unknown }>
}
