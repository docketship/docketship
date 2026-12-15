// #238: `scripts/lint-regex.ts --list` prints one `file:line bucket` row per baselined site; the checked-in baseline keeps `pnpm lint` green.
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(repoRoot, 'scripts', 'lint-regex.ts')
const run = promisify(execFile)
const lint = async (cwd: string, args: string[]): Promise<string> => (await run(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { cwd })).stdout

describe('scripts/lint-regex.ts --list', () => {
  it('prints one file:line bucket row per baselined site, sorted by file and line', async () => {
    const root = tmpDir('lint-regex-list-')
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/a.ts'), ['export const look = /a(?=b)/', 'export const heading = /^#+ /', 'export const alt = /a|b|c|d|e/'].join('\n'))
    writeFileSync(join(root, 'src/b.ts'), 'export const look = /a(?=b)/\nexport const again = /a(?=b)/\n')
    await lint(root, ['--update-baseline'])
    expect((await lint(root, ['--list'])).trim().split('\n')).toEqual(['src/a.ts:1 other', 'src/a.ts:2 markdown', 'src/a.ts:3 other', 'src/b.ts:1 other', 'src/b.ts:2 other'])
  })

  it('prints a row for every site the checked-in baseline covers', async () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { entries: { count: number }[] }
    const expected = baseline.entries.reduce((sum, entry) => sum + entry.count, 0)
    const rows = (await lint(repoRoot, ['--list'])).trim().split('\n')
    expect(rows).toHaveLength(expected)
    expect(rows.every((row) => /^\S+:\d+ \S+$/.test(row))).toBe(true)
  })
})
