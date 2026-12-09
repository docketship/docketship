// FRAME-10 (#1724): the wall frame's pace figures, a function of story close times. It carries counts and shares only, no title or ref. #3322: the type is `FramePaceSchema` in packages/contracts/src/frame.ts.
import type { FramePace } from '@docketship/contracts'
export type { FramePace }

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const DAYS = 7

function medianOf(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

/** `tzOffsetMin` is local minus UTC in minutes (UTC-5 is -300). A day runs from local midnight. */
export function paceOf(closes: Array<{ closedAt: string }>, target: number, now: Date, tzOffsetMin: number): FramePace {
  const shift = tzOffsetMin * 60_000
  const today = Math.floor((now.getTime() + shift) / DAY_MS)
  const byHour: number[][] = Array.from({ length: DAYS }, () => Array<number>(24).fill(0))
  let closedToday = 0
  for (const { closedAt } of closes) {
    const at = Date.parse(closedAt)
    if (Number.isNaN(at)) continue
    const local = at + shift
    const day = Math.floor(local / DAY_MS)
    if (day === today) closedToday++
    const slot = day - (today - DAYS)
    if (slot < 0 || slot >= DAYS) continue
    const hour = Math.floor((local - day * DAY_MS) / HOUR_MS)
    const row = byHour[slot]
    if (row !== undefined) row[hour] = (row[hour] ?? 0) + 1
  }
  const totals = byHour.map((row) => row.reduce((a, b) => a + b, 0))
  const shares = byHour.filter((_, i) => (totals[i] ?? 0) > 0).map((row) => {
    const total = row.reduce((a, b) => a + b, 0)
    let sum = 0
    return row.map((n) => (sum += n) / total)
  })
  const medianByHour = Array.from({ length: 24 }, (_, h) => medianOf(shares.map((s) => s[h] ?? 0)))
  return { closedToday, target, median7d: medianOf(totals), medianByHour, closedByHour7d: byHour }
}
