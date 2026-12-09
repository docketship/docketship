// docketship#2759: a persona's model call as a configured command, the answer pass's pattern (src/adapters/answer-model.ts). The brief goes to the command's stdin and one JSON verdict comes back on stdout.
import { runProgram } from './process.ts'
import { judgePrompt, parseVerdict, type Persona, type Verdict } from '../core/design-judge.ts'

type Run = (file: string, args: readonly string[], opts: { input: string; timeoutMs: number }) => Promise<{ stdout: string }>

/** Judges one screenshot as one persona. A failed command or an unreadable reply rejects. */
export type Judge = (persona: Persona, imagePath: string) => Promise<Verdict>

/** Five minutes: a one-shot vision call. A command that runs longer is killed and that persona scores nothing. */
const DEFAULT_JUDGE_TIMEOUT_MS = 300_000

/** The command used when the config sets no `designJudge.command`: Claude with the Read tool on the screenshot directory and nothing else. */
export function defaultJudgeCommand(dir: string): [string, ...string[]] {
  return ['claude', '-p', '--model', 'claude-sonnet-5-5', '--allowedTools', 'Read', '--add-dir', dir]
}

export function createCommandJudge(command: readonly [string, ...string[]], timeoutMs: number = DEFAULT_JUDGE_TIMEOUT_MS, run: Run = runProgram): Judge {
  const [file, ...args] = command
  return async (persona, imagePath) => parseVerdict((await run(file, args, { input: judgePrompt(persona, imagePath), timeoutMs })).stdout)
}
