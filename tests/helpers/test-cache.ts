// #1601: the local test result cache. A test file that passed before is skipped when its recorded inputs still hash the same.
// reqts/test-result-cache.md has the design. This module holds the keys, the lookup and the atomic write; the sequencer,
// the recorder and the reporter call it.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Recorded input id (`file:<rel>`, `dir:<rel>`, `exists:<rel>`, or `tree:.` for the whole worktree) to its content marker. */
export type Inputs = Record<string, string>

export interface CacheEntry {
  test: string
  inputs: Inputs
}

/** Paths a worker touched while one test file ran, absolute. */
export interface WorkerRecord {
  test: string
  files: string[]
  dirs: string[]
  exists: string[]
  /** The file spawned a child, copied or globbed a tree, or opened a directory handle: its inputs cannot be listed. */
  uncacheable: boolean
}

/** Files whose change invalidates every record, besides the root config files and the setup files. */
const CACHE_HELPER_FILES = [
  'tests/helpers/duration-sequencer.ts',
  'tests/helpers/git-env.ts',
  'tests/helpers/test-cache.ts',
  'tests/helpers/test-cache-recorder.ts',
  'tests/helpers/test-cache-setup.ts',
  'tests/helpers/test-cache-sequencer.ts',
  'tests/helpers/test-cache-reporter.ts',
]

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
const IGNORED = ['node_modules', 'dist', '.git', '.test-cache', '.vitest']

/** The repo-relative path of `abs`, or null when it lies outside `root` or under node_modules, dist, .git or the cache. */
export function repoRelative(root: string, abs: string): string | null {
  if (!isAbsolute(abs)) return null
  const rel = relative(root, abs)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  const first = rel.split(sep)[0] as string
  if (IGNORED.includes(first) || rel.split(sep).includes('node_modules')) return null
  return rel.split(sep).join('/')
}

const fileMarker = (abs: string): string => {
  try {
    return sha(readFileSync(abs))
  } catch {
    return 'missing'
  }
}

const dirMarker = (abs: string): string => {
  try {
    return sha(readdirSync(abs).sort().join('\n'))
  } catch {
    return 'missing'
  }
}

/** Input id of a whole-worktree record: the one input, besides its own test file, of a test file whose reads cannot be listed. */
export const TREE_INPUT = 'tree:.'

/** Holds the worktree marker the sequencer read before the first test file ran. */
export const TREE_START_ENV = 'DOCKETSHIP_TEST_CACHE_TREE_START'

/**
 * A hash of the content of the worktree at `root`: every path `git ls-files --cached --others --exclude-standard` lists and the
 * worktree still holds, so `dist/`, `node_modules/` and `.test-cache/` stay out, as they do for a listed input. Null when `root`
 * is not a git worktree.
 */
export function treeMarker(root: string): string | null {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env } = process.env
  const out = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', env, maxBuffer: 256 * 1024 * 1024 })
  if (out.status !== 0) return null
  const hash = createHash('sha256')
  for (const rel of [...new Set(out.stdout.split('\0'))].sort()) {
    if (rel === '') continue
    const abs = join(root, rel)
    try {
      const stat = lstatSync(abs)
      if (stat.isDirectory()) continue
      hash.update(`${rel}\0${stat.isSymbolicLink() ? `link:${readlinkSync(abs)}` : sha(readFileSync(abs))}\n`)
    } catch {
      // A tracked file the worktree no longer holds: its absence changes the marker.
    }
  }
  return hash.digest('hex')
}

/** The marker `id` has right now, memoized in `cache` when provided. */
function currentMarker(root: string, id: string, cache?: Map<string, string>): string {
  const hit = cache?.get(id)
  if (hit !== undefined) return hit
  const colon = id.indexOf(':')
  const kind = id.slice(0, colon)
  const abs = join(root, id.slice(colon + 1))
  const marker = kind === 'tree' ? (treeMarker(root) ?? 'no-tree') : kind === 'file' ? fileMarker(abs) : kind === 'dir' ? dirMarker(abs) : existsSync(abs) ? '1' : '0'
  cache?.set(id, marker)
  return marker
}

