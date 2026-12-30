// docketship#408 (reqts/audit-scores.md, "Scores"): the nightly review measures the four audit scores whose source is beyond GitHub: cloud-cost, tool-wait, eval-pass and slop-matches.
// Each source is a port (`CloudBilling`, `TranscriptSource`, `SlopSource`) and the night's eval report is passed in, so a test runs no `aws`, `rg` or `knip` and reads no transcript directory.
// A repo with no source for a score gets no row for it, never a zero. A source that fails for a repo writes nothing for that score, warns, and names the repo in `failed`; the other scores and repos still write.
import { cloudCostRow, evalPassRow, NEW_CURSOR, scanTranscript, slopRow, toolWaitRow, type TranscriptCursor } from '../../../src/core/audit-sources.ts'
import { dayOf } from '../../../src/core/scorecard.ts'
import type { EvalNightReport } from '../../../src/core/eval-scores.ts'
import type { ScorecardStore } from '../../../src/ports/scorecard-store.ts'
import { errorMessage } from '../../../src/util/errors.ts'

/** A registry repo and what the nightly scores read from it. */
export interface SourcedRepo {
  /** `owner/name`. */
  repo: string
  /** The repo's checkout on the hub machine. Absent: no checkout, so no slop score and no transcript attributed to it. */
  dir?: string
  /** The cloud profile the registry entry names. Absent: the repo has no cloud billing source. */
  cloudProfile?: string
}

/** Cloud billing, read-only. */
export interface CloudBilling {
  /** The month-to-date spend, in US dollars, of the account the named profile reaches. */
  monthToDateUsd(profile: string): Promise<number>
}

export interface TranscriptFile {
  path: string
  /** Bytes in the file now. */
  size: number
  mtimeMs: number
}

/** Claude Code transcript files (`*.jsonl`) on this machine. */
export interface TranscriptSource {
  list(): Promise<TranscriptFile[]>
  /** The text of `path` from byte `from` to its end. */
  read(path: string, from: number): Promise<string>
}

/** The slop score's two sources, read in a repo checkout. */
export interface SlopSource {
  /** The slop catalog's matches in `dir`; null when `dir` is not a directory. */
  catalogMatches(dir: string): Promise<number | null>
  /** The knip findings in `dir`; null when the checkout has no knip configuration. */
  knipFindings(dir: string): Promise<number | null>
}

export interface SourcedScoreDeps {
  repos: readonly SourcedRepo[]
  billing: CloudBilling
  transcripts: TranscriptSource
  /** The night's eval report from the status review; absent when the review ran no evals. */
  evals: EvalNightReport | undefined
  /** The repos that hold `evals/`: the night's eval run covers their checkout. */
  evalRepos: readonly string[]
  slop: SlopSource
  store: Pick<ScorecardStore, 'putAudit' | 'audits' | 'fact' | 'putFact' | 'deleteFact' | 'subjectsWith'>
  now: () => Date
  warn: (message: string) => void
}

const DAY_MS = 86_400_000
/** A transcript file untouched for this long is history: a run that never saw it does not read it. */
const TRANSCRIPT_WINDOW_DAYS = 7
const CURSOR_FACT = 'tool-wait-cursor'

function readCursor(deps: SourcedScoreDeps, path: string): TranscriptCursor {
  const value = deps.store.fact(path, CURSOR_FACT)
  if (value === null) return NEW_CURSOR
  try {
    const parsed = JSON.parse(value) as Partial<TranscriptCursor>
    if (typeof parsed.offset === 'number' && typeof parsed.open === 'object' && parsed.open !== null) return { offset: parsed.offset, open: parsed.open, repo: parsed.repo }
  } catch {
    // An unreadable cursor reads the file again from its start.
  }
  return NEW_CURSOR
}

