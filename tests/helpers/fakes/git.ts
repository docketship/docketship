// #1070: the one fake GitPort. Faults: `down` (git exits 128, "not a git repository"), `rate-limited` (the remote answers 429), `partial` (the
// first half of stdout), `slow`, `flapping`.
import type { GitPort } from '../../../src/ports/types.js'
import type { Fault, FaultInjector } from './fault.js'
import { fakeProgram, type RunScript } from './program.js'

export interface FakeGit extends GitPort {
  readonly fault: FaultInjector
  readonly runs: string[][]
}

export interface GitScript {
  /** The stdout of `git <args>`; a script that throws makes that git call fail. Default: empty. */
  run?: RunScript
}

export function fakeGit(script: GitScript = {}, fault: Fault = 'up'): FakeGit {
  const program = fakeProgram(
    script.run ?? (() => ''),
    {
      down: { message: 'Command failed: git\nfatal: not a git repository (or any of the parent directories): .git', stderr: 'fatal: not a git repository (or any of the parent directories): .git', code: 128 },
      'rate-limited': { message: 'Command failed: git fetch\nfatal: unable to access remote: The requested URL returned error: 429', stderr: 'fatal: unable to access remote: The requested URL returned error: 429', code: 128 },
    },
    fault,
  )
  return { run: program.run, runSync: program.runSync, fault: program.fault, runs: program.runs }
}
