// REGEX-245: the claim one line of a Done-when command's output makes: a `docketship:claim` marker when the line is one, else the legacy printed line. Pure.
import { claimFromMarker, isClaimMarker, type DoneCheckClaim } from '../../packages/contracts/src/index.ts'
import { legacyClaimOf } from './legacy-claims.js'

/** A marker line gives its claim, or null when it fails the schema; any other line goes to the legacy reader. */
export const claimOf = (line: string): DoneCheckClaim | null => (isClaimMarker(line) ? claimFromMarker(line) : legacyClaimOf(line))

/** Whether any line of `output` makes a claim of `kind`. */
export const outputHasClaim = (output: string, kind: DoneCheckClaim['kind']): boolean => output.split('\n').some((line) => claimOf(line)?.kind === kind)