/** Inputs for a worker record plus extra files (the test file and its import closure), repo files only. */
export function snapshotInputs(root: string, record: Pick<WorkerRecord, 'files' | 'dirs' | 'exists'>, extraFiles: string[]): Inputs {
  const inputs: Inputs = {}
  const add = (kind: string, abs: string) => {
    const rel = repoRelative(root, abs)
    if (rel !== null) inputs[`${kind}:${rel}`] = currentMarker(root, `${kind}:${rel}`)
  }
  for (const abs of [...extraFiles, ...record.files]) add('file', abs)
  for (const abs of record.dirs) add('dir', abs)
  for (const abs of record.exists) add('exists', abs)
  return inputs
}

export interface KeyParts {
  vitestVersion: string
  projectName: string
  prePush?: string
}

/** Node version, platform, arch, vitest version, project name and DOCKETSHIP_PRE_PUSH. */
export function envKey(parts: KeyParts): string {
  return [process.version, process.platform, process.arch, parts.vitestVersion, parts.projectName, parts.prePush ?? ''].join('|')
}

/** Hash of the global inputs: root config files, tsconfig*.json, the cache helpers and the given setup files (repo-relative). */
export function globalInputsHash(root: string, setupFiles: string[]): string {
  const rootFiles = readdirSync(root).filter((name) => /^tsconfig.*\.json$/.test(name))
  const names = [...new Set(['package.json', 'pnpm-lock.yaml', '.nvmrc', 'vitest.config.ts', ...rootFiles, ...CACHE_HELPER_FILES, ...setupFiles])].sort()
  return sha(names.map((name) => `${name}\0${fileMarker(join(root, name))}`).join('\n'))
}

/** Directory name under results/ for one test file in one environment. */
export function resultKey(testRel: string, env: string, globalHash: string): string {
  return sha(`${testRel}\0${env}\0${globalHash}`).slice(0, 32)
}

const entryName = (inputs: Inputs): string => sha(JSON.stringify(Object.entries(inputs).sort(([a], [b]) => (a < b ? -1 : 1)))).slice(0, 32)

/** An entry that does not hash its own test file could never be invalidated by an edit to that file. */
const hasOwnFile = (entry: CacheEntry): boolean => `file:${entry.test}` in entry.inputs

/** True when a `file:` input has an mtime newer than `startMs`: it changed during the run, so the run may not have seen its final content. */
export function editedSince(root: string, inputs: Inputs, startMs: number): boolean {
  for (const id of Object.keys(inputs)) {
    if (!id.startsWith('file:')) continue
    try {
      if (statSync(join(root, id.slice(5))).mtimeMs > startMs) return true
    } catch {
      // A vanished file already hashes as missing.
    }
  }
  return false
}

/** #1622: entries kept per key. A lookup hashes the inputs of every entry under its key, so the cap bounds that read. */
export const MAX_ENTRIES_PER_KEY = 8

/** Deletes all but the newest `keep` entries under `dir` by mtime. `just` (the entry written a moment ago) always survives a mtime tie. */
function pruneKey(dir: string, just: string, keep: number): void {
  const entries: Array<{ name: string; mtimeMs: number }> = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      entries.push({ name, mtimeMs: name === just ? Infinity : statSync(join(dir, name)).mtimeMs })
    } catch {
      // Another worktree pruned it between the listing and the stat.
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1))
  for (const { name } of entries.slice(keep)) rmSync(join(dir, name), { force: true })
}

/** Writes an entry to a temp file, then renames it into place so a reader never sees half of it, then prunes the key to its newest entries. */
export function recordPass(cacheDir: string, key: string, entry: CacheEntry): void {
  if (!hasOwnFile(entry)) return
  const dir = join(cacheDir, 'results', key)
  mkdirSync(dir, { recursive: true })
  const name = entryName(entry.inputs)
  const tmp = join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, JSON.stringify(entry))
  renameSync(tmp, join(dir, `${name}.json`))
  pruneKey(dir, `${name}.json`, MAX_ENTRIES_PER_KEY)
}

/** True when `entry` records its own test file and every recorded input still has the same content under `root`. */
const entryMatches = (entry: CacheEntry, root: string, markerCache?: Map<string, string>): boolean =>
  hasOwnFile(entry) && Object.entries(entry.inputs).every(([id, marker]) => currentMarker(root, id, markerCache) === marker)

