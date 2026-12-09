// #1037: scripts/per-file-coverage.ts measures each test file's covered src/ lines alone (v8 coverage) and turns the raw
// measurement into docs/analysis/ report: redundant test files with their covering files and seconds saved, and the lines
// exactly one test file covers per src/ file.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { coverageToLines } from '../../scripts/per-file-coverage.ts'
import { tmpDir } from '../helpers/tmp.js'

const SCRIPT = fileURLToPath(new URL('../../scripts/per-file-coverage.ts', import.meta.url))

// Three test files over two src files: a is a unit file an integration file covers whole (deletion candidate), c holds one
// unique line (merge candidate), e is an integration file other integration files cover (not a rule candidate), and config
// covers no src/ line and is judged by its assertions instead.
const DATA = {
  meta: { commit: 'abc1234', date: '2026-10-29', testFiles: 5, tests: 12, summedMs: 2300 },
  files: {
    'tests/unit/a.test.ts': { ok: true, tests: 2, ms: 500, src: { 'src/x.ts': [[1, 10]] } },
    'tests/integration/b.test.ts': { ok: true, tests: 4, ms: 1200, src: { 'src/x.ts': [[1, 12]], 'src/y.ts': [[1, 5]] } },
    'tests/unit/c.test.ts': { ok: true, tests: 1, ms: 300, src: { 'src/y.ts': [[1, 5], [7, 7]] } },
    'tests/integration/e.test.ts': { ok: true, tests: 3, ms: 200, src: { 'src/x.ts': [[1, 8]] } },
    'tests/unit/config.test.ts': { ok: true, tests: 2, ms: 100, src: {} },
  },
}

function writeData(dir: string): string {
  const data = join(dir, 'data.json')
  writeFileSync(data, JSON.stringify(DATA))
  return data
}

describe('coverageToLines', () => {
  it('keeps only src/ files, expands executed statement ranges, and carves out statements that never ran', () => {
    const lines = coverageToLines({
      '/repo/src/x.ts': {
        statementMap: {
          '0': { start: { line: 3, column: 0 }, end: { line: 5, column: 1 } },
          '1': { start: { line: 8, column: 0 }, end: { line: 8, column: 9 } },
          '2': { start: { line: 12, column: 0 }, end: { line: 20, column: 1 } },
          '3': { start: { line: 15, column: 4 }, end: { line: 17, column: 5 } },
        },
        s: { '0': 1, '1': 0, '2': 1, '3': 0 },
      },
      '/repo/tests/unit/a.test.ts': { statementMap: { '0': { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } }, s: { '0': 7 } },
    })
    expect(lines).toEqual({ 'src/x.ts': [[3, 5], [12, 14], [18, 20]] })
  })
})

describe('scripts/per-file-coverage.ts --report', () => {
  it('lists each redundant test file with the files that cover it and its seconds saved', () => {
    const dir = tmpDir('per-file-coverage-')
    const out = join(dir, 'report.md')
    const result = spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, '--report', '--data', writeData(dir), '--out', out], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const md = readFileSync(out, 'utf8')
    // a is fully covered by the integration file b: deletion candidate, 0.5 s saved. e is an integration file, so it is
    // redundant but never a rule candidate (the rule is about unit files).
    const deletion = md.slice(md.indexOf('## Deletion candidates: unit files covered by integration'), md.indexOf('## Deletion candidates: other fully redundant'))
    expect(deletion).toContain('tests/unit/a.test.ts')
    expect(deletion).toContain('tests/integration/b.test.ts')
    expect(deletion).not.toContain('tests/integration/e.test.ts')
    expect(deletion).toMatch(/0\.5 s/)
    const other = md.slice(md.indexOf('## Deletion candidates: other fully redundant'), md.indexOf('## Merge candidates'))
    expect(other).toContain('tests/integration/e.test.ts')
    expect(result.stdout).toMatch(/2 redundant/)
  })

  it('lists the lines exactly one test file covers per src/ file, and the merge candidates that hold them', () => {
    const dir = tmpDir('per-file-coverage-')
    const out = join(dir, 'report.md')
    const result = spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, '--report', '--data', writeData(dir), '--out', out], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const md = readFileSync(out, 'utf8')
    const unique = md.slice(md.indexOf('## Lines covered by exactly one test file'))
    expect(unique).toContain('src/y.ts')
    expect(unique).toContain('tests/unit/c.test.ts')
    expect(unique.slice(unique.indexOf('src/y.ts'))).toContain('7')
    const merge = md.slice(md.indexOf('## Merge candidates'))
    expect(merge.slice(0, merge.indexOf('\n## '))).toContain('tests/unit/c.test.ts')
  })

  it('judges a test file that covers no src/ line by its assertions, not as a deletion candidate', () => {
    const dir = tmpDir('per-file-coverage-')
    const out = join(dir, 'report.md')
    const result = spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, '--report', '--data', writeData(dir), '--out', out], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const md = readFileSync(out, 'utf8')
    const deletion = md.slice(md.indexOf('## Deletion candidates'), md.indexOf('## Merge candidates'))
    expect(deletion).not.toContain('tests/unit/config.test.ts')
    expect(md).toContain('tests/unit/config.test.ts')
  })
})

describe('scripts/per-file-coverage.ts --check', () => {
  it('regenerates the report from the raw measurement and fails when the report is stale', () => {
    const dir = tmpDir('per-file-coverage-')
    const data = writeData(dir)
    const out = join(dir, 'report.md')
    expect(spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, '--report', '--data', data, '--out', out], { encoding: 'utf8' }).status).toBe(0)
    const fresh = spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, '--check', '--data', data, '--report', out], { encoding: 'utf8' })
    expect(fresh.status).toBe(0)
    expect(fresh.stdout).toMatch(/report matches/)
    writeFileSync(out, readFileSync(out, 'utf8') + '\nstale line\n')
    const stale = spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, '--check', '--data', data, '--report', out], { encoding: 'utf8' })
    expect(stale.status).toBe(1)
    expect(stale.stdout).toMatch(/report is stale/)
  })
})
