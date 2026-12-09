// #919: vitest's --shard cuts equal file counts in path-hash order, so the slowest page tests could land on one runner (a PR run's
// three runners got 42, 30 and 27 s of file time). This sequencer cuts by each file's recorded CI duration in tests/test-durations.json:
// longest first, each file to the least-loaded shard. Every runner computes the same plan from the same file list.
// SHARD_HEADSTART_MS ("0,10000,20000") preloads each shard, in the same units as the durations, so the runner that also typechecks
// or builds gets less test work. Refresh the durations with scripts/test-durations.ts.
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { BaseSequencer, type TestSpecification, type Vitest } from 'vitest/node'

/** The weight of a test file with no recorded duration. */
export const DEFAULT_FILE_MS = 500
/** Import and environment time vitest's per-file duration leaves out (about 40% of a CI runner's worker time over 379 files). */
const PER_FILE_MS = 500

/** Splits `files` into `count` shards. `headstart[i]` preloads shard i; ties go to the lower shard and the earlier path. */
export function planShards(files: string[], durations: Record<string, number>, count: number, headstart: number[], perFileMs = PER_FILE_MS): string[][] {
  const weight = (file: string) => (durations[file] ?? DEFAULT_FILE_MS) + perFileMs
  const loads = Array.from({ length: count }, (_, i) => headstart[i] ?? 0)
  const shards: string[][] = Array.from({ length: count }, () => [])
  const ordered = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0))
  for (const file of ordered) {
    let target = 0
    for (let i = 1; i < count; i++) if ((loads[i] as number) < (loads[target] as number)) target = i
    loads[target] = (loads[target] as number) + weight(file)
    ;(shards[target] as string[]).push(file)
  }
  return shards
}

const readDurations = (root: string): Record<string, number> => {
  try {
    return JSON.parse(readFileSync(join(root, 'tests/test-durations.json'), 'utf8')) as Record<string, number>
  } catch {
    return {}
  }
}

export class DurationSequencer extends BaseSequencer {
  private readonly loadDurations: (root: string) => Record<string, number>

  constructor(ctx: Vitest, loadDurations: (root: string) => Record<string, number> = readDurations) {
    super(ctx)
    this.loadDurations = loadDurations
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config
    if (!shard) return files
    const keyOf = (spec: TestSpecification) => relative(root, spec.moduleId).split('\\').join('/')
    const headstart = (process.env.SHARD_HEADSTART_MS ?? '').split(',').filter(Boolean).map(Number)
    const plan = planShards([...new Set(files.map(keyOf))], this.loadDurations(root), shard.count, headstart)
    const mine = new Set(plan[shard.index - 1] ?? [])
    return files.filter((spec) => mine.has(keyOf(spec)))
  }
}
