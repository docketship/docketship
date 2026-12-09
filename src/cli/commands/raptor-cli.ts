/**
 * reqts/raptor-review.md, inner step: `docketship raptor candidates --base <ref> --head <ref> [--limit <n>] [--json]` prints the exports a diff
 * added that no other src file names, ranked, so a story thread reads a short list instead of its diff.
 */
import { RunError, type Program } from '../../ports/types.js'
import { findCandidates } from '../../raptor/candidate-finder.js'

export interface RaptorIo {
  out(line: string): void
  err(line: string): void
}

export interface RaptorDeps {
  git: Program
  cwd: string
}

const USAGE = 'usage: raptor candidates --base <ref> --head <ref> [--limit <n>] [--json]'
const DEFAULT_LIMIT = 15

interface Parsed {
  base: string
  head: string
  limit: number
  json: boolean
}

function parse(args: readonly string[]): Parsed | null {
  let base: string | undefined
  let head: string | undefined
  let limit = DEFAULT_LIMIT
  let json = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--json') json = true
    else if (arg === '--base') base = args[++i]
    else if (arg === '--head') head = args[++i]
    else if (arg === '--limit') {
      const value = args[++i] ?? ''
      if (!/^[1-9]\d*$/.test(value)) return null
      limit = Number(value)
    } else return null
  }
  return base && head ? { base, head, limit, json } : null
}

/** Returns the exit code: 0 printed, 1 git failed, 2 bad arguments. */
export async function raptorMain(args: string[], io: RaptorIo, deps: RaptorDeps): Promise<number> {
  const [sub, ...rest] = args
  const parsed = sub === 'candidates' ? parse(rest) : null
  if (!parsed) {
    io.err(USAGE)
    return 2
  }
  try {
    const report = await findCandidates({ base: parsed.base, head: parsed.head, cwd: deps.cwd }, deps.git)
    const shown = report.candidates.slice(0, parsed.limit)
    if (parsed.json) {
      io.out(JSON.stringify({ ...report, candidates: shown }))
      return 0
    }
    io.out(`raptor candidates ${report.base}..${report.head}: ${report.files} files, +${report.added} -${report.deleted}`)
    for (const candidate of shown) {
      io.out(`${candidate.score} ${candidate.path} ${candidate.symbol} tests=${candidate.testsMention ? 'yes' : 'no'} added-by=${candidate.addedBy?.slice(0, 7) ?? '-'}`)
    }
    const hidden = report.candidates.length - shown.length
    if (hidden > 0) io.out(`${hidden} more candidates not shown`)
    return 0
  } catch (err) {
    if (!(err instanceof RunError)) throw err
    io.err(`raptor: git failed: ${err.stderr.split('\n').find((line) => line.trim() !== '') ?? err.message}`)
    return 1
  }
}
