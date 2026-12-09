import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { matchesGlob, parseNameStatusZ, selectTests } from '../../scripts/select-tests.ts'
import { gitWithEnv } from '../helpers/git-fixture.ts'
import { tmpDir } from '../helpers/tmp.js'

const changed = (...paths: string[]) => ({ changed: paths, deleted: [] as string[] })
const deleted = (...paths: string[]) => ({ changed: [] as string[], deleted: paths })

// #1613: a diff either touches a file every test depends on (the full suite runs with no records) or it does not (the
// records of the last develop run decide which test files rerun, test-cache.ts).
describe('selectTests', () => {
  it.each(['package.json', 'pnpm-lock.yaml', '.nvmrc', 'vitest.config.ts', 'vitest.contract.config.ts', 'tsconfig.build.json', '.github/workflows/pipeline.yml', 'scripts/select-tests.ts', 'tests/helpers/test-cache.ts', 'tests/helpers/test-cache-setup.ts', 'tests/helpers/duration-sequencer.ts', 'tests/helpers/git-env.ts', 'tests/helpers/tmp-sweep.ts', 'tests/helpers/vitest-isolated-units.ts', 'tests/helpers/vitest-fast-setup.ts'])(
    'selects all when %s changes, even next to a docs file',
    (path) => {
      expect(selectTests(changed('README.md', path))).toEqual({ kind: 'all' })
    },
  )

  it('selects all when a global path is deleted', () => {
    expect(selectTests(deleted('tests/helpers/test-cache-old.ts'))).toEqual({ kind: 'all' })
  })

  it.each(['tests/helpers/git-fixture.ts', 'tests/helpers/tmp.ts', 'tests/helpers/fakes/fake-gh.ts', 'tests/helpers/ports-setup.ts', 'src/page/rows-model.ts', 'src/templates/_contract.md', 'relay/src/index.ts', 'tests/unit/start.test.ts', 'tests/fixtures/brief/golden/a.txt', 'docs/plans/x.md', 'config.example.json'])(
    'leaves %s to the recorded inputs',
    (path) => {
      expect(selectTests(changed(path))).toEqual({ kind: 'recorded' })
    },
  )

  it('leaves a deleted source file to the records, because its importers hash it as missing', () => {
    expect(selectTests(deleted('src/options/old.ts', 'src/templates/_blocked-exit.md'))).toEqual({ kind: 'recorded' })
  })

  it('leaves a wide src/ diff to the records', () => {
    expect(selectTests(changed(...Array.from({ length: 30 }, (_, i) => `src/options/file-${i}.ts`)))).toEqual({ kind: 'recorded' })
  })

  it('leaves an empty diff to the records', () => {
    expect(selectTests(changed())).toEqual({ kind: 'recorded' })
  })
})

describe('parseNameStatusZ (M1, M3)', () => {
  it('splits NUL-separated output and keeps non-ASCII paths unquoted', () => {
    const out = ['M', 'src/héllo.ts', 'A', 'docs/a b.md', 'D', 'src/templates/_x.md', ''].join('\0')
    expect(parseNameStatusZ(out)).toEqual({ changed: ['src/héllo.ts', 'docs/a b.md'], deleted: ['src/templates/_x.md'] })
  })

  it('reads a rename listed with --no-renames as a delete plus an add', () => {
    const out = ['D', 'src/old.ts', 'A', 'src/new.ts', ''].join('\0')
    expect(parseNameStatusZ(out)).toEqual({ changed: ['src/new.ts'], deleted: ['src/old.ts'] })
  })

  it('returns empty lists for empty output', () => {
    expect(parseNameStatusZ('')).toEqual({ changed: [], deleted: [] })
  })

})

describe('matchesGlob', () => {
  it('lets * stop at a slash and ** cross it', () => {
    expect(matchesGlob('vitest.config.ts', 'vitest*.config.ts')).toBe(true)
    expect(matchesGlob('sub/vitest.config.ts', 'vitest*.config.ts')).toBe(false)
    expect(matchesGlob('.github/workflows/a/b.yml', '.github/workflows/**')).toBe(true)
    expect(matchesGlob('src/page/components/x.tsx', 'src/page/**')).toBe(true)
    expect(matchesGlob('src/pages/x.tsx', 'src/page/**')).toBe(false)
  })

  it('treats regex characters in a glob as literals', () => {
    expect(matchesGlob('tsconfigXjson', 'tsconfig*.json')).toBe(false)
    expect(matchesGlob('tsconfig.build.json', 'tsconfig*.json')).toBe(true)
  })

  it('lets a mid-path **/ match zero or more whole segments (S2)', () => {
    expect(matchesGlob('a/b', 'a/**/b')).toBe(true)
    expect(matchesGlob('a/x/b', 'a/**/b')).toBe(true)
    expect(matchesGlob('a/x/y/b', 'a/**/b')).toBe(true)
    expect(matchesGlob('a/xb', 'a/**/b')).toBe(false)
  })
})

