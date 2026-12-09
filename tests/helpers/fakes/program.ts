// #1070: the `Program` half shared by the GitHub, git and env fakes: a scripted program that records its calls and fails the way
// `runProgram` fails (a `RunError` with the program's stderr and exit code).
import { RunError, type Program, type RunOptions, type RunResult } from '../../../src/ports/types.js'
import { cut, failedRun, faultInjector, type Fault, type FaultInjector, type Verdict } from './fault.js'

export type RunScript<O extends RunOptions = RunOptions> = (args: readonly string[], opts?: O) => string | RunResult | Promise<string | RunResult>

export interface FakeProgram extends Program {
  readonly fault: FaultInjector
  /** The argument list of every call, in order, whether the call succeeded or not. */
  readonly runs: string[][]
}

/** How a program fails under each fault: its message, stderr and exit code. */
export interface ProgramFailures {
  down: { message: string; stderr: string; code: number | string }
  'rate-limited': { message: string; stderr: string; code: number | string }
}

const asResult = (out: string | RunResult): RunResult => (typeof out === 'string' ? { stdout: out, stderr: '' } : out)
const cutResult = (out: RunResult): RunResult => ({ stdout: cut(out.stdout), stderr: out.stderr })
const failure = (failures: ProgramFailures, v: Extract<Verdict, 'down' | 'rate-limited'>): RunError => failedRun(failures[v].message, failures[v].stderr, failures[v].code)

export function fakeProgram(script: RunScript, failures: ProgramFailures, fault: Fault = 'up', slowMs?: number): FakeProgram {
  const injector = faultInjector({ fault, ...(slowMs === undefined ? {} : { slowMs }) })
  const runs: string[][] = []
  return {
    fault: injector,
    runs,
    async run(args, opts) {
      runs.push([...args])
      const v = await injector.verdict()
      if (v === 'down' || v === 'rate-limited') throw failure(failures, v)
      const out = asResult(await script(args, opts))
      return v === 'partial' ? cutResult(out) : out
    },
    runSync(args, opts) {
      runs.push([...args])
      const v = injector.verdictSync()
      if (v === 'down' || v === 'rate-limited') throw failure(failures, v)
      const out = script(args, opts)
      if (out instanceof Promise) throw new Error('this fake scripts a synchronous program with an async script')
      return v === 'partial' ? cutResult(asResult(out)) : asResult(out)
    },
  }
}
