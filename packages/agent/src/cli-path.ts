// docketship#3686: the `cli.js` this agent runs from, which the hub names after `node` in a brief for a thread on this machine.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The bundle's `cli.js` beside this module, or undefined when it does not exist (a run from source has no `cli.js` there). */
export const realCliPath = (): string | undefined => {
  const path = fileURLToPath(new URL('./cli.js', import.meta.url))
  return existsSync(path) ? path : undefined
}
