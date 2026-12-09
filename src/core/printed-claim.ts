// docketship#4373: whether a command's output holds the text a Done-when item says it prints (reqts/auto-done-check.md). Pure: no I/O.
// One line must hold the text. Runs of spaces and color codes do not count. A placeholder stands for a value the author could not know.

const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g
const normalizeLine = (line: string): string => line.replace(ANSI_RE, '').replace(/\s+/g, ' ').trim()

/** `<branch>`, or a lone `N`, `M`, `K` or `R`. */
const PLACEHOLDER_RE = /(<[^<>]+>|\b[KMNR]\b)/
/** A placeholder that stands for a count: a lone letter, or `<N>`. Any other `<...>` stands for any text. */
const COUNT_PLACEHOLDER_RE = /^<?[KMNR]>?$/i

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `source` as a pattern that does not start or end inside a longer number, so `5 passed` is not in `15 passed`. */
function boundedRe(source: string, startsWithNumber: boolean, endsWithNumber: boolean): RegExp {
  return new RegExp(`${startsWithNumber ? '(?<!\\d)(?<!\\d[.,])' : ''}(?:${source})${endsWithNumber ? '(?![.,]?\\d)' : ''}`)
}

/** Whether a normalized line holds `text`, as written or with each placeholder filled. The literal reading keeps a capital letter that stands for itself (`M src/a.ts`). */
function lineHolds(text: string): (line: string) => boolean {
  const literal = boundedRe(escapeRe(text), /^\d/.test(text), /\d$/.test(text))
  const parts = text.split(PLACEHOLDER_RE)
  if (parts.length === 1) return (line) => literal.test(line)
  // `split` on a capturing pattern puts each placeholder at an odd index.
  const source = parts.map((part, i) => (i % 2 === 0 ? escapeRe(part) : COUNT_PLACEHOLDER_RE.test(part) ? '\\d+' : '.+?')).join('')
  const opensWithCount = parts[0] === '' && COUNT_PLACEHOLDER_RE.test(parts[1] ?? '')
  const closesWithCount = parts.at(-1) === '' && COUNT_PLACEHOLDER_RE.test(parts.at(-2) ?? '')
  const filled = boundedRe(source, /^\d/.test(text) || opensWithCount, /\d$/.test(text) || closesWithCount)
  return (line) => literal.test(line) || filled.test(line)
}

/** The claim's part that a passing vitest or pytest run does not print (docketship#1296). */
const NO_FAILURES = '0 failed'
/** A test summary that counts a failure: `Tests  1 failed | 4 passed`, `2 failed in 0.12s`, `5 passed, 2 failed`. A test name such as `names the 2 failed checks` is no summary. */
const FAILED_SUMMARY_RE = /(?<![\d.])[1-9]\d* failed(?=$| ?[|,(=;]| in \d)/

export interface PrintedCheck {
  /** Reads one line of the command's stdout or stderr. A line read twice changes nothing. */
  see(line: string): void
  /** Whether the lines seen hold what the item says. */
  holds(): boolean
  /** The first failure summary seen, when the claim says `0 failed` and the output counts a failure. */
  contradiction(): string | null
}

/**
 * The check for one claim. A claim with the part `0 failed` also holds when no line summarizes a failure and some line holds the claim's
 * other comma parts: vitest prints no `0 failed` on a passing run.
 */
export function createPrintedCheck(claim: string): PrintedCheck {
  const text = normalizeLine(claim)
  const whole = lineHolds(text)
  const parts = text.split(',').map((part) => part.trim())
  const saysNoFailures = parts.includes(NO_FAILURES)
  const rest = parts.filter((part) => part !== NO_FAILURES).join(', ')
  const others = saysNoFailures && rest !== '' ? lineHolds(rest) : null
  let wholeSeen = false
  let restSeen = false
  let failure: string | null = null
  return {
    see(raw) {
      const line = normalizeLine(raw)
      if (line === '') return
      wholeSeen ||= whole(line)
      if (!saysNoFailures) return
      restSeen ||= others?.(line) === true
      if (failure === null && FAILED_SUMMARY_RE.test(line)) failure = line
    },
    holds: () => wholeSeen || (saysNoFailures && failure === null && (others === null || restSeen)),
    contradiction: () => (wholeSeen ? null : failure),
  }
}
