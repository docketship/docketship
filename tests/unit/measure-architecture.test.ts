// #3002: scripts/measure-architecture.ts re-measures the counts that docs/architecture/tests.md and composition.md carry.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

const script = fileURLToPath(new URL('../../scripts/measure-architecture.ts', import.meta.url))

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

function run(command: string, root: string) {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', script, command, '--root', root], { encoding: 'utf8' })
  expect(result.status).toBe(0)
  return result.stdout
}

describe('measure-architecture tests', () => {
  it('counts test files, newline characters and it/test lines per directory, and skips helpers that are not test files', () => {
    const root = tmpDir('measure-arch-')
    put(root, 'tests/unit/a.test.ts', "it('x', () => {})\n  test.each([1])('y', () => {})\n")
    put(root, 'tests/unit/sub/b.test.tsx', "describe('d', () => {\n  it('z', () => {})\n})\n")
    put(root, 'tests/unit/helper.ts', "it('not counted', () => {})\n")
    put(root, 'tests/integration/c.test.ts', "it('w', () => {})\n")
    expect(run('tests', root).trim().split('\n')).toEqual([
      'tests/unit: 2 files, 5 lines, 3 it/test lines',
      'tests/integration: 1 files, 1 lines, 1 it/test lines',
      'tests/contract: 0 files, 0 lines, 0 it/test lines',
      'total: 3 files, 6 lines, 4 it/test lines',
    ])
  })
})

describe('measure-architecture layers', () => {
  it('counts a forward import in the importer-row cell, a backward import to the right of the diagonal, and leaves same-layer and unmapped imports out', () => {
    const root = tmpDir('measure-arch-')
    put(root, 'src/ports/types.ts', 'export type P = 1\n')
    put(root, 'src/ports/index.ts', "import type { P } from './types.js'\nexport type Q = P\n")
    put(root, 'src/core/model.ts', "import type { P } from '../ports/types.js'\nimport { x } from '../audit/x.js'\nexport type M = P\n")
    put(root, 'src/audit/x.ts', 'export const x = 1\n')
    put(root, 'src/ports/compose.ts', "import { m } from '../core/model.js'\nexport const c = m\n")
    put(root, 'src/cli/commands/policy-cli.ts', "import { m } from '../../core/model.js'\nexport const p = m\n")
    put(root, 'relay/src/index.ts', "export { m } from '../../src/core/model.js'\n")
    const out = run('layers', root)
    const rows = Object.fromEntries(
      out
        .split('\n')
        .filter((line) => /^\| \d/.test(line))
        .map((line) => {
          const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
          return [cells[0] as string, cells.slice(1)]
        }),
    )
    // Row 2 (core) imports ports once (to step 1). The audit import is unmapped. Row 1 (ports) imports core once (backward, step 2).
    expect(rows['2 core']?.[0]).toBe('1')
    expect(rows['1 ports-adapters']?.[1]).toBe('1')
    // A `*-cli.ts` file under src/cli/ is step 13, and relay/ is step 6.
    expect(rows['13 hooks+cli']?.[1]).toBe('1')
    expect(rows['6 mirror-relay-app']?.[1]).toBe('1')
    expect(out).toContain('backward imports (a cell to the right of the diagonal): 1')
    expect(out).toContain('forward imports: 3')
  })

  it('prints the same 13-row matrix on an empty tree', () => {
    const out = run('layers', tmpDir('measure-arch-'))
    expect(out.split('\n').filter((line) => /^\| \d/.test(line))).toHaveLength(13)
    expect(out).toContain('backward imports (a cell to the right of the diagonal): 0')
  })
})

// #3086: the `groups` and `classes` commands reproduce the module-group table and the class counts of tests.md.
function rowsOf(out: string, firstCell: RegExp): Record<string, string[]> {
  return Object.fromEntries(
    out
      .split('\n')
      .filter((line) => firstCell.test(line.split('|')[1]?.trim() ?? ''))
      .map((line) => {
        const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
        return [cells[0] as string, cells.slice(1)]
      }),
  )
}

