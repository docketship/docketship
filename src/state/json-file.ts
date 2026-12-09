import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
// `.ts` specifier: `launchd/update.ts` reaches this file through `updater-state.ts` under Node's type stripping, which resolves no `.js` -> `.ts` rewrite.
import { ports } from '../ports/index.ts'
import { errorMessage } from '../util/errors.ts'

/**
 * Writes `value` as JSON through a synced temp file and a rename, so a reader never sees half a file and a crash keeps the old one.
 * `mode` is the file's permission bits (the token store's 0o600); a directory this call creates gets the same bits plus owner access.
 */
export function writeJson(linkOrPath: string, value: unknown, opts: { mode?: number } = {}): void {
  // The rename replaces whatever sits at `path`, so a symlink resolves first and the target takes the write.
  const path = existsSync(linkOrPath) ? realpathSync(linkOrPath) : linkOrPath
  const { mode } = opts
  mkdirSync(dirname(path), mode === undefined ? { recursive: true } : { recursive: true, mode: mode | 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  try {
    const fd = openSync(tmp, 'w', mode)
    try {
      // The open mode is cut by the umask, so a stricter or looser file than asked would otherwise appear.
      if (mode !== undefined) chmodSync(tmp, mode)
      writeSync(fd, `${JSON.stringify(value, null, 2)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * #896: reads `path` through `parse`. A missing file gives `empty`. A file that fails to parse is
 * renamed to `<path>.corrupt-<epoch ms>` so it is kept, `warn` names the path and the error, and the caller gets `empty` too.
 */
export function readJsonOrQuarantine<T>(path: string, parse: (raw: unknown) => T, empty: T, warn: (message: string) => void): T {
  if (!existsSync(path)) return empty
  try {
    return parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    const reason = errorMessage(error)
    const kept = `${path}.corrupt-${ports().clock.now()}`
    try {
      renameSync(path, kept)
      warn(`${path} is unreadable (${reason}); kept as ${kept} and starting empty`)
    } catch (renameError) {
      warn(`${path} is unreadable (${reason}) and could not be set aside (${errorMessage(renameError)}); starting empty`)
    }
    return empty
  }
}

/**
 * Reads `path` as JSON and returns what `schema` makes of it. Every failure throws an `Error` naming `label` and the path:
 * `cannot read <label> <path>`, `<label> <path> is not JSON`, or `invalid <label> <path>` with the schema's own report.
 */
export function readJson<S extends z.ZodType>(path: string, schema: S, label: string): z.infer<S> {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`cannot read ${label} ${path}: ${errorMessage(error)}`)
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${label} ${path} is not JSON: ${errorMessage(error)}`)
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new Error(`invalid ${label} ${path}: ${z.prettifyError(parsed.error)}`)
  return parsed.data
}
