// REGEX-245: the legacy reader of what a Done-when command printed, before commands print a `docketship:claim` marker (packages/contracts/src/done-check-claim.ts).
// The one file that holds these patterns; scripts/lint-regex-baseline.json allowlists it. Pure: one line in, a claim or null out.
import type { DoneCheckClaim } from '../../packages/contracts/src/index.ts'

/** A test summary that counts a failure: `Tests  1 failed | 4 passed`, `2 failed in 0.12s`, `5 passed, 2 failed`. A test name such as `names the 2 failed checks` is no summary. */
const FAILED_SUMMARY_RE = /(?<![\d.])([1-9]\d*) failed(?=$| ?[|,(=;]| in \d)/
/** docketship#4327: what `pnpm exec` and `pnpm run` print when the command is not in `node_modules/.bin`. */
const PNPM_COMMAND_NAMED_RE = /Command "([^"]+)" not found/
const PNPM_EXEC_FAIL = 'ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL'

/** Whether `index` falls inside a double-quoted string of `line`: an odd number of quotes lies before it. */
const insideQuotes = (line: string, index: number): boolean => line.slice(0, index).split('"').length % 2 === 0

export function legacyClaimOf(line: string): DoneCheckClaim | null {
  const named = PNPM_COMMAND_NAMED_RE.exec(line)
  if (named !== null) return { kind: 'command-missing', command: named[1]! }
  if (line.includes(PNPM_EXEC_FAIL)) return { kind: 'command-missing', command: null }
  const failed = FAILED_SUMMARY_RE.exec(line)
  if (failed !== null && !insideQuotes(line, failed.index)) return { kind: 'tests-failed', failed: Number(failed[1]) }
  return null
}
