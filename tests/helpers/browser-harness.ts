// Shared setup for tests/browser: one Chromium probe and one vite build of the picker page. Vitest runs each test file in its own worker, so four specs that
// each built `vite.config.ts` built the same bundle four times. The build now lives in a content-keyed directory under the OS temp dir: the first worker takes a
// lock directory and builds, the others wait for its marker file and read the result. A later run with unchanged sources reuses the directory.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const DIR_PREFIX = 'docketship-page-build-'
const READY = '.ready'
/** A lock older than this belongs to a builder that was killed; the vite build itself takes well under a minute. */
const STALE_LOCK_MS = 3 * 60 * 1000
/** A cached build this old is removed by the next builder, so a changed source tree does not leave one directory per edit. */
const STALE_BUILD_MS = 24 * 60 * 60 * 1000
const WAIT_LIMIT_MS = 170_000

/** True when playwright-core has a Chromium executable on this machine; a spec skips its tests when it does not. */
export async function chromiumInstalled(): Promise<boolean> {
  try {
    return existsSync((await import('playwright-core')).chromium.executablePath())
  } catch {
    return false
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Path, size and mtime of every file the bundle can read from this checkout, plus the DSN `vite.config.ts` bakes in. Any edit to a source file changes the key. */
function sourceKey(): string {
  const hash = createHash('sha256')
  const visit = (path: string): void => {
    const stat = statSync(path, { throwIfNoEntry: false })
    if (stat === undefined) return
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name))
      return
    }
    hash.update(`${relative(root, path)}:${stat.size}:${stat.mtimeMs}\n`)
  }
  for (const entry of ['src', 'vite.config.ts', 'package.json', 'pnpm-lock.yaml']) visit(join(root, entry))
  hash.update(`dsn:${process.env.SENTRY_DSN ?? ''}`)
  return hash.digest('hex').slice(0, 16)
}

function removeOldBuilds(keep: string): void {
  const now = Date.now()
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(DIR_PREFIX) || join(tmpdir(), name) === keep) continue
    const stat = statSync(join(tmpdir(), name), { throwIfNoEntry: false })
    if (stat !== undefined && now - stat.mtimeMs > STALE_BUILD_MS) rmSync(join(tmpdir(), name), { recursive: true, force: true })
  }
}

async function ensureBuilt(dir: string): Promise<void> {
  const lock = `${dir}.lock`
  const deadline = Date.now() + WAIT_LIMIT_MS
  for (;;) {
    if (existsSync(join(dir, READY))) return
    if (Date.now() > deadline) throw new Error(`the page build in ${dir} did not finish within ${WAIT_LIMIT_MS / 1000} s`)
    try {
      mkdirSync(lock)
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const held = statSync(lock, { throwIfNoEntry: false })
      // Renaming is atomic, so when two waiters find the same dead lock only one of them clears it.
      if (held !== undefined && Date.now() - held.mtimeMs > STALE_LOCK_MS) {
        const dead = `${lock}.dead-${process.pid}`
        try {
          renameSync(lock, dead)
          rmSync(dead, { recursive: true, force: true })
        } catch {
          // Another waiter cleared it first.
        }
      }
      await sleep(200)
      continue
    }
    try {
      if (existsSync(join(dir, READY))) return
      removeOldBuilds(dir)
      const { build } = await import('vite')
      await build({ root, configFile: join(root, 'vite.config.ts'), mode: 'production', logLevel: 'warn', build: { outDir: dir, emptyOutDir: true } })
      writeFileSync(join(dir, READY), '')
      return
    } finally {
      rmSync(lock, { recursive: true, force: true })
    }
  }
}

let built: Promise<{ js: string; css: string }> | undefined

/**
 * The vite build of `src/page/main.tsx` (`vite.config.ts`): the page's script and stylesheet text. Built once per source state across every worker of a run,
 * in a temp directory and never the real `dist/page` (a test must not overwrite the package's own bundle).
 */
export function buildPageBundle(): Promise<{ js: string; css: string }> {
  built ??= (async () => {
    const dir = join(tmpdir(), `${DIR_PREFIX}${sourceKey()}`)
    await ensureBuilt(dir)
    return { js: await readFile(join(dir, 'page.js'), 'utf8'), css: await readFile(join(dir, 'page.css'), 'utf8') }
  })()
  return built
}
