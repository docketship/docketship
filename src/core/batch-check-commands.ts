// docketship#4685 (reqts/merge-batch.md): which `checks.batch` names the local runner (`src/launch/batch-check.ts`) runs, and the command of each. Pure: the hub reads it to decide whether to start a run, the runner to execute one.

/** The command that runs each `checks.batch` name. Every name is a commit-status context under `batch/`, so no Actions job or other poster satisfies one by accident. The command runs in the candidate's scratch worktree. A name with no entry here posts `error`: a batch never passes on a check nothing ran. */
export const BATCH_CHECK_COMMANDS: Readonly<Record<string, string>> = {
  'batch/typecheck': 'pnpm typecheck',
  'batch/lint': 'pnpm lint',
  'batch/test': 'nice -n 10 pnpm test:full',
}

/** True when the local runner has a command for every name, so it alone reports them. A repo that names any other check (an Actions job) runs its batch checks itself and gets no local run. */
export const runsLocally = (names: readonly string[]): boolean => names.length > 0 && names.every((name) => Object.hasOwn(BATCH_CHECK_COMMANDS, name))

/** docketship#5151: the directory of the agent's state directory that holds the full output of each red local batch check. */
export const BATCH_LOG_DIR = 'batch-logs'

/** docketship#5151: the file name of the output of check `name` on candidate `sha` (`batch/test` on `abc` is `batch-test-abc.log`). The Fix brief of a batch-blamed PR names it. */
export function batchLogName(name: string, sha: string): string {
  const slug = name.replace(/[^A-Za-z0-9._-]+/g, '-')
  return `${slug}-${sha}.log`
}
