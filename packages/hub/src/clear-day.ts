// docketship#370: the hub records the result of epic #80's clear-day check itself. `docketship fix-clear` prints `fix-clear: clear on a N-merge day` only when someone runs it on a UTC day with 20 or more
// `develop` merges, so the epic's Done-when depended on a run landing on such a day by chance. On each pass this module counts today's merges; on a day that reaches the threshold it reads the Fix rows with the
// same rule the command uses (`src/core/fix-clear.ts`) and posts one comment on the configured epic: `fix-clear: clear on a N-merge day`, or `fix-clear: not clear` with each PR a Fix thread can clear.
// The comment carries the date and the hub's build id. A result is posted once per day and kind; the comment's own marker is the record, so a restarted hub and a second hub post nothing twice.
// A quiet day reads the merge list and nothing else. This module owns no timer: the caller runs `run` on its loop.
import { blockingOf, countMerges, mergeListArgs, MIN_MERGES, type BlockingRow } from '../../../src/core/fix-clear.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { errorMessage } from '../../../src/util/errors.ts'

export interface ClearDayOptions {
  /** The repo whose `develop` merges and Fix rows count, and whose epic gets the comment. */
  repo: string
  /** The epic's issue number (epic #80 in docketship/docketship). */
  epic: number
  /** The hub's `gh`. */
  gh: Pick<GitHubPort, 'run'>
  /** The hub's page rows of `repo` (the rows `GET /api/rows` serves). */
  rows: (repo: string) => Promise<unknown[]>
  now: () => Date
  /** The commit this hub was built from. Absent: the comment says `unknown`. */
  buildId?: string
  /** True while the store names this hub the github class's owner. Absent: the caller vouches for it. */
  holds?: () => Promise<boolean>
  warn: (message: string) => void
}

/** What one pass did. `recorded`: the day's result of this kind was already on the epic. `quiet`: fewer than 20 merges so far today. `failed`: a read or the write threw; the next pass tries again. */
type ClearDayOutcome = 'posted-clear' | 'posted-not-clear' | 'recorded' | 'quiet' | 'not-held' | 'failed'

export interface ClearDay {
  run(): Promise<ClearDayOutcome>
}

type Kind = 'clear' | 'not-clear'

const markerOf = (day: string, kind: Kind): string => `<!-- docketship:clear-day ${day} ${kind} -->`

/** The comment the hub posts for one day's result. Its first line is the marker the next pass reads. */
export function clearDayBody(day: string, kind: Kind, merges: number, blocking: readonly BlockingRow[], buildId: string | undefined): string {
  const when = `${day} (UTC), hub build ${buildId ?? 'unknown'}`
  if (kind === 'clear') return `${markerOf(day, kind)}\nfix-clear: clear on a ${merges}-merge day\n${when}`
  const lines = blocking.map((row) => `- ${row.ref}: ${row.reasons.join(', ')}`)
  return `${markerOf(day, kind)}\nfix-clear: not clear\n${merges} develop merges on ${day}; ${blocking.length} Fix ${blocking.length === 1 ? 'row' : 'rows'} a Fix thread can clear:\n${lines.join('\n')}\n${when}`
}

export function createClearDay(options: ClearDayOptions): ClearDay {
  const { repo, epic, gh } = options
  /** The day-and-kind results this process has seen on the epic, so a pass after the first reads no comments. */
  const seen = new Set<string>()
  let running: Promise<ClearDayOutcome> | undefined

  const hasMarker = async (marker: string): Promise<boolean> => {
    if (seen.has(marker)) return true
    const found = (await gh.run(['api', `repos/${repo}/issues/${epic}/comments`, '--paginate', '--jq', '.[].body | @json'])).stdout
    const present = found.split('\n').some((line) => line !== '' && String(JSON.parse(line)).includes(marker))
    if (present) seen.add(marker)
    return present
  }

  const pass = async (): Promise<ClearDayOutcome> => {
    if (options.holds !== undefined && !(await options.holds())) return 'not-held'
    const day = options.now().toISOString().slice(0, 10)
    // The day's clear result is final: a later pass reads nothing once it is on the epic.
    if (seen.has(markerOf(day, 'clear'))) return 'recorded'
    const merges = countMerges(repo, (await gh.run(mergeListArgs(repo, day))).stdout)
    if (merges < MIN_MERGES) return 'quiet'
    const blocking = (await options.rows(repo)).flatMap((row) => blockingOf(row) ?? []).filter((row) => !row.gated)
    const kind: Kind = blocking.length === 0 ? 'clear' : 'not-clear'
    const marker = markerOf(day, kind)
    if (await hasMarker(marker)) return 'recorded'
    await gh.run(['api', `repos/${repo}/issues/${epic}/comments`, '-f', `body=${clearDayBody(day, kind, merges, blocking, options.buildId)}`])
    seen.add(marker)
    return kind === 'clear' ? 'posted-clear' : 'posted-not-clear'
  }

  return {
    run() {
      // One pass at a time: a slow `gh` read never lets two passes post the same day twice.
      running ??= pass()
        .catch((error: unknown): ClearDayOutcome => {
          options.warn(`hub clear-day: a pass failed: ${errorMessage(error)}`)
          return 'failed'
        })
        .finally(() => {
          running = undefined
        })
      return running
    },
  }
}
