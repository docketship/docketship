// #1069: production code reads the installed ports through `ports()`. The first read installs `createPorts()`; a test (or the
// test harness, tests/helpers/ports-setup.ts) installs fakes with `installPorts` from tests/helpers/install-ports.ts.
import { createPorts } from './compose.ts'
import type { Ports } from './types.ts'

export { createPorts }
export * from './types.ts'

let installed: Ports | undefined

export function ports(): Ports {
  installed ??= createPorts()
  return installed
}
