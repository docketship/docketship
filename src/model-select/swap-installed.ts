import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** #2348: true when a `claude-swap` or `cswap` executable sits in a directory of `pathEnv`. An unset PATH means it is not installed. */
export function claudeSwapOnPath(pathEnv: string | undefined, isFile: (path: string) => boolean = existsSync): boolean {
  if (pathEnv === undefined || pathEnv === '') return false
  return pathEnv.split(delimiter).some((dir) => dir !== '' && ['claude-swap', 'cswap'].some((name) => isFile(join(dir, name))))
}
