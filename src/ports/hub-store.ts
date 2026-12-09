// #2584 phase P1: the hub's store (reqts/hub-event-derive.md, "Storage: SQLite in the hub"). One table per item kind, each item carrying a seq from one
// hub-wide counter, an `edges` table for links, per-consumer cursors and a `leases` table. `src/adapters/hub-store.ts` implements it on `node:sqlite`.
// Nothing in production calls it yet; later phases move the mirror, threads, ledger and derived rows onto it.

import type { CuratorRunStore, LessonStore } from './lesson-store.ts'
import type { MirrorLogStore } from './mirror-log-store.ts'
import type { ScorecardStore } from './scorecard-store.ts'

/** The item kinds. Each is one table. */
export type HubKind = 'issues' | 'prs' | 'threads' | 'ledger' | 'rows'

/** The natural primary key of each kind. */
interface HubIdShapes {
  issues: { repo: string; number: number }
  prs: { repo: string; number: number }
  threads: { machine: string; threadId: string }
  ledger: { id: string }
  rows: { key: string }
}

/** The indexed columns a kind keeps beside its key and `data`. A change to these alone does not take a new seq. */
interface HubMetaShapes {
  issues: Record<never, never>
  prs: Record<never, never>
  threads: Record<never, never>
  ledger: { threadId: string; subject: string; rule: string; status: string }
  /** Epoch milliseconds the row's next timer fires, or null for a row with no timer. */
  rows: { deadlineAt: number | null }
}

export type HubId<K extends HubKind> = HubIdShapes[K]

/** A link from the item that names it (`from`, the item's own key) to another key. `kind` is `closes`, `refs` (docketship#3074: a PR body's `refs #N`), `blocked-by`, `parent`, `stacked-on` or (#2584 P3, a ledger launch record naming its subject) `launched`. */
export interface HubEdge {
  to: string
  kind: string
}

/** What `upsert` takes. `edges`, when present (even empty), replaces the edges this item names, in the same transaction as the item. */
export type HubItem<K extends HubKind> = HubIdShapes[K] & HubMetaShapes[K] & { data: unknown; edges?: readonly HubEdge[] }

/** An item (or its tombstone) with a seq above a cursor. `key` is `hubKey(kind, id)`. A removed item has `deleted: true` and `data: null`. */
interface HubChange {
  key: string
  data: unknown
  seq: number
  deleted: boolean
}

export interface HubChangedPage {
  /** Ascending by seq. */
  items: HubChange[]
  /** The seq of the last item, or the cursor passed in when `items` is empty. Pass it back to read the next page. */
  cursor: number
  /** True when more items with a higher seq exist. */
  more: boolean
}

export interface HubRowDue {
  key: string
  data: unknown
  deadlineAt: number
  seq: number
}

/** Sent to `onCommit` listeners after a transaction that changed an item or an edge commits. */
export interface HubCommit {
  /** The kinds the transaction wrote or removed, in `HubKind` order. */
  kinds: HubKind[]
  /** The hub-wide counter after the commit. */
  maxSeq: number
}

/** The writes a transaction callback can make. */
export interface HubWriter {
  /**
   * Writes each item in this transaction. An item takes a new seq only when its `data` differs from the stored data, compared on canonical JSON
   * (stable key order), or when it was removed. Returns the keys that changed, in input order. A change to a ledger column (thread, subject, rule,
   * status) takes a new seq; a change to `deadlineAt` alone updates it with no new seq.
   */
  upsert<K extends HubKind>(kind: K, items: readonly HubItem<K>[]): string[]
  /** Marks each item removed: it takes a new seq and stays as a tombstone, and the edges it names go. Returns the keys removed (absent or already removed ones are skipped). */
  remove<K extends HubKind>(kind: K, ids: readonly HubId<K>[]): string[]
  /** Sets the edges `fromKey` names to exactly `edges`. */
  replaceEdges(fromKey: string, edges: readonly HubEdge[]): void
}

