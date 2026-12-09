import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/**
 * True when `argv1` (process.argv[1]) is the module at `moduleUrl` (import.meta.url).
 * Node keeps a symlink's own path in argv[1] but resolves import.meta.url to the real
 * file, so a linked bin (`npm link`, `npm install` of the tarball) compares equal only
 * after argv[1] is resolved too (#693).
 */
export function isEntrypoint(moduleUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined) return false
  if (moduleUrl === pathToFileURL(argv1).href) return true
  try {
    return moduleUrl === pathToFileURL(realpathSync(argv1)).href
  } catch {
    return false
  }
}
