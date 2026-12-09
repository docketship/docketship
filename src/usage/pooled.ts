// #3314: the pooled 5h headroom series the frame's burn rate reads, derived from the stored points. Each instant where an account's reading changed is one sample; at each,
// an account counts with its newest point at or before that instant (a point stands until the next one). The newest `lastAt` closes the series, so a quiet stretch after the
// last change keeps its length, as the old one-sample-per-report series did.
import type { TokenSample } from '../tokens/outlook.js'
import type { StoredAccountUsage } from './store.js'

/** An account's 5h headroom in percent points from its point at or before `t`; 0 before its first point, and without a 5h window. */
function headroomAt(account: StoredAccountUsage, t: number): number {
  let point: StoredAccountUsage['points'][number] | undefined
  for (const p of account.points) {
    if (p.at > t) break
    point = p
  }
  const five = point?.windows.find((w) => w.name === '5h')
  return five === undefined ? 0 : 100 - five.usedPct
}

/** The pooled samples at or after `now - windowMs`, over the `claude-subscription` accounts. */
export function pooledSeries(accounts: readonly StoredAccountUsage[], now: Date, windowMs: number): TokenSample[] {
  const subscriptions = accounts.filter((a) => a.kind === 'claude-subscription')
  const times = new Set(subscriptions.flatMap((a) => a.points.map((p) => p.at)))
  const newest = Math.max(...subscriptions.flatMap((a) => a.points.map((p) => p.lastAt)))
  if (Number.isFinite(newest)) times.add(newest)
  return [...times]
    .filter((t) => t >= now.getTime() - windowMs)
    .sort((a, b) => a - b)
    .map((t) => ({ at: new Date(t).toISOString(), pooled: subscriptions.reduce((sum, a) => sum + headroomAt(a, t), 0) }))
}
