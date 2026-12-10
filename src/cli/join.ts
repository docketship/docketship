import { realJoinDeps } from '../adapters/join-live.js'
import { joinMachine } from '../onboard/join.js'
import type { SetupHarness } from '../onboard/preflight.js'

const JOIN_USAGE = 'join <pairing code> [--harness t3|claude-code]'

/** The `join` command: adds this machine's agent to the hub whose setup page issued the code (This machine section, Issue a code). */
export async function joinCommand(args: string[]): Promise<number> {
  let code: string | undefined
  let harness: SetupHarness | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--harness' && harness === undefined) {
      const value = args[++i]
      if (value !== 't3' && value !== 'claude-code') {
        console.error(`usage: docketship ${JOIN_USAGE}`)
        return 2
      }
      harness = value
    } else if (arg !== undefined && !arg.startsWith('-') && code === undefined) {
      code = arg
    } else {
      console.error(`usage: docketship ${JOIN_USAGE}\nThe hub's setup page (This machine section, Issue a code) shows the code and the whole command.`)
      return 2
    }
  }
  if (code === undefined) {
    console.error(`usage: docketship ${JOIN_USAGE}\nThe hub's setup page (This machine section, Issue a code) shows the code and the whole command.`)
    return 2
  }
  return joinMachine(code, realJoinDeps((line) => console.log(line), (line) => console.error(line)), harness === undefined ? undefined : { harness })
}
