// #1070: the one fake StatePort (docketship's own sqlite files, `picker.db` and the audit ledger). Faults: `down` (cannot open), `rate-limited`
// (database is locked), `partial` (opens, and every write fails), `slow`, `flapping`.
import type { StatePort } from '../../../src/ports/types.js'
import { faultInjector, type Fault, type FaultInjector } from './fault.js'
import { openFaultyDb } from './sqlite.js'

export interface FakeState {
  port: StatePort
  fault: FaultInjector
  /** The path of every open, in order. */
  readonly opened: string[]
}

export function fakeState(fault: Fault = 'up'): FakeState {
  const injector = faultInjector({ fault })
  const opened: string[] = []
  return {
    fault: injector,
    opened,
    port: {
      openDb(path, options) {
        opened.push(path)
        return openFaultyDb(injector, path, options, 'readonly')
      },
    },
  }
}
