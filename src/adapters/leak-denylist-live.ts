// Reads the machine-local leak denylist (`~/.config/docketship/leak-denylist.txt`) when present.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DENYLIST_HOME_PATH, denylistTerms } from '../core/leak-denylist.js'

/** Returns sorted distinct lowercase terms from `~/.config/docketship/leak-denylist.txt`, or `[]` if absent. */
export function readLocalLeakDenylist(): string[] {
  try {
    return denylistTerms(readFileSync(join(homedir(), DENYLIST_HOME_PATH), 'utf8'))
  } catch {
    return []
  }
}
