// docketship#4089: the agent's `verify` runner. It runs the repo's verify command through `/bin/sh -c` with the thread's worktree as cwd, keeps the last 40 lines of stdout and of stderr (the done-check runner's memory-flat tail,
// docketship#4039), then merges them into 40 lines in all so stderr cannot push out stdout (docketship#4239), and reports the exit code. The command text is the repo's `verify.cmd` from its default branch's file, run on the owner's machine with the repo's own code, as `pnpm test` is.
import { runProgram } from '../../../src/adapters/process.js'
import { RunError } from '../../../src/ports/types.js'
import { mergeStreamTails } from '../../../src/core/stream-tails.js'
import { VERIFY_TAIL_LINES } from '../../../src/core/verify-gate.js'
import type { VerifyRuns } from './commands.js'

/** The most a stream may print before the run is killed. Only the tail is kept, so the limit bounds the child's output, not the agent's memory. */
const VERIFY_MAX_BUFFER = 256 * 1024 * 1024

export function createVerifyRuns(): VerifyRuns {
  return {
    async run({ cwd, cmd, timeoutMs }) {
      try {
        const done = await runProgram('/bin/sh', ['-c', cmd], { cwd, timeoutMs, maxBuffer: VERIFY_MAX_BUFFER, tailLines: VERIFY_TAIL_LINES, signal: new AbortController().signal })
        const merged = mergeStreamTails(done.stdout, done.stderr, VERIFY_TAIL_LINES)
        return { code: 0, tail: merged.text, cutLines: (done.cutLines ?? 0) + merged.droppedLines, timedOut: false }
      } catch (error: unknown) {
        if (!(error instanceof RunError)) throw error
        // A run killed on its timeout has no exit code; a program that could not start (ENOENT) has a string one.
        const merged = mergeStreamTails(error.stdout, error.stderr, VERIFY_TAIL_LINES)
        return { code: error.killed || typeof error.code !== 'number' ? null : error.code, tail: merged.text, cutLines: error.cutLines + merged.droppedLines, timedOut: error.killed }
      }
    },
  }
}
