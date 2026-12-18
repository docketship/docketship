// docketship#4067: a red PR whose failing check ran before a workflow file changed on the PR's base branch may fail only because of the old checker (prediction PRs #1149 and six others, after #2418 changed `hygiene`
// on 11-21). For each such red PR the hub asks GitHub for the newest commit on the base branch that touched `.github/workflows` after the check's time. One read serves every PR that shares the repo, base branch
// and check time. The answer feeds `withStaleChecker`: the card offers Re-run checks first. A failed read records nothing.
import type { PrSnapshot, Row } from '../../../src/core/model.ts'
import { errorMessage } from '../../../src/util/errors.ts'

export interface StaleCandidate {
  key: string
  repo: string
  baseRef: string
  /** The time of the PR's newest check result (`PrSnapshot.checksAt`). */
  since: string
  /** The first failing check, named on the card. */
  check: string
}

/** The red PR rows that carry a rerun action and whose snapshot names a failing check and the time it ran. */
export function staleCandidates(rows: readonly Row[], prs: readonly PrSnapshot[]): StaleCandidate[] {
  const byKey = new Map(prs.map((p) => [p.key, p]))
  return rows.flatMap((row) => {
    const facts = row.state.facts
    if (row.kind !== 'pr' || facts.kind !== 'red' || !row.presentation.actions.some((a) => a.op === 'rerun-checks' && a.disabled === undefined)) return []
    const pr = byKey.get(row.key)
    const check = facts.failing?.[0]?.name
    if (pr === undefined || pr.checksAt === undefined || check === undefined) return []
    return [{ key: row.key, repo: row.repo, baseRef: pr.baseRef, since: pr.checksAt, check }]
  })
}

export interface StaleCheckerOptions {
  /** The time of the newest commit on `baseRef` that changed `.github/workflows` after `since`, or null when none did; throws when the read fails. */
  readChange: (repo: string, baseRef: string, since: string) => Promise<string | null>
  now: () => number
  /** Called when a read finds a PR stale that the last sync did not, so the next rows compute shows its Re-run checks. */
  onChange?: () => void
  warn: (message: string) => void
}

export interface StaleChecker {
  sync(candidates: readonly StaleCandidate[]): void
  /** For each PR the hub found stale: the failing check and when its workflow changed. */
  stale(): ReadonlyMap<string, { check: string; changedAt: string }>
  settled(): Promise<void>
}

export function createStaleChecker(options: StaleCheckerOptions): StaleChecker {
  const found = new Map<string, { check: string; changedAt: string }>()
  /** The last answer per repo, base branch and check time; it stands for ten minutes, since a workflow can change after a read that found none. */
  const answered = new Map<string, { at: number; changedAt: string | null }>()
  const running = new Set<Promise<void>>()
  return {
    sync(candidates) {
      const groups = new Map<string, StaleCandidate[]>()
      for (const c of candidates) groups.set(`${c.repo}|${c.baseRef}|${c.since}`, [...(groups.get(`${c.repo}|${c.baseRef}|${c.since}`) ?? []), c])
      // docketship#296: the rows this sync follows read `found` as it stood before the sync. `onChange` forces a compute past the rest, so it fires only for an entry those rows did not hold; a held
      // answer that called it on every sync made each compute force the next one.
      const read = new Map(found)
      found.clear()
      let moved = false
      for (const [id, members] of groups) {
        /** Records the answer for each member, and answers true when one member's entry differs from `before`. */
        const apply = (changedAt: string | null, before: ReadonlyMap<string, { check: string; changedAt: string }>): boolean => {
          if (changedAt === null) return false
          let changed = false
          for (const m of members) {
            const was = before.get(m.key)
            if (was?.check !== m.check || was.changedAt !== changedAt) changed = true
            found.set(m.key, { check: m.check, changedAt })
          }
          return changed
        }
        const held = answered.get(id)
        if (held !== undefined && options.now() - held.at < 10 * 60_000) {
          if (apply(held.changedAt, read)) moved = true
          continue
        }
        const first = members[0]!
        const task = options
          .readChange(first.repo, first.baseRef, first.since)
          .then((changedAt) => {
            answered.set(id, { at: options.now(), changedAt })
            // The rows built since this sync read `found` as it stands now; `apply` reads each member's entry before it writes it.
            if (apply(changedAt, found)) options.onChange?.()
          })
          .catch((error: unknown) => options.warn(`stale-checker: reading ${first.repo} ${first.baseRef} failed: ${errorMessage(error)}`))
          .finally(() => running.delete(task))
        running.add(task)
      }
      if (moved) options.onChange?.()
    },
    stale: () => found,
    async settled() {
      while (running.size > 0) await Promise.all([...running])
    },
  }
}
