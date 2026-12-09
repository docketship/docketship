// docketship#4222 (reqts/lessons.md § Curator, step 3): the curator's model call as a configured command, as `answer-model.ts` does for the answer pass. The prompt goes to the command's stdin and one JSON object comes back on stdout.
import { curatorPrompt, parseCuratorStdout } from '../core/curator-prompt.ts'
import type { CuratorInput } from '../core/lesson-delta.ts'
import { runProgram } from './process.ts'

type Run = (file: string, args: readonly string[], opts: { input: string; timeoutMs: number }) => Promise<{ stdout: string }>

/** Two minutes: a one-shot call to a small model. A command that runs longer is killed and the run ends `final` with nothing written. */
const DEFAULT_CURATOR_TIMEOUT_MS = 120_000

/**
 * The `curator` port over `command` (the program, then its arguments). A failed or timed-out command, or stdout with no JSON object, rejects; the curator then writes no lesson.
 * The reply is returned unvalidated: `createCurator` parses it with `CuratorReplySchema`.
 */
export function createCommandCurator(command: readonly [string, ...string[]], timeoutMs: number = DEFAULT_CURATOR_TIMEOUT_MS, run: Run = runProgram): (input: CuratorInput) => Promise<unknown> {
  const [file, ...args] = command
  return async (input) => parseCuratorStdout((await run(file, args, { input: curatorPrompt(input), timeoutMs })).stdout)
}
