// docketship#408: the real billing, transcript and slop sources behind `measureSourcedScores` (audit-sources.ts). Each takes its process runner or file reader as an argument, so a test passes a fake.
// Billing runs `aws ce get-cost-and-usage` with the profile the registry entry names (read-only: Cost Explorer has no write call). Slop runs `rg` and `knip` in the repo checkout.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { knipFindingCount, SLOP_CATALOG, SLOP_GLOBS, sumRgCounts } from '../../../src/core/audit-sources.ts'
import { RunError, type RunOptions, type RunResult } from '../../../src/ports/types.ts'
import type { CloudBilling, SlopSource, TranscriptFile, TranscriptSource } from './audit-sources.ts'

/** Runs a program and resolves its result; a non-zero exit rejects with a `RunError` (`ports().env.run`). */
export type RunProgram = (file: string, args: readonly string[], opts?: RunOptions) => Promise<RunResult>

const AWS_TIMEOUT_MS = 60_000
const RG_TIMEOUT_MS = 5 * 60_000
const KNIP_TIMEOUT_MS = 10 * 60_000
const KNIP_CONFIGS = ['knip.json', 'knip.jsonc', '.knip.json', '.knip.jsonc', 'knip.ts', 'knip.config.ts']

/** The first of the month and the day after `now`, as `YYYY-MM-DD`: Cost Explorer's `End` is exclusive. */
function monthSpan(now: Date): { start: string; end: string } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) }
}

/** `CloudBilling` over the AWS CLI's Cost Explorer: the month's unblended cost, summed over the periods it returns. */
export function awsBilling(run: RunProgram, now: () => Date): CloudBilling {
  return {
    async monthToDateUsd(profile) {
      const { start, end } = monthSpan(now())
      const args = ['ce', 'get-cost-and-usage', '--profile', profile, '--time-period', `Start=${start},End=${end}`, '--granularity', 'MONTHLY', '--metrics', 'UnblendedCost', '--output', 'json']
      const parsed: unknown = JSON.parse((await run('aws', args, { timeoutMs: AWS_TIMEOUT_MS })).stdout)
      const periods = (parsed as { ResultsByTime?: Array<{ Total?: { UnblendedCost?: { Amount?: string } } }> }).ResultsByTime
      if (!Array.isArray(periods)) throw new Error('aws ce returned no ResultsByTime')
      return periods.reduce((sum, period) => sum + Number(period.Total?.UnblendedCost?.Amount ?? 0), 0)
    },
  }
}

/** The `rg` arguments that count the catalog's matches under the working directory. */
export function slopRgArgs(): string[] {
  return ['--count-matches', '--no-messages', ...SLOP_GLOBS.flatMap((glob) => ['-g', glob]), ...SLOP_CATALOG.flatMap((entry) => ['-e', entry.pattern]), '--', '.']
}

/** The stdout of a run that may exit non-zero: `rg` exits 1 for no match and `knip` exits 1 for findings, and both still print what they found. */
async function stdoutOf(run: RunProgram, file: string, args: readonly string[], opts: RunOptions): Promise<string> {
  try {
    return (await run(file, args, opts)).stdout
  } catch (error) {
    if (error instanceof RunError && typeof error.code === 'number' && error.code <= 2 && !error.killed) return error.stdout
    throw error
  }
}

/** `SlopSource` over `rg` and, where the checkout configures it, `knip`. */
export function slopSource(run: RunProgram, exists: (path: string) => boolean = existsSync, hasKnipKey: (dir: string) => boolean = packageNamesKnip): SlopSource {
  return {
    async catalogMatches(dir) {
      if (!exists(dir)) return null
      return sumRgCounts(await stdoutOf(run, 'rg', slopRgArgs(), { cwd: dir, timeoutMs: RG_TIMEOUT_MS }))
    },
    async knipFindings(dir) {
      if (!KNIP_CONFIGS.some((name) => exists(join(dir, name))) && !hasKnipKey(dir)) return null
      const found = knipFindingCount(await stdoutOf(run, 'pnpm', ['exec', 'knip', '--reporter', 'json'], { cwd: dir, timeoutMs: KNIP_TIMEOUT_MS }))
      if (found === null) throw new Error('knip printed no JSON report')
      return found
    },
  }
}

/** True when the checkout's `package.json` has a `knip` key. */
function packageNamesKnip(dir: string): boolean {
  try {
    return 'knip' in (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>)
  } catch {
    return false
  }
}

/** Every `*.jsonl` file under `<root>/<project dir>/`, and the subagent transcripts one level further down (`<session>/subagents/`). */
function listJsonl(roots: readonly string[]): TranscriptFile[] {
  const files: TranscriptFile[] = []
  const add = (path: string): void => {
    try {
      const stat = statSync(path)
      files.push({ path, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // A file removed between the listing and the stat is not a transcript tonight.
    }
  }
  const names = (dir: string): string[] => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  }
  for (const root of roots) {
    for (const project of names(root)) {
      for (const entry of names(join(root, project))) {
        if (entry.endsWith('.jsonl')) add(join(root, project, entry))
        else for (const sub of names(join(root, project, entry, 'subagents'))) if (sub.endsWith('.jsonl')) add(join(root, project, entry, 'subagents', sub))
      }
    }
  }
  return files
}

/** `TranscriptSource` over the transcript roots on this machine (`~/.claude/projects` and each swapped account's `projects`). */
export function transcriptFiles(roots: () => readonly string[]): TranscriptSource {
  return {
    list: async () => listJsonl(roots()),
    read: async (path, from) => {
      const handle = await open(path, 'r')
      try {
        const size = (await handle.stat()).size
        const buffer = Buffer.alloc(Math.max(0, size - from))
        await handle.read(buffer, 0, buffer.length, from)
        return buffer.toString('utf8')
      } finally {
        await handle.close()
      }
    },
  }
}
