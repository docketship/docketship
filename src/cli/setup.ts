import { realSetupDeps } from '../adapters/setup-live.js'
import { setupMachine } from '../onboard/setup.js'

/** The `setup` command: installs the hub and an agent on this machine as services and prints the setup page URL. */
export async function setupCommand(args: string[]): Promise<number> {
  return setupMachine(args, realSetupDeps((line) => console.log(line), (line) => console.error(line)))
}
