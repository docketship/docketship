// docketship#4239: a command's stdout and stderr arrive as two separate tails (docketship#4039), each at most `limit` lines. Joined as `stdout + stderr` and cut to the last `limit` lines, 40 or more stderr
// lines pushed out every stdout line, the test count line included. This merges the two tails into one block of at most `limit` lines in which neither stream empties the other. Pure: no I/O.

/** The non-empty-aware line list of `text`: a trailing newline adds no empty last line. */
const linesOf = (text: string): string[] => (text === '' ? [] : text.replace(/\n$/, '').split('\n'))

interface MergedTails {
  /** stdout lines then stderr lines, each line ending in a newline; empty when both streams were empty. */
  text: string
  /** The lines of the two inputs that did not make it into `text`. */
  droppedLines: number
}

/**
 * Keeps up to `limit` lines of `stdout` then `stderr` (the last lines of each). A stream that fits in half the limit keeps all of it and the other stream gets the rest; two streams that both overflow
 * the half keep half each. Output that fits in `limit` lines comes back unchanged.
 */
export function mergeStreamTails(stdout: string, stderr: string, limit: number): MergedTails {
  const out = linesOf(stdout)
  const err = linesOf(stderr)
  const half = Math.floor(limit / 2)
  let keepOut: number
  let keepErr: number
  if (out.length + err.length <= limit) {
    keepOut = out.length
    keepErr = err.length
  } else if (out.length <= half) {
    keepOut = out.length
    keepErr = limit - out.length
  } else if (err.length <= half) {
    keepErr = err.length
    keepOut = limit - err.length
  } else {
    keepOut = half
    keepErr = limit - half
  }
  const lines = [...out.slice(out.length - keepOut), ...err.slice(err.length - keepErr)]
  return { text: lines.map((l) => `${l}\n`).join(''), droppedLines: out.length + err.length - lines.length }
}
