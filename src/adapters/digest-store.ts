// docketship#4096: the `DigestStore` over a read-only `hub.sqlite`. It opens the file read-only and skips the schema check, so a command can read a live hub's store with no write.
import type { DigestStore } from '../ports/digest-store.ts'
import type { ScorecardDay, ScorecardMetric } from '../core/scorecard.ts'
import { nodeState } from './node.ts'

/** `text` with the characters `LIKE` treats as wildcards escaped by a backslash. */
const likeLiteral = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`)

export function openDigestStore(path: string): DigestStore {
  const db = nodeState().openDb(path, { timeout: 2000, readOnly: true })
  return {
    days(repo, from, to) {
      const found = db
        .prepare('SELECT repo, day, metric, hits, total, sum_ms AS sumMs FROM scorecard_day WHERE repo = ? AND day >= ? AND day <= ? ORDER BY day, metric')
        .all(repo.toLowerCase(), from, to)
      return found.map((r) => ({ repo: String(r.repo), day: String(r.day), metric: String(r.metric) as ScorecardMetric, hits: Number(r.hits), total: Number(r.total), sumMs: Number(r.sumMs) }) satisfies ScorecardDay)
    },
    rowsBySection(repo) {
      const found = db
        .prepare(
          `SELECT COALESCE(json_extract(data, '$.presentation.section'), 'unknown') AS section, count(*) AS n FROM "rows"
           WHERE deleted = 0 AND COALESCE(json_extract(data, '$.hidden'), 0) = 0 AND lower(json_extract(data, '$.repo')) = ?
           GROUP BY section ORDER BY section`,
        )
        .all(repo.toLowerCase())
      return found.map((r) => ({ section: String(r.section), count: Number(r.n) }))
    },
    launchesSince(repo, since) {
      const slug = likeLiteral(repo.toLowerCase())
      const found = db
        .prepare(
          `SELECT count(*) AS n FROM ledger
           WHERE rule = 'launch' AND deleted = 0 AND status IN ('launched', 'dismissed')
             AND (lower(subject) LIKE ? ESCAPE '\\' OR lower(subject) LIKE ? ESCAPE '\\')
             AND COALESCE(json_extract(data, '$.attemptedAt'), json_extract(data, '$.createdAt')) >= ?`,
        )
        .get(`${slug}#%`, `%:${slug}#%`, since)
      return Number(found?.n ?? 0)
    },
    close() {
      db.close()
    },
  }
}
