// #919: scripts/test-durations.ts turns a CI log (`gh run view <id> --log`) into tests/test-durations.json, which the duration
// sequencer reads to split test files across PR runners.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseDurations } from '../../scripts/test-durations.ts'
import { tmpDir } from '../helpers/tmp.js'

const LOG = [
  'build\tRun a third\t2026-10-27T03:35:32.4844700Z  \x1b[32m✓\x1b[39m  components  tests/unit/page-row-expand.test.tsx (38 tests) 2581ms',
  'test\tRun a third\t2026-10-27T03:35:33.0000000Z  ✓  node  tests/unit/dag.test.ts (46 tests | 2 skipped) 26ms',
  'test\tRun a third\t2026-10-27T03:35:34.0000000Z  ✓  node  tests/integration/cli-bundle.test.ts (3 tests) 3340ms',
  'typecheck\tRun a third\t2026-10-27T03:35:35.0000000Z  ✓  node  tests/integration/cli-bundle.test.ts (3 tests) 2900ms',
  'test\tRun a third\t2026-10-27T03:35:36.0000000Z      ✓ keeps the node: prefix on builtins 1200ms',
  'test\tRun a third\t2026-10-27T03:35:37.0000000Z  Test Files  3 passed (3)',
].join('\n')

describe('parseDurations', () => {
  it('reads each test file and its duration from vitest summary lines, ignoring colors, skips and per-test lines', () => {
    expect(parseDurations(LOG)).toEqual({
      'tests/integration/cli-bundle.test.ts': 3340,
      'tests/unit/dag.test.ts': 26,
      'tests/unit/page-row-expand.test.tsx': 2581,
    })
  })
})

describe('scripts/test-durations.ts', () => {
  it('writes the parsed durations, sorted by path, to the --out file', () => {
    const out = join(tmpDir('test-durations-'), 'durations.json')
    const script = fileURLToPath(new URL('../../scripts/test-durations.ts', import.meta.url))
    const result = spawnSync(process.execPath, ['--experimental-strip-types', script, '--out', out], { input: LOG, encoding: 'utf8' })
    expect(result.status).toBe(0)
    const written = readFileSync(out, 'utf8')
    expect(Object.keys(JSON.parse(written))).toEqual(['tests/integration/cli-bundle.test.ts', 'tests/unit/dag.test.ts', 'tests/unit/page-row-expand.test.tsx'])
    expect(result.stdout).toMatch(/3 test files/)
  })

  it('with --merge, replaces the files the log names and keeps every other entry in the --out file', () => {
    const out = join(tmpDir('test-durations-'), 'durations.json')
    writeFileSync(out, JSON.stringify({ 'tests/unit/dag.test.ts': 999, 'tests/unit/zz-kept.test.ts': 1234 }))
    const script = fileURLToPath(new URL('../../scripts/test-durations.ts', import.meta.url))
    const result = spawnSync(process.execPath, ['--experimental-strip-types', script, '--merge', '--out', out], { input: LOG, encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({
      'tests/integration/cli-bundle.test.ts': 3340,
      'tests/unit/dag.test.ts': 26,
      'tests/unit/page-row-expand.test.tsx': 2581,
      'tests/unit/zz-kept.test.ts': 1234,
    })
  })
})
