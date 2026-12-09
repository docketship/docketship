// docketship#2700 (reqts/answer-pass.md): the answer pass's model call as a configured command. The brief goes to the command's stdin and one JSON decision comes back on stdout.
import { runProgram } from './process.ts'
import { answerPrompt, parseAnswer, type AnswerContext, type AnswerDecision } from '../core/answer-pass.ts'

type Run = (file: string, args: readonly string[], opts: { input: string; timeoutMs: number }) => Promise<{ stdout: string }>

/** Two minutes: a one-shot answer from a small model. A command that runs longer is killed and the question goes to the owner. */
const DEFAULT_ANSWER_TIMEOUT_MS = 120_000

/** The answerer over `command` (the program, then its arguments). A failed or timed-out command rejects, and the pass hands the question to the owner. */
export function createCommandAnswerer(command: readonly [string, ...string[]], timeoutMs: number = DEFAULT_ANSWER_TIMEOUT_MS, run: Run = runProgram): (ctx: AnswerContext) => Promise<AnswerDecision> {
  const [file, ...args] = command
  return async (ctx) => parseAnswer((await run(file, args, { input: answerPrompt(ctx), timeoutMs })).stdout)
}
