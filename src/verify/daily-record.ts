// docketship#951: the last `verify-daily` run of each repo, one JSON file per repo under `<config dir>/verify-daily/`. `audit-daily` reads it into the
// digest's "mapped features failing on develop" measure, so the digest comment never drives the picker itself.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { DEFAULT_CONFIG_DIR } from '../config/config.js'
import { writeJson } from '../state/json-file.js'
import type { FluxJourneyRun } from './flux-journeys.js'

const VerifyDailyRecordSchema = z.object({
  repo: z.string(),
  /** ISO instant the run finished. */
  at: z.string(),
  /** The develop commit the run drove. */
  head: z.string(),
  results: z.array(z.object({ feature: z.string(), verdict: z.enum(['pass', 'drift', 'harness', 'regression']), detail: z.string() })),
  /** docketship#4171: flux's read-only journeys on develop. Absent for a repo with no `scripts/flux-ctl`. */
  journeys: z.array(z.object({ journey: z.string(), result: z.enum(['pass', 'fail']), detail: z.string() })).optional(),
  /** docketship#4171: why `journeys` is empty when `scripts/flux-ctl journey` produced none. */
  journeysError: z.string().optional(),
})

export type VerifyDailyRecord = z.infer<typeof VerifyDailyRecordSchema>

/** The directory the records live in, beside the config file. */
export const verifyDirOf = (configPath: string = join(DEFAULT_CONFIG_DIR, 'config.json')): string => join(dirname(configPath), 'verify-daily')

const fileOf = (dir: string, repo: string): string => join(dir, `${repo.replace('/', '__')}.json`)

export function writeVerifyRecord(dir: string, record: VerifyDailyRecord): string {
  const path = fileOf(dir, record.repo)
  writeJson(path, record)
  return path
}

/** The repo's last record, or null when none exists or the file does not parse. */
export function readVerifyRecord(dir: string, repo: string): VerifyDailyRecord | null {
  try {
    return VerifyDailyRecordSchema.parse(JSON.parse(readFileSync(fileOf(dir, repo), 'utf8')))
  } catch {
    return null
  }
}

/** The `journeys` and `journeysError` fields of a record for `run`; empty when the repo has no flux journeys. */
export function journeyFields(run: FluxJourneyRun | undefined): Pick<VerifyDailyRecord, 'journeys' | 'journeysError'> {
  if (run === undefined) return {}
  return 'error' in run ? { journeysError: run.error } : { journeys: run.journeys }
}
