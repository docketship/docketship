// REGEX-243: the legacy reader of a thread's `WAITING ON <KIND>` line, before threads end with a `docketship:waiting-on` marker (packages/contracts/src/waiting-on.ts).
// The one file that holds these patterns; scripts/lint-regex-baseline.json allowlists it. Pure and import-free of src/core, so plain Node loads it from packages/core.
import type { WaitingOnPayload } from '../../packages/contracts/src/index.ts'

const WAIT_CHECKS = /^\s*WAITING ON CHECKS:\s*(.+)$/
const WAIT_REF = /^\s*WAITING ON (?:MERGE\s+)?((?:[\w.-]+\/[\w.-]+)?#\d+)(?:\s*:\s*(.*))?\s*$/
const WAIT_CHILDREN = /^\s*WAITING ON #children(?:\s*:\s*(.*))?\s*$/i
/** The `WAITING ON OWNER:` line, and its legacy spelling. */
const WAIT_OWNER = /^\s*WAITING ON (?:OWNER|JAMES):\s*(.+)$/
const WAIT_PERSON = /^\s*WAITING ON PERSON\s+@([\w-]+(?:\[bot\])?):\s*(.+)$/i
const WAIT_UNTIL = /^\s*WAITING ON UNTIL\s+(\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?):\s*(.+)$/
const PR_REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|#(\d+)/
const WAITS_ON_NOTHING = /^none\b/i
const WAITS_ON_OTHER_THREAD = /\b(?:another|the other) thread(?:'s|’s)?\b/i
const WAITING_LINE = /^\s*WAITING ON/

/** Whether the line starts with `WAITING ON` after optional whitespace, whatever follows. */
export const isLegacyWaitingLine = (line: string): boolean => WAITING_LINE.test(line)

/** The first PR a text names: a GitHub pull URL (repo, number, url) or a bare `#N` (empty repo and url). */
function firstPrRef(text: string): { repo: string; number: number; url: string } | null {
  const m = PR_REF.exec(text)
  if (m === null) return null
  if (m[1] !== undefined && m[2] !== undefined) return { repo: m[1], number: Number(m[2]), url: m[0] }
  if (m[3] !== undefined) return { repo: '', number: Number(m[3]), url: '' }
  return null
}

/** The payload a legacy `WAITING ON` line states; null for a line with no kind, an unknown kind, a checks wait on nothing or on another thread. */
export function legacyWaitOf(line: string): WaitingOnPayload | null {
  if (WAIT_CHILDREN.test(line)) return { kind: 'children' }
  const checks = WAIT_CHECKS.exec(line)
  if (checks?.[1] !== undefined) {
    const what = checks[1].trim()
    if (WAITS_ON_NOTHING.test(what) || WAITS_ON_OTHER_THREAD.test(what)) return null
    return { kind: 'checks', what, pr: firstPrRef(what) }
  }
  const ref = WAIT_REF.exec(line)
  if (ref?.[1] !== undefined) return { kind: 'merge', ref: ref[1], text: (ref[2] ?? '').trim() }
  const owner = WAIT_OWNER.exec(line)
  if (owner?.[1] !== undefined) return { kind: 'owner', question: owner[1].trim() }
  const person = WAIT_PERSON.exec(line)
  if (person?.[1] !== undefined && person[2] !== undefined) return { kind: 'person', login: person[1], text: person[2].trim() }
  const until = WAIT_UNTIL.exec(line)
  if (until?.[1] !== undefined && until[2] !== undefined) return { kind: 'until', date: until[1], text: until[2].trim() }
  return null
}