export interface HubStore extends HubWriter {
  /** docketship#4070: the lessons tables of migration 2. Their writes run in their own transactions, apart from `transaction`, and announce nothing to `onCommit`. */
  lessons: LessonStore
  /** docketship#4072: the settled threads' curator runs and the stored model replies (migration 3). */
  curator: CuratorRunStore
  /** docketship#4095: the scorecard tables of migration 7. */
  scorecard: ScorecardStore
  /** docketship#5591: the mirror's per-repo meta and change log (migration 10). Their writes run in their own transactions, apart from `transaction`, and announce nothing to `onCommit`. */
  mirror: MirrorLogStore
  /** Runs `work` in one write transaction. A throw rolls everything back. `onCommit` listeners fire once, after the commit. A nested store write inside `work` throws; use the writer passed in. */
  transaction<T>(work: (tx: HubWriter) => T): T
  /** The items of `kind` with a seq above `cursor`, ascending, at most `limit` of them. */
  changedSince(kind: HubKind, cursor: number, limit: number): HubChangedPage
  /** #2584 P2: the live (not removed) items of `kind` for one repo, ascending by number. `repo` is compared as given. */
  listRepo(kind: 'issues' | 'prs', repo: string): Array<{ number: number; data: unknown }>
  /** #2584 P3: the live (not removed) threads one machine holds, ascending by thread id. */
  listMachine(machine: string): Array<{ threadId: string; data: unknown }>
  /** #2584 P3: the live ledger records whose id starts with `prefix` (compared as plain text), ascending by id. */
  listLedger(prefix: string): Array<{ id: string; data: unknown }>
  /** docketship#2787: one live (not removed) item of `kind` for one repo, or undefined. A comparison's repair checks its own row with it instead of listing the repo again. */
  repoItem(kind: 'issues' | 'prs', repo: string, number: number): { number: number; data: unknown } | undefined
  /** docketship#2787: one live thread of one machine, or undefined. */
  machineThread(machine: string, threadId: string): { threadId: string; data: unknown } | undefined
  /** docketship#2787: one live ledger record by id, or undefined. */
  ledgerRecord(id: string): { id: string; data: unknown } | undefined
  /** docketship#3339: the edges the item `fromKey` names, in no fixed order; empty for a key that names none. */
  edgesFrom(fromKey: string): HubEdge[]
  /** docketship#3339: every key that names an edge and holds `text` (compared without case) in its own text or in the text of an edge's target, ascending. */
  edgeOwnersMentioning(text: string): string[]
  saveCursor(consumer: string, seq: number): void
  /** A consumer's saved cursor; 0 for a consumer that never saved one. */
  readCursor(consumer: string): number
  /** The keys linked to any of `keys` by an edge of one of `kinds`, in either direction. A key in `keys` is not returned, and each key appears once. */
  dependents(keys: readonly string[], kinds: readonly string[]): string[]
  /** The earliest `rows.deadline_at`, or undefined when no row has a deadline. */
  nextDeadline(): number | undefined
  /** The rows with a deadline at or before `time`, earliest first. */
  rowsDueBy(time: number): HubRowDue[]
  /**
   * Calls `listener` in this process after each committed transaction that changed an item or an edge. A transaction that changed nothing, and a
   * rolled-back one, send nothing. Returns the unsubscribe function.
   */
  onCommit(listener: (commit: HubCommit) => void): () => void
  /** Takes `name` for `holder` until `now + ttlMs` when it is free, expired at `now`, or already `holder`'s (a renewal). Returns whether the holder has it. */
  takeLease(name: string, holder: string, ttlMs: number, now: number): boolean
  /** Frees `name` when `holder` holds it. Returns whether it was freed. */
  releaseLease(name: string, holder: string): boolean
  close(): void
}

export interface OpenHubStoreOptions {
  /** The database file (its directory is created), or `:memory:`. */
  path: string
  /** docketship#3339: opens the file read-only and skips the schema check, so a command can count a live hub's items with no write. Writes through a read-only store throw. Default false. */
  readOnly?: boolean
  /** Called when an `onCommit` listener throws. The write has committed and the other listeners still run. Default: `console.error`. */
  onListenerError?: (error: unknown) => void
  /** docketship#3146: pool the short strings of every row `listRepo`, `listMachine`, `listLedger`, `repoItem`, `machineThread` and `ledgerRecord` hand out, so equal ids are one heap string across rows. Default true. */
  internStrings?: boolean
}

/** The string key edges and `HubChange.key` use for an item. Issues and PRs share one `repo#number` space, as GitHub numbers them. */
export function hubKey(id: HubId<HubKind>): string {
  if ('repo' in id) return `${id.repo}#${id.number}`
  if ('machine' in id) return `${id.machine}/${id.threadId}`
  if ('key' in id) return id.key
  return id.id
}
