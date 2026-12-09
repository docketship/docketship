// A test replaces the ports production code reads through `ports()` (src/ports/index.ts). Production never replaces them (the first
// `ports()` call builds `createPorts()` once), so src/ports/index.ts exports no setter. This helper overwrites the fields of the live set
// in place, so every later `ports()` read sees `next`, and returns a copy of the fields it replaced; pass that copy back to restore them.
// A test that wraps the ports it replaces copies them first (`{ ...ports() }`), because the live object holds the wrapper after the call.
import { ports, type Ports } from '../../src/ports/index.js'

export function installPorts(next: Ports): Ports {
  const live = ports()
  const previous: Ports = { ...live }
  Object.assign(live, next)
  return previous
}