// #1009: pr.yml checks out refs/pull/N/merge with fetch-depth 2, so only the merge commit and its two parents exist and
// `origin/<base>` does not. `select-tests.ts HEAD^1` must still list exactly the PR's own files.
describe('select-tests.ts on a depth-2 checkout of a pull request merge commit', { timeout: 120_000 }, () => {
  const script = fileURLToPath(new URL('../../scripts/select-tests.ts', import.meta.url))
  // docketship#5244: the local batch check runs this file under the done-check env, whose DOCKETSHIP_DONE_CHECK=1 turns the
  // records on (scripts/select-tests.ts:89); each case names the cache vars it means, so the parent's never leak in.
  const { DOCKETSHIP_DONE_CHECK: _doneCheck, DOCKETSHIP_TEST_CACHE: _testCache, CI: _ci, ...parent } = process.env
  const env = {
    ...parent,
    GIT_AUTHOR_NAME: 'ci',
    GIT_AUTHOR_EMAIL: 'ci@example.com',
    GIT_COMMITTER_NAME: 'ci',
    GIT_COMMITTER_EMAIL: 'ci@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const write = (cwd: string, path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }

  /** A merge commit whose PR changed `prPath` while the base branch changed docs/notes.md afterwards; `shallow` clones it at depth 2. */
  function mergeCheckout(prPath: string, shallow = false): string {
    const root = tmpDir('select-tests-depth2-')
    const origin = join(root, 'origin')
    mkdirSync(origin)
    gitWithEnv(origin, env, 'init', '-q', '-b', 'develop')
    write(origin, prPath, 'export const a = 1\n')
    write(origin, 'docs/notes.md', 'one\n')
    gitWithEnv(origin, env, 'add', '-A')
    gitWithEnv(origin, env, 'commit', '-q', '-m', 'base')
    gitWithEnv(origin, env, 'checkout', '-q', '-b', 'story')
    write(origin, prPath, 'export const a = 2\n')
    gitWithEnv(origin, env, 'commit', '-q', '-am', 'pr change')
    gitWithEnv(origin, env, 'checkout', '-q', 'develop')
    write(origin, 'docs/notes.md', 'two\n')
    gitWithEnv(origin, env, 'commit', '-q', '-am', 'base advances after the PR branched')
    gitWithEnv(origin, env, 'merge', '-q', '--no-ff', '-m', 'merge ref', 'story')

    if (!shallow) return origin
    const checkout = join(root, 'checkout')
    gitWithEnv(root, env, 'clone', '-q', '--depth', '2', `file://${origin}`, checkout)
    expect(gitWithEnv(checkout, env, 'rev-list', '--count', 'HEAD')).toBe('3')
    expect(() => gitWithEnv(checkout, env, 'rev-parse', '--verify', '-q', 'origin/develop~5')).toThrow()
    return checkout
  }

  const dryRun = (checkout: string, extraEnv: Record<string, string>) =>
    JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, 'HEAD^1', '--dry-run'], { cwd: checkout, env: { ...env, ...extraEnv }, encoding: 'utf8' })) as {
      base: string
      changed: number
      deleted: number
      selection: { kind: string }
      cache: boolean
    }

  it('lists the PR files, not the files the base branch gained since the PR branched', () => {
    const result = dryRun(mergeCheckout('src/page/rows-model.ts', true), {})
    expect(result.changed).toBe(1)
    expect(result.deleted).toBe(0)
  })

  it('reads the restored records on a PR whose diff touches no global file (CI=1, DOCKETSHIP_TEST_CACHE=1)', () => {
    const result = dryRun(mergeCheckout('src/page/rows-model.ts'), { CI: '1', DOCKETSHIP_TEST_CACHE: '1' })
    expect(result.selection).toEqual({ kind: 'recorded' })
    expect(result.cache).toBe(true)
  })

  it('runs the full suite with the records off on a PR that changes a cache or vitest config helper', () => {
    const result = dryRun(mergeCheckout('tests/helpers/test-cache-recorder.ts'), { CI: '1', DOCKETSHIP_TEST_CACHE: '1' })
    expect(result.selection).toEqual({ kind: 'all' })
    expect(result.cache).toBe(false)
  })

  it('reads the restored records on a PR that changes an ordinary test helper', () => {
    const result = dryRun(mergeCheckout('tests/helpers/git-fixture.ts'), { CI: '1', DOCKETSHIP_TEST_CACHE: '1' })
    expect(result.selection).toEqual({ kind: 'recorded' })
    expect(result.cache).toBe(true)
  })

  it('runs the full suite on a PR that changes package.json', () => {
    const result = dryRun(mergeCheckout('package.json'), { CI: '1', DOCKETSHIP_TEST_CACHE: '1' })
    expect(result.selection).toEqual({ kind: 'all' })
    expect(result.cache).toBe(false)
  })

  it('leaves the records off in CI unless the workflow opts in', () => {
    const { DOCKETSHIP_TEST_CACHE: _unset, ...bare } = env as Record<string, string | undefined>
    const result = JSON.parse(
      execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, 'HEAD^1', '--dry-run'], { cwd: mergeCheckout('src/a.ts'), env: { ...bare, CI: '1' } as NodeJS.ProcessEnv, encoding: 'utf8' }),
    ) as { cache: boolean }
    expect(result.cache).toBe(false)
  })
})
