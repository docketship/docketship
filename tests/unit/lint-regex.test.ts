// #238: `pnpm lint` runs scripts/lint-regex.ts, which fails on a regex over the complexity budget (a pattern over 60 characters, 4 or more
// alternations, any lookaround, 3 or more capture groups) and on a pattern that parses Markdown syntax, unless a baseline entry covers the site.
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

async function lint(cwd: string, args: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { cwd })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failed.code ?? -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }
}

function project(files: Record<string, string>): string {
  const root = tmpDir('lint-regex-')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const LONG = 'abcdefghij'.repeat(6) + 'k'

describe('scripts/lint-regex.ts', () => {
  it('names file:line:col for each regex over the budget and for each Markdown-syntax pattern', async () => {
    const root = project({
      'src/bad.ts': [
        `export const long = /${LONG}/`,
        'export const alt = /a|b|c|d|e/',
        'export const look = /a(?=b)/',
        'export const groups = /(a)(b)(c)/',
        "export const heading = new RegExp('^#+ ')",
        'export const fence = /```[a-z]*/',
      ].join('\n'),
    })
    const result = await lint(root)
    expect(result.code).toBe(1)
    expect(result.stdout.trim().split('\n')).toEqual([
      expect.stringMatching(/^src\/bad\.ts:1:\d+ .*over 60/),
      expect.stringMatching(/^src\/bad\.ts:2:\d+ .*alternation/),
      expect.stringMatching(/^src\/bad\.ts:3:\d+ .*lookaround/),
      expect.stringMatching(/^src\/bad\.ts:4:\d+ .*capture group/),
      expect.stringMatching(/^src\/bad\.ts:5:\d+ .*Markdown/),
      expect.stringMatching(/^src\/bad\.ts:6:\d+ .*Markdown/),
    ])
  })

  it('passes a regex inside the budget, escaped pipes and parens, and classes holding metacharacters', async () => {
    const root = project({
      'src/ok.ts': [
        'export const sha = /^[0-9a-f]{7,40}$/',
        'export const three = /a|b|c|d/',
        'export const escaped = /a\\|b\\|c\\|d\\|e\\(f\\)/',
        'export const klass = /[|(?=)#]+/',
        'export const groups = /(a)(b)(?:c)/',
        "export const dyn = new RegExp(`^${'x'}$`)",
        "export const slug = new RegExp('^[a-z0-9-]+$')",
      ].join('\n'),
    })
    const result = await lint(root)
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: '' })
  })

  it('covers packages/<name>/src as well as src', async () => {
    const root = project({ 'packages/hub/src/bad.ts': 'export const look = /a(?!b)/' })
    const result = await lint(root)
    expect(result.code).toBe(1)
    expect(result.stdout).toMatch(/^packages\/hub\/src\/bad\.ts:1:\d+ /)
  })

  it('passes a baselined site keyed by file and pattern hash, even after the line moves', async () => {
    const root = project({ 'src/bad.ts': 'export const look = /a(?=b)/\n' })
    const written = await lint(root, ['--update-baseline'])
    expect(written.code).toBe(0)
    writeFileSync(join(root, 'src/bad.ts'), '// moved down\n\n\nexport const look = /a(?=b)/\n')
    const result = await lint(root)
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: '' })
  })

  it('fails a second site of a baselined pattern in the same file', async () => {
    const root = project({ 'src/bad.ts': 'export const look = /a(?=b)/\n' })
    await lint(root, ['--update-baseline'])
    writeFileSync(join(root, 'src/bad.ts'), 'export const look = /a(?=b)/\nexport const again = /a(?=b)/\n')
    const result = await lint(root)
    expect(result.code).toBe(1)
    expect(result.stdout).toMatch(/^src\/bad\.ts:2:\d+ .*lookaround/)
  })

  it('fails a baseline entry that no longer matches a site', async () => {
    const root = project({ 'src/bad.ts': 'export const look = /a(?=b)/\n' })
    await lint(root, ['--update-baseline'])
    writeFileSync(join(root, 'src/bad.ts'), 'export const look = /ab/\n')
    const result = await lint(root)
    expect(result.code).toBe(1)
    expect(result.stdout).toMatch(/^scripts\/lint-regex-baseline\.json .*src\/bad\.ts.*no longer matches/)
  })

  // REGEX-248: an allowlisted file may hold any regex, so it needs a corpus test with a positive and a negative look-alike case.
  const ALLOWED = { 'src/markdown/parse.ts': 'export const heading = /^#+ /\nexport const look = /a(?=b)/\n', 'scripts/lint-regex-baseline.json': JSON.stringify({ allowlist: ['src/markdown/parse.ts'], entries: [] }) }
  const CORPUS = 'tests/unit/regex-corpus/parse.test.ts'

  it('passes every site in an allowlisted file that has a corpus test with a positive and a negative case', async () => {
    const root = project({ ...ALLOWED, [CORPUS]: "describe('positive: lines the parser reads', () => { it('a heading', () => {}) })\ndescribe('negative: look-alikes it leaves alone', () => { it('a hash in prose', () => {}) })\n" })
    const result = await lint(root)
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: '' })
  })

  it('fails an allowlisted file with no corpus test, naming the file the test must be at', async () => {
    const result = await lint(project(ALLOWED))
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('scripts/lint-regex-baseline.json allowlisted file src/markdown/parse.ts has no corpus test tests/unit/regex-corpus/parse.test.ts')
  })

  it('fails a corpus test that lacks a negative case, and one that lacks a positive case', async () => {
    const noNegative = await lint(project({ ...ALLOWED, [CORPUS]: "it('positive: a heading', () => {})\n" }))
    expect(noNegative.code).toBe(1)
    expect(noNegative.stdout).toContain('tests/unit/regex-corpus/parse.test.ts has no negative case')
    const noPositive = await lint(project({ ...ALLOWED, [CORPUS]: "it('negative: a hash in prose', () => {})\n" }))
    expect(noPositive.code).toBe(1)
    expect(noPositive.stdout).toContain('tests/unit/regex-corpus/parse.test.ts has no positive case')
  })

  it('does not count a case named in a comment or a string that is not a test title', async () => {
    const result = await lint(project({ ...ALLOWED, [CORPUS]: "// positive and negative cases go here\nconst note = 'positive negative'\n" }))
    expect(result.code).toBe(1)
  })

  it('passes on this repository, and `pnpm lint` runs it', async () => {
    expect(JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts.lint).toContain('scripts/lint-regex.ts')
    const result = await lint(repoRoot)
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: '' })
  }, 60_000)
})
