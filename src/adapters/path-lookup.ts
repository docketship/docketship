// docketship#5177: finds a program on PATH the way `which` does, for the PATH the hub and agent service files carry (`src/onboard/service-path.ts`).
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * The path `name` is found at under the first PATH entry that holds an executable file of that name. A symlink keeps its own directory
 * (`~/.local/bin/claude` pointing into `~/.local/share` answers `~/.local/bin/claude`), so the service PATH names the directory the user put on PATH.
 */
export function locateOnPath(name: string, pathEnv: string | undefined): string | undefined {
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, name)
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}
