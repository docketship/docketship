// #1069: the one composition root. It builds the real adapter behind each of the six ports and lays any override over them.
import { nodeClock, nodeEnv, nodeGit, nodeGitHub, nodeState, nodeT3 } from '../adapters/node.ts'
import type { Ports } from './types.ts'

export function createPorts(overrides: Partial<Ports> = {}): Ports {
  return {
    github: overrides.github ?? nodeGitHub(),
    git: overrides.git ?? nodeGit(),
    t3: overrides.t3 ?? nodeT3(),
    state: overrides.state ?? nodeState(),
    clock: overrides.clock ?? nodeClock,
    env: overrides.env ?? nodeEnv(),
  }
}
