// PICKOWN-3: the time source the GitHub reader and page presence read, so a test can drive it by hand.
// #1069: `Clock` is the Clock port, and `realClock` reads the installed port at each call, so an installed fake reaches every default.
import { ports, type Clock } from '../../ports/index.js'

export type { Clock }

export const realClock: Clock = {
  now: () => ports().clock.now(),
  setTimeout: (fn, ms) => ports().clock.setTimeout(fn, ms),
}
