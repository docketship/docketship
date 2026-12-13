import type { AttentionRow } from '../../core/attention.js'
import { ACTION_OPS, type ActionOp, type Decision } from '../../core/model.js'
import type { NeedsBucket } from '../../core/needs-matrix.js'
import { needsMatrixOf } from '../../core/needs-board.js'
import { needsCounts } from '../../core/needs-counts.js'
import { linkedRows } from '../../core/needs-links.js'

// docketship#5082 (reqts/v2-subpages.md, Needs): the numbers the /v2 Needs page draws from the review queue. Pure; no React.

export interface QueueItem { row: AttentionRow; bucket: NeedsBucket; held: number; bucketReason: string }

const DAY_MS = 86_400_000

/** docketship#5473: the sources an Evidence fold can draw on, named only when the card holds them: a review (a Review choice or action), CI results, the diff's size, and a live thread. */
export function evidenceSources(d: Decision | null, row: AttentionRow, rowOps: readonly ActionOp[]): string[] {
  const tags: string[] = []
  if (rowOps.includes('review') || d?.options.some((o) => o.op === 'review') === true) tags.push('REVIEW')
  if (d?.facts?.ci !== undefined) tags.push('CHECKS')
  if (d?.facts?.size !== undefined) tags.push('DIFF')
  if (row.threadUrl !== null && row.threadUrl !== undefined) tags.push('THREAD')
  return tags
}

/** How many days old a row is, from its last update or its filing; null when it carries neither. */
export function ageDays(row: AttentionRow, nowMs: number): number | null {
  const at = Date.parse(row.updatedAt ?? row.filedAt ?? '')
  return Number.isFinite(at) ? (nowMs - at) / DAY_MS : null
}

export interface NeedsStatus {
  /** Do now cards the owner holds: the same set Home's Needs panel counts as DO NOW. `fix` cards (automation's) are left out. */
  doNow: number
  /** `fix` cards in the queue: red PRs and red environments the hub already runs a Fix on. The queue shows them last; no other count here includes them. */
  fixes: number
  /** Cards the owner can act on (every bucket but Not yours) that are 7 days old or older. */
  overWeek: number
  notYours: number
}

/** The status line's numbers, read from the selector Home uses (`needsCounts`, docketship#5469). */
export function needsStatus(queue: readonly QueueItem[], nowMs: number): NeedsStatus {
  const { doNow, fixes, overWeek, notYours } = needsCounts(queue, nowMs)
  return { doNow, fixes, overWeek, notYours }
}

/** The card's place within its own bucket's tab ("7 of 42"). */
export function positionInBucket(queue: readonly QueueItem[], at: number): { pos: number; of: number } {
  const bucket = queue[at]?.bucket
  const same = queue.filter((q) => q.bucket === bucket)
  return { pos: queue[at] === undefined ? 0 : same.indexOf(queue[at]) + 1, of: same.length }
}

/** The cards after the shown one in the same bucket, as queue indexes (at most `limit`), and how many more follow. */
export function nextInBucket(queue: readonly QueueItem[], at: number, limit: number): { indexes: number[]; more: number } {
  const bucket = queue[at]?.bucket
  const after = queue.flatMap((q, i) => (i > at && q.bucket === bucket ? [i] : []))
  return { indexes: after.slice(0, limit), more: Math.max(0, after.length - limit) }
}

/** The part of a row key a note names: `#2594` from `pr:acme/app#2594`; the whole key when it has no `#`. */
export const keyTail = (key: string): string => { const i = key.lastIndexOf('#'); return i < 0 ? key : key.slice(i) }

