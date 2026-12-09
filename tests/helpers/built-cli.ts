// One real `tsup` build of the CLI per source tree, shared by every test and every run that sees the same sources.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const repo = join(import.meta.dirname, '..', '..')
// Inside the repo's node_modules, so the build's external packages resolve the way they do for the live bridge's dist/.
const cacheRoot = join(repo, 'node_modules', '.cache')
const PREFIX = 'docketship-cli-'
const STALE_MS = 24 * 60 * 60 * 1000

/** Every file the build reads, as one hash: a changed source, config or lockfile gives a new cache directory. */
function sourceHash(): string {
  const hash = createHash('sha256')
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) hash.update(path).update(readFileSync(path))
    }
  }
  walk(join(repo, 'src'))
  walk(join(repo, 'packages'))
  for (const name of ['tsup.config.ts', 'package.json', 'pnpm-lock.yaml']) hash.update(name).update(readFileSync(join(repo, name)))
  return hash.digest('hex').slice(0, 16)
}

/** Removes cache directories of other source trees that nothing has touched for a day; the current one and any build in progress stay. */
function pruneStale(keep: string): void {
  for (const name of readdirSync(cacheRoot)) {
    if (!name.startsWith(PREFIX) || name === keep) continue
    const path = join(cacheRoot, name)
    try {
      if (Date.now() - statSync(path).mtimeMs > STALE_MS) rmSync(path, { recursive: true, force: true })
    } catch {
      // another run removed it first
    }
  }
}

/**
 * The path of `cli.js` from a real build of the current sources. The first caller builds into a private directory and renames it into
 * place; a run that loses the rename discards its copy, so two overlapping runs never remove each other's files.
 */
export function builtCliPath(): string {
  mkdirSync(cacheRoot, { recursive: true })
  const key = `${PREFIX}${sourceHash()}`
  const dir = join(cacheRoot, key)
  if (!existsSync(join(dir, 'cli.js'))) {
    const staging = join(cacheRoot, `${key}.tmp-${process.pid}-${Date.now()}`)
    try {
      execFileSync('pnpm', ['exec', 'tsup', '--out-dir', staging], { cwd: repo, stdio: 'pipe' })
      try {
        renameSync(staging, dir)
      } catch {
        // another run put the same build there first; use it
      }
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
  pruneStale(key)
  return join(dir, 'cli.js')
}
