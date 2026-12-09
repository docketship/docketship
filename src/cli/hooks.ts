import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { realHooksDeps } from '../adapters/hooks-install-live.js'
import { realCliPath } from '../adapters/join-live.js'
import { hooksMain } from '../hooks/install.js'

/** The `hooks` command: `hooks install` adds docketship's hooks to the Claude settings after showing the diff, and `hooks uninstall` removes what it added. */
export async function hooksCommand(args: string[]): Promise<number> {
  const packageRoot = dirname(dirname(realCliPath()))
  return hooksMain(args, realHooksDeps({ home: homedir(), packageRoot: join(packageRoot), out: (line) => console.log(line), err: (line) => console.error(line) }))
}