/** The number in a key such as `pr:acme/app#2594`; null when the key has none. */
export const keyNumber = (key: string | undefined): string | null => (key === undefined ? null : /#(\d+)$/.exec(key)?.[1] ?? null)

/** The issue a Flag press filed, from the hub's answer (the issue sits in `result.flaggedIssue`, or at the top of a bare answer); null when the answer names none. */
export function flaggedIssueOf(answer: unknown): { number: number; url: string } | null {
  if (typeof answer !== 'object' || answer === null) return null
  const body: unknown = 'result' in answer ? answer.result : answer
  if (typeof body !== 'object' || body === null || !('flaggedIssue' in body)) return null
  const issue: unknown = body.flaggedIssue
  if (typeof issue !== 'object' || issue === null || !('number' in issue) || !('url' in issue)) return null
  return typeof issue.number === 'number' && typeof issue.url === 'string' ? { number: issue.number, url: issue.url } : null
}

/** The hub op a row's action names, or null for a name this page does not know. */
export const actionOpOf = (name: string): ActionOp | null => ACTION_OPS.find((op) => op === name) ?? null

// A link into /needs names what it asks for: `?repo=o/r&bucket=now&age=3&key=story:o/r#7`. Every param is optional; one that does not parse is ignored.
export interface NeedsUrlFilter { repo?: string; bucket?: NeedsBucket; age?: 0 | 1 | 2 | 3; key?: string }

const BUCKET_NAMES: readonly NeedsBucket[] = ['now', 'quick', 'deep', 'hands-on', 'others']

export function parseNeedsUrl(search: string): NeedsUrlFilter {
  const params = new URLSearchParams(search)
  const repo = params.get('repo')?.trim().toLowerCase() ?? ''
  const bucket = BUCKET_NAMES.find((b) => b === params.get('bucket')?.trim().toLowerCase())
  const age = /^[0-3]$/.test(params.get('age')?.trim() ?? '') ? (Number(params.get('age')) as 0 | 1 | 2 | 3) : undefined
  const key = params.get('key')?.trim().toLowerCase() ?? ''
  return { ...(repo.includes('/') ? { repo } : {}), ...(bucket === undefined ? {} : { bucket }), ...(age === undefined ? {} : { age }), ...(key === '' ? {} : { key }) }
}

/** The age column (0 to 3) the Home heatmap puts the row in, read from `needsMatrixOf` itself so the thresholds live in one place; null for a row the heatmap leaves out. */
function ageColumnOf(row: AttentionRow, nowMs: number): number | null {
  const cells = needsMatrixOf([row], {}, nowMs)?.rows.find((r) => r.total === 1)?.cells
  const column = cells?.findIndex((c) => c.n === 1) ?? -1
  return column < 0 ? null : column
}

/** The rows a link's `repo` and `age` keep. */
export function applyNeedsUrl(rows: readonly AttentionRow[], filter: NeedsUrlFilter, nowMs: number): AttentionRow[] {
  return rows.filter((r) => (filter.repo === undefined || r.repo.toLowerCase() === filter.repo) && (filter.age === undefined || ageColumnOf(r, nowMs) === filter.age))
}

/** The queue index the page opens on: the row named by `key` (moved to the front of its tab), else the first card of `bucket`, else 0. Returns the queue to show and that index. */
export function landOn(queue: readonly QueueItem[], filter: NeedsUrlFilter): { queue: QueueItem[]; index: number } {
  const keyed = filter.key === undefined ? -1 : queue.findIndex((q) => (q.row.key ?? '').toLowerCase() === filter.key)
  if (keyed >= 0) {
    const first = queue.findIndex((q) => q.bucket === queue[keyed]!.bucket)
    const out = [...queue]
    const [moved] = out.splice(keyed, 1)
    out.splice(first, 0, moved!)
    return { queue: out, index: first }
  }
  const byBucket = filter.bucket === undefined ? -1 : queue.findIndex((q) => q.bucket === filter.bucket)
  return { queue: [...queue], index: Math.max(0, byBucket) }
}

/** A headline that is only a short question (`Start one?`) names no subject; it leads with the row's title, else its ref. Any other headline is returned as it is. */
export function withSubject(headline: string, row: Pick<AttentionRow, 'title' | 'key'>): string {
  const bare = headline.trim().endsWith('?') && headline.trim().split(/\s+/).length <= 3
  if (!bare) return headline
  const subject = (row.title ?? '').trim() !== '' ? row.title!.trim() : keyNumber(row.key) === null ? '' : `#${keyNumber(row.key)}`
  return subject === '' || headline.toLowerCase().includes(subject.toLowerCase()) ? headline : `${subject}: ${headline}`
}

/** docketship#56: the queue indexes of the cards linked to the card at `at`: a PR card's story card, or a story card's PR cards. */
export function linkedIndexes(queue: readonly QueueItem[], at: number): number[] {
  const row = queue[at]?.row
  if (row === undefined) return []
  const linked = new Set(linkedRows(row, queue.map((q) => q.row)))
  return queue.flatMap((q, i) => (linked.has(q.row) ? [i] : []))
}

/** What a linked card is called on the card that names it: `PR #44 Read the deploy secret in CI`, `Story #25 Create the deploy secret`. */
export function linkedLabel(row: Pick<AttentionRow, 'kind' | 'key' | 'title'>): string {
  const number = keyNumber(row.key)
  return [row.kind === 'pr' ? 'PR' : 'Story', number === null ? '' : `#${number}`, row.title ?? ''].filter((part) => part !== '').join(' ')
}