/** True when some entry under `key` has every recorded input still matching. */
export function lookupPass(cacheDir: string, key: string, root: string, markerCache?: Map<string, string>): boolean {
  const dir = join(cacheDir, 'results', key)
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return false
  }
  for (const name of names) {
    try {
      const entry = JSON.parse(readFileSync(join(dir, name), 'utf8')) as CacheEntry
      if (entryMatches(entry, root, markerCache)) return true
    } catch {
      // A damaged entry is a miss.
    }
  }
  return false
}

/** The main checkout root: the parent of `git rev-parse --git-common-dir`, so every worktree of a clone shares one store. */
export function mainCheckoutRoot(cwd: string): string {
  const out = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' })
  if (out.status !== 0) return cwd
  return dirname(resolve(cwd, out.stdout.trim()))
}

/** Where a run directory for worker records lives (set through DOCKETSHIP_TEST_CACHE_RUN_DIR). */
export const RUN_DIR_ENV = 'DOCKETSHIP_TEST_CACHE_RUN_DIR'
/** Holds the pid of the process that made the run directory. */
export const RUN_OWNER_ENV = 'DOCKETSHIP_TEST_CACHE_RUN_OWNER'

/** Epoch ms at which the owner process started the run. */
export const RUN_START_ENV = 'DOCKETSHIP_TEST_CACHE_RUN_START'

/** File name of the worker record for a test file. */
export const recordFileName = (testAbs: string): string => `${sha(testAbs).slice(0, 24)}.json`

/** Name prefix of a run directory (vitest.config.ts makes one per cached run). */
export const RUN_DIR_PREFIX = 'docketship-test-cache-'

/** #1622: a run directory this old belongs to a run that was killed before its reporter removed it. */
const RUN_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Removes `docketship-test-cache-*` directories under `tmpRoot` whose mtime is more than a day before `nowMs`. */
export function pruneRunDirs(tmpRoot: string, nowMs: number): void {
  let names: string[]
  try {
    names = readdirSync(tmpRoot).filter((name) => name.startsWith(RUN_DIR_PREFIX))
  } catch {
    return
  }
  for (const name of names) {
    try {
      const dir = join(tmpRoot, name)
      if (nowMs - statSync(dir).mtimeMs > RUN_DIR_MAX_AGE_MS) rmSync(dir, { recursive: true, force: true })
    } catch {
      // Another run removed it first, or it is not ours to remove.
    }
  }
}

/**
 * #2154: the directory for vitest's `fsModuleCachePath`. Vitest hashes the running worktree's installed lockfile (`node_modules/.pnpm/lock.yaml`, found by walking up
 * from the root) and clears the whole cache directory when that differs from the hash in the directory's `_metadata.json`. Worktrees of one clone carry many
 * lockfiles, so a shared directory was cleared by each run whose lockfile differed, under another run that was importing from it. One directory per lockfile
 * hash keeps the sharing between worktrees on the same dependencies and never makes two lockfiles meet in one directory.
 */
export function moduleCachePath(mainRoot: string, worktreeRoot: string): string {
  let dir = resolve(worktreeRoot)
  let lock = ''
  for (;;) {
    const candidate = join(dir, 'node_modules/.pnpm/lock.yaml')
    if (existsSync(candidate)) {
      lock = readFileSync(candidate, 'utf8')
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return join(mainRoot, '.test-cache', 'modules', sha(lock).slice(0, 8))
}

/** #2218: a module cache directory whose mtime is this old belongs to a lockfile hash no run has used for a week. */
const MODULE_DIR_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * #2218: removes the `modules/<hash>/` directories under `<mainRoot>/.test-cache/` whose mtime is more than a week before `nowMs`. `keep` is the directory
 * `moduleCachePath` names for the running worktree; it survives however old its mtime. `results/` is not touched.
 */
export function pruneModuleCaches(mainRoot: string, keep: string, nowMs: number): void {
  const modulesRoot = join(mainRoot, '.test-cache', 'modules')
  let names: string[]
  try {
    names = readdirSync(modulesRoot)
  } catch {
    return
  }
  for (const name of names) {
    try {
      const dir = join(modulesRoot, name)
      if (resolve(dir) === resolve(keep)) continue
      if (nowMs - statSync(dir).mtimeMs > MODULE_DIR_MAX_AGE_MS) rmSync(dir, { recursive: true, force: true })
    } catch {
      // Another run removed it first, or it is not ours to remove.
    }
  }
}
