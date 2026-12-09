// docketship#3075, reqts/frame-summary-screen.md: what the picker home's Needs you card shows, as plain data: the counts line (`51 answers · 23 reviews`) and the age matrix
// (Do now, Quick, Deep, not yours, each by how long the items have waited). The picker's components and the wall frame's server both read these functions. Pure; no I/O.
import type { AttentionRow } from './attention.js'
import { needsBucket, type NeedsBucket } from './needs-matrix.js'

const NBSP = ' '

type NeedKind = 'answer' | 'review' | 'approve' | 'check' | 'other'

/** The needs the four named kinds count. A row of any other need, except `fix`, falls under `other` (a merge row, for one). */
export const NAMED_NEEDS: readonly string[] = ['answer', 'review', 'approve', 'close', 'verify']

const KINDS: ReadonlyArray<{ need: NeedKind; needs: readonly string[]; one: string; many: string }> = [
  { need: 'answer', needs: ['answer'], one: 'answer', many: 'answers' },
  { need: 'review', needs: ['review'], one: 'review', many: 'reviews' },
  { need: 'approve', needs: ['approve'], one: 'approval', many: 'approvals' },
  { need: 'check', needs: ['close', 'verify'], one: 'to check', many: 'to check' },
  { need: 'other', needs: [], one: 'other', many: 'other' },
]

export interface NeedCount {
  need: NeedKind
  n: number
  /** `51 answers`, `1 review`; the number and its word joined by a non-breaking space. */
  text: string
}

/** The counts of the Needs you card. `fix` rows are automation's and no kind here counts them; every other row falls under one kind, `other` taking those the four named kinds leave out, so the counts sum to `needsYouTotal`. A kind with no rows is left out. */
export function needsCountsOf(rows: readonly AttentionRow[]): NeedCount[] {
  const kindOf = (r: AttentionRow): NeedKind | null => {
    const need = r.presentation.need ?? ''
    if (need === 'fix') return null
    return KINDS.find((k) => k.needs.includes(need))?.need ?? 'other'
  }
  return KINDS.map((kind) => ({ kind, n: rows.filter((r) => kindOf(r) === kind.need).length }))
    .filter(({ n }) => n > 0)
    .map(({ kind, n }) => ({ need: kind.need, n, text: `${n}${NBSP}${n === 1 ? kind.one : kind.many}` }))
}

const ROWS: ReadonlyArray<{ bucket: NeedsBucket; name: string; what: string }> = [
  { bucket: 'now', name: 'Do now', what: 'holds up 2 or more stories, or tagged HIGH' },
  { bucket: 'quick', name: 'Quick', what: 'a yes, a close or a confirm' },
  { bucket: 'deep', name: 'Deep', what: 'read code or think it through' },
  { bucket: 'hands-on', name: 'Hands-on', what: 'a step only you can take away from this page, then report back' },
  { bucket: 'others', name: 'not yours', what: 'waits on someone else' },
]
const AGES: ReadonlyArray<{ label: string; lo: number; hi: number; tone: 'fresh' | 'young' | 'aging' | 'old' }> = [
  { label: '< 1 d', lo: 0, hi: 1, tone: 'fresh' },
  { label: '1–2 d', lo: 1, hi: 2, tone: 'young' },
  { label: '2–7 d', lo: 2, hi: 7, tone: 'aging' },
  { label: '> 7 d', lo: 7, hi: Infinity, tone: 'old' },
]
/** The heatmap's age column names, oldest last; the Needs page names the column a link opened. */
export const AGE_LABELS: readonly string[] = AGES.map((a) => a.label)

interface NeedsMatrixCell {
  n: number
  /** `zero` for an empty cell, `others` in the not-yours row, else the age's tone. */
  tone: 'zero' | 'others' | 'fresh' | 'young' | 'aging' | 'old'
}

interface NeedsMatrixRow {
  bucket: NeedsBucket
  name: string
  what: string
  total: number
  cells: NeedsMatrixCell[]
}

export interface NeedsMatrixView {
  ages: string[]
  rows: NeedsMatrixRow[]
}

/** The matrix of the Needs you card; null when no row waits on the owner. `blocks` is how many open stories each issue holds up; `now` is epoch ms. */
export function needsMatrixOf(rows: readonly AttentionRow[], blocks: Readonly<Record<string, number>>, now: number): NeedsMatrixView | null {
  const mine = rows.filter((r) => r.presentation.need !== 'fix')
  if (mine.length === 0) return null
  const ageOf = (r: AttentionRow): number => { const d = (now - Date.parse(r.updatedAt ?? r.filedAt ?? '')) / 86_400_000; return Number.isFinite(d) ? d : 0 }
  const grouped = new Map<NeedsBucket, AttentionRow[]>(ROWS.map((r) => [r.bucket, []]))
  for (const r of mine) grouped.get(needsBucket(r, blocks))?.push(r)
  return {
    ages: AGES.map((a) => a.label),
    rows: ROWS.map((row) => {
      const list = grouped.get(row.bucket) ?? []
      return {
        bucket: row.bucket,
        name: row.name,
        what: row.what,
        total: list.length,
        cells: AGES.map((a): NeedsMatrixCell => {
          const n = list.filter((r) => ageOf(r) >= a.lo && ageOf(r) < a.hi).length
          return { n, tone: n === 0 ? 'zero' : row.bucket === 'others' ? 'others' : a.tone }
        }),
      }
    }),
  }
}
