// #1601: records the repo paths a test file reads through node:fs and whether it spawns a child process whose reads it cannot see.
// Patches the fs and child_process module objects, then calls syncBuiltinESMExports so named imports see the patch.
import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { WorkerRecord } from './test-cache.js'

interface Active {
  test: string
  root: string
  files: Set<string>
  dirs: Set<string>
  exists: Set<string>
  uncacheable: boolean
}

// Paths recorded since this worker started. A module evaluated once per worker (isolate: false) reads its files only for the first test file.
const union = { files: new Set<string>(), dirs: new Set<string>(), exists: new Set<string>() }

let active: Active | null = null
let restore: (() => void) | null = null

const toPath = (arg: unknown): string | null => {
  if (typeof arg === 'string') return resolve(arg)
  if (arg instanceof URL) return arg.protocol === 'file:' ? fileURLToPath(arg) : null
  if (Buffer.isBuffer(arg)) return resolve(arg.toString())
  return null
}

type Fn = (...args: unknown[]) => unknown

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, resolve(path))
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * #1715: a `git` child started without a shell, in a directory outside the repo, with no repo path in its arguments or GIT_*
 * env, reads only that directory, so the file keeps its record. Every other child can read repo files the recorder never sees.
 */
function readsOnlyOutside(root: string, args: unknown[]): boolean {
  if (typeof args[0] !== 'string' || basename(args[0]) !== 'git') return false
  const argv = Array.isArray(args[1]) ? args[1] : []
  const options = [args[1], args[2]].find((arg) => typeof arg === 'object' && arg !== null && !Array.isArray(arg)) as { cwd?: unknown; env?: Record<string, unknown>; shell?: unknown } | undefined
  if (!options || options.shell || (typeof options.cwd !== 'string' && !(options.cwd instanceof URL))) return false
  const cwd = toPath(options.cwd)
  if (cwd === null || inside(root, cwd)) return false
  const named = [...argv, ...Object.entries(options.env ?? {}).filter(([key]) => key.startsWith('GIT_')).map(([, value]) => value)]
  return named.every((value) => typeof value !== 'string' || !value.split(/[=:]/).some((part) => isAbsolute(part) ? inside(root, part) : false))
}

/** Starts attributing reads and spawns to `test` (absolute path) in the repo at `root`. Installs the patches on first use. */
export function startRecording(test: string, root: string = process.cwd()): void {
  active = { test, root, files: new Set(), dirs: new Set(), exists: new Set(), uncacheable: false }
  if (restore) return
  const originals: Array<() => void> = []
  const wrap = (target: Record<string, unknown>, name: string, on: (args: unknown[]) => void) => {
    const original = target[name] as Fn | undefined
    if (typeof original !== 'function') return
    const wrapper = function (this: unknown, ...args: unknown[]) {
      if (active) on(args)
      return original.apply(this, args)
    }
    // exec and execFile carry a util.promisify.custom variant that calls the original directly; wrap it too.
    const custom = (original as unknown as Record<symbol, Fn | undefined>)[promisify.custom]
    if (custom) {
      Object.defineProperty(wrapper, promisify.custom, {
        value: function (this: unknown, ...args: unknown[]) {
          if (active) on(args)
          return custom.apply(this, args)
        },
      })
    }
    target[name] = wrapper
    originals.push(() => {
      target[name] = original
    })
  }
  const read = (set: 'files' | 'dirs' | 'exists') => (args: unknown[]) => {
    const path = toPath(args[0])
    if (path !== null && active) active[set].add(path)
  }
  const uncacheable = () => {
    if (active) active.uncacheable = true
  }
  const spawned = (args: unknown[]) => {
    if (active && !readsOnlyOutside(active.root, args)) active.uncacheable = true
  }
  // A copy reads only its source; one from outside the repo reads no repo file.
  const copied = (args: unknown[]) => {
    const source = toPath(args[0])
    if (active && (source === null || inside(active.root, source))) active.uncacheable = true
  }
  for (const name of ['readFileSync', 'readFile']) wrap(fs as never, name, read('files'))
  wrap(fs.promises as never, 'readFile', read('files'))
  for (const name of ['readdirSync', 'readdir']) wrap(fs as never, name, read('dirs'))
  wrap(fs.promises as never, 'readdir', read('dirs'))
  for (const name of ['existsSync', 'statSync', 'lstatSync', 'accessSync', 'stat', 'lstat', 'access']) wrap(fs as never, name, read('exists'))
  for (const name of ['stat', 'lstat', 'access']) wrap(fs.promises as never, name, read('exists'))
  for (const name of ['openSync', 'open', 'createReadStream', 'copyFileSync', 'copyFile']) wrap(fs as never, name, read('files'))
  for (const name of ['open', 'copyFile']) wrap(fs.promises as never, name, read('files'))
  for (const name of ['cpSync', 'cp']) wrap(fs as never, name, copied)
  wrap(fs.promises as never, 'cp', copied)
  for (const name of ['globSync', 'glob', 'opendirSync', 'opendir']) wrap(fs as never, name, uncacheable)
  for (const name of ['glob', 'opendir']) wrap(fs.promises as never, name, uncacheable)
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) wrap(cp as never, name, spawned)
  for (const name of ['exec', 'execSync', 'fork']) wrap(cp as never, name, uncacheable)
  syncBuiltinESMExports()
  restore = () => {
    for (const undo of originals.reverse()) undo()
    syncBuiltinESMExports()
    restore = null
  }
}

const CODE_FILE = /\.[cm]?[jt]sx?$/

/**
 * A module loader reads every source file a test file imports, and the reporter already records those through the file's import closure.
 * Carrying them to later files of the same worker would put every source file read so far into every record, so a file keeps its own code reads
 * and carries only the paths the worker read as data (templates, JSON, fixtures, directory listings).
 */
const carried = (path: string): boolean => !CODE_FILE.test(path)

/** Ends the current recording and returns what it saw. */
export function finishRecording(): WorkerRecord | null {
  if (!active) return null
  const { test, files, dirs, exists, uncacheable } = active
  active = null
  for (const path of files) if (carried(path)) union.files.add(path)
  for (const path of dirs) union.dirs.add(path)
  for (const path of exists) if (carried(path)) union.exists.add(path)
  return { test, files: [...new Set([...files, ...union.files])], dirs: [...union.dirs], exists: [...new Set([...exists, ...union.exists])], uncacheable }
}

/** Removes the patches (used by the unit tests). */
export function stopRecording(): void {
  active = null
  union.files.clear()
  union.dirs.clear()
  union.exists.clear()
  restore?.()
}
