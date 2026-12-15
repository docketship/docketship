// #1069: `pnpm lint` runs scripts/lint-io.ts, which fails on direct I/O (`process.env`, `Date.now()`, `new Date()`, `child_process`,
// `node:sqlite`, the global `fetch`) anywhere under the source root except its `adapters/` directory.
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(repoRoot, 'scripts', 'lint-io.ts')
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
  const root = tmpDir('lint-io-')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

describe('scripts/lint-io.ts', () => {
  it('names the file and line of every banned I/O form outside src/adapters', async () => {
    const root = project({
      'src/bad.ts': [
        "import { execFile } from 'node:child_process'",
        "import { spawn } from 'child_process'",
        "import { DatabaseSync } from 'node:sqlite'",
        "const { DatabaseSync: D } = createRequire(import.meta.url)('node:sqlite')",
        'const home = process.env.HOME',
        'const stamp = Date.now()',
        'const today = new Date()',
        "const body = await fetch('https://example.com')",
        'const reader = { fetch }',
        "const cp = await import('node:child_process')",
        "export * from 'node:child_process'",
      ].join('\n'),
    })
    const result = await lint(root)
    expect(result.code).toBe(1)
    const lines = result.stdout.trim().split('\n')
    expect(lines).toEqual([
      expect.stringMatching(/^src\/bad\.ts:1:\d+ .*node:child_process/),
      expect.stringMatching(/^src\/bad\.ts:2:\d+ .*child_process/),
      expect.stringMatching(/^src\/bad\.ts:3:\d+ .*node:sqlite/),
      expect.stringMatching(/^src\/bad\.ts:4:\d+ .*node:sqlite/),
      expect.stringMatching(/^src\/bad\.ts:5:\d+ .*process\.env/),
      expect.stringMatching(/^src\/bad\.ts:6:\d+ .*Date\.now\(\)/),
      expect.stringMatching(/^src\/bad\.ts:7:\d+ .*new Date\(\)/),
      expect.stringMatching(/^src\/bad\.ts:8:\d+ .*fetch/),
      expect.stringMatching(/^src\/bad\.ts:9:\d+ .*fetch/),
      expect.stringMatching(/^src\/bad\.ts:10:\d+ .*node:child_process/),
      expect.stringMatching(/^src\/bad\.ts:11:\d+ .*node:child_process/),
    ])
  })

  it('passes pure uses, type imports, local fetch bindings, comments and strings', async () => {
    const root = project({
      'src/ok.tsx': [
        "import type { DatabaseSync } from 'node:sqlite'",
        "import { type ChildProcess } from 'node:child_process'",
        '// process.env.HOME, Date.now() and new Date() in a comment',
        "const text = 'process.env.HOME Date.now() new Date() fetch(url)'",
        "const parsed = new Date('2026-10-29T00:00:00Z')",
        'const later = new Date(parsed.getTime() + 1)',
        'export async function read(fetch: (url: string) => Promise<Response>, deps: { fetch: typeof globalThis.fetch }, db: DatabaseSync) {',
        "  await fetch('https://example.com')",
        "  await deps.fetch('https://example.com')",
        '  const { fetch: inner } = deps',
        '  return { fetch: inner, child: undefined as ChildProcess | undefined, db, at: <time dateTime={later.toISOString()} /> }',
        '}',
        'export function nested(ctx: { process: { env: Record<string, string> } }) {',
        '  const fetch = (url: string) => url',
        '  return [fetch("x"), ctx.process.env]',
        '}',
      ].join('\n'),
    })
    const result = await lint(root)
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  it('exempts every file under src/adapters', async () => {
    const root = project({
      'src/adapters/node.ts': ["import { execFile } from 'node:child_process'", 'export const now = () => Date.now()', 'export const env = () => process.env', 'export const get = (url: string) => fetch(url)'].join('\n'),
      'src/adapters/deep/db.ts': "import { DatabaseSync } from 'node:sqlite'\nexport const at = () => new Date()",
    })
    expect(await lint(root)).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  it('fails on a statement that drops the promise a .finally() returns, under src/ and packages/*/src/', async () => {
    const root = project({
      'packages/hub/src/dropped.ts': [
        'declare function work(): Promise<void>',
        'declare const run: Promise<void>',
        'export function start() {',
        '  void work().finally(() => undefined)',
        '  run.finally(() => undefined)',
        '  void (work().finally(() => undefined))',
        '  void work()?.finally(() => undefined)',
        "  process.once('SIGINT', () => void work().finally(() => process.exit(0)))",
        '}',
      ].join('\n'),
      'src/adapters/dropped.ts': 'declare function work(): Promise<void>\nvoid work().finally(() => undefined)',
    })
    const result = await lint(root)
    expect(result.code).toBe(1)
    expect(result.stdout.trim().split('\n')).toEqual([
      expect.stringMatching(/^src\/adapters\/dropped\.ts:2:\d+ .*\.finally\(\)/),
      expect.stringMatching(/^packages\/hub\/src\/dropped\.ts:4:\d+ .*\.finally\(\)/),
      expect.stringMatching(/^packages\/hub\/src\/dropped\.ts:5:\d+ .*\.finally\(\)/),
      expect.stringMatching(/^packages\/hub\/src\/dropped\.ts:6:\d+ .*\.finally\(\)/),
      expect.stringMatching(/^packages\/hub\/src\/dropped\.ts:7:\d+ .*\.finally\(\)/),
      expect.stringMatching(/^packages\/hub\/src\/dropped\.ts:8:\d+ .*\.finally\(\)/),
    ])
  })

  it('passes a .finally() whose result is returned, awaited, assigned or caught, and applies no I/O rule under packages/', async () => {
    const root = project({
      'packages/hub/src/held.ts': [
        'declare function work(): Promise<void>',
        'const running = new Set<Promise<void>>()',
        'export async function start() {',
        '  const held = work().finally(() => undefined)',
        '  await work().finally(() => undefined)',
        '  void work().finally(() => undefined).catch(() => undefined)',
        '  void work().then(() => undefined)',
        '  running.add(held)',
        '  return work().finally(() => undefined)',
        '}',
        'export const tick = () => work().finally(() => undefined)',
        'export const home = process.env.HOME',
        'export const stamp = Date.now()',
      ].join('\n'),
    })
    expect(await lint(root)).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  it('passes on this repository, and `pnpm lint` runs it before lint-regex and knip', async () => {
    expect(JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts.lint).toBe('node --experimental-strip-types --no-warnings scripts/lint-io.ts && node --experimental-strip-types --no-warnings scripts/lint-regex.ts && node --experimental-strip-types --no-warnings scripts/lint-boundaries.ts && knip && knip -c knip.production.ts --include exports,types,files --max-issues 0')
    const result = await lint(repoRoot)
    expect(result.stdout).toBe('')
    expect(result.code).toBe(0)
  }, 60_000)
})