describe('measure-architecture groups', () => {
  it('files each test under the module group it imports most, breaks a tie toward the first import, and ignores vi.mock paths', () => {
    const root = tmpDir('measure-arch-')
    for (const path of ['src/core/a.ts', 'src/core/b.ts', 'src/page/p.ts', 'src/ports/p.ts', 'src/server.ts', 'src/cli.ts', 'scripts/s.ts', 'src/shell/s.ts']) {
      put(root, path, 'export const x = 1\n')
    }
    put(root, 'tests/unit/most.test.ts', "import '../../src/page/p.js'\nimport '../../src/core/a.js'\nimport '../../src/core/b.js'\n")
    put(root, 'tests/unit/tie.test.ts', "import '../../src/page/p.js'\nimport '../../src/core/a.js'\n")
    put(root, 'tests/unit/mocked.test.ts', "vi.mock('../../src/server.js', () => ({}))\nconst { main } = await import('../../src/cli.js')\nimport '../../src/shell/s.js'\n")
    put(root, 'tests/unit/others.test.ts', "import '../../scripts/s.js'\n")
    put(root, 'tests/unit/ports.test.ts', "import '../../src/ports/p.js'\n")
    put(root, 'tests/unit/meta.test.ts', "import { readFileSync } from 'node:fs'\n")
    put(root, 'tests/integration/core.test.ts', "import '../../src/core/a.js'\n\n\n")
    put(root, 'tests/contract/page.test.ts', "import '../../src/page/p.js'\n")
    const rows = rowsOf(run('groups', root), /.+/)
    // [unit files, unit lines, integration files, integration lines, contract files, ratio, unit files classed internal]
    expect(rows.core).toEqual(['1', '3', '1', '3', '0', '1.00', '1'])
    expect(rows.page).toEqual(['1', '2', '0', '0', '1', 'no integration file', '1'])
    expect(rows['other:src-root-files']).toEqual(['1', '3', '0', '0', '0', 'no integration file', '0'])
    expect(rows['other:scripts-launchd']?.[0]).toBe('1')
    expect(rows['other:ports']?.[0]).toBe('1')
    expect(rows['repo meta (installers, CI, manifests; no src import)']).toEqual(['1', '1', '0', '0', '0', 'no integration file', '0'])
    expect(rows.server).toBeUndefined()
    expect(rows['**Total**']).toEqual(['6', '11', '1', '3', '1', '3.67', '4'])
  })

  it('prints the header and a zero total row on an empty tree', () => {
    const out = run('groups', tmpDir('measure-arch-'))
    expect(out.split('\n')[0]).toContain('| Module group | Unit files |')
    expect(rowsOf(out, /Total/)['**Total**']).toEqual(['0', '0', '0', '0', '0', 'no integration file', '0'])
  })
})

describe('measure-architecture classes', () => {
  it('classes each test by the first matching rule, counts a relay/ import as a source import, and matches serve( inside observe(', () => {
    const root = tmpDir('measure-arch-')
    for (const path of ['src/core/a.ts', 'src/a-cli.ts', 'relay/src/index.ts']) put(root, path, 'export const x = 1\n')
    put(root, 'tests/contract/c.test.ts', "import '../../src/core/a.js'\n")
    put(root, 'tests/unit/http.test.ts', "import '../../src/a-cli.js'\nawait app.request('/x')\n")
    put(root, 'tests/unit/observe.test.ts', "import '../../src/core/a.js'\nawait observe('x')\n")
    put(root, 'tests/unit/url-fetch.test.ts', "import '../../src/core/a.js'\nawait fetch(`${url}/api/rows`)\n")
    put(root, 'tests/unit/cli.test.ts', "import '../../src/a-cli.js'\nconst fake = () => 1\nfakeClock()\n")
    put(root, 'tests/unit/exit.test.ts', "import '../../src/core/a.js'\nexpect(result.exitCode).toBe(0)\n")
    put(root, 'tests/unit/fake.test.ts', "import '../../src/core/a.js'\nconst f = fakeClock()\n")
    put(root, 'tests/unit/bare-fake.test.ts', "import '../../src/core/a.js'\nconst fake = () => 1\n")
    put(root, 'tests/unit/relay.test.ts', "import '../../relay/src/index.js'\n")
    put(root, 'tests/integration/none.test.ts', "expect(1).toBe(1)\n")
    const out = run('classes', root)
    const rows = rowsOf(out, /^(boundary|internal|no-src|\*\*Total)/)
    // [unit files, unit lines, integration files, integration lines, contract files]
    expect(rows['boundary-http']?.slice(0, 2)).toEqual(['3', '6'])
    expect(rows['boundary-cli']?.slice(0, 2)).toEqual(['2', '5'])
    expect(rows['boundary-port-fake']?.slice(0, 2)).toEqual(['1', '2'])
    expect(rows['boundary-contract']).toEqual(['0', '0', '0', '0', '1'])
    expect(rows.internal?.slice(0, 2)).toEqual(['2', '3'])
    expect(rows['no-src']).toEqual(['0', '0', '1', '1', '0'])
    expect(out).toContain('| Boundary (http, cli, port-fake, contract) | 7 |')
    expect(out).toContain('| Internal | 2 (2 unit, 0 integration) |')
    expect(out).toContain('| No src import | 1 | 1 |')
  })
})

