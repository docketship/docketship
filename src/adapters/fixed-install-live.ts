// docketship#5178: the file effects behind setup's fixed install: read the npx package's version, copy its `node_modules` tree beside the other versions, list and remove them.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { FixedInstallStore } from '../onboard/fixed-install.js'
import { errorMessage } from '../util/errors.js'

/** Where setup installs a copy of an npx-run docketship, one folder per version; `docketship uninstall` removes it. */
export const fixedInstallRoot = (home: string): string => join(home, '.local', 'share', 'docketship')

/** A version folder name: no separator, no `..`, nothing a path join would read as another folder. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/

/** Copies a tree; links stay links with their own relative targets (`node_modules/.bin`). */
const copyTree = (from: string, to: string): void => cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false })

/** The real store under `root`. `copy` is the tree copy, which a test replaces to fail midway. */
export function fixedInstallStore(root: string, copy: (from: string, to: string) => void = copyTree): FixedInstallStore {
  return {
    root,
    versionOf: (packageRoot) => {
      try {
        const version: unknown = (JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: unknown }).version
        return typeof version === 'string' && VERSION.test(version) && !version.includes('..') ? version : undefined
      } catch {
        return undefined
      }
    },
    exists: (path) => existsSync(path),
    copy: (nodeModules, dir) => {
      const partial = `${dir}.partial-${process.pid}`
      try {
        rmSync(partial, { recursive: true, force: true })
        mkdirSync(partial, { recursive: true })
        copy(nodeModules, join(partial, 'node_modules'))
        // A folder left at `dir` holds no complete copy (the caller checked); the rename needs the name free.
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(dirname(dir), { recursive: true })
        renameSync(partial, dir)
        return { ok: true }
      } catch (error) {
        rmSync(partial, { recursive: true, force: true })
        return { ok: false, message: errorMessage(error) }
      }
    },
    list: () => {
      try {
        return readdirSync(root).sort()
      } catch {
        return []
      }
    },
    remove: (path) => rmSync(path, { recursive: true, force: true }),
  }
}
