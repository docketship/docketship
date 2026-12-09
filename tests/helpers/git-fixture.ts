/**
 * Prebuilt git fixtures for tests (FOOTPRINT-8).
 *
 * A test that needs a bare origin, a seed checkout, commits and a push used to run
 * ~16 `git` processes per test. `fixtureTemplate` runs that recipe once per machine and
 * recipe text; `copyFixture` then gives each test its own copy with `fs.cpSync` and
 * rewrites the absolute paths that git metadata embeds, with no `git` process.
 *
 * This is the only file that creates bare repositories. Plain .ts (not *.test.ts) so
 * tests import it without vitest collecting it. Copied from claude-conductor's
 * lib/testing/git-fixture.ts (#46).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unregisteredTmpDir } from './tmp.js'

/** Bump when this file's behavior changes in a way that invalidates templates already on disk. */
const HELPER_VERSION = '3'

/** Fixed commit time, so the same recipe yields the same commit ids. */
const FIXED_DATE = '2026-01-01T00:00:00Z'

/** Files in git metadata whose content can embed an absolute path (remote URL, worktree gitdir). */
const PATH_BEARING_FILES = new Set(['config', 'config.worktree', 'gitdir', '.git', 'FETCH_HEAD', 'commondir'])

export type FixtureGit = (args: string[], cwd?: string) => string

export type FixtureBuild = (dir: string, git: FixtureGit) => void

export interface FixtureOptions {
  /** Extra text hashed into the template name. Put constants the build closes over here, since `build.toString()` does not contain them. */
  inputs?: string
}

/**
 * First source file in an `Error().stack` that is not this helper, as an absolute path.
 * Handles `file://` URLs and plain paths; returns undefined when no frame qualifies.
 */
function callerFileFromStack(stack: string, selfFile = 'git-fixture.ts'): string | undefined {
  for (const line of stack.split('\n')) {
    const match = /(file:\/\/\/[^\s()]+?|\/[^\s()]+?):\d+:\d+\)?\s*$/.exec(line)
    if (!match) continue
    let file = match[1]!.replace(/\?[^/]*$/, '')
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file)
      } catch {
        continue
      }
    }
    if (file.includes('/node_modules/')) continue
    if (file.endsWith(`/${selfFile}`)) continue
    return file
  }
  return undefined
}

/** Source text of the test file that called `fixtureTemplate`, so edits to helpers the recipe calls change the hash. Empty when unreadable. */
function callerSource(): string {
  try {
    const file = callerFileFromStack(new Error().stack ?? '')
    return file ? readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

function fixtureRoot(): string {
  const root = join(realpathSync(tmpdir()), 'conductor-git-fixtures')
  mkdirSync(root, { recursive: true })
  return root
}

function makeGit(defaultCwd: string): FixtureGit {
  return (args, cwd = defaultCwd) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_AUTHOR_DATE: FIXED_DATE,
        GIT_COMMITTER_DATE: FIXED_DATE,
      },
    }).toString()
}

const MANIFEST = '.fixture-manifest.json'

/** Every file under `dir` as a relative path, sorted. Plain fs, no git. */
function listFiles(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.name === MANIFEST && !rel) continue
    if (entry.isDirectory()) out.push(...listFiles(dir, path))
    else out.push(path)
  }
  return out.sort()
}

/** True when every file recorded at build time is still on disk. macOS's temp cleanup deletes untouched files and leaves their directories. */
function templateIntact(dir: string): boolean {
  try {
    const files = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')) as string[]
    return files.every((file) => existsSync(join(dir, file)))
  } catch {
    return false
  }
}

/** Replace `from` with `to` in every path-bearing git metadata file under `dir`. Plain fs, no git. */
function rewritePaths(dir: string, from: string, to: string): void {
  if (from === to) return
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const info = statSync(full, { throwIfNoEntry: false })
    if (!info) continue
    if (info.isDirectory()) {
      // Object stores hold no paths and dominate the tree size.
      if (name === 'objects') continue
      rewritePaths(full, from, to)
    } else if (info.isFile() && PATH_BEARING_FILES.has(name)) {
      const text = readFileSync(full, 'utf8')
      if (text.includes(from)) writeFileSync(full, text.split(from).join(to))
    }
  }
}

/**
 * Path of a prebuilt template directory. `build` runs at most once per machine and recipe
 * (key + `build.toString()` + `inputs` + the calling test file's source text); later calls, in this or any other vitest worker,
 * return the existing directory. Templates are never mutated: copy them with `copyFixture`.
 */
export function fixtureTemplate(key: string, build: FixtureBuild, options: FixtureOptions = {}): string {
  const hash = createHash('sha256').update(HELPER_VERSION).update(build.toString()).update(options.inputs ?? '').update(callerSource()).digest('hex').slice(0, 12)
  const finalDir = join(fixtureRoot(), `${key}-${hash}`)
  if (existsSync(finalDir)) {
    if (templateIntact(finalDir)) return finalDir
    rmSync(finalDir, { recursive: true, force: true })
  }

  const buildDir = unregisteredTmpDir(`${finalDir}.tmp-`)
  try {
    build(buildDir, makeGit(buildDir))
    rewritePaths(buildDir, buildDir, finalDir)
    writeFileSync(join(buildDir, MANIFEST), JSON.stringify(listFiles(buildDir)))
    try {
      renameSync(buildDir, finalDir)
    } catch (err) {
      // Another worker renamed first; its template is equivalent.
      if (!existsSync(finalDir)) throw err
      rmSync(buildDir, { recursive: true, force: true })
    }
  } catch (err) {
    rmSync(buildDir, { recursive: true, force: true })
    throw err
  }
  return finalDir
}

/** Copy `template` into `dest` (created if missing) and point the copied git metadata at `dest`. Runs no `git`. */
export function copyFixture(template: string, dest: string): void {
  mkdirSync(dest, { recursive: true })
  const realDest = realpathSync(dest)
  cpSync(template, realDest, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  rewritePaths(realDest, realpathSync(template), realDest)
}

/** Identity for commits a test makes, so `git commit` works on a runner with no user config. */
const TEST_IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

/** Like `git`, with `env` laid over `process.env` and the test identity. Use it for a stubbed PATH or an isolated git config. */
export function gitWithEnv(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...TEST_IDENTITY, ...env },
  }).trim()
}

/** Runs `git <args>` in `cwd` and returns trimmed stdout; a failing git throws with its stderr in the message. Commits carry the test identity and are unsigned. */
export function git(cwd: string, ...args: string[]): string {
  return gitWithEnv(cwd, {}, ...args)
}

/** `git init --bare` with an initial branch, for fixture recipes. Keeps the only bare-repo literal in this file. */
export function initBareRepo(git: FixtureGit, dir: string, branch = 'main'): void {
  mkdirSync(dir, { recursive: true })
  git(['init', '-q', '--bare', '-b', branch], dir)
}