// #3284: the `largest` command reproduces "The 30 largest internal files" table of tests.md.
describe('measure-architecture largest', () => {
  it('lists internal files by lines across unit and integration, with dominant group, same-stem subject, call-count lines and recorded duration', () => {
    const root = tmpDir('measure-arch-')
    for (const path of ['src/core/alpha.ts', 'src/core/beta.ts', 'src/page/gamma.tsx', 'src/page/dup.ts', 'src/core/dup.ts']) {
      put(root, path, 'export const x = 1\n')
    }
    // alpha: 4 lines, 2 of them call-count lines (a line with two matchers counts once, as `rg -c` does).
    put(
      root,
      'tests/unit/core/alpha.test.ts',
      "import '../../../src/core/alpha.js'\nexpect(f).toHaveBeenCalledTimes(1)\nexpect(f).toHaveBeenCalledOnce(); expect(f.mock.calls).toEqual([])\nit('x', () => {})\n",
    )
    put(root, 'tests/integration/gamma-flow.test.tsx', "import '../../src/page/gamma.js'\nimport '../../src/page/gamma.js'\n\n\n\nit('y', () => {})\n")
    put(root, 'tests/unit/dup.test.ts', "import '../../src/page/dup.js'\n")
    put(root, 'tests/unit/tie.test.ts', "import '../../src/core/beta.js'\n")
    put(root, 'tests/unit/http.test.ts', "import '../../src/core/beta.js'\n".repeat(9) + "await app.request('/x')\n")
    put(root, 'tests/unit/meta.test.ts', "import { readFileSync } from 'node:fs'\n".repeat(9))
    put(root, 'tests/test-durations.json', JSON.stringify({ 'tests/unit/core/alpha.test.ts': 33, 'tests/unit/dup.test.ts': 7 }))
    const out = run('largest', root).trim().split('\n')
    expect(out[0]).toBe('| # | File | Lines | Dominant src module | Subject (same-stem src file) | Call-count assertions | Duration ms |')
    expect(out[1]).toBe('|---:|---|---:|---|---|---:|---:|')
    expect(out.slice(2, 6)).toEqual([
      "| 1 | `tests/integration/gamma-flow.test.tsx` | 6 | page | none | 0 | not recorded |",
      "| 2 | `tests/unit/core/alpha.test.ts` | 4 | core | `src/core/alpha.ts` | 2 | 33 |",
      // `dup` has two same-stem files; the one the test imports wins.
      "| 3 | `tests/unit/dup.test.ts` | 1 | page | `src/page/dup.ts` | 0 | 7 |",
      // equal lines sort by path
      "| 4 | `tests/unit/tie.test.ts` | 1 | core | none | 0 | not recorded |",
    ])
    expect(out).toHaveLength(8)
    expect(out[7]).toBe('Top 30 internal files hold 12 lines of the 12 lines in all internal files.')
  })

  it('stops at 30 rows and states the share of all internal lines', () => {
    const root = tmpDir('measure-arch-')
    put(root, 'src/core/a.ts', 'export const x = 1\n')
    for (let i = 0; i < 32; i++) put(root, `tests/unit/f${String(i).padStart(2, '0')}.test.ts`, "import '../../src/core/a.js'\n".repeat(i + 1))
    const out = run('largest', root).trim().split('\n')
    expect(out.filter((line) => /^\| \d+ \|/.test(line))).toHaveLength(30)
    expect(out[2]).toContain('`tests/unit/f31.test.ts` | 32 |')
    expect(out.at(-1)).toBe('Top 30 internal files hold 525 lines of the 528 lines in all internal files.')
  })

  it('prints the header and a zero line on an empty tree', () => {
    const out = run('largest', tmpDir('measure-arch-')).trim().split('\n')
    expect(out[0]).toContain('| # | File | Lines |')
    expect(out.at(-1)).toBe('Top 30 internal files hold 0 lines of the 0 lines in all internal files.')
  })
})
