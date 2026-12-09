#!/usr/bin/env node
/**
 * scripts/select-tests.ts
 *
 * #249, #1613: `pnpm test:affected [base] [--dry-run] [vitest args]` runs the tests a diff reaches. A diff that touches a
 * file every test depends on (GLOBAL_GLOBS) runs the whole suite with the result records off. Any other diff runs vitest
 * with the records on: a test file whose recorded inputs all hash as they did when it last passed is dropped
 * (tests/helpers/test-cache.ts, reqts/test-result-cache.md). Locally the records come from earlier runs; in PR CI they are
 * develop's, restored by actions/cache. A test file with no record, or one that spawns a child process other than git in a
 * temp dir (#1715), always runs.
 * Node strips the types itself, so this file sticks to erasable TS syntax and node: builtins.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export type Selection = { kind: 'all' } | { kind: 'recorded' }

/** Globs of files whose change can alter any test, or that no test file records as an input; a match runs the whole suite with the records off. */
export const GLOBAL_GLOBS = [
  '.nvmrc',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'vitest*.config.ts',
  'tsconfig*.json',
  'relay/tsconfig.json',
  'tsup*.config.ts',
  'vite.config.ts',
  '.github/workflows/**',
  '.github/actions/**',
  'scripts/select-tests.ts',
  // Only the helpers that vitest.config.ts loads in its own process or that run the result cache. Every other helper is a recorded input of each test file that
  // imports it (a setup file's imports count for every file of its project, reqts/test-result-cache.md), so a change to it reruns exactly those files.
  'tests/helpers/test-cache*.ts',
  'tests/helpers/duration-sequencer.ts',
  'tests/helpers/git-env.ts',
  'tests/helpers/tmp-sweep.ts',
  'tests/helpers/vitest-*.ts',
]

/** Paths a diff touched: `changed` exist at HEAD (added, modified, or a rename's new path); `deleted` do not. */
export interface Changes {
  changed: string[]
  deleted: string[]
}

/** `*` matches within one path segment, `**` crosses segments, `**` + `/` matches zero or more whole segments, `?` is one non-slash character. */
export function matchesGlob(path: string, glob: string): boolean {
  let source = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === '*' && glob[i + 1] === '*') {
      i++
      if (glob[i + 1] === '/') {
        source += '(?:.*/)?'
        i++
      } else source += '.*'
    } else if (c === '*') source += '[^/]*'
    else if (c === '?') source += '[^/]'
    else source += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`).test(path)
}

const matchesAny = (path: string, globs: string[]): boolean => globs.some((glob) => matchesGlob(path, glob))

/**
 * Parses `git diff --name-status --no-renames -z`: NUL-separated status/path pairs, paths unquoted.
 * With `--no-renames` a rename is a D of the old path plus an A of the new one.
 */
export function parseNameStatusZ(output: string): Changes {
  const fields = output.split('\0')
  const result: Changes = { changed: [], deleted: [] }
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const path = fields[i + 1] as string
    ;(fields[i] === 'D' ? result.deleted : result.changed).push(path)
  }
  return result
}

/** A deleted or changed source file needs no rule here: every test that read it hashes it as different or missing. */
export function selectTests({ changed, deleted }: Changes): Selection {
  return [...changed, ...deleted].some((path) => matchesAny(path, GLOBAL_GLOBS)) ? { kind: 'all' } : { kind: 'recorded' }
}

const NO_CACHE_ARGS = ['-t', '--testNamePattern', '-u', '--update', '--shard', '--no-cache', '--coverage', '--reporter']

/**
 * #1601: the result records are on unless the arguments narrow, update or shard the run. #1613: CI turns them on with
 * DOCKETSHIP_TEST_CACHE=1, set by the workflow step that restores develop's records. #5154: done-check sets CI=1 and
 * DOCKETSHIP_DONE_CHECK=1 on a machine that keeps its own records, so it counts as local; without this `pnpm test:full` runs
 * every file and hits done-check's 10 minute stop.
 */
export function resultCacheEnabled(env: Record<string, string | undefined>, args: string[]): boolean {
  if (env.CI && env.DOCKETSHIP_TEST_CACHE !== '1' && env.DOCKETSHIP_DONE_CHECK !== '1') return false
  return !args.some((arg) => NO_CACHE_ARGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`) || arg.startsWith(`${flag}.`)))
}

function main(argv: string[]): number {
  const dryRun = argv.includes('--dry-run')
  const all = argv.includes('--all')
  const cache = resultCacheEnabled(process.env, argv)
  const rest = argv.filter((arg) => arg !== '--dry-run' && arg !== '--all' && arg !== '--no-cache')
  const base = rest[0] !== undefined && !rest[0].startsWith('-') ? rest[0] : 'origin/develop'
  const passthrough = rest[0] === base ? rest.slice(1) : rest

  if (all) return runVitest(['run', ...passthrough], 'full suite', cache, dryRun)
  const diff = spawnSync('git', ['diff', '--name-status', '--no-renames', '-z', `${base}...HEAD`], { encoding: 'utf8' })
  if (diff.status !== 0) {
    console.error(`git diff ${base}...HEAD failed: ${diff.stderr.trim()}`)
    return 1
  }
  const changes = parseNameStatusZ(diff.stdout)
  const selection = selectTests(changes)
  // CI runs the whole suite for a global change. A local run keeps the records on, because a record names every input of its test file.
  const useRecords = cache && !(selection.kind === 'all' && process.env.CI)

  if (dryRun) {
    console.log(JSON.stringify({ base, changed: changes.changed.length, deleted: changes.deleted.length, selection, cache: useRecords }, null, 2))
    return 0
  }
  const label = selection.kind === 'all' ? 'full suite' : 'test files whose recorded inputs changed, or that have no record'
  return runVitest(['run', ...passthrough], `${label} against ${base}`, useRecords, false)
}

function runVitest(args: string[], label: string, cache: boolean, dryRun: boolean): number {
  if (dryRun) {
    console.log(JSON.stringify({ selection: { kind: 'all' }, cache, args }, null, 2))
    return 0
  }
  console.log(`select-tests: ${label}`)
  const { DOCKETSHIP_TEST_CACHE: _inherited, ...base } = process.env
  const env = { ...base, ...(cache ? { DOCKETSHIP_TEST_CACHE: '1' } : {}) }
  // A run whose files all passed before selects no files.
  return spawnSync('pnpm', ['exec', 'vitest', ...args, ...(cache ? ['--passWithNoTests'] : [])], { stdio: 'inherit', env }).status ?? 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
