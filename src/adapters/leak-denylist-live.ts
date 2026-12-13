// Reads the machine-local leak denylist (`~/.config/docketship/leak-denylist.txt`) when present.
import { readFileSync } from 'node:fs'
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

/** The guard every automated filer gets (`setOutboundGuard`): docketship's own repo is public, so text filed there is masked against this machine's denylist. Other repos: none. */
export function ownRepoOutboundGuard(repo: string): OutboundLeakOptions | null {
  return repo.toLowerCase() === ownRepo().toLowerCase() ? { isPublic: true, denylist: readLocalLeakDenylist() } : null
}
