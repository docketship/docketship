import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { realHooksDeps } from '../adapters/hooks-install-live.js'
import { realCliPath } from '../adapters/join-live.js'
import { realUninstallDeps } from '../adapters/uninstall-live.js'
import { uninstallMachine } from '../onboard/uninstall.js'

/** The `uninstall` command: removes the launchd jobs, hooks, skills and `tailscale serve` entry docketship installed; `--purge` also removes the config and state directories. */
export async function uninstallCommand(args: string[]): Promise<number> {
  const out = (line: string): void => console.log(line)
  const err = (line: string): void => console.error(line)
  const home = homedir()
  const hooks = realHooksDeps({ home, packageRoot: dirname(dirname(realCliPath())), out, err })
  return uninstallMachine(args, realUninstallDeps({ platform: process.platform, home, uid: process.getuid?.() ?? 0, hooks, out, err }))
}
