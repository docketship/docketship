// #919: vitest's --shard cuts equal file counts in path-hash order, which put page-row-actions, page-keyboard-and-pickers and
// cli-bundle on one PR runner (42 s of file time against 27 and 30 s on the other two). The duration sequencer cuts by each
// file's recorded CI duration instead, and SHARD_HEADSTART_MS gives a runner less test work for the typecheck or build it runs.
import type { TestSpecification } from 'vitest/node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_FILE_MS, DurationSequencer, planShards } from '../helpers/duration-sequencer.js'

// pr.yml sets SHARD_HEADSTART_MS for every PR job, so each test starts from none.
beforeEach(() => {
  vi.stubEnv('SHARD_HEADSTART_MS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('planShards', () => {
  it('puts the longest files on different shards, then each next file on the least-loaded shard', () => {
    const durations = { a: 9000, b: 8000, c: 7000, d: 1000, e: 1000, f: 1000 }
    expect(planShards(['a', 'b', 'c', 'd', 'e', 'f'], durations, 3, [], 0)).toEqual([['a'], ['b', 'e'], ['c', 'd', 'f']])
  })

  it('gives a shard with a head start less of the work', () => {
    const durations = { a: 1000, b: 1000, c: 1000, d: 1000, e: 1000, f: 1000 }
    expect(planShards(['a', 'b', 'c', 'd', 'e', 'f'], durations, 3, [0, 0, 3000], 0)).toEqual([['a', 'c', 'e'], ['b', 'd', 'f'], []])
  })

  it('weighs a file with no recorded duration at DEFAULT_FILE_MS', () => {
    const plan = planShards(['new', 'known'], { known: DEFAULT_FILE_MS + 1 }, 2, [], 0)
    expect(plan).toEqual([['known'], ['new']])
  })

  it('adds the per-file overhead to every file, so many short files outweigh one slightly longer file', () => {
    const durations = { long: 1200, s1: 100, s2: 100, s3: 100 }
    expect(planShards(['long', 's1', 's2', 's3'], durations, 2, [], 0)).toEqual([['long'], ['s1', 's2', 's3']])
    expect(planShards(['long', 's1', 's2', 's3'], durations, 2, [], 1000)).toEqual([['long', 's3'], ['s1', 's2']])
  })

  it('returns the same plan whatever order the files arrive in, so every runner computes the same split', () => {
    const durations = { a: 300, b: 300, c: 200, d: 100, e: 100 }
    const forward = planShards(['a', 'b', 'c', 'd', 'e'], durations, 2, [], 0)
    expect(planShards(['e', 'd', 'c', 'b', 'a'], durations, 2, [], 0)).toEqual(forward)
  })

  it('places every file on exactly one shard', () => {
    const files = Array.from({ length: 50 }, (_, i) => `f${i}`)
    const plan = planShards(files, Object.fromEntries(files.map((f, i) => [f, (i * 37) % 900])), 3, [0, 500, 900], 200)
    expect(plan.flat().sort()).toEqual([...files].sort())
  })
})

describe('DurationSequencer.shard', () => {
  const root = '/repo'
  const spec = (path: string, project = 'node'): TestSpecification =>
    ({ moduleId: `${root}/${path}`, project: { name: project } }) as unknown as TestSpecification
  const sequencer = (index: number, count: number, durations: Record<string, number>) =>
    new DurationSequencer({ config: { root, shard: { index, count } } } as never, () => durations)

  const files = [spec('tests/unit/a.test.ts'), spec('tests/unit/b.test.tsx', 'components'), spec('tests/unit/c.test.ts'), spec('tests/unit/d.test.ts')]
  const durations = { 'tests/unit/a.test.ts': 20000, 'tests/unit/b.test.tsx': 8000, 'tests/unit/c.test.ts': 500, 'tests/unit/d.test.ts': 500 }
  const pathsOf = (specs: TestSpecification[]) => specs.map((s) => s.moduleId.slice(root.length + 1))

  it('returns the files planShards puts on the configured shard, keyed by path from the root', async () => {
    expect(pathsOf(await sequencer(1, 2, durations).shard(files))).toEqual(['tests/unit/a.test.ts'])
    expect(pathsOf(await sequencer(2, 2, durations).shard(files))).toEqual(['tests/unit/b.test.tsx', 'tests/unit/c.test.ts', 'tests/unit/d.test.ts'])
  })

  it('reads each shard head start from SHARD_HEADSTART_MS', async () => {
    vi.stubEnv('SHARD_HEADSTART_MS', '0,40000')
    expect(pathsOf(await sequencer(2, 2, durations).shard(files))).toEqual([])
  })
})
