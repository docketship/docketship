// Reads the machine-local leak denylist (`~/.config/docketship/leak-denylist.txt`) when present.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DENYLIST_HOME_PATH, denylistTerms } from '../core/leak-denylist.js'
import type { OutboundLeakOptions } from '../core/outbound-leak.js'
import { ownRepo } from '../core/own-repo.js'

/** Returns sorted distinct lowercase terms from `~/.config/docketship/leak-denylist.txt`, or `[]` if absent. */
export function readLocalLeakDenylist(): string[] {
  try {
    return denylistTerms(readFileSync(join(homedir(), DENYLIST_HOME_PATH), 'utf8'))
  } catch {
    return []
  }
}

/** The terms the pre-commit guard reads: the file at `DOCKETSHIP_LEAK_DENYLIST`, else `~/.config/docketship/leak-denylist.txt`. Undefined when that file is absent or unreadable. */
export function localLeakDenylistIfPresent(): string[] | undefined {
  const explicit = process.env.DOCKETSHIP_LEAK_DENYLIST
  const path = explicit !== undefined && explicit !== '' ? explicit : join(homedir(), DENYLIST_HOME_PATH)
  if (!existsSync(path)) return undefined
  try {
    return denylistTerms(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** The guard every automated filer gets (`setOutboundGuard`): docketship's own repo is public, so text filed there is masked against this machine's denylist. Other repos: none. */
export function ownRepoOutboundGuard(repo: string): OutboundLeakOptions | null {
  return repo.toLowerCase() === ownRepo().toLowerCase() ? { isPublic: true, denylist: readLocalLeakDenylist() } : null
}
