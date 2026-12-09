import { realJoinDeps } from '../adapters/join-live.js'
import { joinMachine } from '../onboard/join.js'

const JOIN_USAGE = 'join <pairing code>'

/** The `join` command: adds this machine's agent to the hub whose setup page issued the code (This machine section, Issue a code). */
export async function joinCommand(args: string[]): Promise<number> {
  const code = args[0]
  if (code === undefined || code.startsWith('-')) {
    console.error(`usage: docketship ${JOIN_USAGE}\nThe hub's setup page (This machine section, Issue a code) shows the code and the whole command.`)
    return 2
  }
  return joinMachine(code, realJoinDeps((line) => console.log(line), (line) => console.error(line)))
}