/** The tool waits of every transcript file written since the last run, per repo. A cursor per file holds the offset read and the calls still open, so an unchanged file is not read again. */
async function measureToolWait(deps: SourcedScoreDeps): Promise<number> {
  const now = deps.now()
  const files = await deps.transcripts.list()
  const sums = new Map<string, { calls: number; waitMs: number }>()
  const since = now.getTime() - TRANSCRIPT_WINDOW_DAYS * DAY_MS
  const listed = new Set(files.map((file) => file.path))
  // A transcript file that no longer exists leaves no cursor behind.
  for (const path of deps.store.subjectsWith(CURSOR_FACT)) if (!listed.has(path)) deps.store.deleteFact(path, CURSOR_FACT)
  for (const file of files) {
    if (file.mtimeMs < since) continue
    const cursor = readCursor(deps, file.path)
    if (cursor.offset >= file.size) continue
    try {
      const scan = scanTranscript(await deps.transcripts.read(file.path, cursor.offset), cursor, deps.repos)
      deps.store.putFact(file.path, CURSOR_FACT, JSON.stringify(scan.cursor))
      if (scan.cursor.repo === null || scan.cursor.repo === undefined || scan.calls === 0) continue
      const sum = sums.get(scan.cursor.repo) ?? { calls: 0, waitMs: 0 }
      sums.set(scan.cursor.repo, { calls: sum.calls + scan.calls, waitMs: sum.waitMs + scan.waitMs })
    } catch (error) {
      deps.warn(`hub audit scores: the transcript ${file.path} was not read: ${errorMessage(error)}`)
    }
  }
  const day = dayOf(now.toISOString())
  for (const [repo, sum] of sums) {
    const earlier = deps.store.audits({ sinceDay: day, repo: repo.toLowerCase() }).find((row) => row.day === day && row.metric === 'tool-wait')
    deps.store.putAudit(toolWaitRow(repo.toLowerCase(), now, { calls: sum.calls + (earlier?.total ?? 0), waitMs: sum.waitMs + (earlier?.sumMs ?? 0) }))
  }
  return sums.size
}

/** Measures the four non-GitHub scores for every repo and writes today's rows. Returns the rows written and the repos whose source read failed. */
export async function measureSourcedScores(deps: SourcedScoreDeps): Promise<{ wrote: number; failed: string[] }> {
  const now = deps.now()
  const failed = new Set<string>()
  let wrote = 0
  /** Runs one source read for `repo`; a failure is a warning and no row. */
  const read = async <T>(repo: string, source: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run()
    } catch (error) {
      failed.add(repo)
      deps.warn(`hub audit scores: the ${source} read of ${repo} failed: ${errorMessage(error)}`)
      return null
    }
  }
  const evalRepos = new Set(deps.evalRepos.map((repo) => repo.toLowerCase()))
  for (const entry of deps.repos) {
    const repo = entry.repo.toLowerCase()
    if (entry.cloudProfile !== undefined) {
      const profile = entry.cloudProfile
      const dollars = await read(repo, 'cloud billing', () => deps.billing.monthToDateUsd(profile))
      if (dollars !== null) {
        deps.store.putAudit(cloudCostRow(repo, now, dollars))
        wrote += 1
      }
    }
    const evalRow = evalRepos.has(repo) ? evalPassRow(repo, now, deps.evals) : null
    if (evalRow !== null) {
      deps.store.putAudit(evalRow)
      wrote += 1
    }
    const dir = entry.dir
    if (dir !== undefined && dir !== '') {
      const scan = await read(repo, 'slop scan', async () => {
        const catalog = await deps.slop.catalogMatches(dir)
        return catalog === null ? null : catalog + ((await deps.slop.knipFindings(dir)) ?? 0)
      })
      if (scan !== null) {
        deps.store.putAudit(slopRow(repo, now, scan))
        wrote += 1
      }
    }
  }
  try {
    wrote += await measureToolWait(deps)
  } catch (error) {
    deps.warn(`hub audit scores: the transcripts were not read: ${errorMessage(error)}`)
  }
  return { wrote, failed: [...failed] }
}
