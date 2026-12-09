// reqts/raptor-review.md, `candidate-finder`: exports a diff added that no other src file names. Reads git only through the injected `Program`.
import { RunError, type Program } from '../ports/types.js'
import { parseNumstat, totals } from './diff-stat.js'
import { exportedSymbols } from './exports.js'
import type { CandidateReport, DeletionCandidate } from './types.js'

export interface FindCandidatesInput {
  base: string
  head: string
  cwd: string
  /** Where the diff and the caller search look. Default `['src']`; `tests` is always searched for test mentions. */
  paths?: string[]
}

/** Added lines in the symbol's file, plus 50 when no test names the symbol. */
const UNTESTED_BONUS = 50

export async function findCandidates(input: FindCandidatesInput, git: Program): Promise<CandidateReport> {
  const { base, head, cwd } = input
  const paths = input.paths ?? ['src']
  const numstat = await git.run(['diff', '--numstat', '--no-renames', base, head, '--', ...paths], { cwd })
  const stats = parseNumstat(numstat.stdout)

  const candidates: DeletionCandidate[] = []
  for (const stat of stats) {
    if (stat.added === 0 || !/\.tsx?$/.test(stat.path) || stat.path.startsWith('tests/')) continue
    const source = (await git.run(['show', `${head}:${stat.path}`], { cwd })).stdout
    const exportedAtBase = await exportsAt(git, cwd, base, stat.path)
    for (const symbol of exportedSymbols(source)) {
      if (exportedAtBase.has(symbol)) continue
      const callers = (await filesNaming(git, cwd, head, symbol, [...paths, 'tests'])).filter((file) => file !== stat.path)
      if (callers.some((file) => !file.startsWith('tests/'))) continue
      const testsMention = callers.length > 0
      candidates.push({
        kind: 'dead-export',
        path: stat.path,
        symbol,
        score: stat.added + (testsMention ? 0 : UNTESTED_BONUS),
        testsMention,
        addedBy: await oldestCommitTouching(git, cwd, head, symbol, stat.path),
      })
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.symbol.localeCompare(b.symbol))

  const { files, added, deleted } = totals(stats)
  return { base, head, files, added, deleted, candidates }
}

/** The names `file` exported at `ref`. A file `ref` does not hold (the diff added it) exports nothing. */
async function exportsAt(git: Program, cwd: string, ref: string, file: string): Promise<Set<string>> {
  try {
    return new Set(exportedSymbols((await git.run(['show', `${ref}:${file}`], { cwd })).stdout))
  } catch (err) {
    if (err instanceof RunError) return new Set()
    throw err
  }
}

/** Files at `head` that hold `symbol` as a whole word. `git grep` exits 1 when nothing matches. */
async function filesNaming(git: Program, cwd: string, head: string, symbol: string, paths: string[]): Promise<string[]> {
  try {
    const result = await git.run(['grep', '-w', '-l', '-e', symbol, head, '--', ...paths], { cwd })
    return result.stdout.split('\n').filter((line) => line !== '').map((line) => line.slice(head.length + 1))
  } catch (err) {
    if (err instanceof RunError && err.code === 1) return []
    throw err
  }
}

async function oldestCommitTouching(git: Program, cwd: string, head: string, symbol: string, file: string): Promise<string | null> {
  const log = await git.run(['log', `-S${symbol}`, '--format=%H', '--reverse', head, '--', file], { cwd })
  return log.stdout.split('\n').find((line) => line !== '') ?? null
}
