import { realUpdateDeps } from '../adapters/update-live.js'
import { updateMachine } from '../onboard/update.js'

/** The `update` command: installs the newest `docketship@latest` from npm and restarts this machine's hub and agent services. */
export async function updateCommand(args: string[]): Promise<number> {
  return updateMachine(args, realUpdateDeps((line) => console.log(line), (line) => console.error(line)))
}
