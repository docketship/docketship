// The row keys a tick presses Start on: `pickAutostartOps` without the ops. Production reads the ops (src/launch/autostart-pick.ts); tests that only compare keys read this.
import type { SubjectKey } from '../../src/core/model.js'
import { pickAutostartOps, type AutostartInput } from '../../src/launch/autostart.js'

export function pickAutostarts(input: AutostartInput): SubjectKey[] {
  return pickAutostartOps(input).map((pick) => pick.key)
}
