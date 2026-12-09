// `docketship hook <name>`: Claude Code hooks that read docketship state. Each one reads the hook input on stdin and exits 0.
import { askGateMain } from './ask-gate.js'
import { ghAppWriteMain } from './gh-app-write.js'
import { goalStopCapMain } from './goal-stop-cap.js'

const HOOKS: Record<string, (argv: string[]) => number | Promise<number>> = {
  'goal-stop-cap': goalStopCapMain,
  'ask-gate': askGateMain,
  'gh-app-write': ghAppWriteMain,
}

export async function hookMain(argv: string[]): Promise<number> {
  const run = HOOKS[argv[0] ?? '']
  if (run === undefined) {
    process.stderr.write(`usage: docketship hook <${Object.keys(HOOKS).join('|')}>\n`)
    return 0
  }
  return run(argv.slice(1))
}
