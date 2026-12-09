// #3313: the per-install salt that `accountKeyOf` mixes into each account email (`~/.config/docketship/usage-salt`). The first read creates the file with 32 random bytes; #3345: a machine with no file takes the hub's salt instead (`usageSaltFor`).
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** docketship#3345: the salt a machine keys its accounts with. A `usage-salt` file at `path` wins, so keys reported before the hub gave out a salt do not change. With no file, the hub's salt is used and nothing is written; with neither, the file is created as `loadUsageSalt` does. */
export function usageSaltFor(path: string, hubSalt: string | undefined): string {
  if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  return hubSalt ?? loadUsageSalt(path)
}

/** The salt stored at `path`, trimmed. A missing file is created (with its parent directory) holding 64 hex characters, readable by the owner only. */
export function loadUsageSalt(path: string): string {
  if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  mkdirSync(dirname(path), { recursive: true })
  const salt = randomBytes(32).toString('hex')
  writeFileSync(path, `${salt}\n`, { mode: 0o600 })
  return salt
}
